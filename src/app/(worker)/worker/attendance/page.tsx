import { redirect } from 'next/navigation';
import { Info } from 'lucide-react';
import { getWorkerSession } from '../../actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { getCurrentChileDateStr } from '@/lib/attendance/operational-period';
import { getWorkerOwnAttendanceView } from '@/lib/attendance/worker-attendance';
import WorkerAttendanceClient from './worker-attendance-client';

export const dynamic = 'force-dynamic';

export default async function WorkerAttendancePage() {
  const session = await getWorkerSession();
  if (!session) redirect('/worker/login');

  const todayStr = getCurrentChileDateStr();
  const admin = createAdminClient();
  const initialData = await getWorkerOwnAttendanceView(admin, {
    personnelId: session.id,
    viewMode: 'day',
    anchorDate: todayStr,
  });

  if (!initialData.visible) {
    return (
      <div className="p-5 space-y-5 max-w-lg mx-auto pb-24">
        <div>
          <h2 className="text-xl font-black text-slate-900">Mi Asistencia</h2>
          <p className="text-xs text-slate-500">Consulta individual de solo lectura.</p>
        </div>
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 flex items-start gap-2.5 text-xs text-amber-900">
          <Info className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-bold">Sección en validación operacional</p>
            <p className="leading-relaxed">
              Los registros de asistencia se encuentran en proceso de validación previa antes de su habilitación en Mi Turno.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return <WorkerAttendanceClient initialData={initialData} />;
}
