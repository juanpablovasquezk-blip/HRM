'use server';

import { getWorkerSession } from '../../actions';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  getWorkerOwnAttendanceView,
  type WorkerAttendanceViewMode,
  type WorkerAttendanceViewResult,
} from '@/lib/attendance/worker-attendance';
import {
  appendComplementaryJustificationFileService,
  createAbsenceJustificationRequestService,
  type AbsenceReasonType,
  type JustificationDocumentType,
} from '@/lib/attendance/absence-justifications';

export async function getMyAttendanceAction(params: {
  viewMode?: WorkerAttendanceViewMode;
  anchorDate?: string;
}): Promise<{ success: true; data: WorkerAttendanceViewResult } | { success: false; error: string }> {
  const session = await getWorkerSession();
  if (!session) {
    return { success: false, error: 'Sesión expirada. Vuelve a iniciar sesión.' };
  }

  const admin = createAdminClient();
  // Always scoped strictly to session.id on the server; never accepts external personnel_id
  const data = await getWorkerOwnAttendanceView(admin, {
    personnelId: session.id,
    viewMode: params.viewMode || 'day',
    anchorDate: params.anchorDate,
  });

  return { success: true, data };
}

export async function getMyAbsenceJustificationsAction() {
  const session = await getWorkerSession();
  if (!session) {
    return { success: false as const, error: 'Sesión expirada.' };
  }

  const admin = createAdminClient();
  const { data: gvSettings } = await admin
    .from('geovictoria_integration_settings')
    .select('worker_attendance_visible')
    .eq('id', 1)
    .maybeSingle();

  if (gvSettings?.worker_attendance_visible !== true) {
    return { success: true as const, visible: false, requests: [] };
  }

  const { data: requests } = await admin
    .from('absence_justification_requests')
    .select(`
      id, covered_dates, validated_dates, rejected_dates, absence_reason_type,
      document_type, status, validation_notes, uploaded_at,
      files:absence_justification_files(id, file_name, mime_type, is_complementary, uploaded_at)
    `)
    .eq('personnel_id', session.id)
    .order('created_at', { ascending: false })
    .limit(50);

  return { success: true as const, visible: true, requests: requests || [] };
}

export async function submitMyAbsenceJustificationAction(formData: FormData) {
  const session = await getWorkerSession();
  if (!session) {
    return { success: false, error: 'Sesión expirada.' };
  }

  const admin = createAdminClient();
  const { data: gvSettings } = await admin
    .from('geovictoria_integration_settings')
    .select('worker_attendance_visible')
    .eq('id', 1)
    .maybeSingle();

  if (gvSettings?.worker_attendance_visible !== true) {
    return { success: false, error: 'La sección Mi Asistencia aún no está habilitada.' };
  }

  const rawDates = String(formData.get('covered_dates') || '');
  const coveredDates = rawDates
    .split(',')
    .map((d) => d.trim())
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const absenceReasonType = String(formData.get('absence_reason_type') || '') as AbsenceReasonType;
  const documentType = String(formData.get('document_type') || '') as JustificationDocumentType;
  const observations = String(formData.get('observations') || '').trim();

  const rawFiles = formData.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
  const files = await Promise.all(
    rawFiles.map(async (f) => ({
      fileName: f.name,
      mimeType: f.type,
      buffer: new Uint8Array(await f.arrayBuffer()),
    }))
  );

  return createAbsenceJustificationRequestService(admin, admin, {
    personnelId: session.id,
    coveredDates,
    absenceReasonType,
    documentType,
    receptionChannel: 'worker_portal',
    observations,
    actorUserId: session.id,
    actorRole: 'WORKER',
    files,
  });
}

export async function appendMyComplementaryFileAction(formData: FormData) {
  const session = await getWorkerSession();
  if (!session) return { success: false, error: 'Sesión expirada.' };

  const requestId = String(formData.get('request_id') || '').trim();
  const notes = String(formData.get('notes') || '').trim();
  const file = formData.get('file') as File | null;
  if (!requestId || !file || file.size === 0) {
    return { success: false, error: 'Debe adjuntar un archivo válido (PDF, JPG o PNG).' };
  }

  const admin = createAdminClient();
  return appendComplementaryJustificationFileService(admin, admin, {
    requestId,
    personnelId: session.id,
    actorUserId: session.id,
    actorRole: 'WORKER',
    notes,
    file: {
      fileName: file.name,
      mimeType: file.type,
      buffer: new Uint8Array(await file.arrayBuffer()),
    },
  });
}
