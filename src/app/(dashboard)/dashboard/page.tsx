import { 
  Users, Star, CalendarOff, Plane, 
  Car, Bus, GitCompare, AlertCircle, UserMinus
} from 'lucide-react';
import { StatCard } from '@/components/dashboard/stat-card';
import { MonthlyEvolutionChart } from '@/components/dashboard/monthly-evolution-chart';
import { AbsenceDonut } from '@/components/dashboard/absence-donut';
import { PendingDocsCard } from '@/components/dashboard/pending-docs-card';
import { IncompleteProfilesCard } from '@/components/dashboard/incomplete-profiles-card';
import { MissingDocsCard } from '@/components/dashboard/missing-docs-card';
import { BulkReminderButton } from '@/components/dashboard/bulk-reminder-button';
import { ActiveLeavesCard } from '@/components/dashboard/active-leaves-card';
import { BirthdaysCard } from '@/components/dashboard/birthdays-card';
import { MonthlyFinalAbsencesCard } from '@/components/dashboard/monthly-final-absences-card';
import { PendingTransportsCard } from '@/components/dashboard/pending-transports-card';
import { DashboardMonthSelector } from '@/components/dashboard/dashboard-month-selector';
import { NeedsCoverageCard } from '@/components/dashboard/needs-coverage-card';

import { format, startOfMonth, endOfMonth, subMonths, isSameMonth } from 'date-fns';
import { es } from 'date-fns/locale';
import { createClient } from '@/lib/supabase/server';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { createAdminClient } from '@/lib/supabase/admin';
import { deactivateExpiredPersonnel } from '@/lib/deactivate-expired';
import { reconcileAllOverlappingLeaves } from '@/lib/leaves/leave-overlap';
import { listOperationalPersonnel, type OperationalPerson } from '@/lib/operational/personnel';
import { listOperationalLeaves } from '@/lib/operational/leaves';

export const dynamic = 'force-dynamic';

interface DashboardPageProps {
  searchParams?: Promise<{ month?: string }>;
}

