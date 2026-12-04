import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowLeft, Scale } from 'lucide-react';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { resolveActorPersonnelId } from '@/lib/attendance/guards';
import { getAttendanceControlData } from '@/lib/attendance/service';
import { getCurrentChileDateStr } from '@/lib/attendance/operational-period';
import AttendanceControlClient from '@/app/(dashboard)/attendance/attendance-client';

export const dynamic = 'force-dynamic';

export default async function SupervisorAttendanceControlPage() {
  const role = await getUserRole();
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR'].includes(role)) {
    redirect('/supervisor/login');
  }

  const today = getCurrentChileDateStr();
  const admin = createAdminClient();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const actorPersonnelId = user ? await resolveActorPersonnelId(admin, user.id) : null;
  const actorLabel =
    (typeof user?.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()) ||
    user?.email ||
    'Sesión autenticada';
  const initialData = await getAttendanceControlData(admin, { startDate: today, endDate: today });

  return (
    <div className="p-3 sm:p-4 max-w-full overflow-x-hidden space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-white border border-slate-200 px-3 py-2.5 shadow-xs">
        <Link
          href="/supervisor/attendance"
          className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 hover:text-orange-600"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" />
          <span>Asistencia Móvil</span>
        </Link>
        <Link
          href="/supervisor/disciplinary"
          className="inline-flex items-center gap-1.5 text-xs font-bold text-orange-600 hover:underline"
        >
          <Scale className="h-3.5 w-3.5 shrink-0" />
          <span>Gestión Disciplinaria →</span>
        </Link>
      </div>

      <AttendanceControlClient
        initialData={initialData}
        userRole={role}
        actorPersonnelId={actorPersonnelId}
        actorLabel={actorLabel}
      />
    </div>
  );
}
