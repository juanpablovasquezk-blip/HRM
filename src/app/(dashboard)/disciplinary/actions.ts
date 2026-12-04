'use server';

import { revalidatePath } from 'next/cache';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { createAdminClient } from '@/lib/supabase/admin';
import { privilegedClient } from '@/lib/auth/privileged';
import { resolveOperationalPeriod } from '@/lib/attendance/operational-period';
import { syncDisciplinaryFromAttendance } from '@/lib/attendance/disciplinary';
import {
  annulWarningLetterService,
  getUnifiedDisciplinaryDashboard,
  recordManagementSignatureService,
  type DisciplinarySignatureMode,
} from '@/lib/attendance/disciplinary-module';
import {
  extractEventDatesList,
  syncLaborAlertsFromAttendanceService,
} from '@/lib/attendance/labor-alerts';

const ALLOWED_ROLES = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'] as const;

async function getActorCanSign(admin: ReturnType<typeof createAdminClient>, userId: string, role: string): Promise<boolean> {
  if (role !== 'ADMIN') return false;
  const { data } = await admin
    .from('users')
    .select('can_sign_disciplinary_letters')
    .eq('id', userId)
    .maybeSingle();
  return Boolean(data?.can_sign_disciplinary_letters);
}

export async function getDisciplinaryModuleDashboardAction(operationalPeriod?: string) {
  const auth = await requireActionAuth({ roles: [...ALLOWED_ROLES] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const data = await getUnifiedDisciplinaryDashboard(admin, operationalPeriod || undefined, auth.role);
  return { success: true, data };
}

export async function syncDisciplinaryEvaluationsAction(operationalPeriod: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const period = resolveOperationalPeriod(operationalPeriod);
  const admin = createAdminClient();
  const res = await syncDisciplinaryFromAttendance(admin, {
    operationalPeriod: period.operationalPeriod,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    actorUserId: auth.userId,
  });

  revalidatePath('/disciplinary');
  revalidatePath('/reports/warnings');
  return { success: true, ...res };
}

export async function createManualDisciplinaryRequestAction(formData: FormData) {
  const auth = await requireActionAuth({ roles: [...ALLOWED_ROLES] });
  if (!auth.ok) return { success: false, error: auth.error };

  const personnelId = String(formData.get('personnel_id') || '').trim();
  const letterKind = String(formData.get('letter_kind') || 'AMONESTACION').trim();
  const triggerType = String(formData.get('trigger_type') || 'manual_operational').trim();
  const eventDate = String(formData.get('event_date') || new Date().toISOString().slice(0, 10)).trim();
  const summaryReason = String(formData.get('summary_reason') || '').trim();

  if (!personnelId || !summaryReason || summaryReason.length < 10) {
    return { success: false, error: 'Debe seleccionar un trabajador y describir los hechos (mínimo 10 caracteres).' };
  }

  const admin = createAdminClient();
  const storageClient = privilegedClient(auth, 'adjuntar respaldo de solicitud disciplinaria en storage privado');
  const uploadedUrls: string[] = [];

  const rawFiles = formData.getAll('attachments');
  for (const entry of rawFiles) {
    if (entry instanceof File && entry.size > 0) {
      const safeExt = entry.name.split('.').pop() || 'pdf';
      const filePath = `letters/${personnelId}/req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${safeExt}`;
      const { error: uploadErr } = await storageClient.storage.from('documents').upload(filePath, entry);
      if (uploadErr) {
        return { success: false, error: `Error subiendo adjunto: ${uploadErr.message}` };
      }
      const { data: urlData } = storageClient.storage.from('documents').getPublicUrl(filePath);
      uploadedUrls.push(urlData.publicUrl);
    }
  }

  if (letterKind === 'FELICITACION') {
    const { error: plErr } = await admin.from('personnel_letters').insert({
      personnel_id: personnelId,
      type: 'FELICITACION',
      date: eventDate,
      reason: summaryReason,
      file_url: uploadedUrls[0] || null,
    });
    if (plErr) return { success: false, error: plErr.message };

    revalidatePath('/disciplinary');
    revalidatePath(`/personnel/${personnelId}`);
    return { success: true, kind: 'FELICITACION' };
  }

  const allowedTriggers = new Set([
    'manual_operational',
    'manual_safety',
    'manual_conduct',
    'manual_documentation',
    'manual_other',
  ]);
  const resolvedTrigger = allowedTriggers.has(triggerType) ? triggerType : 'manual_other';
  const now = new Date().toISOString();

  const { data: created, error: insertErr } = await admin
    .from('disciplinary_warning_letters')
    .insert({
      personnel_id: personnelId,
      operational_period: eventDate.slice(0, 7),
      trigger_type: resolvedTrigger,
      status: 'requested',
      summary_reason: summaryReason,
      event_dates: eventDate ? [eventDate] : [],
      source_origin: 'manual_request',
      requested_by: auth.userId,
      requested_at: now,
      attachment_urls: uploadedUrls,
      signature_mode: 'physical',
      created_by: auth.userId,
    })
    .select('id')
    .single();

  if (insertErr) return { success: false, error: insertErr.message };

  const { data: reviewers } = await admin.from('users').select('id').in('role', ['ADMIN', 'HR']);
  if (reviewers && reviewers.length > 0) {
    await admin.from('notifications').insert(
      (reviewers as Array<{ id: string }>).map((u) => ({
        user_id: u.id,
        type: 'general',
        title: 'Nueva solicitud de carta de amonestación',
        message: 'Se registró una solicitud disciplinaria pendiente de revisión de Gerencia.',
        data: { warning_letter_id: created?.id, personnel_id: personnelId },
      }))
    );
  }

  revalidatePath('/disciplinary');
  return { success: true, kind: 'AMONESTACION', id: created?.id };
}

export async function reviewDisciplinaryProposalAction(params: {
  letterId: string;
  decision: 'start_review' | 'approve_for_signature';
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const canSign = await getActorCanSign(admin, auth.userId, auth.role);
  if (!canSign) {
    return {
      success: false,
      error: 'Solo usuarios ADMIN con facultad explícita de firma empresarial pueden aprobar propuestas disciplinarias.',
    };
  }

  const now = new Date().toISOString();
  const nextStatus = params.decision === 'approve_for_signature' ? 'draft_pdf' : 'pending_management_review';

  const { error } = await admin
    .from('disciplinary_warning_letters')
    .update({
      status: nextStatus,
      management_reviewed_by: auth.userId,
      management_reviewed_at: now,
      ...(params.decision === 'approve_for_signature'
        ? { authorized_by: auth.userId, authorized_at: now }
        : {}),
      updated_at: now,
    })
    .eq('id', params.letterId)
    .neq('status', 'annulled');

  if (error) return { success: false, error: error.message };

  revalidatePath('/disciplinary');
  return { success: true };
}

export async function signDisciplinaryLetterByManagementAction(formData: FormData) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const letterId = String(formData.get('letter_id') || '').trim();
  const signatureMode = String(formData.get('signature_mode') || 'physical') as DisciplinarySignatureMode;
  const electronicSignatureRef = String(formData.get('electronic_signature_ref') || '').trim() || null;
  const file = formData.get('file') as File | null;

  if (!letterId) return { success: false, error: 'Identificador de carta requerido.' };

  const admin = createAdminClient();
  const canSign = await getActorCanSign(admin, auth.userId, auth.role);
  if (!canSign) {
    return {
      success: false,
      error: 'No cuenta con facultad explícita de firma empresarial (can_sign_disciplinary_letters).',
    };
  }

  let signedFilePath: string | null = null;
  if (file && file.size > 0) {
    const { data: letter } = await admin
      .from('disciplinary_warning_letters')
      .select('personnel_id')
      .eq('id', letterId)
      .maybeSingle();

    if (!letter) return { success: false, error: 'Carta no encontrada.' };

    const storageClient = privilegedClient(auth, 'cargar carta firmada por Gerencia en storage privado');
    const ext = file.name.split('.').pop() || 'pdf';
    const path = `letters/${letter.personnel_id}/mgmt_signed_${letterId}_${Date.now()}.${ext}`;
    const { error: uploadErr } = await storageClient.storage.from('documents').upload(path, file);
    if (uploadErr) return { success: false, error: `Error subiendo archivo: ${uploadErr.message}` };
    const { data: urlData } = storageClient.storage.from('documents').getPublicUrl(path);
    signedFilePath = urlData.publicUrl;
  }

  const res = await recordManagementSignatureService(admin, {
    letterId,
    actorUserId: auth.userId,
    actorCanSign: canSign,
    signatureMode,
    electronicSignatureRef,
    signedFilePath,
  });

  if (!res.success) return res;

  revalidatePath('/disciplinary');
  revalidatePath('/reports/warnings');
  return { success: true };
}

export async function annulDisciplinaryLetterAction(params: { letterId: string; reason: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const res = await annulWarningLetterService(admin, {
    letterId: params.letterId,
    actorUserId: auth.userId,
    reason: params.reason,
  });

  if (!res.success) return res;

  revalidatePath('/disciplinary');
  revalidatePath('/reports/warnings');
  return { success: true };
}

export async function deliverDisciplinaryLetterAction(params: { letterId: string }) {
  const auth = await requireActionAuth({ roles: [...ALLOWED_ROLES] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { data: letter } = await admin
    .from('disciplinary_warning_letters')
    .select('id, personnel_id, status, event_dates')
    .eq('id', params.letterId)
    .maybeSingle();

  if (!letter) return { success: false, error: 'Carta no encontrada.' };
  if (!['draft_pdf', 'pending_management_review', 'management_signed', 'printed_pending_signature'].includes(letter.status)) {
    return {
      success: false,
      error: 'La carta no se encuentra en una etapa válida para registrar entrega física.',
    };
  }

  // Re-verify causality validity before delivery (approved leaves or pending termination evaluation)
  const eventDates = extractEventDatesList(letter.event_dates);
  if (eventDates.length > 0) {
    const minDate = eventDates[0];
    const maxDate = eventDates[eventDates.length - 1];
    const { data: coveringLeaves } = await admin
      .from('leaves')
      .select('id, start_date, end_date')
      .eq('personnel_id', letter.personnel_id)
      .eq('status', 'approved')
      .eq('type', 'sick')
      .lte('start_date', maxDate)
      .gte('end_date', minDate);

    if (coveringLeaves && coveringLeaves.length > 0) {
      return {
        success: false,
        error: 'Entrega bloqueada: existe una licencia médica aprobada que cubre las fechas de esta carta. Regularice primero.',
      };
    }
  }

  const { data: terminationReview } = await admin
    .from('disciplinary_labor_alerts')
    .select('id')
    .eq('personnel_id', letter.personnel_id)
    .in('alert_category', ['termination_legal_review', 'consecutive_absences_3_critical'])
    .eq('status', 'open')
    .limit(1);

  if (terminationReview && terminationReview.length > 0) {
    await admin
      .from('disciplinary_warning_letters')
      .update({ status: 'suspended_termination_pending', updated_at: new Date().toISOString() })
      .eq('id', params.letterId);
    return {
      success: false,
      error: 'Entrega suspendida: existe una evaluación laboral crítica / desvinculación pendiente para evitar doble sanción o perdón tácito. Requiere resolución de Gerencia.',
    };
  }

  const now = new Date().toISOString();
  const { error } = await admin
    .from('disciplinary_warning_letters')
    .update({
      status: 'delivered',
      delivered_by: auth.userId,
      delivered_at: now,
      updated_at: now,
    })
    .eq('id', params.letterId);

  if (error) return { success: false, error: error.message };

  revalidatePath('/disciplinary');
  return { success: true };
}

export async function uploadWorkerSignedLetterAction(formData: FormData) {
  const auth = await requireActionAuth({ roles: [...ALLOWED_ROLES] });
  if (!auth.ok) return { success: false, error: auth.error };

  const letterId = String(formData.get('letter_id') || '').trim();
  const file = formData.get('file') as File | null;
  if (!letterId || !file || file.size === 0) {
    return { success: false, error: 'Debe adjuntar el archivo de la carta firmada por el trabajador.' };
  }

  const admin = createAdminClient();
  const { data: letter } = await admin
    .from('disciplinary_warning_letters')
    .select('id, personnel_id, personnel_letter_id, status')
    .eq('id', letterId)
    .maybeSingle();

  if (!letter) return { success: false, error: 'Carta no encontrada.' };
  if (!['management_signed', 'printed_pending_signature', 'delivered'].includes(letter.status)) {
    return {
      success: false,
      error: 'La carta debe contar primero con firma de Gerencia y estar en etapa de entrega.',
    };
  }

  const storageClient = privilegedClient(auth, 'cargar carta firmada por trabajador en storage privado');
  const ext = file.name.split('.').pop() || 'pdf';
  const filePath = `letters/${letter.personnel_id}/worker_signed_${letter.id}_${Date.now()}.${ext}`;
  const { error: uploadErr } = await storageClient.storage.from('documents').upload(filePath, file);
  if (uploadErr) return { success: false, error: `Error subiendo archivo: ${uploadErr.message}` };

  const { data: urlData } = storageClient.storage.from('documents').getPublicUrl(filePath);
  const nowIso = new Date().toISOString();

  await admin
    .from('disciplinary_warning_letters')
    .update({
      status: 'signed_uploaded',
      signed_file_path: urlData.publicUrl,
      signed_uploaded_by: auth.userId,
      signed_uploaded_at: nowIso,
      hr_notified_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', letter.id);

  if (letter.personnel_letter_id) {
    await admin
      .from('personnel_letters')
      .update({ file_url: urlData.publicUrl })
      .eq('id', letter.personnel_letter_id);
  }

  const { data: hrUsers } = await admin.from('users').select('id').in('role', ['HR', 'ADMIN']);
  if (hrUsers && hrUsers.length > 0) {
    await admin.from('notifications').insert(
      (hrUsers as Array<{ id: string }>).map((u) => ({
        user_id: u.id,
        type: 'general',
        title: 'Carta de amonestación firmada por trabajador',
        message: 'Se cargó la carta firmada por el trabajador para archivo y trámite DT.',
        data: { warning_letter_id: letter.id, personnel_id: letter.personnel_id },
      }))
    );
  }

  revalidatePath('/disciplinary');
  revalidatePath('/supervisor/disciplinary');
  revalidatePath(`/personnel/${letter.personnel_id}`);
  revalidatePath('/reports/warnings');
  return { success: true };
}

export async function registerWarningLetterDeliveryAction(formData: FormData) {
  const auth = await requireActionAuth({ roles: [...ALLOWED_ROLES] });
  if (!auth.ok) return { success: false, error: auth.error };

  const letterId = String(formData.get('letter_id') || '').trim();
  const outcome = String(formData.get('outcome') || '').trim() as
    | 'delivered_signed'
    | 'worker_refused'
    | 'delivered_physical';
  const deliveredAtInput = String(formData.get('delivered_at') || '').trim();
  const observations = String(formData.get('observations') || '').trim();
  const file = formData.get('file') as File | null;

  if (!letterId || !['delivered_signed', 'worker_refused', 'delivered_physical'].includes(outcome)) {
    return { success: false, error: 'Debe indicar la carta y el resultado de entrega.' };
  }
  if (outcome === 'delivered_signed' && (!file || file.size === 0)) {
    return { success: false, error: 'Para entrega firmada debe adjuntar el documento digitalizado con ambas firmas físicas.' };
  }

  const admin = createAdminClient();
  const { data: letter } = await admin
    .from('disciplinary_warning_letters')
    .select('id, personnel_id, personnel_letter_id, status, event_dates, summary_reason, trigger_type')
    .eq('id', letterId)
    .maybeSingle();

  if (!letter) return { success: false, error: 'Carta no encontrada.' };
  if (!['draft_pdf', 'pending_management_review', 'management_signed', 'printed_pending_signature', 'delivered'].includes(letter.status)) {
    return {
      success: false,
      error: 'El estado actual de la carta no permite registrar entrega.',
    };
  }

  const eventDates = extractEventDatesList(letter.event_dates);
  if (eventDates.length > 0) {
    const minDate = eventDates[0];
    const maxDate = eventDates[eventDates.length - 1];
    const { data: coveringLeaves } = await admin
      .from('leaves')
      .select('id')
      .eq('personnel_id', letter.personnel_id)
      .eq('status', 'approved')
      .eq('type', 'sick')
      .lte('start_date', maxDate)
      .gte('end_date', minDate);
    if (coveringLeaves && coveringLeaves.length > 0) {
      return {
        success: false,
        error: 'Entrega bloqueada: existe una licencia médica aprobada que cubre las fechas de esta carta.',
      };
    }
  }

  const deliveredAtIso = deliveredAtInput ? new Date(deliveredAtInput).toISOString() : new Date().toISOString();
  const nowIso = new Date().toISOString();

  if (outcome === 'delivered_signed' && file) {
    const storageClient = privilegedClient(auth, 'cargar carta firmada por trabajador en storage privado');
    const ext = file.name.split('.').pop() || 'pdf';
    const filePath = `letters/${letter.personnel_id}/worker_signed_${letter.id}_${Date.now()}.${ext}`;
    const { error: uploadErr } = await storageClient.storage.from('documents').upload(filePath, file);
    if (uploadErr) return { success: false, error: `Error subiendo archivo: ${uploadErr.message}` };
    const { data: urlData } = storageClient.storage.from('documents').getPublicUrl(filePath);

    let personnelLetterId = letter.personnel_letter_id as string | null;
    if (!personnelLetterId) {
      const { data: pl } = await admin
        .from('personnel_letters')
        .insert({
          personnel_id: letter.personnel_id,
          type: letter.trigger_type === 'FELICITACION' ? 'FELICITACION' : 'AMONESTACION',
          date: deliveredAtIso.slice(0, 10),
          reason: letter.summary_reason,
          file_url: urlData.publicUrl,
        })
        .select('id')
        .maybeSingle();
      personnelLetterId = pl?.id || null;
    } else {
      await admin.from('personnel_letters').update({ file_url: urlData.publicUrl }).eq('id', personnelLetterId);
    }

    const { error: updErr } = await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'signed_uploaded',
        delivered_by: auth.userId,
        delivered_at: deliveredAtIso,
        signed_file_path: urlData.publicUrl,
        signed_uploaded_by: auth.userId,
        signed_uploaded_at: nowIso,
        personnel_letter_id: personnelLetterId,
        worker_refusal_notes: observations || null,
        hr_notified_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', letter.id);
    if (updErr) return { success: false, error: updErr.message };
  } else if (outcome === 'worker_refused') {
    const { error: updErr } = await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'worker_refused',
        delivered_by: auth.userId,
        delivered_at: deliveredAtIso,
        worker_refusal_notes: observations || 'Trabajador se niega a firmar (constancia de entrega)',
        updated_at: nowIso,
      })
      .eq('id', letter.id);
    if (updErr) return { success: false, error: updErr.message };
  } else {
    const { error: updErr } = await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'delivered',
        delivered_by: auth.userId,
        delivered_at: deliveredAtIso,
        worker_refusal_notes: observations
          ? `[Firma física obtenida, pendiente digitalización] ${observations}`
          : '[Firma física obtenida, pendiente digitalización]',
        updated_at: nowIso,
      })
      .eq('id', letter.id);
    if (updErr) return { success: false, error: updErr.message };
  }

  revalidatePath('/disciplinary');
  revalidatePath('/supervisor/disciplinary');
  revalidatePath(`/personnel/${letter.personnel_id}`);
  revalidatePath('/reports/warnings');
  return { success: true };
}

export async function recordWorkerRefusalOrDtAction(params: {
  letterId: string;
  action: 'refuse_signature' | 'dt_submit';
  notes?: string;
  dtReceiptNumber?: string;
}) {
  const auth = await requireActionAuth({
    roles: params.action === 'dt_submit' ? ['ADMIN', 'HR'] : [...ALLOWED_ROLES],
  });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { data: letter } = await admin
    .from('disciplinary_warning_letters')
    .select('id, status')
    .eq('id', params.letterId)
    .maybeSingle();

  if (!letter) return { success: false, error: 'Carta no encontrada.' };

  if (
    params.action === 'refuse_signature' &&
    !['management_signed', 'printed_pending_signature', 'delivered'].includes(letter.status)
  ) {
    return {
      success: false,
      error: 'Solo se puede registrar negativa de firma cuando la carta ya fue firmada por Gerencia.',
    };
  }

  if (
    params.action === 'dt_submit' &&
    !['management_signed', 'printed_pending_signature', 'delivered', 'signed_uploaded', 'worker_refused_signature'].includes(letter.status)
  ) {
    return {
      success: false,
      error: 'No se puede registrar trámite DT en una carta sin firma de Gerencia o anulada.',
    };
  }

  const nowIso = new Date().toISOString();
  if (params.action === 'refuse_signature') {
    await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'worker_refused_signature',
        worker_refused_signature: true,
        worker_refusal_notes: params.notes || 'Trabajador se niega a firmar ante testigos.',
        hr_notified_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', params.letterId);
  } else {
    await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'dt_submitted',
        dt_submitted_at: nowIso,
        dt_receipt_number: params.dtReceiptNumber || null,
        updated_at: nowIso,
      })
      .eq('id', params.letterId);
  }

  revalidatePath('/disciplinary');
  revalidatePath('/reports/warnings');
  return { success: true };
}

export async function toggleDisciplinarySignerPermissionAction(params: {
  targetUserId: string;
  canSign: boolean;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { error } = await admin
    .from('users')
    .update({ can_sign_disciplinary_letters: params.canSign })
    .eq('id', params.targetUserId)
    .eq('role', 'ADMIN');

  if (error) return { success: false, error: error.message };

  revalidatePath('/disciplinary');
  return { success: true };
}

export async function syncLaborAlertsAction(operationalPeriod: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const period = resolveOperationalPeriod(operationalPeriod);
  const admin = createAdminClient();
  const res = await syncLaborAlertsFromAttendanceService(admin, {
    startDate: period.periodStart,
    endDate: period.periodEnd,
  });

  revalidatePath('/disciplinary');
  return { success: true, ...res };
}

export async function resolveLaborAlertAction(params: {
  alertId: string;
  resolutionNotes: string;
}) {
  const auth = await requireActionAuth({ roles: [...ALLOWED_ROLES] });
  if (!auth.ok) return { success: false, error: auth.error };

  const cleanNotes = params.resolutionNotes.trim();
  if (cleanNotes.length < 3) {
    return { success: false, error: 'Debe ingresar una nota de resolución o seguimiento.' };
  }

  const admin = createAdminClient();
  const { data: alert } = await admin
    .from('disciplinary_labor_alerts')
    .select('id, assigned_role')
    .eq('id', params.alertId)
    .maybeSingle();

  if (!alert) return { success: false, error: 'Alerta laboral no encontrada.' };
  if (auth.role === 'SUPERVISOR' && alert.assigned_role !== 'SUPERVISOR') {
    return { success: false, error: 'Esta alerta corresponde a revisión de Gerencia o RRHH.' };
  }

  const now = new Date().toISOString();
  const { error } = await admin
    .from('disciplinary_labor_alerts')
    .update({
      status: 'resolved',
      resolved_by: auth.userId,
      resolved_at: now,
      resolution_notes: cleanNotes,
      updated_at: now,
    })
    .eq('id', params.alertId);

  if (error) return { success: false, error: error.message };

  revalidatePath('/disciplinary');
  return { success: true };
}
