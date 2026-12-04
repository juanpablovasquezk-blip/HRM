import type { SupabaseClient } from '@supabase/supabase-js';
import { computeLaborAlertsKpis, type LaborAlertsKpis } from './labor-alerts';

export type DisciplinaryTriggerType =
  | 'omission_x3'
  | 'tardiness_threshold'
  | 'unexcused_absence'
  | 'manual_operational'
  | 'manual_safety'
  | 'manual_conduct'
  | 'manual_documentation'
  | 'manual_other';

export type DisciplinaryWorkflowStatus =
  | 'requested'
  | 'pending_management_review'
  | 'draft_pdf'
  | 'management_signed'
  | 'printed_pending_signature'
  | 'delivered'
  | 'signed_uploaded'
  | 'worker_refused_signature'
  | 'dt_submitted'
  | 'suspended_partial'
  | 'suspended_termination_pending'
  | 'annulled'
  | 'historical_recorded';

export type DisciplinarySignatureMode = 'physical' | 'electronic_pending' | 'electronic_signed';

export const DISCIPLINARY_TRIGGER_LABELS: Record<string, string> = {
  omission_x3: 'Acumulación de 3 omisiones confirmadas',
  tardiness_threshold: 'Atraso igual o superior al umbral reglamentario',
  unexcused_absence: 'Inasistencia injustificada sin aviso',
  manual_operational: 'Incumplimiento operacional / procedimiento',
  manual_safety: 'Incumplimiento de seguridad / HSEC',
  manual_conduct: 'Conducta laboral / trato inapropiado',
  manual_documentation: 'Documentación obligatoria / atraso entrega',
  manual_other: 'Otra causal disciplinaria',
  AMONESTACION: 'Amonestación histórica (Hoja de Vida)',
  FELICITACION: 'Felicitación / Reconocimiento',
};

export const DISCIPLINARY_STATUS_LABELS: Record<string, string> = {
  requested: 'Solicitada (pendiente revisión)',
  pending_management_review: 'Pendiente de revisión administrativa',
  draft_pdf: 'Propuesta disponible para revisión e impresión',
  management_signed: 'Lista para entrega física',
  printed_pending_signature: 'Pendiente de entrega',
  delivered: 'Entrega física registrada (pendiente recepción)',
  signed_uploaded: 'Firmada por trabajador (archivada)',
  worker_refused_signature: 'Negativa de firma (trámite DT pendiente)',
  dt_submitted: 'Ingresada en Inspección del Trabajo (archivada)',
  suspended_partial: 'Suspendida (causal parcialmente invalidada)',
  suspended_termination_pending: 'Suspendida (evaluación de desvinculación pendiente)',
  annulled: 'Dejada sin efecto (anulada)',
  historical_recorded: 'Archivada (Hoja de Vida)',
};

export interface DisciplinaryPersonnelSummary {
  id: string;
  first_name: string;
  last_name_father: string;
  last_name_mother?: string | null;
  rut: string;
}

export interface UnifiedDisciplinaryRecord {
  id: string;
  sourceSystem: 'workflow' | 'historical_letter';
  isHistorical: boolean;
  letterKind: 'AMONESTACION' | 'FELICITACION';
  personnelId: string;
  personnel: DisciplinaryPersonnelSummary | null;
  triggerType: string;
  status: DisciplinaryWorkflowStatus;
  summaryReason: string;
  eventDates: string[];
  operationalPeriod: string | null;
  sourceOrigin: 'auto' | 'manual_request' | 'historical';
  personnelLetterId: string | null;
  fileUrl: string | null;
  attachmentUrls: string[];
  requestedAt: string | null;
  authorizedAt: string | null;
  managementReviewedAt: string | null;
  managementSignedFilePath: string | null;
  managementSignedAt: string | null;
  issuedAt: string | null;
  deliveredAt: string | null;
  regularizationReason: string | null;
  regularizedAt: string | null;
  workerSignedFilePath: string | null;
  workerSignedAt: string | null;
  workerRefusedSignature: boolean;
  workerRefusalNotes: string | null;
  dtSubmittedAt: string | null;
  dtReceiptNumber: string | null;
  annulledAt: string | null;
  annulledReason: string | null;
  signatureMode: DisciplinarySignatureMode;
  electronicSignatureRef: string | null;
  createdAt: string;
}