export default async function DashboardPage({ searchParams }: DashboardPageProps) {
  // Auto-deactivate personnel whose termination date has arrived (fire-and-forget)
  deactivateExpiredPersonnel().catch(() => {});
  // Auto-reconcile overlapping leaves in the background (fire-and-forget)
  reconcileAllOverlappingLeaves(createAdminClient()).catch(() => {});

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  const resolvedParams = searchParams ? await searchParams : {};
  const monthParam = resolvedParams?.month;

  // Date helpers
  const today = new Date().toISOString().split('T')[0];
  const now = new Date();

  let selectedDate = now;
  if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
    const [y, m] = monthParam.split('-').map(Number);
    selectedDate = new Date(y, m - 1, 1);
  }

  const selectedMonthStr = format(selectedDate, 'yyyy-MM');
  const isSelectedCurrentMonth = isSameMonth(selectedDate, now);
  const selectedMonthLabel = format(selectedDate, "MMMM 'de' yyyy", { locale: es });
  const selectedMonthLabelCap = selectedMonthLabel.charAt(0).toUpperCase() + selectedMonthLabel.slice(1);

  const monthStart = format(startOfMonth(selectedDate), 'yyyy-MM-dd');
  const monthEnd = format(endOfMonth(selectedDate), 'yyyy-MM-dd');

  // Previous month for trend comparison
  const prevMonthDate = subMonths(selectedDate, 1);
  const prevMonthStart = format(startOfMonth(prevMonthDate), 'yyyy-MM-dd');
  const prevMonthEnd = format(endOfMonth(prevMonthDate), 'yyyy-MM-dd');

  // ── KPI Data ──────────────────────────────────────────────────────────────────
  let totalPersonnel = 0;
  let extraShifts = 0;       let prevExtraShifts = 0;
  let sickDays = 0;          let prevSickDays = 0;
  let vacationDays = 0;      let prevVacationDays = 0;
  let onLeaveToday = 0;
  let ownTransport = 0;
  let companyTransport = 0;
  let pendingTransports = 0;
  let pendingDates: string[] = [];
  let manualChanges = 0;
  let pendingRequests = 0;
  let absencePercent = 0;
  let pendingDismissals = 0;

  // Coverage of operational needs
  let totalRequiredSlots = 0;
  let totalAssignedSlots = 0;
  let coveragePercent = 0;
  let missingSlots = 0;

  // For charts
  let monthlyData: Array<{ month: string; extras: number; licencias: number; vacaciones: number; ausentismo_final: number }> = [];
  let todayOnVacation = 0;
  let todaySick = 0;
  let todayActive = 0;

  // For new sections
  let activeLeavesPeople: Array<{ name: string; startDate: string; endDate: string; type: string }> = [];
  let finalAbsentPeople: Array<{ name: string }> = [];
  let monthlyFinalAbsences: Array<{ name: string; count: number }> = [];
  let birthdayPeople: Array<{ name: string; birthDate: string; hideAge?: boolean }> = [];

  // For new widgets
  let pendingDocsCount = 0;
  let pendingDocs: any[] = [];
  let incompleteCount = 0;
  let incompletePersonnel: any[] = [];
  let missingDocsCount = 0;
  let missingDocsList: any[] = [];
  let pendingComplianceWorkers: any[] = [];
  let criticalLaborAlertsCount = 0;

  if (user) {
    // rls-migrated: lectura de la propia fila de users (RLS: propia) + rol normalizado (ASSISTANT legado => AIRPORT_ASSISTANT)
    const { data: profile } = await supabase
      .from('users').select('company_id, role').eq('id', user.id).single(); // rls-migrated
    const rawRole = String(profile?.role || '').toUpperCase().trim();
    if (rawRole === 'ADMIN' || rawRole === 'HR') {
      const admin = createAdminClient();
      const { count } = await admin
        .from('disciplinary_labor_alerts')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'open')
        .eq('severity', 'critical');
      criticalLaborAlertsCount = count || 0;
    }
    const role = rawRole === 'ASSISTANT' ? 'AIRPORT_ASSISTANT' : rawRole;
    // Roles con acceso RLS a turnos/ausencias/transporte (SAFETY_OFFICER solo ve directorio y documentos operativos)
    const canRoster = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role);
    const canDirectory = canRoster || role === 'SAFETY_OFFICER';

    const companyId = profile?.company_id || 'c0cc0000-0000-0000-0000-000000000000';

    // Tolerante a errores: una sección que falla no debe tumbar todo el dashboard (igual que antes)
    const safe = async <T,>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
      try { return await fn(); } catch (e) { console.error(`[dashboard] ${label}:`, e); return fallback; }
    };
    // Proyecciones del módulo (docs/migrations/phase1a/projections/dashboard.sql)
    const rpcRows = async <T,>(fn: string, args: Record<string, unknown>): Promise<T[]> => {
      const { data, error } = await supabase.rpc(fn, args); // rls-migrated
      if (error) throw new Error(`${fn}: ${error.message}`);
      return (data ?? []) as T[];
    };
    type LeaveStat = { kind: string; leave_count: number; day_count: number };
    const leaveStats = async (start: string, end: string) => {
      const rows = canRoster
        ? await safe('get_dashboard_leave_stats', () => rpcRows<LeaveStat>('get_dashboard_leave_stats', { p_start: start, p_end: end }), [] as LeaveStat[])
        : [];
      const by = (k: string) => rows.find((r) => r.kind === k);
      return {
        sickDays: by('sick')?.day_count ?? 0, sickCount: by('sick')?.leave_count ?? 0,
        vacDays: by('vacation')?.day_count ?? 0, vacCount: by('vacation')?.leave_count ?? 0,
        totalCount: by('non_personal_total')?.leave_count ?? 0,
      };
    };

    // ── 0. Directorio operacional (reemplaza TODAS las lecturas directas de personnel) ──────────────
    const directory = canDirectory
      ? await safe('directorio operacional', () => listOperationalPersonnel(supabase, { onlyActive: false }), [])
      : [];
    const dirById = new Map(directory.map((p) => [p.id, p]));
    const approvedOnboarding = (p: { onboarding_status: string | null }) => p.onboarding_status == null || p.onboarding_status === 'approved';
    const activeInCompany = directory.filter((p) => p.company_id === companyId && p.is_active === true && approvedOnboarding(p));

    // ── 1. Personal total ──────────────────────────────────────────────────
    totalPersonnel = activeInCompany.length;

    if (canRoster) {
      // ── 2. Cobertura de Necesidades Operacionales del Mes Seleccionado ──────
      const [{ data: monthRequirements }, { count: assignedCount }] = await Promise.all([
        supabase
          .from('shift_requirements') // rls-migrated
          .select('required_count')
          .gte('date', monthStart)
          .lte('date', monthEnd),
        supabase
          .from('shift_assignments') // rls-migrated
          .select('id', { count: 'exact', head: true })
          .gte('date', monthStart)
          .lte('date', monthEnd)
      ]);

      totalRequiredSlots = (monthRequirements || []).reduce((sum, r) => sum + (r.required_count || 1), 0);
      totalAssignedSlots = assignedCount || 0;
      coveragePercent = totalRequiredSlots > 0 ? Math.round((totalAssignedSlots / totalRequiredSlots) * 100) : (totalAssignedSlots > 0 ? 100 : 0);
      missingSlots = Math.max(0, totalRequiredSlots - totalAssignedSlots);

      // ── 3. Turnos extra (mes seleccionado vs mes anterior) ───────────────────
      const [{ count: extraCurr }, { count: extraPrev }] = await Promise.all([
        supabase.from('shift_assignments').select('id', { count: 'exact', head: true }) // rls-migrated
          .eq('is_extra', true).gte('date', monthStart).lte('date', monthEnd),
        supabase.from('shift_assignments').select('id', { count: 'exact', head: true }) // rls-migrated
          .eq('is_extra', true).gte('date', prevMonthStart).lte('date', prevMonthEnd),
      ]);
      extraShifts = extraCurr || 0;
      prevExtraShifts = extraPrev || 0;

      // ── 4/5. Licencias médicas y vacaciones (días aprobados): agregados por proyección (sin tipo individual) ──
      const [curStats, prevStats] = await Promise.all([leaveStats(monthStart, monthEnd), leaveStats(prevMonthStart, prevMonthEnd)]);
      sickDays = curStats.sickDays;
      prevSickDays = prevStats.sickDays;
      vacationDays = curStats.vacDays;
      prevVacationDays = prevStats.vacDays;

      // ── 6. Ausencias hoy (para donut y % ausentismo diario). Excluye 'personal' (libres solicitados) ────
      const todayStats = await leaveStats(today, today);
      todayOnVacation = todayStats.vacCount;
      todaySick = todayStats.sickCount;
      onLeaveToday = todayStats.totalCount;
      todayActive = Math.max(0, totalPersonnel - onLeaveToday);
      absencePercent = totalPersonnel > 0 ? Math.round((onLeaveToday / totalPersonnel) * 100) : 0;
    }

    // ── 7. Bajas pendientes de devolución TICA/PCP ──────────────────────────
    pendingDismissals = directory.filter((p) => p.company_id === companyId && p.is_active === false && p.dismissal_status === 'pending').length;

    if (canRoster) {
      // ── 8. Ausencias activas hoy con nombres (excluye personal/libres); tipo médico enmascarado salvo ADMIN/HR ──
      const todayLeaves = (await safe('ausencias de hoy', () => listOperationalLeaves(supabase, { startDate: today, endDate: today, status: 'approved' }), []))
        .filter((l) => l.operational_type !== 'personal');
      activeLeavesPeople = todayLeaves.map((l) => {
        const p = dirById.get(l.personnel_id);
        return {
          name: p ? `${p.first_name} ${p.last_name_father}` : 'Desconocido',
          startDate: l.start_date,
          endDate: l.end_date,
          type: l.operational_type === 'free_request' ? 'other' : l.operational_type,
        };
      });

      // ── 9. Ausentismo final: marcado por supervisor en vista Asistencia (attendance_status='absent') ──
      const { data: absentToday } = await supabase
        .from('shift_assignments').select('personnel_id, attendance_comment') // rls-migrated
        .eq('attendance_status', 'absent').eq('date', today);

      finalAbsentPeople = (absentToday || [])
        .filter((a: any) => a.personnel_id)
        .map((a: any) => {
          const p = dirById.get(a.personnel_id);
          return {
            name: p ? `${p.first_name} ${p.last_name_father}` : 'Desconocido',
            comment: a.attendance_comment || 'sin motivo'
          };
        }) as any[];

      // ── 10. Ausentismo final del mes seleccionado: agrupado por persona ─────
      const { data: monthAbsentRaw } = await supabase
        .from('shift_assignments').select('personnel_id') // rls-migrated
        .eq('attendance_status', 'absent')
        .gte('date', monthStart).lte('date', monthEnd);

      const noShowCountMap = new Map<string, number>();
      (monthAbsentRaw || []).forEach((ca: any) => {
        if (ca.personnel_id) {
          noShowCountMap.set(ca.personnel_id, (noShowCountMap.get(ca.personnel_id) || 0) + 1);
        }
      });
      monthlyFinalAbsences = [...noShowCountMap.keys()]
        .map((id) => {
          const p = dirById.get(id);
          return {
            name: p ? `${p.first_name} ${p.last_name_father}` : 'Desconocido',
            count: noShowCountMap.get(id) || 1,
          };
        })
        .sort((a, b) => b.count - a.count);

      // ── 11. Transportes (diarios y pendientes acumulados) ───────────────────
      const todayStr = format(
        new Date(new Date().toLocaleString("en-US", { timeZone: "America/Santiago" })),
        'yyyy-MM-dd'
      );

      const [
        { count: ownCount },
        { count: companyCount },
        { count: pendingTransCount },
        { data: pendingDatesData }
      ] = await Promise.all([
        supabase.from('transport_requests').select('id', { count: 'exact', head: true }) // rls-migrated
          .eq('transport_type', 'PROPIO')
          .eq('date', todayStr),
        supabase.from('transport_requests').select('id', { count: 'exact', head: true }) // rls-migrated
          .neq('transport_type', 'PROPIO')
          .neq('transport_type', 'PENDIENTE')
          .eq('date', todayStr),
        supabase.from('transport_requests').select('id', { count: 'exact', head: true }) // rls-migrated
          .eq('transport_type', 'PENDIENTE'),
        supabase.from('transport_requests') // rls-migrated
          .select('date')
          .eq('transport_type', 'PENDIENTE')
          .order('date', { ascending: false })
      ]);

      ownTransport = ownCount || 0;
      companyTransport = companyCount || 0;
      pendingTransports = pendingTransCount || 0;
      pendingDates = Array.from(new Set(pendingDatesData?.map(d => d.date) || [])) as string[];

      // ── 12. Cambios de turno post-publicación (mes seleccionado) ────────────
      const { data: auditRows } = await supabase
        .from('roster_audit_logs') // rls-migrated
        .select('id, was_published')
        .gte('date', monthStart)
        .lte('date', monthEnd)
        .eq('was_published', true);
      manualChanges = (auditRows || []).length;

      // ── 13. Solicitudes pendientes ──────────────────────────────────────────
      const pendingLeaves = await safe('solicitudes pendientes', () => listOperationalLeaves(supabase, { status: 'pending' }), []);
      pendingRequests = pendingLeaves.length;
    }

    if (canDirectory) {
      // ── 14. Cumpleaños del mes seleccionado: proyección limitada (nombre + día/mes, SIN año) ──────────
      type BirthdayRow = { personnel_id: string; first_name: string; last_name_father: string; birth_month: number; birth_day: number };
      const birthdays = await safe('cumpleaños', () => rpcRows<BirthdayRow>('get_dashboard_birthdays', { p_month: selectedDate.getMonth() + 1 }), [] as BirthdayRow[]);
      birthdayPeople = birthdays.map((b) => ({
        name: `${b.first_name} ${b.last_name_father}`,
        // Año ficticio (bisiesto) solo para formatear día/mes; la tarjeta no muestra edad (hideAge)
        birthDate: `2000-${String(b.birth_month).padStart(2, '0')}-${String(b.birth_day).padStart(2, '0')}`,
        hideAge: true,
      }));

      // ── 15. Documentos por validar (sin unión embebida a personnel: documentos + directorio) ──────────
      const { data: pendingDocRows } = await supabase
        .from('documents') // rls-migrated
        .select('id, type, personnel_id, uploaded_at')
        .eq('status', 'PENDING')
        .order('uploaded_at', { ascending: false });
      const activeCompanyIds = new Set(directory.filter((p) => p.company_id === companyId && p.is_active === true).map((p) => p.id));
      const pendingForCompany = (pendingDocRows || []).filter((d: any) => activeCompanyIds.has(d.personnel_id));
      pendingDocsCount = pendingForCompany.length;
      pendingDocs = pendingForCompany.slice(0, 5).map((d: any) => {
        const p = dirById.get(d.personnel_id)!;
        return { id: d.id, type: d.type, personnel: { id: p.id, first_name: p.first_name, last_name_father: p.last_name_father, is_active: p.is_active, company_id: p.company_id } };
      });

      // ── 16/17. Fichas incompletas y documentos por subir: proyección de cumplimiento (solo banderas/nombres) ──
      type ComplianceRow = { personnel_id: string; profile_incomplete: boolean; missing_doc_names: string[] };
      const compliance = await safe('cumplimiento', () => rpcRows<ComplianceRow>('get_dashboard_compliance', { p_company_id: companyId }), [] as ComplianceRow[]);
      const complianceDetailed: Array<{ c: ComplianceRow; p: OperationalPerson }> = [];
      for (const c of compliance) {
        const p = dirById.get(c.personnel_id);
        if (p) complianceDetailed.push({ c, p });
      }

      const incomplete = complianceDetailed
        .filter((x) => x.c.profile_incomplete)
        .sort((a, b) => a.p.first_name.localeCompare(b.p.first_name));
      incompleteCount = incomplete.length;
      incompletePersonnel = incomplete.slice(0, 5).map((x) => ({ id: x.p.id, first_name: x.p.first_name, last_name_father: x.p.last_name_father, rut: x.p.rut }));

      const missingList: any[] = [];
      for (const { c, p } of complianceDetailed) {
        const names = c.missing_doc_names || [];
        if (names.length > 0) {
          missingList.push({ personnel: { id: p.id, first_name: p.first_name, last_name_father: p.last_name_father, email: p.email, rut: p.rut, phone: p.phone }, missingCount: names.length, documentNames: names });
        }
        if (c.profile_incomplete || names.length > 0) {
          pendingComplianceWorkers.push({
            id: p.id,
            first_name: p.first_name,
            last_name_father: p.last_name_father,
            email: p.email || '',
            rut: p.rut || '',
            phone: p.phone || '',
            hasIncompleteProfile: c.profile_incomplete,
            missingDocs: names
          });
        }
      }
      missingList.sort((a, b) => b.missingCount - a.missingCount);
      missingDocsCount = missingList.length;
      missingDocsList = missingList.slice(0, 5);
    }

    // ── 18. Evolución mensual (6 meses hasta el mes seleccionado) ───────────
    if (canRoster) {
      const months = [];
      for (let i = 5; i >= 0; i--) {
        const d = subMonths(selectedDate, i);
        const mStart = format(startOfMonth(d), 'yyyy-MM-dd');
        const mEnd = format(endOfMonth(d), 'yyyy-MM-dd');
        const label = d.toLocaleDateString('es-CL', { month: 'short' });

        const [{ count: mExtra }, mStats, { count: mAbsent }] = await Promise.all([
          supabase.from('shift_assignments').select('id', { count: 'exact', head: true }) // rls-migrated
            .eq('is_extra', true).gte('date', mStart).lte('date', mEnd),
          leaveStats(mStart, mEnd),
          supabase.from('shift_assignments').select('id', { count: 'exact', head: true }) // rls-migrated
            .eq('attendance_status', 'absent')
            .gte('date', mStart).lte('date', mEnd),
        ]);

        months.push({
          month: label.charAt(0).toUpperCase() + label.slice(1),
          extras: mExtra || 0,
          licencias: mStats.sickDays,
          vacaciones: mStats.vacDays,
          ausentismo_final: mAbsent || 0,
        });
      }
      monthlyData = months;
    }
  }

  // ── Trend helpers ─────────────────────────────────────────────────────────────
  const trendValue = (curr: number, prev: number, lowerIsBetter = false) => {
    if (prev === 0) return undefined;
    const pct = Math.round(Math.abs(((curr - prev) / prev) * 100));
    const isUp = curr > prev;
    const positive = lowerIsBetter ? curr <= prev : curr >= prev;
    return { value: pct, label: 'vs mes anterior', positive, isUp };
  };

  // ── Greeting ──────────────────────────────────────────────────────────────────
  const santiagoHour = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Santiago" })).getHours();
  const greeting = santiagoHour < 12 ? 'Buenos Días' : santiagoHour < 18 ? 'Buenas Tardes' : 'Buenas Noches';
  const dateStr = now.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{greeting}</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Resumen operacional — {dateStr}
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <DashboardMonthSelector currentMonthStr={selectedMonthStr} />
          <div className="shrink-0">
            <BulkReminderButton people={pendingComplianceWorkers} />
          </div>
        </div>
      </div>

      {criticalLaborAlertsCount > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-100">
          <div className="flex items-center gap-2.5 text-sm font-medium">
            <AlertTriangle className="h-5 w-5 shrink-0 text-rose-600 dark:text-rose-400" />
            <span>
              Atención: hay <strong>{criticalLaborAlertsCount}</strong> alerta{criticalLaborAlertsCount !== 1 ? 's' : ''} laboral{criticalLaborAlertsCount !== 1 ? 'es' : ''} crítica{criticalLaborAlertsCount !== 1 ? 's' : ''} pendiente{criticalLaborAlertsCount !== 1 ? 's' : ''} de revisión en Gestión Disciplinaria.
            </span>
          </div>
          <Link
            href="/disciplinary"
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 transition-colors shrink-0"
          >
            Revisar alertas →
          </Link>
        </div>
      )}

      {/* ── Cobertura de Necesidades del Mes Seleccionado ── */}
      <NeedsCoverageCard
        totalRequired={totalRequiredSlots}
        totalAssigned={totalAssignedSlots}
        coveragePercent={coveragePercent}
        missingSlots={missingSlots}
        monthLabel={selectedMonthLabelCap}
        monthStr={selectedMonthStr}
      />

      {/* ── Fila 1: KPIs principales del mes ── */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {isSelectedCurrentMonth ? 'Este mes' : `Estadísticas de ${selectedMonthLabelCap}`}
          </p>
          <span className="text-xs font-bold text-slate-500">
            {selectedMonthLabelCap}
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            title="Turnos Extra"
            value={extraShifts}
            subtitle={isSelectedCurrentMonth ? 'Mes actual' : selectedMonthLabelCap}
            icon={Star}
            trend={trendValue(extraShifts, prevExtraShifts, true)}
            iconClassName="bg-amber-100 text-amber-600 dark:bg-amber-900/30 dark:text-amber-400"
          />
          <StatCard
            title="Días Licencia Médica"
            value={sickDays}
            subtitle="Días aprobados"
            icon={CalendarOff}
            trend={trendValue(sickDays, prevSickDays, true)}
            iconClassName="bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
          />
          <StatCard
            title="Días Vacaciones"
            value={vacationDays}
            subtitle="Días aprobados"
            icon={Plane}
            trend={trendValue(vacationDays, prevVacationDays, false)}
            iconClassName="bg-sky-100 text-sky-600 dark:bg-sky-900/30 dark:text-sky-400"
          />
          <StatCard
            title="Ausentismo Final Hoy"
            value={`${finalAbsentPeople.length}`}
            subtitle={`${finalAbsentPeople.length} persona${finalAbsentPeople.length !== 1 ? 's' : ''} no presentó`}
            icon={Users}
            iconClassName={`${finalAbsentPeople.length > 0 ? 'bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400' : 'bg-slate-100 text-slate-500'}`}
          />
        </div>
      </div>

      {/* ── Fila 2: KPIs secundarios / Operaciones ── */}
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">Operaciones</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
          <StatCard
            title="Transporte Propio"
            value={ownTransport}
            subtitle="Solicitudes hoy"
            icon={Car}
            iconClassName="bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400"
          />
          <StatCard
            title="Transporte Empresa"
            value={companyTransport}
            subtitle="Solicitudes hoy"
            icon={Bus}
            iconClassName="bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400"
          />
          <PendingTransportsCard
            count={pendingTransports}
            dates={pendingDates}
          />
          <StatCard
            title="Cambios de Turno"
            value={manualChanges}
            subtitle={manualChanges === 0 ? "0 reasignaciones post-publicación" : `${manualChanges} cambio${manualChanges !== 1 ? 's' : ''} post-publicación`}
            icon={GitCompare}
            iconClassName="bg-indigo-100 text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-400"
          />
          <StatCard
            title="Solicitudes Ausencia"
            value={pendingRequests}
            subtitle="Por aprobar"
            icon={CalendarOff}
            iconClassName={`${pendingRequests > 0 ? 'bg-amber-100 text-amber-600 dark:bg-amber-900/30 dark:text-amber-400' : 'bg-slate-100 text-slate-500'}`}
          />
          <StatCard
            title="Bajas Pendientes"
            value={pendingDismissals}
            subtitle="Devoluciones DGAC"
            icon={UserMinus}
            iconClassName={`${pendingDismissals > 0 ? 'bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400' : 'bg-slate-100 text-slate-500'}`}
          />
        </div>
      </div>

      {/* ── Gráficos ── */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
        <div className="lg:col-span-3">
          <MonthlyEvolutionChart data={monthlyData} />
        </div>
        <div className="lg:col-span-2">
          <AbsenceDonut
            active={todayActive}
            vacation={todayOnVacation}
            sick={todaySick}
            total={totalPersonnel}
          />
        </div>
      </div>

      {/* ── Fila: Documentos por Validar, Fichas Incompletas y Documentos por Subir ── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <PendingDocsCard count={pendingDocsCount} docs={pendingDocs} />
        <IncompleteProfilesCard count={incompleteCount} people={incompletePersonnel} />
        <MissingDocsCard count={missingDocsCount} people={missingDocsList} />
      </div>

      {/* ── Fila: Ausencias Hoy, Cumpleaños + Ausentismo Final del Mes ── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <ActiveLeavesCard people={activeLeavesPeople} finalAbsences={finalAbsentPeople} />
        <BirthdaysCard people={birthdayPeople} />
        <MonthlyFinalAbsencesCard
          people={monthlyFinalAbsences}
          monthLabel={selectedMonthLabelCap}
        />
      </div>
    </div>
  );
}
