'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { reportDeps } from '../report-deps';
import { fetchBonosReport, searchPersonnelDirectory } from '../report-queries';

export interface BonosReportFilters {
  from: string;
  to: string;
  companyId?: string;
}

export async function getBonosReportData(
  filters: BonosReportFilters,
  testHooks?: { supabase?: any }
) {
  const isIsolatedTest =
    process.env.ROSTER_ISOLATED_TEST === 'true' && Boolean(testHooks?.supabase);
  if (!isIsolatedTest) {
    const auth = await requireActionAuth({ permission: 'viewReports' });
    if (!auth.ok) {
      throw new Error(auth.error);
    }
    const supabase = await createClient();
    // rls-migrated: proyecciones operacionales y consultas separadas vÃ­a report-queries
    return fetchBonosReport(supabase, reportDeps, filters);
  }

  const testDb = testHooks!.supabase;
  const { from, to, companyId } = filters;

  // 1. Fetch extra shifts (is_extra = true)
  let queryShifts = testDb
    .from('shift_assignments')
    .select(`
      id, date, status, is_extra, paid_month, personnel_id,
      personnel:personnel_id (
        id, first_name, last_name_father, last_name_mother, rut, company_id,
        company:companies!personnel_company_id_fkey(name)
      ),
      area:area_id (name),
      position:position_id (name),
      shift:shift_id (name, start_time, end_time)
    `)
    .eq('is_extra', true)
    .neq('status', 'cancelled')
    .or('attendance_status.is.null,attendance_status.neq.absent')
    .gte('date', from)
    .lte('date', to);

  if (companyId) {
    queryShifts = queryShifts.eq('personnel.company_id', companyId);
  }

  const { data: shifts, error: shiftsError } = await queryShifts.order('date', { ascending: true });

  if (shiftsError) {
    console.error('Error fetching shifts for bonos report:', shiftsError);
    return { error: shiftsError.message };
  }

  // 2. Fetch personal transports (transport_type = 'PROPIO')
  let queryTransports = testDb
    .from('transport_requests')
    .select(`
      id, date, type, transport_type, paid_month, observations, personnel_id,
      personnel:personnel_id (
        id, first_name, last_name_father, last_name_mother, rut, company_id,
        company:companies!personnel_company_id_fkey(name)
      ),
      assignment:shift_assignments!transport_requests_assignment_id_fkey (
        id,
        shift:shifts!shift_assignments_shift_id_fkey (name, start_time, end_time),
        area:areas (name),
        position:positions (name)
      )
    `)
    .eq('transport_type', 'PROPIO')
    .gte('date', from)
    .lte('date', to);

  if (companyId) {
    queryTransports = queryTransports.eq('personnel.company_id', companyId);
  }

  const { data: transports, error: transportsError } = await queryTransports.order('date', { ascending: true });

  if (transportsError) {
    console.error('Error fetching transports for bonos report:', transportsError);
    return { error: transportsError.message };
  }

  // 3. Fetch bonuses from bonus_records (active) with fallback to special_bonuses
  let specialBonuses: any[] = [];
  try {
    let queryBonusRecords = testDb
      .from('bonus_records')
      .select(`
        id, date, amount, ot_number, observations, paid_month, personnel_id, created_by, created_at, status,
        bonus_type:bonus_types (name, code),
        personnel:personnel_id (
          id, first_name, last_name_father, last_name_mother, rut, company_id,
          company:companies!personnel_company_id_fkey(name)
        )
      `)
      .eq('status', 'active')
      .gte('date', from)
      .lte('date', to);

    if (companyId) {
      queryBonusRecords = queryBonusRecords.eq('personnel.company_id', companyId);
    }

    const { data: bRecords, error: bError } = await queryBonusRecords.order('date', { ascending: true });

    if (!bError && bRecords) {
      specialBonuses = bRecords.map((r: any) => {
        const code = (r.bonus_type?.code || '').toUpperCase();
        const isOt = code === 'STALL' || code === 'DERRAME' || Boolean(r.ot_number);
        return {
          id: r.id,
          date: r.date,
          amount: r.amount,
          code: code || 'ESPECIAL',
          bonus_type_name: r.bonus_type?.name || 'Bono Especial',
          ot_number: r.ot_number || null,
          observations: r.observations || null,
          is_ot_bonus: isOt,
          reason: `${r.bonus_type?.name || 'Bono'}${r.ot_number ? ` [OT: ${r.ot_number}]` : ''}${r.observations ? ` - ${r.observations}` : ''}`,
          paid_month: r.paid_month,
          personnel_id: r.personnel_id,
          personnel: r.personnel,
          created_by: r.created_by,
          created_at: r.created_at,
        };
      });
    } else {
      // Fallback a special_bonuses
      let querySpecialBonuses = testDb
        .from('special_bonuses')
        .select(`
          id, date, reason, amount, paid_month, personnel_id, created_by, created_at,
          personnel:personnel_id (
            id, first_name, last_name_father, last_name_mother, rut, company_id,
            company:companies!personnel_company_id_fkey(name)
          )
        `)
        .gte('date', from)
        .lte('date', to);

      if (companyId) {
        querySpecialBonuses = querySpecialBonuses.eq('personnel.company_id', companyId);
      }

      const { data: legacySpecials } = await querySpecialBonuses.order('date', { ascending: true });
      specialBonuses = (legacySpecials || []).map((b: any) => ({
        ...b,
        code: 'ESPECIAL',
        bonus_type_name: 'Bono Especial',
        ot_number: null,
        observations: null,
        is_ot_bonus: false,
      }));
    }
  } catch (err) {
    console.error('Error fetching bonuses for report:', err);
  }

  return {
    shifts: shifts || [],
    transports: transports || [],
    specialBonuses: specialBonuses || []
  };
}