export interface DisciplinaryKpis {
  total: number;
  pendingManagementReview: number;
  pendingManagementSignature: number;
  managementSignedReadyForDelivery: number;
  pendingWorkerSignature: number;
  workerSigned: number;
  refusedOrDt: number;
  annulled: number;
  felicitacionesCount: number;
}

export interface WorkflowLetterRowInput {
  id: string;
  personnel_id: string;
  trigger_type: string;
  status: string;
  summary_reason: string;
  event_dates?: string[] | null;
  operational_period?: string | null;
  source_origin?: string | null;
  personnel_letter_id?: string | null;
  attachment_urls?: string[] | null;
  requested_at?: string | null;
  authorized_at?: string | null;
  management_reviewed_at?: string | null;
  management_signed_file_path?: string | null;
  management_signed_at?: string | null;
  issued_at?: string | null;
  delivered_at?: string | null;
  regularization_reason?: string | null;
  regularized_at?: string | null;
  signed_file_path?: string | null;
  signed_uploaded_at?: string | null;
  worker_refused_signature?: boolean | null;
  worker_refusal_notes?: string | null;
  dt_submitted_at?: string | null;
  dt_receipt_number?: string | null;
  annulled_at?: string | null;
  annulled_reason?: string | null;
  signature_mode?: string | null;
  electronic_signature_ref?: string | null;
  created_at: string;
  personnel?: DisciplinaryPersonnelSummary | null;
}

export interface PersonnelLetterRowInput {
  id: string;
  personnel_id: string;
  type: 'AMONESTACION' | 'FELICITACION' | string;
  date: string;
  reason: string;
  file_url?: string | null;
  created_at?: string | null;
  personnel?: DisciplinaryPersonnelSummary | null;
}

/**
 * Merges workflow letters and legacy/historical personnel_letters without duplicates
 * and without inventing missing signature, delivery, or DT timestamps for historical records.
 */
