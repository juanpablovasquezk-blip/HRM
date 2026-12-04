import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  extractEventDatesList,
  regularizeOnMedicalLeaveApprovedService,
  syncLaborAlertsFromAttendanceService,
} from './labor-alerts';
import {
  assertSupervisorManagementWindow,
  assertSupervisorNotSelf,
  resolveActorPersonnelId,
} from './guards';

export type AbsenceReasonType =
  | 'illness'
  | 'family_emergency'
  | 'personal_affair'
  | 'bereavement'
  | 'administrative_error'
  | 'other';

export type JustificationDocumentType =
  | 'medical_attention_certificate'
  | 'emergency_attention_receipt'
  | 'medical_leave'
  | 'death_certificate'
  | 'official_receipt'
  | 'exceptional_other';

export type ReceptionChannel =
  | 'worker_portal'
  | 'supervisor_whatsapp'
  | 'supervisor_email'
  | 'supervisor_in_person'
  | 'hr_direct'
  | 'admin_direct';

export type JustificationStatus =
  | 'no_backup'
  | 'pending_reception'
  | 'received_pending_validation'
  | 'requires_additional_info'
  | 'validated'
  | 'rejected';

export const MAX_JUSTIFICATION_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const ALLOWED_JUSTIFICATION_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
export const ILLNESS_ALLOWED_DOCUMENT_TYPES = new Set<JustificationDocumentType>([
  'medical_attention_certificate',
  'emergency_attention_receipt',
  'medical_leave',
]);

export const ABSENCE_REASON_LABELS: Record<AbsenceReasonType, string> = {
  illness: 'Enfermedad / Atención médica',
  family_emergency: 'Emergencia familiar grave',
  personal_affair: 'Trámite o gestión personal justificada',
  bereavement: 'Fallecimiento de familiar',
  administrative_error: 'Error administrativo o de registro',
  other: 'Otro motivo justificado',
};

export const DOCUMENT_TYPE_LABELS: Record<JustificationDocumentType, string> = {
  medical_attention_certificate: 'Certificado de atención médica',
  emergency_attention_receipt: 'Comprobante de atención de urgencia',
  medical_leave: 'Licencia médica',
  death_certificate: 'Certificado de defunción',
  official_receipt: 'Comprobante oficial / institucional',
  exceptional_other: 'Otro antecedente válido (evaluación excepcional RRHH)',
};

export const JUSTIFICATION_STATUS_LABELS: Record<JustificationStatus, string> = {
  no_backup: 'Sin respaldo',
  pending_reception: 'Pendiente de recepción',
  received_pending_validation: 'Recibido, pendiente de validación',
  requires_additional_info: 'Requiere antecedentes adicionales',
  validated: 'Validado',
  rejected: 'Rechazado',
};

export const RECEPTION_CHANNEL_LABELS: Record<ReceptionChannel, string> = {
  worker_portal: 'Mi Turno (Trabajador)',
  supervisor_whatsapp: 'Supervisor (WhatsApp recibido)',
  supervisor_email: 'Supervisor (Correo recibido)',
  supervisor_in_person: 'Supervisor (Presencial)',
  hr_direct: 'Registro directo RRHH',
  admin_direct: 'Registro directo ADMIN',
};

export function isMedicalDocumentType(docType: JustificationDocumentType, reasonType: AbsenceReasonType): boolean {
  return (
    reasonType === 'illness' ||
    docType === 'medical_attention_certificate' ||
    docType === 'emergency_attention_receipt' ||
    docType === 'medical_leave'
  );
}

/**
 * Validates file content (magic bytes), MIME type, and size (<= 10 MB).
 */
