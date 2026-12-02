'use server';

import { getWorkerSession } from '../../actions';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  getWorkerOwnAttendanceView,
  type WorkerAttendanceViewMode,
  type WorkerAttendanceViewResult,
} from '@/lib/attendance/worker-attendance';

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
