'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth, type ActionAuthResult } from '@/lib/auth/action-guard';
import { privilegedClient } from '@/lib/auth/privileged';
import { operationalPersonnelById, getOperationalPerson, listOperationalPersonnel } from '@/lib/operational/personnel';
import {
  fetchDailyPlanning,
  fetchMonthlyAssignments,
  getPickupAddresses,
  getSessionPerson,
  toPlanningPerson,
} from '@/lib/supervisor/planning-queries';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { format, addDays, parseISO } from 'date-fns';
import { sendWhatsAppMessage, getSystemSettings } from '@/lib/ultramsg';
import { syncDependentDocumentsExpiration } from '@/lib/documents/sync-expiry';
import { syncBlueExpressSinPeonetaBonus } from '@/lib/bonuses/blue-express-sin-peoneta';
import { syncTurnoAeropuertoBonus } from '@/lib/bonuses/turno-aeropuerto';
import {
  syncSupervisorAbsenceToAttendanceService,
  type SupervisorAbsenceReason,
} from '@/lib/attendance/service';
import { assertSupervisorManagementWindow } from '@/lib/attendance/guards';

function safeRevalidatePath(path: string) {
  if (process.env.ROSTER_ISOLATED_TEST === 'true') return;
  try {
    revalidatePath(path);
  } catch {
    // Ignore outside Next.js request context
  }
}

export async function loginAsSupervisor(_email: string) {
  const cookieStore = await cookies();
  cookieStore.delete('supervisor_id');
  cookieStore.delete('supervisor_email');
  return {
    success: false,
    error: 'Método de acceso heredado deshabilitado. Inicia sesión desde /login.',
  };
}

export async function logoutSupervisor() {
  const supabase = await createClient();
  await supabase.auth.signOut();

  const cookieStore = await cookies();
  cookieStore.delete('supervisor_id');
  cookieStore.delete('supervisor_email');
  redirect('/login');
}

export async function getSupervisorSession() {
  const auth = await requireActionAuth({
    roles: ['ADMIN', 'SUPERVISOR', 'AIRPORT_ASSISTANT'],
  });
  if (!auth.ok) return null;

  // rls-migrated: ficha operacional PROPIA vía proyección get_supervisor_session_person (sin columnas confidenciales)
  const supabase = await createClient();
  const person = await getSessionPerson(supabase, auth.userId);
  if (person) return person;

  return {
    id: null,
    user_id: auth.userId,
    first_name: auth.role,
    last_name: 'HRM',
    last_name_father: 'HRM',
    role: auth.role,
  };
}

export async function getDailyPlanning(date?: string) {
  const session = await getSupervisorSession();
  if (!session) return null;

  const supabase = await createClient();
  const chileTime = new Date(new Date().toLocaleString("en-US", {timeZone: "America/Santiago"}));
  const targetDate = date || format(chileTime, 'yyyy-MM-dd');

  try {
    // rls-migrated: consultas separadas + personal operacional (proyección) en vez de personnel(*) embebido
    const planning = await fetchDailyPlanning(supabase, targetDate, (ids) =>
      operationalPersonnelById(supabase, { ids, onlyActive: false }) as any
    );
    const assignments = planning.assignments;
    const transport = planning.transport;

    // Filter out transport requests for inactive or terminated personnel
    const filteredTransport = (transport || []).filter((t: any) => {
      const p = t.personnel;
      if (!p) return false;
      if (p.termination_date && targetDate > p.termination_date) return false;
      const todayStr = new Date().toLocaleDateString('sv');
      if (!p.is_active && targetDate >= todayStr) return false;
      return true;
    });

    return {
      assignments: assignments || [],
      transport: filteredTransport,
      shifts: planning.shifts || [],
      date: targetDate
    };
  } catch (error: any) {
    console.error('CRITICAL DB ERROR:', error);
    return { 
      assignments: [], 
      transport: [], 
      date: targetDate, 
      error: error.message || 'Error desconocido de base de datos' 
    };
  }
}