export function mergeUnifiedDisciplinaryRecords(
  workflowRows: WorkflowLetterRowInput[],
  personnelLetterRows: PersonnelLetterRowInput[]
): UnifiedDisciplinaryRecord[] {
  const linkedPersonnelLetterIds = new Set(
    workflowRows
      .map((w) => w.personnel_letter_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );

  const workflowUnified: UnifiedDisciplinaryRecord[] = workflowRows.map((row) => ({
    id: row.id,
    sourceSystem: 'workflow',
    isHistorical: false,
    letterKind: 'AMONESTACION',
    personnelId: row.personnel_id,
    personnel: row.personnel ?? null,
    triggerType: row.trigger_type,
    status: (row.status as DisciplinaryWorkflowStatus) || 'draft_pdf',
    summaryReason: row.summary_reason,
    eventDates: Array.isArray(row.event_dates) ? row.event_dates : [],
    operationalPeriod: row.operational_period ?? null,
    sourceOrigin: row.source_origin === 'manual_request' ? 'manual_request' : 'auto',
    personnelLetterId: row.personnel_letter_id ?? null,
    fileUrl: row.signed_file_path || row.management_signed_file_path || null,
    attachmentUrls: Array.isArray(row.attachment_urls) ? row.attachment_urls : [],
    requestedAt: row.requested_at ?? null,
    authorizedAt: row.authorized_at ?? null,
    managementReviewedAt: row.management_reviewed_at ?? null,
    managementSignedFilePath: row.management_signed_file_path ?? null,
    managementSignedAt: row.management_signed_at ?? null,
    issuedAt: row.issued_at ?? null,
    deliveredAt: row.delivered_at ?? null,
    regularizationReason: row.regularization_reason ?? null,
    regularizedAt: row.regularized_at ?? null,
    workerSignedFilePath: row.signed_file_path ?? null,
    workerSignedAt: row.signed_uploaded_at ?? null,
    workerRefusedSignature: Boolean(row.worker_refused_signature),
    workerRefusalNotes: row.worker_refusal_notes ?? null,
    dtSubmittedAt: row.dt_submitted_at ?? null,
    dtReceiptNumber: row.dt_receipt_number ?? null,
    annulledAt: row.annulled_at ?? null,
    annulledReason: row.annulled_reason ?? null,
    signatureMode: (row.signature_mode as DisciplinarySignatureMode) || 'physical',
    electronicSignatureRef: row.electronic_signature_ref ?? null,
    createdAt: row.created_at,
  }));

  const historicalUnified: UnifiedDisciplinaryRecord[] = personnelLetterRows
    .filter((row) => !linkedPersonnelLetterIds.has(row.id))
    .map((row) => ({
      id: row.id,
      sourceSystem: 'historical_letter',
      isHistorical: true,
      letterKind: row.type === 'FELICITACION' ? 'FELICITACION' : 'AMONESTACION',
      personnelId: row.personnel_id,
      personnel: row.personnel ?? null,
      triggerType: row.type === 'FELICITACION' ? 'FELICITACION' : 'AMONESTACION',
      status: 'historical_recorded',
      summaryReason: row.reason,
      eventDates: row.date ? [row.date] : [],
      operationalPeriod: row.date ? row.date.slice(0, 7) : null,
      sourceOrigin: 'historical',
      personnelLetterId: row.id,
      fileUrl: row.file_url ?? null,
      attachmentUrls: row.file_url ? [row.file_url] : [],
      requestedAt: null,
      authorizedAt: null,
      managementReviewedAt: null,
      managementSignedFilePath: null,
      managementSignedAt: null,
      issuedAt: null,
      deliveredAt: null,
      regularizationReason: null,
      regularizedAt: null,
      workerSignedFilePath: null,
      workerSignedAt: null,
      workerRefusedSignature: false,
      workerRefusalNotes: null,
      dtSubmittedAt: null,
      dtReceiptNumber: null,
      annulledAt: null,
      annulledReason: null,
      signatureMode: 'physical',
      electronicSignatureRef: null,
      createdAt: row.created_at || `${row.date}T00:00:00.000Z`,
    }));

  return [...workflowUnified, ...historicalUnified].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt))
  );
}

/**
 * Computes the 8 executive KPIs required by Etapa E.9 (plus felicitaciones count).
 */
export function computeDisciplinaryKpis(records: UnifiedDisciplinaryRecord[]): DisciplinaryKpis {
  const warnings = records.filter((r) => r.letterKind === 'AMONESTACION');
  const felicitacionesCount = records.filter((r) => r.letterKind === 'FELICITACION').length;

  return {
    total: warnings.length,
    pendingManagementReview: warnings.filter((r) =>
      ['requested', 'pending_management_review', 'draft_pdf', 'management_signed', 'printed_pending_signature'].includes(
        r.status
      )
    ).length,
    pendingManagementSignature: warnings.filter((r) => r.status === 'draft_pdf').length,
    managementSignedReadyForDelivery: warnings.filter((r) =>
      r.status === 'management_signed' || r.status === 'printed_pending_signature'
    ).length,
    pendingWorkerSignature: warnings.filter((r) => r.status === 'delivered').length,
    workerSigned: warnings.filter((r) =>
      ['signed_uploaded', 'dt_submitted', 'historical_recorded'].includes(r.status)
    ).length,
    refusedOrDt: warnings.filter((r) => r.status === 'worker_refused_signature').length,
    annulled: warnings.filter((r) => r.status === 'annulled').length,
    felicitacionesCount,
  };
}