export async function updateShiftPaidMonth(id: string, paidMonth: string | null) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const { error } = await supabase
      // rls-migrated
      .from('shift_assignments')
      .update({ paid_month: paidMonth || null })
      .eq('id', id);
    if (error) {
      console.error('Error updating shift paid month:', error);
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function updateTransportPaidMonth(id: string, paidMonth: string | null) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const { error } = await supabase
      // rls-migrated
      .from('transport_requests')
      .update({ paid_month: paidMonth || null })
      .eq('id', id);
    if (error) {
      console.error('Error updating transport paid month:', error);
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function bulkUpdatePaidMonth(
  shiftIds: string[],
  transportIds: string[],
  specialBonusIds: string[],
  paidMonth: string | null
) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const value = paidMonth || null;
    let shiftSuccess = true;
    let transportSuccess = true;
    let bonusSuccess = true;
    let errorMsg = '';

    if (shiftIds.length > 0) {
      const { error } = await supabase
        // rls-migrated: managePersonnel es solo ADMIN/HR (RLS permite UPDATE)
        .from('shift_assignments')
        .update({ paid_month: value })
        .in('id', shiftIds);
      if (error) {
        shiftSuccess = false;
        errorMsg += `Shifts error: ${error.message}. `;
      }
    }

    if (transportIds.length > 0) {
      const { error } = await supabase
        // rls-migrated: managePersonnel es solo ADMIN/HR (RLS permite UPDATE)
        .from('transport_requests')
        .update({ paid_month: value })
        .in('id', transportIds);
      if (error) {
        transportSuccess = false;
        errorMsg += `Transports error: ${error.message}. `;
      }
    }

    if (specialBonusIds.length > 0) {
      // Actualizar en bonus_records
      await supabase
        // rls-migrated: managePersonnel es solo ADMIN/HR (RLS permite UPDATE)
        .from('bonus_records')
        .update({ paid_month: value, updated_at: new Date().toISOString() })
        .in('id', specialBonusIds)
        .neq('status', 'voided');

      // Actualizar tambiÃ©n en special_bonuses para consistencia histÃ³rica
      const { error } = await supabase
        // rls-migrated: managePersonnel es solo ADMIN/HR (RLS permite UPDATE)
        .from('special_bonuses')
        .update({ paid_month: value })
        .in('id', specialBonusIds);

      if (error && error.code !== 'PGRST205') {
        bonusSuccess = false;
        errorMsg += `Special bonuses error: ${error.message}.`;
      }
    }

    if (!shiftSuccess || !transportSuccess || !bonusSuccess) {
      return { success: false, error: errorMsg };
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function createSpecialBonus(data: { personnel_id: string; date: string; reason: string; amount: number }) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    // rls-migrated
    const { error } = await supabase.from('special_bonuses').insert({
      ...data,
      created_by: auth.userId
    });

    if (error) {
      console.error('Error creating special bonus:', error);
      return { success: false, error: error.message };
    }
    
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function updateSpecialBonus(id: string, data: { date?: string; reason?: string; amount?: number }) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();

    // Prevent editing liquidated bonuses
    const { data: existing } = await supabase
      // rls-migrated
      .from('special_bonuses')
      .select('paid_month')
      .eq('id', id)
      .single();

    if (existing?.paid_month) {
      return { success: false, error: 'No se puede modificar un bono que ya fue liquidado.' };
    }

    const { error } = await supabase
      // rls-migrated
      .from('special_bonuses')
      .update(data)
      .eq('id', id);
      
    if (error) {
      console.error('Error updating special bonus:', error);
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function deleteSpecialBonus(id: string) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();

    // Prevent deleting liquidated bonuses
    const { data: existing } = await supabase
      // rls-migrated
      .from('special_bonuses')
      .select('paid_month')
      .eq('id', id)
      .single();

    if (existing?.paid_month) {
      return { success: false, error: 'No se puede eliminar un bono que ya fue liquidado.' };
    }

    const { error } = await supabase
      // rls-migrated
      .from('special_bonuses')
      .delete()
      .eq('id', id);
      
    if (error) {
      console.error('Error deleting special bonus:', error);
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function updateSpecialBonusPaidMonth(id: string, paidMonth: string | null) {
  try {
    const auth = await requireActionAuth({ permission: 'managePersonnel' });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const supabase = await createClient();
    const { error } = await supabase
      // rls-migrated
      .from('special_bonuses')
      .update({ paid_month: paidMonth || null })
      .eq('id', id);
      
    if (error) {
      console.error('Error updating special bonus paid month:', error);
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function searchPersonnel(query: string) {
  try {
    const auth = await requireActionAuth({ permission: 'viewReports' });
    if (!auth.ok) {
      return { error: auth.error };
    }

    const supabase = await createClient();
    // rls-migrated: bÃºsqueda sobre proyecciÃ³n operacional de personal (sin .or() ni embebidos)
    const data = await searchPersonnelDirectory(supabase, reportDeps, query);
    return { data };
  } catch (err: any) {
    return { error: err.message };
  }
}