export async function updateAssignmentShift(assignmentId: string, newShiftId: string) {
  const auth = await requireActionAuth({ permission: 'manageShifts' });
  if (!auth.ok) return { success: false, error: auth.error };

  const session = await getSupervisorSession();
  if (!session) return { success: false, error: 'No autorizado' };

  // rls-migrated: manageShifts = ADMIN/HR/SUPERVISOR, roles con escritura RLS en shift_assignments => cliente de usuario
  const supabase = await createClient();
  const userName = `${session.first_name} ${session.last_name_father}`;

  const { error } = await supabase
    .from('shift_assignments') // rls-migrated
    .update({
      shift_id: newShiftId,
      is_manual: true, // Mark as manual since a supervisor changed it
      override_by: null,
      override_reason: `Cambio de horario solicitado por bodega (Por: ${userName})`
    })
    .eq('id', assignmentId);

  if (error) return { success: false, error: error.message };

  revalidatePath('/supervisor/attendance');
  revalidatePath('/supervisor/roster');
  return { success: true };
}

export async function updateAttendance(
  assignmentId: string,
  status: 'present' | 'absent',
  comment?: string,
  testHooks?: {
    supabase?: any;
    session?: { id: string; first_name: string; last_name_father: string };
    absenceReason?: SupervisorAbsenceReason;
  },
  options?: {
    absenceReason?: SupervisorAbsenceReason;
  }
) {
  const isIsolatedTest = process.env.ROSTER_ISOLATED_TEST === 'true' && Boolean(testHooks?.supabase);
  let session: { id: string; first_name: string; last_name_father: string } | Record<string, any> | null = isIsolatedTest
    ? testHooks?.session ?? { id: 'test-supervisor', first_name: 'Test', last_name_father: 'Supervisor' }
    : null;

  let authActor: Extract<ActionAuthResult, { ok: true }> | null = null;
  if (!isIsolatedTest) {
    const auth = await requireActionAuth({ permission: 'manageShifts' });
    if (!auth.ok) return { success: false, error: auth.error };
    authActor = auth;

    session = await getSupervisorSession();
    if (!session) return { success: false, error: 'No autorizado' };
  }

  // rls-migrated: asistencia/transporte con cliente de usuario (ADMIN/HR/SUPERVISOR escriben shift_assignments por RLS)
  const supabase = isIsolatedTest ? testHooks!.supabase : await createClient();
  const userName = `${session!.first_name} ${session!.last_name_father}`;

  if (!isIsolatedTest && authActor?.role === 'SUPERVISOR') {
    const { data: asgRow } = await supabase
      .from('shift_assignments')
      .select('date')
      .eq('id', assignmentId)
      .maybeSingle();
    if (asgRow?.date) {
      const win = assertSupervisorManagementWindow({
        actorRole: authActor.role,
        operationalDate: asgRow.date,
      });
      if (!win.ok) return { success: false, error: win.error };
    }
  }

  const { error } = await supabase
    .from('shift_assignments') // rls-migrated
    .update({
      attendance_status: status,
      attendance_comment: status === 'absent' ? (comment || 'sin motivo') : null,
      attendance_updated_by: session!.id,
      attendance_updated_at: new Date().toISOString()
    })
    .eq('id', assignmentId);

  if (error) return { success: false, error: error.message };

  // If absent, also cancel transport if it's "PROPIO"
  if (status === 'absent') {
    const { data: assignment } = await supabase
      .from('shift_assignments') // rls-migrated
      .select('personnel_id, date')
      .eq('id', assignmentId)
      .single();

    if (assignment) {
       await supabase
         .from('transport_requests') // rls-migrated
         .delete()
         .eq('personnel_id', assignment.personnel_id)
         .eq('date', assignment.date)
         .eq('transport_type', 'PROPIO');
    }
  }

  // Los sincronizadores de bonos (src/lib/bonuses/*) leen personnel/positions y escriben bonus_records: requieren
  // privilegio. Solo se ejecutan tras validar manageShifts + sesión; no devuelven datos al cliente.
  const bonusDb = isIsolatedTest
    ? supabase
    : privilegedClient(authActor!, 'sincronizar bonos de asistencia (manageShifts)');

  // Sincronizar bono "Turno sin Peoneta" si es ayudante de Blue Express
  try {
    await syncBlueExpressSinPeonetaBonus(bonusDb, assignmentId, status);
  } catch (bonusErr) {
    console.error('[updateAttendance] Error syncing SIN_PEONETA bonus:', bonusErr);
  }

  // Sincronizar "Bono Turno Aeropuerto" si es Conductor Camión de Blue Express en Aeropuerto/FedEx/DHL
  let bonusWarning: string | undefined;
  try {
    const turnoAeroResult = await syncTurnoAeropuertoBonus(bonusDb, assignmentId);
    if (turnoAeroResult.action === 'paid_difference_review' && turnoAeroResult.warning) {
      bonusWarning = turnoAeroResult.warning;
      console.warn('[updateAttendance] TURNO_AEROPUERTO paid difference:', turnoAeroResult.warning);
    }
  } catch (bonusErr) {
    console.error('[updateAttendance] Error syncing TURNO_AEROPUERTO bonus:', bonusErr);
  }

  // Sincronización idempotente hacia Control de Asistencia (attendance_records) con causal estructurada
  const absenceReason = options?.absenceReason ?? testHooks?.absenceReason;
  let syncWarning: string | undefined;
  try {
    const syncRes = await syncSupervisorAbsenceToAttendanceService(bonusDb, {
      assignmentId,
      status,
      absenceReason,
      comment,
      actorUserId: authActor?.userId || session!.id,
      actorRole: authActor?.role || 'SUPERVISOR',
    });
    if (syncRes.closedPeriodRegularizationRequested) {
      syncWarning = 'Período cerrado: se generó solicitud de regularización sin modificar registros cerrados.';
    } else if (syncRes.conflictDetected) {
      syncWarning = 'Se detectaron marcaciones incompatibles con la ausencia informada; quedó en revisión.';
    }
  } catch (syncErr) {
    console.error('[updateAttendance] Error syncing to attendance_records:', syncErr);
  }

  safeRevalidatePath('/supervisor/attendance');
  safeRevalidatePath('/attendance');
  safeRevalidatePath('/shifts/daily');
  safeRevalidatePath('/bonuses');
  safeRevalidatePath('/reports/bonos');
  return {
    success: true,
    ...(bonusWarning ? { bonusWarning } : {}),
    ...(syncWarning ? { syncWarning } : {}),
  };
}