export async function getUnifiedDisciplinaryDashboard(
  supabase: SupabaseClient,
  operationalPeriod?: string,
  viewerRole?: string
) {
  const [workflowRes, historicalRes, omissionsRes, personnelRes, usersRes, laborAlertsRes, areasRes] = await Promise.all([
    supabase
      .from('disciplinary_warning_letters')
      .select(`
        *,
        personnel:personnel(id, first_name, last_name_father, last_name_mother, rut)
      `)
      .order('created_at', { ascending: false }),
    supabase
      .from('personnel_letters')
      .select('id, personnel_id, type, date, reason, file_url, created_at')
      .order('date', { ascending: false }),
    supabase
      .from('disciplinary_omissions_ledger')
      .select(`
        *,
        personnel:personnel(id, first_name, last_name_father, rut)
      `)
      .order('operational_date', { ascending: false })
      .limit(300),
    supabase
      .from('personnel')
      .select('id, first_name, last_name_father, last_name_mother, rut, is_active')
      .order('first_name', { ascending: true }),
    supabase
      .from('users')
      .select('id, full_name, email, role, can_sign_disciplinary_letters')
      .eq('role', 'ADMIN')
      .order('full_name', { ascending: true }),
    (viewerRole === 'SUPERVISOR'
      ? supabase
          .from('disciplinary_labor_alerts')
          .select('*')
          .eq('assigned_role', 'SUPERVISOR')
          .order('created_at', { ascending: false })
          .limit(200)
      : supabase
          .from('disciplinary_labor_alerts')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200)),
    supabase.from('areas').select('id, name'),
  ]);

  const allPersonnelRows = (personnelRes.data || []) as Array<{
    id: string;
    first_name: string;
    last_name_father: string;
    last_name_mother?: string | null;
    rut: string | null;
    is_active?: boolean;
  }>;
  const personnelById = new Map(allPersonnelRows.map((p) => [p.id, p]));
  const areaById = new Map(((areasRes.data || []) as Array<{ id: string; name: string }>).map((a) => [a.id, a]));

  const workflowRows = (workflowRes.data || []) as unknown as WorkflowLetterRowInput[];
  const historicalRows = ((historicalRes.data || []) as Array<Record<string, unknown>>).map((row) => ({
    ...row,
    personnel: row.personnel_id ? personnelById.get(String(row.personnel_id)) || null : null,
  })) as unknown as PersonnelLetterRowInput[];
  const records = mergeUnifiedDisciplinaryRecords(workflowRows, historicalRows);
  const kpis = computeDisciplinaryKpis(records);
  const laborAlerts = ((laborAlertsRes?.data || []) as Array<Record<string, unknown>>).map((row) => ({
    ...row,
    personnel: row.personnel_id ? personnelById.get(String(row.personnel_id)) || null : null,
    area: row.area_id ? areaById.get(String(row.area_id)) || null : null,
  })) as Array<Record<string, unknown> & {
    id: string;
    alert_key: string;
    personnel_id: string;
    alert_category: string;
    severity: string;
    status: string;
    event_dates: string[];
    summary: string;
    legal_warning: string | null;
    last_attendance_at: string | null;
    reincorporation_at: string | null;
    linked_warning_letter_id: string | null;
    assigned_role: string;
    created_at: string;
    personnel?: { id: string; first_name: string; last_name_father: string; rut: string } | null;
    area?: { name: string } | null;
  }>;
  const laborAlertsKpis: LaborAlertsKpis = computeLaborAlertsKpis(laborAlerts);

  return {
    records,
    kpis,
    laborAlerts,
    laborAlertsKpis,
    omissions: omissionsRes.data || [],
    personnelList: allPersonnelRows.filter((p) => p.is_active !== false) as DisciplinaryPersonnelSummary[],
    adminSigners: (usersRes.data || []) as Array<{
      id: string;
      full_name: string | null;
      email: string;
      role: string;
      can_sign_disciplinary_letters: boolean;
    }>,
  };
}

