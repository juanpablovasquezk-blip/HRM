'use server';

import { requireActionAuth } from '@/lib/auth/action-guard';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Informe de inasistencias — proyección operacional ejecutada en el SERVIDOR (Fase 1A).
 *
 * Antes la página consultaba shift_assignments ⋈ personnel y leaves directamente desde el navegador. Con RLS de 1A.1,
 * SUPERVISOR/AIRPORT_ASSISTANT no ven personnel/leaves con el cliente de usuario, por lo que el informe saldría vacío.
 * Aquí el rol se valida con la guardia autoritativa (public.users) y se leen SOLO columnas operacionales:
 *  - personnel: id, nombres, RUT, company_id (las mismas que expone get_operational_personnel);
 *  - leaves: personnel_id y fechas de licencias APROBADAS (jamás type/reason: reserva médica y administrativa).
 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AbsenceReportResult {
  success: boolean;
  error?: string;
  records?: any[];
  hiddenCount?: number;
}

export async function getAbsenceReportData(params: {
  startDate: string;
  endDate: string;
  companyId: string;
}): Promise<AbsenceReportResult> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'] });
    if (!auth.ok) return { success: false, error: auth.error };

    const { startDate, endDate, companyId } = params;
    if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) return { success: false, error: 'Rango de fechas no válido.' };
    if (companyId !== 'all' && !UUID_RE.test(companyId)) return { success: false, error: 'Empresa no válida.' };

    const admin = createAdminClient();

    let query = admin
      .from('shift_assignments')
      .select(`
        id,
        date,
        is_extra,
        attendance_comment,
        attendance_updated_by,
        personnel:personnel!inner(
          id,
          first_name,
          last_name_father,
          rut,
          company_id,
          company:companies(name)
        ),
        shift:shifts(name, start_time, end_time),
        area:areas(name),
        position:positions(name)
      `)
      .eq('attendance_status', 'absent')
      .gte('date', startDate)
      .lte('date', endDate);

    if (companyId !== 'all') {
      query = query.eq('personnel.company_id', companyId);
    }

    const { data, error } = await query;
    if (error) throw error;
    if (!data || data.length === 0) return { success: true, records: [], hiddenCount: 0 };

    const rows = data as any[];
    const personnelIds = Array.from(new Set(rows.map((d) => d.personnel?.id).filter(Boolean))) as string[];

    let approvedLeaves: Array<{ personnel_id: string; start_date: string; end_date: string }> = [];
    if (personnelIds.length > 0) {
      const { data: leaves, error: leavesError } = await admin
        .from('leaves')
        .select('personnel_id, start_date, end_date') // sin type ni reason
        .eq('status', 'approved')
        .in('personnel_id', personnelIds)
        .lte('start_date', endDate)
        .gte('end_date', startDate);
      if (leavesError) throw leavesError;
      approvedLeaves = (leaves || []) as typeof approvedLeaves;
    }

    const supervisorIds = Array.from(new Set(rows.map((d) => d.attendance_updated_by).filter(Boolean))) as string[];
    const supervisorMap = new Map<string, string>();
    if (supervisorIds.length > 0) {
      const { data: supervisors } = await admin.from('users').select('id, full_name').in('id', supervisorIds);
      supervisors?.forEach((s: any) => supervisorMap.set(s.id, s.full_name || 'Desconocido'));
    }

    const formatted = rows
      .map((item) => ({
        ...item,
        supervisorName: item.attendance_updated_by
          ? supervisorMap.get(item.attendance_updated_by) || 'Desconocido'
          : 'No registrado',
      }))
      .filter(
        (item) =>
          !approvedLeaves.some(
            (l) => l.personnel_id === item.personnel.id && l.start_date <= item.date && l.end_date >= item.date
          )
      );

    formatted.sort((a, b) => b.date.localeCompare(a.date));
    return { success: true, records: formatted, hiddenCount: rows.length - formatted.length };
  } catch (err: any) {
    console.error('Error in getAbsenceReportData:', err);
    return { success: false, error: err.message || 'Error al consultar inasistencias.' };
  }
}