export function validateUploadedFileBuffer(params: {
  fileName: string;
  mimeType: string;
  buffer: Uint8Array;
}): { ok: true; ext: 'pdf' | 'jpg' | 'png'; sha256: string; mimeType: string } | { ok: false; error: string } {
  const { mimeType, buffer } = params;
  if (!ALLOWED_JUSTIFICATION_MIMES.has(mimeType)) {
    return { ok: false, error: 'Formato no permitido. Solo se admiten archivos PDF, JPG o PNG.' };
  }
  if (!buffer || buffer.byteLength === 0) {
    return { ok: false, error: 'El archivo adjunto está vacío.' };
  }
  if (buffer.byteLength > MAX_JUSTIFICATION_FILE_BYTES) {
    return { ok: false, error: 'El archivo supera el tamaño máximo permitido (10 MB).' };
  }

  // Magic-byte signature checks to reject spoofed extensions/content
  const isPdf =
    buffer.byteLength >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d;
  const isJpg =
    buffer.byteLength >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;
  const isPng =
    buffer.byteLength >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;

  if (mimeType === 'application/pdf' && !isPdf) {
    return { ok: false, error: 'El contenido del archivo no corresponde a un PDF válido.' };
  }
  if (mimeType === 'image/jpeg' && !isJpg) {
    return { ok: false, error: 'El contenido del archivo no corresponde a una imagen JPG válida.' };
  }
  if (mimeType === 'image/png' && !isPng) {
    return { ok: false, error: 'El contenido del archivo no corresponde a una imagen PNG válida.' };
  }

  const ext = mimeType === 'application/pdf' ? 'pdf' : mimeType === 'image/png' ? 'png' : 'jpg';
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return { ok: true, ext, sha256, mimeType };
}

/**
 * Pure server-side rule validation: blocks document-less justification requests
 * and enforces medical proof rules for illness absences.
 */
export function validateJustificationSubmissionInput(params: {
  coveredDates: string[];
  absenceReasonType: AbsenceReasonType;
  documentType: JustificationDocumentType;
  filesCount: number;
  actorRole: string;
  observations?: string;
}): { ok: true } | { ok: false; error: string } {
  const validDates = params.coveredDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (validDates.length === 0) {
    return { ok: false, error: 'Debe seleccionar al menos una fecha válida de inasistencia.' };
  }
  if (!params.absenceReasonType || !(params.absenceReasonType in ABSENCE_REASON_LABELS)) {
    return { ok: false, error: 'Debe indicar un motivo obligatorio de inasistencia.' };
  }
  if (!params.documentType || !(params.documentType in DOCUMENT_TYPE_LABELS)) {
    return { ok: false, error: 'Debe seleccionar el tipo de documento obligatorio.' };
  }
  if (params.filesCount <= 0) {
    return {
      ok: false,
      error: 'Para solicitar justificación documental es obligatorio adjuntar al menos un archivo válido (PDF, JPG o PNG).',
    };
  }

  if (params.absenceReasonType === 'illness' && !ILLNESS_ALLOWED_DOCUMENT_TYPES.has(params.documentType)) {
    const isAdminOrHr = params.actorRole === 'ADMIN' || params.actorRole === 'HR';
    if (!isAdminOrHr || params.documentType !== 'exceptional_other' || !params.observations?.trim()) {
      return {
        ok: false,
        error: 'Para ausencias por enfermedad debe adjuntar certificado de atención médica, comprobante de urgencia o licencia médica (solo RRHH/ADMIN pueden registrar otro antecedente excepcional con motivo obligatorio).',
      };
    }
  }

  return { ok: true };
}