export async function annulWarningLetterService(
  supabase: SupabaseClient,
  params: {
    letterId: string;
    actorUserId: string;
    reason: string;
  }
): Promise<{ success: boolean; error?: string }> {
  const cleanReason = params.reason.trim();
  if (cleanReason.length < 5) {
    return { success: false, error: 'Debe ingresar una justificación obligatoria (mínimo 5 caracteres) para dejar la carta sin efecto.' };
  }

  const { data: letter, error: fetchErr } = await supabase
    .from('disciplinary_warning_letters')
    .select('id, trigger_type, status')
    .eq('id', params.letterId)
    .maybeSingle();

  if (fetchErr || !letter) {
    return { success: false, error: 'Carta de amonestación no encontrada.' };
  }
  if (letter.status === 'annulled') {
    return { success: false, error: 'La carta ya se encuentra anulada.' };
  }

  const now = new Date().toISOString();
  const { error: updateErr } = await supabase
    .from('disciplinary_warning_letters')
    .update({
      status: 'annulled',
      annulled_by: params.actorUserId,
      annulled_at: now,
      annulled_reason: cleanReason,
      updated_at: now,
    })
    .eq('id', params.letterId);

  if (updateErr) {
    return { success: false, error: updateErr.message };
  }

  // Prevent infinite regeneration of an annulled 3-omission proposal
  if (letter.trigger_type === 'omission_x3') {
    await supabase
      .from('disciplinary_omissions_ledger')
      .update({
        status: 'annulled_exempt',
        updated_at: now,
      })
      .eq('warning_letter_id', params.letterId);
  }

  return { success: true };
}

export async function recordManagementSignatureService(
  supabase: SupabaseClient,
  params: {
    letterId: string;
    actorUserId: string;
    actorCanSign: boolean;
    signatureMode?: DisciplinarySignatureMode;
    electronicSignatureRef?: string | null;
    signedFilePath?: string | null;
  }
): Promise<{ success: boolean; personnelLetterId?: string | null; error?: string }> {
  if (!params.actorCanSign) {
    return {
      success: false,
      error: 'No cuenta con facultad explícita de firma empresarial (can_sign_disciplinary_letters) para firmar cartas en representación de la empresa.',
    };
  }

  const { data: letter, error: fetchErr } = await supabase
    .from('disciplinary_warning_letters')
    .select('id, personnel_id, summary_reason, status, personnel_letter_id, management_reviewed_by, management_reviewed_at, management_signed_file_path')
    .eq('id', params.letterId)
    .maybeSingle();

  if (fetchErr || !letter) {
    return { success: false, error: 'Carta de amonestación no encontrada.' };
  }
  if (letter.status === 'annulled') {
    return { success: false, error: 'No es posible firmar una carta que fue dejada sin efecto.' };
  }

  const now = new Date().toISOString();
  let personnelLetterId = letter.personnel_letter_id as string | null;
  const resolvedSignedFilePath = params.signedFilePath || letter.management_signed_file_path || null;

  // Mirror into personnel_letters ONLY once Management formally signs/emits the letter
  if (!personnelLetterId) {
    const { data: createdPl, error: plErr } = await supabase
      .from('personnel_letters')
      .insert({
        personnel_id: letter.personnel_id,
        type: 'AMONESTACION',
        date: now.slice(0, 10),
        reason: letter.summary_reason,
        file_url: resolvedSignedFilePath,
      })
      .select('id')
      .single();

    if (plErr) {
      return { success: false, error: plErr.message };
    }
    personnelLetterId = createdPl?.id ?? null;
  }

  const { error: updateErr } = await supabase
    .from('disciplinary_warning_letters')
    .update({
      status: 'management_signed',
      authorized_by: letter.management_reviewed_by || params.actorUserId,
      authorized_at: letter.management_reviewed_at || now,
      management_reviewed_by: letter.management_reviewed_by || params.actorUserId,
      management_reviewed_at: letter.management_reviewed_at || now,
      management_signed_by: params.actorUserId,
      management_signed_at: now,
      issued_at: now,
      management_signed_file_path: resolvedSignedFilePath,
      personnel_letter_id: personnelLetterId,
      signature_mode: params.signatureMode || 'physical',
      electronic_signature_ref: params.electronicSignatureRef || null,
      updated_at: now,
    })
    .eq('id', params.letterId);

  if (updateErr) {
    return { success: false, error: updateErr.message };
  }

  return { success: true, personnelLetterId };
}