export async function updateTransportObservation(personnelId: string, date: string, observations: string) {
  const auth = await requireActionAuth({ permission: 'manageTransport' });
  if (!auth.ok) return { success: false, error: auth.error };

  const session = await getSupervisorSession();
  if (!session) return { success: false };

  // rls-migrated: ADMIN/HR/SUPERVISOR/AIRPORT_ASSISTANT escriben transport_requests por RLS => cliente de usuario
  const supabase = await createClient();
  const { error } = await supabase
    .from('transport_requests') // rls-migrated
    .update({ 
      observations,
      updated_by_name: `${session.first_name} ${session.last_name_father}`
    })
    .eq('personnel_id', personnelId)
    .eq('date', date);

  if (error) {
    console.error('Error updating transport obs:', error);
    return { success: false };
  }
  revalidatePath('/supervisor/transport');
  return { success: true };
}

export async function updateTransportMobilization(personnelId: string, date: string, mobilization: string, assignmentId: string) {
  const auth = await requireActionAuth({ permission: 'manageTransport' });
  if (!auth.ok) return { success: false, error: auth.error };

  const session = await getSupervisorSession();
  if (!session) return { success: false };

  // rls-migrated: cliente de usuario; personal por proyección operacional, dirección por get_transport_pickup_addresses
  const supabase = await createClient();
  
  // 1. Get personnel and assignment data (consultas separadas, sin uniones embebidas)
  const { data: asg } = await supabase
    .from('shift_assignments') // rls-migrated
    .select('id, personnel_id, shift_id, area_id, position_id')
    .eq('id', assignmentId)
    .single();

  // Alcance: la asignación debe pertenecer al trabajador indicado
  if (asg && asg.personnel_id !== personnelId) {
    return { success: false, error: 'La asignación no corresponde al trabajador indicado' };
  }

  let shiftData: any = null;
  let posData: any = null;
  let areaData: any = null;

  if (asg) {
    const [sRes, poRes, aRes] = await Promise.all([
      supabase.from('shifts').select('id, name, start_time, end_time').eq('id', asg.shift_id).single(), // rls-migrated
      supabase.from('positions').select('id, name, whatsapp_group_id').eq('id', asg.position_id).single(), // rls-migrated
      supabase.from('areas').select('id, name').eq('id', asg.area_id).single() // rls-migrated
    ]);
    shiftData = sRes.data;
    posData = poRes.data;
    areaData = aRes.data;
  }

  const personnel = await getOperationalPerson(supabase, personnelId);
  if (!personnel) return { success: false, error: 'No se encontró el trabajador' };

  const areaName = (areaData as any)?.name?.toUpperCase() || '';
  // Dirección de recogida: solo texto, vía proyección (sin leer personnel.address directamente)
  const pickupAddresses = await getPickupAddresses(supabase, [personnelId]);
  const homeAddress = pickupAddresses.get(personnelId) || 'DIRECCIÓN NO INFORMADA EN FICHA';

  // Automated Destination Rules (SMART MAPPING)
  let destinationAddress = 'PLANTA / BODEGA';
  const areaNameUpper = areaName.toUpperCase();
  const positionNameUpper = (posData as any)?.name?.toUpperCase() || '';

  if (areaNameUpper.includes('BLUE') || positionNameUpper.includes('BLUE')) {
    destinationAddress = 'Los Maitenes Sur 9800, Pudahuel';
  } else if (areaNameUpper.includes('BODEGA') || positionNameUpper.includes('BODEGA') || positionNameUpper.includes('DHL') || positionNameUpper.includes('FEDEX')) {
    destinationAddress = 'Osvaldo Croquevielle 2207, Pudahuel';
  } else if (areaNameUpper.includes('AEROPUERTO') || positionNameUpper.includes('AEROPUERTO')) {
    destinationAddress = 'Armando Cortinez Oriente 1704';
  }

  // 2. CHECK if a record already exists for this assignment and type
  const { data: existing } = await supabase
    .from('transport_requests') // rls-migrated
    .select('id')
    .eq('assignment_id', assignmentId)
    .eq('type', 'ENTRADA')
    .maybeSingle();

  const payload = {
    personnel_id: personnelId,
    date: date,
    assignment_id: assignmentId,
    type: 'ENTRADA',
    transport_type: mobilization,
    status: 'ABIERTO',
    pickup_address: homeAddress,
    destination_address: destinationAddress,
    updated_by_name: `${session.first_name} ${session.last_name_father}`
  };

  let dbError;
  if (existing) {
    // UPDATE existing record
    const { error } = await supabase
      .from('transport_requests') // rls-migrated
      .update(payload)
      .eq('id', existing.id);
    dbError = error;
  } else {
    // INSERT new record
    const { error } = await supabase
      .from('transport_requests') // rls-migrated
      .insert(payload);
    dbError = error;
  }

  if (dbError) {
    console.error('DATABASE ERROR DETAILED:', dbError);
    return { success: false, error: dbError.message };
  }

  // 4. WhatsApp Notification for PROPIO executed in background via after()
  if (!dbError && mobilization === 'PROPIO' && personnel) {
    const todayStr = format(
      new Date(new Date().toLocaleString("en-US", { timeZone: "America/Santiago" })),
      'yyyy-MM-dd'
    );

    if (date >= todayStr) {
      // El cliente de usuario depende de las cookies de la petición (no disponibles dentro de after()): la marca
      // GESTIONADO (única escritura de fondo) usa un cliente privilegiado creado AHORA, tras validar rol y alcance.
      const bgDb = privilegedClient(auth, 'marcar transporte GESTIONADO tras notificar por WhatsApp (manageTransport)');
      after(async () => {
        try {
          const pData = personnel;
          const sData = shiftData as any;
          const posObj = posData as any;
          const aData = areaData as any;

          const positionName = (Array.isArray(posObj) ? posObj[0]?.name : posObj?.name) || '';
          const positionNameUpper = positionName.toUpperCase();

          if (pData) {
            const isSupervisor = positionNameUpper.includes('SUPERVISOR');
            
            if (!isSupervisor) {
              const shiftTime = sData?.start_time?.substring(0, 5) || '00:00';
              const phone = pData.phone;
              const dbSettings = await getSystemSettings();

              let finalPositionGroupId = posObj?.whatsapp_group_id || '';
              const detectedAreaName = aData?.name || '';

              const message = `SR. ${pData.first_name} ${pData.last_name_father}\nTURNO ${format(parseISO(date), 'dd-MM-yyyy')}: ${shiftTime}\n${mobilization === 'PROPIO' ? 'LLEGA POR SUS PROPIOS MEDIOS' : 'RECORRIDO EMPRESA'}\n\n*ESTE ES UN MENSAJE QUE SE GENERA AUTOMATICO. NO LO RESPONDA*`;

              let groupId = finalPositionGroupId || null;
              if (!groupId) {
                const combinedSearch = `${detectedAreaName} ${positionName}`.toUpperCase().replace(/\s+/g, '');
                if (combinedSearch.includes('DHL')) groupId = dbSettings.ultramsg_group_dhl;
                else if (combinedSearch.includes('FEDEX')) groupId = dbSettings.ultramsg_group_fedex;
                else if (combinedSearch.includes('BLUE')) groupId = dbSettings.ultramsg_group_blue;
                else if (combinedSearch.includes('AEROPUERTO')) groupId = dbSettings.ultramsg_group_others;
              }
              if (!groupId) {
                groupId = dbSettings.ultramsg_group_others;
              }

              let groupSent = false;
              if (groupId) {
                const res = await sendWhatsAppMessage(groupId, message);
                groupSent = res.success;
              }

              let workerSent = false;
              if (phone) {
                const cleanPhone = phone.toString().replace(/\D/g, '');
                if (cleanPhone.length >= 8) {
                  const res = await sendWhatsAppMessage(cleanPhone, message);
                  workerSent = res.success;
                }
              }

              if (groupSent || workerSent) {
                await bgDb
                  .from('transport_requests') // rls-migrated
                  .update({ status: 'GESTIONADO' })
                  .eq('assignment_id', assignmentId)
                  .eq('type', 'ENTRADA');
              }
            }
          }
        } catch (e: any) {
          console.error('BACKGROUND WHATSAPP ERROR:', e);
        }
      });
    }
  }

  return { success: true };
}