export async function createAbsenceJustificationRequestService(
  supabase: SupabaseClient,
  storageClient: SupabaseClient,
  params: {
    personnelId: string;
    areaId?: string | null;
    coveredDates: string[];
    absenceReasonType: AbsenceReasonType;
    documentType: JustificationDocumentType;
    receptionChannel: ReceptionChannel;
    effectiveReceivedAt?: string;
    observations?: string;
    actorUserId: string;
    actorRole: string;
    files: Array<{ fileName: string; mimeType: string; buffer: Uint8Array }>;
  }
): Promise<{ success: true; requestId: string; isMedicalDocument: boolean } | { success: false; error: string }> {
  const ruleCheck = validateJustificationSubmissionInput({
    coveredDates: params.coveredDates,
    absenceReasonType: params.absenceReasonType,
    documentType: params.documentType,
    filesCount: params.files.length,
    actorRole: params.actorRole,
    observations: params.observations,
  });
  if (!ruleCheck.ok) return { success: false, error: ruleCheck.error };

  const validatedFiles: Array<{
    fileName: string;
    mimeType: string;
    ext: 'pdf' | 'jpg' | 'png';
    sha256: string;
    buffer: Uint8Array;
  }> = [];

  for (const f of params.files) {
    const chk = validateUploadedFileBuffer(f);
    if (!chk.ok) return { success: false, error: chk.error };
    validatedFiles.push({
      fileName: f.fileName,
      mimeType: chk.mimeType,
      ext: chk.ext,
      sha256: chk.sha256,
      buffer: f.buffer,
    });
  }

  // Prevent duplicate uploads across worker and supervisor channels using SHA-256
  const { data: existingDup } = await supabase
    .from('absence_justification_files')
    .select('id, request_id, file_name')
    .eq('personnel_id', params.personnelId)
    .in(
      'file_sha256',
      validatedFiles.map((f) => f.sha256)
    )
    .limit(1);

  if (existingDup && existingDup.length > 0) {
    return {
      success: false,
      error: `Este documento (${existingDup[0].file_name}) ya se encuentra cargado en el registro centralizado para evitar duplicidades.`,
    };
  }

  const nowIso = new Date().toISOString();
  const isMedical = isMedicalDocumentType(params.documentType, params.absenceReasonType);
  const sortedDates = Array.from(new Set(params.coveredDates)).sort();

  const { data: reqRow, error: reqErr } = await supabase
    .from('absence_justification_requests')
    .insert({
      personnel_id: params.personnelId,
      area_id: params.areaId || null,
      covered_dates: sortedDates,
      absence_reason_type: params.absenceReasonType,
      document_type: params.documentType,
      is_medical_document: isMedical,
      reception_channel: params.receptionChannel,
      effective_received_at: params.effectiveReceivedAt || nowIso,
      uploaded_at: nowIso,
      uploaded_by: params.actorUserId,
      observations: params.observations?.trim() || null,
      status: 'received_pending_validation',
      decision_history: [
        {
          at: nowIso,
          actor_user_id: params.actorUserId,
          actor_role: params.actorRole,
          action: 'created',
          status: 'received_pending_validation',
          channel: params.receptionChannel,
          notes: params.observations?.trim() || null,
        },
      ],
    })
    .select('id')
    .single();

  if (reqErr || !reqRow) {
    return { success: false, error: reqErr?.message || 'No se pudo crear la solicitud documental.' };
  }

  for (const vf of validatedFiles) {
    const storagePath = `justifications/${params.personnelId}/${Date.now()}_${vf.sha256.slice(0, 10)}.${vf.ext}`;
    const { error: uploadErr } = await storageClient.storage
      .from('documents')
      .upload(storagePath, vf.buffer, { contentType: vf.mimeType, upsert: false });

    if (uploadErr) {
      return { success: false, error: `Error subiendo respaldo al almacenamiento privado: ${uploadErr.message}` };
    }

    const { error: fileErr } = await supabase.from('absence_justification_files').insert({
      request_id: reqRow.id,
      personnel_id: params.personnelId,
      storage_path: storagePath,
      file_name: vf.fileName,
      mime_type: vf.mimeType,
      file_size_bytes: vf.buffer.byteLength,
      file_sha256: vf.sha256,
      is_medical_document: isMedical,
      is_complementary: false,
      uploaded_by: params.actorUserId,
      uploaded_at: nowIso,
    });

    if (fileErr) {
      return { success: false, error: fileErr.message };
    }
  }

  return { success: true, requestId: reqRow.id, isMedicalDocument: isMedical };
}

