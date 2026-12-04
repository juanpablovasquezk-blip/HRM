import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowLeft, ShieldCheck } from 'lucide-react';
import { getUserRole } from '@/app/role-actions';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getCurrentChileDateStr } from '@/lib/attendance/operational-period';
import { getUnifiedDisciplinaryDashboard } from '@/lib/attendance/disciplinary-module';
import DisciplinaryClient from '@/app/(dashboard)/disciplinary/disciplinary-client';

export const dynamic = 'force-dynamic';

export default async function SupervisorDisciplinaryPage() {
  const role = await getUserRole();
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role)) {
    redirect('/supervisor/login');
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const admin = createAdminClient();
  let canSign = false;
  if (user && role === 'ADMIN') {
    const { data: userRow } = await admin
      .from('users')
      .select('can_sign_disciplinary_letters')
      .eq('id', user.id)
      .maybeSingle();
    canSign = Boolean(userRow?.can_sign_disciplinary_letters);
  }

  const initialPeriod = getCurrentChileDateStr().slice(0, 7);
  const initialData = await getUnifiedDisciplinaryDashboard(admin, initialPeriod, role);

  return (
    <div className="p-3 sm:p-4 max-w-full overflow-x-hidden space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-white border border-slate-200 px-3 py-2.5 shadow-xs">
        <Link
          href="/supervisor"
          className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 hover:text-orange-600"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" />
          <span>Panel Supervisor</span>
        </Link>
        <Link
          href="/supervisor/attendance/control"
          className="inline-flex items-center gap-1.5 text-xs font-bold text-orange-600 hover:underline"
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          <span>Control Asistencia H.3 →</span>
        </Link>
      </div>

      <DisciplinaryClient
        initialData={initialData}
        initialPeriod={initialPeriod}
        userRole={role}
        userCanSign={canSign}
        currentUserId={user?.id || null}
      />
    </div>
  );
}