export async function updateTransportType(requestId: string, type: 'PROPIO' | 'EMPRESA') {
  const auth = await requireActionAuth({ permission: 'manageTransport' });
  if (!auth.ok) return { success: false, error: auth.error };

  const session = await getSupervisorSession();
  if (!session) return { success: false, error: 'No autorizado' };

  const supabase = await createClient();
  const userName = `${session.first_name} ${session.last_name_father}`;

  const { error } = await supabase
    .from('transport_requests') // rls-migrated
    .update({ 
      transport_type: type,
      updated_by_name: userName,
      created_at: new Date().toISOString() // Using created_at or similar for audit if no update_at
    })
    .eq('id', requestId);

  if (error) return { success: false, error: error.message };
  revalidatePath('/supervisor/transport');
  return { success: true };
}

export async function updateArrivalStatus(personnelId: string, date: string, status: string, comment?: string) {
  const auth = await requireActionAuth({ permission: 'manageTransport' });
  if (!auth.ok) return { success: false, error: auth.error };

  const session = await getSupervisorSession();
  if (!session) return { success: false };

  const supabase = await createClient();
  const { error } = await supabase
    .from('transport_requests') // rls-migrated
    .update({ 
      arrival_status: status,
      arrival_comment: comment || '',
      arrival_updated_at: new Date().toISOString()
    })
    .eq('personnel_id', personnelId)
    .eq('date', date);

  if (error) {
    console.error('Error updating arrival status:', error);
    return { success: false };
  }
  return { success: true };
}