export async function appendComplementaryJustificationFileService(
  supabase: SupabaseClient,
  storageClient: SupabaseClient,
  params: {
    requestId: string;
    personnelId: string;
    actorUserId: string;
    actorRole: string;
    notes?: string;
    file: { fileName: string; mimeType: string; buffer: Uint8Array };
  }
): Promise<{ success: true } | { success: false; error: string }> {
  const chk = validateUploadedFileBuffer(params.file);
  if (!chk.ok) return { success: false, error: chk.error };

  const { data: reqRow } = await supabase
    .from('absence_justification_requests')
    .select('id, personnel_id, status, is_medical_document, decision_history')
    .eq('id', params.requestId)
    .maybeSingle();

  if (!reqRow) return { success: false, error: 'Solicitud de justificación no encontrada.' };
  if (params.actorRole === 'WORKER' && reqRow.personnel_id !== params.personnelId) {
    return { success: false, error: 'No autorizado para modificar solicitudes de otro trabajador.' };
  }

  const { data: dup } = await supabase
    .from('absence_justification_files')
    .select('id')
    .eq('personnel_id', reqRow.personnel_id)
    .eq('file_sha256', chk.sha256)
    .limit(1);

  if (dup && dup.length > 0) {
    return { success: false, error: 'Este antecedente complementario ya fue cargado previamente.' };
  }

  const nowIso = new Date().toISOString();
  const storagePath = `justifications/${reqRow.personnel_id}/${Date.now()}_comp_${chk.sha256.slice(0, 10)}.${chk.ext}`;
  const { error: uploadErr } = await storageClient.storage
    .from('documents')
    .upload(storagePath, params.file.buffer, { contentType: chk.mimeType, upsert: false });

  if (uploadErr) return { success: false, error: uploadErr.message };

  const { error: fileErr } = await supabase.from('absence_justification_files').insert({
    request_id: reqRow.id,
    personnel_id: reqRow.personnel_id,
    storage_path: storagePath,
    file_name: params.file.fileName,
    mime_type: chk.mimeType,
    file_size_bytes: params.file.buffer.byteLength,
    file_sha256: chk.sha256,
    is_medical_document: Boolean(reqRow.is_medical_document),
    is_complementary: true,
    uploaded_by: params.actorUserId,
    uploaded_at: nowIso,
  });

  if (fileErr) return { success: false, error: fileErr.message };

  const history = Array.isArray(reqRow.decision_history) ? reqRow.decision_history : [];
  const nextStatus =
    reqRow.status === 'requires_additional_info' || reqRow.status === 'pending_reception'
      ? 'received_pending_validation'
      : reqRow.status;

  await supabase
    .from('absence_justification_requests')
    .update({
      status: nextStatus,
      decision_history: [
        ...history,
        {
          at: nowIso,
          actor_user_id: params.actorUserId,
          actor_role: params.actorRole,
          action: 'complementary_file_added',
          status: nextStatus,
          file_name: params.file.fileName,
          notes: params.notes?.trim() || null,
        },
      ],
      updated_at: nowIso,
    })
    .eq('id', reqRow.id);

  return { success: true };
}

/**
 * Final administrative validation reserved exclusively for ADMIN and HR.
 * Supports partial-date validation, preserves closed Attendance Closures,
 * reuses b60bd9d regularization (letters, DT, termination legal review, labor alerts),
 * and signals derivation to /leaves when document_type === 'medical_leave'.
 */