export async function getMonthlyPlanning(month?: string) {
  const auth = await requireActionAuth({
    roles: ['ADMIN', 'SUPERVISOR', 'AIRPORT_ASSISTANT'],
  });
  if (!auth.ok) return null;

  const supabase = await createClient();
  const targetMonth = month || format(new Date(), 'yyyy-MM');
  const startDate = `${targetMonth}-01`;
  
  // Calculate end date properly
  const firstDay = new Date(startDate + 'T12:00:00');
  const lastDay = new Date(firstDay.getFullYear(), firstDay.getMonth() + 1, 0);
  const endDate = format(lastDay, 'yyyy-MM-dd');

  let assignments: any[];
  try {
    // rls-migrated: asignaciones + turno/área/cargo por consultas separadas
    assignments = await fetchMonthlyAssignments(supabase, startDate, endDate);
  } catch (error) {
    console.error('Error fetching monthly planning:', error);
    return null;
  }

  // rls-migrated: directorio operacional (proyección) en lugar de personnel.select('*') (sin datos confidenciales)
  const directory = await listOperationalPersonnel(supabase, { onlyActive: false });
  const personnel = directory
    .filter((p) => !p.termination_date)
    .map((p) => toPlanningPerson(p));

  const { data: shifts } = await supabase.from('shifts').select('*'); // rls-migrated
  const { data: areas } = await supabase.from('areas').select('*'); // rls-migrated
  const { data: positions } = await supabase.from('positions').select('*'); // rls-migrated

  return {
    assignments: assignments || [],
    personnel: personnel || [],
    shifts: shifts || [],
    areas: areas || [],
    positions: positions || [],
    month: targetMonth
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function uploadSupervisorDocument(formData: FormData): Promise<{ success: boolean; error?: string; file_url?: string }> {
  try {
    const auth = await requireActionAuth({
      roles: ['ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER', 'AIRPORT_ASSISTANT'],
    });
    if (!auth.ok) {
      return { success: false, error: 'Acceso denegado. No tiene permisos para subir documentos.' };
    }

    // Lecturas con el cliente de usuario (RLS); escrituras de documents/riohs_records y Storage con cliente privilegiado
    // SOLO después de validar rol, alcance (trabajador existente), tipo de documento y columnas fijas.
    const userDb = await createClient();
    const supabase = privilegedClient(auth, 'subir documento de personal desde App Supervisor (rol y alcance validados)');

    const personnelId = formData.get('personnel_id') as string;
    const definitionId = formData.get('definition_id') as string;
    const docTypeName = formData.get('doc_type_name') as string || 'DOCUMENTO';
    const file = formData.get('file') as File;
    const issueDate = formData.get('issue_date') as string || null;
    const expirationDate = formData.get('expiration_date') as string || null;
    const docNumber = formData.get('document_number') as string || '';

    if (!personnelId || !file) {
      return { success: false, error: 'Se requieren el trabajador y el archivo PDF.' };
    }

    // Alcance: el trabajador debe existir en el directorio operacional visible para el rol
    const worker = await getOperationalPerson(userDb, personnelId);
    if (!worker) {
      return { success: false, error: 'Trabajador no encontrado.' };
    }

    // Confidencialidad: tipos de documento médicos/contractuales/previsionales solo los carga ADMIN/HR
    if (auth.role !== 'ADMIN' && auth.role !== 'HR') {
      const { data: isConfidential, error: confErr } = await userDb.rpc('is_confidential_hr_or_medical_document', {
        p_doc_type: docTypeName,
        p_definition_id: definitionId && UUID_RE.test(definitionId) ? definitionId : null,
      });
      if (confErr && confErr.code !== 'PGRST202' && confErr.code !== '42883') {
        return { success: false, error: 'No se pudo validar el tipo de documento.' };
      }
      if (isConfidential === true) {
        return { success: false, error: 'Este tipo de documento solo puede ser cargado por RR.HH.' };
      }
    }

    // 1. Upload file to Supabase Storage bucket 'documents'
    const buffer = Buffer.from(await file.arrayBuffer());
    const fileExt = file.name.split('.').pop() || 'pdf';
    const fileName = `mobile_admin_${personnelId}_${Date.now()}.${fileExt}`;
    const filePath = `personnel-docs/${personnelId}/${fileName}`;

    const { error: uploadErr } = await supabase.storage
      .from('documents')
      .upload(filePath, buffer, {
        contentType: file.type || 'application/pdf',
        upsert: true
      });

    if (uploadErr) {
      console.error('[uploadSupervisorDocument] Storage upload error:', uploadErr);
      return { success: false, error: `Error subiendo archivo: ${uploadErr.message}` };
    }

    const { data: publicUrlData } = supabase.storage.from('documents').getPublicUrl(filePath);
    const fileUrl = publicUrlData.publicUrl;

    // 2. Insert into documents table with status = 'APPROVED'
    const isRiohsDoc = docTypeName.toUpperCase().includes('RIOHS') || docTypeName.toUpperCase().includes('REGLAMENTO');
    
    // If not a RIOHS step doc, clean up previous versions of this doc
    if (!isRiohsDoc) {
      // Solo se reemplazan versiones que el rol puede ver (RLS excluye documentos confidenciales)
      const { data: allUserDocs } = await userDb
        .from('documents') // rls-migrated
        .select('id, file_url, type, definition_id')
        .eq('personnel_id', personnelId);

      const normType = docTypeName.toLowerCase().trim();
      const existingDocs = (allUserDocs || []).filter((d: any) => {
        if (definitionId && !definitionId.startsWith('RIOHS_') && !definitionId.startsWith('MISSING_') && !definitionId.startsWith('EXPIRED_') && d.definition_id === definitionId) return true;
        const dType = (d.type || '').toLowerCase().trim();
        if (normType && dType === normType) return true;
        return false;
      });

      if (existingDocs.length > 0) {
        const oldIds = existingDocs.map((d: any) => d.id);
        await supabase.from('documents').delete().in('id', oldIds).eq('personnel_id', personnelId); // rls-migrated (privilegiado, ids acotados)
      }
    }

    const docData: any = {
      personnel_id: personnelId,
      type: docTypeName,
      file_url: fileUrl,
      status: 'APPROVED',
      issue_date: issueDate || null,
      expiration_date: expirationDate || null,
      number: docNumber || '',
      uploaded_at: new Date().toISOString()
    };

    if (definitionId && definitionId !== 'undefined' && definitionId !== 'null' && !definitionId.startsWith('RIOHS_STEP_') && !definitionId.startsWith('MISSING_') && !definitionId.startsWith('EXPIRED_')) {
      docData.definition_id = definitionId;
    }

    const { error: dbErr } = await supabase.from('documents').insert(docData); // rls-migrated (privilegiado, columnas fijas)
    if (dbErr) {
      console.error('[uploadSupervisorDocument] DB Insert error:', dbErr);
      return { success: false, error: `Error registrando documento: ${dbErr.message}` };
    }

    await syncDependentDocumentsExpiration(personnelId, supabase);
    if (isRiohsDoc) {
      const isStep4 = definitionId === 'RIOHS_STEP_4' || docTypeName.toUpperCase().includes('RECEPCION') || docTypeName.toUpperCase().includes('COMPROBANTE') || docTypeName.toUpperCase().includes('PASO 4');
      
      const { data: existingRiohs } = await userDb
        .from('riohs_records') // rls-migrated
        .select('id')
        .eq('personnel_id', personnelId)
        .maybeSingle();

      const nowIso = new Date().toISOString();

      if (isStep4) {
        // Step 4: Comprobante de Recepción Firmado -> COMPLETED
        const updateData = {
          status: 'COMPLETED',
          reception_signed_file_url: fileUrl,
          reception_uploaded_at: nowIso,
          updated_at: nowIso
        };

        if (existingRiohs) {
          await supabase.from('riohs_records').update(updateData).eq('id', existingRiohs.id); // rls-migrated
        } else {
          await supabase.from('riohs_records').insert({ // rls-migrated
            personnel_id: personnelId,
            company_id: worker.company_id || '',
            ...updateData
          });
        }
      } else {
        // Step 2: Autorización Firmada -> AUTH_UPLOADED
        const updateData = {
          status: 'AUTH_UPLOADED',
          auth_signed_file_url: fileUrl,
          auth_uploaded_at: nowIso,
          updated_at: nowIso
        };

        if (existingRiohs) {
          await supabase.from('riohs_records').update(updateData).eq('id', existingRiohs.id); // rls-migrated
        } else {
          await supabase.from('riohs_records').insert({ // rls-migrated
            personnel_id: personnelId,
            company_id: worker.company_id || '',
            ...updateData
          });
        }
      }
    }

    revalidatePath('/supervisor/personnel');
    revalidatePath('/personnel');
    revalidatePath('/prevencion-riesgos');

    return { success: true, file_url: fileUrl };
  } catch (err: any) {
    console.error('[uploadSupervisorDocument] Exception:', err);
    return { success: false, error: err.message || 'Error interno procesando documento' };
  }
}