export async function validateAbsenceJustificationService(
  supabase: SupabaseClient,
  params: {
    requestId: string;
    decision: 'validated' | 'requires_additional_info' | 'rejected';
    validatedDates?: string[];
    validationNotes: string;
    actorUserId: string;
    actorRole: string;
  }
): Promise<{
  success: boolean;
  error?: string;
  requiresLeaveModuleDerivation?: boolean;
  closedPeriodIncidentsCreated?: number;
}> {
  if (!['ADMIN', 'HR', 'SUPERVISOR'].includes(params.actorRole)) {
    return {
      success: false,
      error: 'Rol no autorizado para validar respaldos documentales.',
    };
  }

  const cleanNotes = params.validationNotes.trim();
  if ((params.decision === 'rejected' || params.decision === 'requires_additional_info') && cleanNotes.length < 5) {
    return {
      success: false,
      error: 'Debe ingresar un motivo obligatorio (mínimo 5 caracteres) para rechazar o solicitar antecedentes.',
    };
  }

  const { data: reqRow } = await supabase
    .from('absence_justification_requests')
    .select('*')
    .eq('id', params.requestId)
    .maybeSingle();

  if (!reqRow) return { success: false, error: 'Solicitud documental no encontrada.' };

  if (params.actorRole === 'SUPERVISOR') {
    const actorPersonnelId = await resolveActorPersonnelId(supabase, params.actorUserId);
    const notSelf = assertSupervisorNotSelf({
      actorRole: params.actorRole,
      actorPersonnelId,
      targetPersonnelId: reqRow.personnel_id,
    });
    if (!notSelf.ok) return { success: false, error: notSelf.error };

    if (reqRow.document_type === 'medical_leave') {
      return {
        success: false,
        error: 'El supervisor no puede aprobar licencias médicas formales; corresponde exclusivamente a RRHH o ADMIN.',
      };
    }
    if (reqRow.document_type !== 'medical_attention_certificate' && reqRow.document_type !== 'emergency_attention_receipt') {
      return {
        success: false,
        error: 'El supervisor solo puede aceptar certificados o comprobantes de atención médica dentro de su ámbito.',
      };
    }
    if (reqRow.status === 'validated' || reqRow.status === 'rejected') {
      return {
        success: false,
        error: 'El respaldo ya cuenta con resolución definitiva.',
      };
    }
  }

  const coveredDates: string[] = Array.isArray(reqRow.covered_dates) ? reqRow.covered_dates : [];
  const chosenDates =
    params.decision === 'validated'
      ? (params.validatedDates && params.validatedDates.length > 0
          ? params.validatedDates.filter((d) => coveredDates.includes(d))
          : coveredDates)
      : [];

  if (params.decision === 'validated' && chosenDates.length === 0) {
    return { success: false, error: 'Debe seleccionar al menos una jornada cubierta para validar.' };
  }

  if (params.actorRole === 'SUPERVISOR') {
    const checkDates = chosenDates.length > 0 ? chosenDates : coveredDates;
    for (const d of checkDates) {
      const win = assertSupervisorManagementWindow({
        actorRole: params.actorRole,
        operationalDate: d,
      });
      if (!win.ok) return { success: false, error: win.error };
    }
  }

  const rejectedDates =
    params.decision === 'validated'
      ? coveredDates.filter((d) => !chosenDates.includes(d))
      : params.decision === 'rejected'
        ? coveredDates
        : [];

  const nowIso = new Date().toISOString();
  const history = Array.isArray(reqRow.decision_history) ? reqRow.decision_history : [];

  await supabase
    .from('absence_justification_requests')
    .update({
      status: params.decision,
      validated_dates: chosenDates,
      rejected_dates: rejectedDates,
      validated_by: params.actorUserId,
      validated_at: nowIso,
      validation_notes: cleanNotes || null,
      decision_history: [
        ...history,
        {
          at: nowIso,
          actor_user_id: params.actorUserId,
          actor_role: params.actorRole,
          action: params.decision,
          validated_dates: chosenDates,
          rejected_dates: rejectedDates,
          notes: cleanNotes || null,
        },
      ],
      updated_at: nowIso,
    })
    .eq('id', reqRow.id);

  let closedPeriodIncidentsCreated = 0;

  if (params.decision === 'validated' && chosenDates.length > 0) {
    const minDate = chosenDates[0];
    const maxDate = chosenDates[chosenDates.length - 1];

    if (reqRow.document_type === 'medical_leave') {
      const reg = await regularizeOnMedicalLeaveApprovedService(supabase, {
        leaveId: reqRow.linked_leave_id || reqRow.id,
        personnelId: reqRow.personnel_id,
        startDate: minDate,
        endDate: maxDate,
        actorUserId: params.actorUserId,
      });
      closedPeriodIncidentsCreated = reg.closedPeriodIncidentsCreated;
    } else {
      const { data: closedOverlaps } = await supabase
        .from('attendance_monthly_closures')
        .select('id, operational_period, period_start, period_end')
        .eq('status', 'closed')
        .lte('period_start', maxDate)
        .gte('period_end', minDate);

      const closedPeriods = (closedOverlaps || []) as Array<{
        operational_period: string;
        period_start: string;
        period_end: string;
      }>;

      const { data: attRecs } = await supabase
        .from('attendance_records')
        .select('id, operational_date, status, incident_type')
        .eq('personnel_id', reqRow.personnel_id)
        .in('operational_date', chosenDates);

      const nextIncidentType =
        reqRow.absence_reason_type === 'illness' ? 'medical_attention_receipt' : 'justified_absence';
      const nextProofType =
        reqRow.absence_reason_type === 'illness' ? 'medical_attention_receipt' : 'none';

      for (const rec of (attRecs || []) as Array<{ id: string; operational_date: string; status: string; incident_type: string | null }>) {
        const inClosed = closedPeriods.find(
          (c) => rec.operational_date >= c.period_start && rec.operational_date <= c.period_end
        );
        if (inClosed) {
          await supabase.from('disciplinary_labor_alerts').upsert(
            {
              alert_key: `closed_just:${reqRow.id}:${rec.operational_date}`,
              personnel_id: reqRow.personnel_id,
              alert_category: 'closed_period_regularization',
              severity: 'priority',
              status: 'open',
              event_dates: [rec.operational_date],
              summary: `Respaldo documental validado cubre el ${rec.operational_date} en período cerrado (${inClosed.operational_period}). Requiere regularización controlada sin alterar el cierre.`,
              assigned_role: 'ADMIN',
              updated_at: nowIso,
            },
            { onConflict: 'alert_key' }
          );
          closedPeriodIncidentsCreated++;
          continue;
        }

        await supabase
          .from('attendance_records')
          .update({
            status: 'absent',
            incident_type: nextIncidentType,
            incident_status: 'admin_resolved',
            sick_proof_type: nextProofType,
            reclassified_from: rec.incident_type || rec.status,
            reclassified_reason: cleanNotes || `Validación documental (${reqRow.document_type})`,
            reclassified_at: nowIso,
            reclassified_by: params.actorUserId,
            updated_at: nowIso,
          })
          .eq('id', rec.id);
      }

      // Exempt omissions & review linked warning letters for validated dates
      await supabase
        .from('disciplinary_omissions_ledger')
        .update({ status: 'annulled_exempt', updated_at: nowIso })
        .eq('personnel_id', reqRow.personnel_id)
        .in('operational_date', chosenDates)
        .in('status', ['pending_confirmation', 'confirmed', 'consumed_in_letter']);

      const { data: letters } = await supabase
        .from('disciplinary_warning_letters')
        .select('id, status, event_dates')
        .eq('personnel_id', reqRow.personnel_id)
        .neq('status', 'annulled');

      for (const l of (letters || []) as Array<{ id: string; status: string; event_dates: unknown }>) {
        const lDates = extractEventDatesList(l.event_dates);
        const covered = lDates.filter((d) => chosenDates.includes(d));
        if (covered.length === 0) continue;

        const allInvalidated = covered.length === lDates.length;
        await supabase
          .from('disciplinary_warning_letters')
          .update({
            status: allInvalidated ? 'annulled' : 'suspended_partial',
            ...(allInvalidated
              ? { annulled_by: params.actorUserId, annulled_at: nowIso, annulled_reason: cleanNotes || 'Respaldo documental validado' }
              : {}),
            regularization_reason: cleanNotes || 'Respaldo documental validado',
            regularization_origin: `justification_request:${reqRow.id}`,
            regularized_at: nowIso,
            updated_at: nowIso,
          })
          .eq('id', l.id);

        if (['delivered', 'signed_uploaded', 'worker_refused_signature'].includes(l.status)) {
          await supabase.from('disciplinary_labor_alerts').upsert(
            {
              alert_key: `worker_comm_just:${l.id}:${reqRow.id}`,
              personnel_id: reqRow.personnel_id,
              alert_category: 'worker_communication_task',
              severity: 'warning',
              status: 'open',
              event_dates: covered,
              summary: 'Carta entregada fue anulada/suspendida tras validación documental. Comunicar al trabajador.',
              linked_warning_letter_id: l.id,
              assigned_role: 'HR',
              updated_at: nowIso,
            },
            { onConflict: 'alert_key' }
          );
        }
        if (l.status === 'dt_submitted') {
          await supabase.from('disciplinary_labor_alerts').upsert(
            {
              alert_key: `dt_reg_just:${l.id}:${reqRow.id}`,
              personnel_id: reqRow.personnel_id,
              alert_category: 'dt_regularization_task',
              severity: 'priority',
              status: 'open',
              event_dates: covered,
              summary: 'Carta informada a DT fue anulada/suspendida tras validación documental. Regularizar en DT.',
              linked_warning_letter_id: l.id,
              assigned_role: 'HR',
              updated_at: nowIso,
            },
            { onConflict: 'alert_key' }
          );
        }
      }

      // Recalculate open labor alerts
      await syncLaborAlertsFromAttendanceService(supabase, {
        startDate: minDate,
        endDate: maxDate,
      }).catch(() => ({ synced: 0 }));
    }
  }

  return {
    success: true,
    requiresLeaveModuleDerivation:
      params.decision === 'validated' &&
      reqRow.document_type === 'medical_leave' &&
      !reqRow.linked_leave_id,
    closedPeriodIncidentsCreated,
  };
}
