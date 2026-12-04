'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { parseISO, format, addDays, subDays } from 'date-fns';
import type { ShiftAssignmentWithDetails, PersonnelWithDetails, ShiftRequirementWithDetails, Position, Shift } from '@/types/database';
import { fetchDailyOperationalData } from '@/lib/shifts/daily-operational-data';
import { generateTransportRequestsForDate } from '@/lib/transport/generate-requests';
import { validatePersonnelAvailabilityForDates } from '../actions';
import {
  enqueueAssignmentGeoVictoriaSync,
  enqueueDailyPlanGeoVictoriaSync,
  getGeoVictoriaDailySyncStatus,
  processGeoVictoriaOutbox,
} from '@/lib/geovictoria/sync-engine';

function safeRevalidateDaily() {
  if (process.env.ROSTER_ISOLATED_TEST !== 'true') {
    revalidatePath('/shifts/daily');
  }
}

export async function updateAssignmentShift(assignmentId: string, shiftId: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();
  const { data: existing } = await supabase
    .from('shift_assignments')
    .select('id, is_extra')
    .eq('id', assignmentId)
    .maybeSingle();

  const { error } = await supabase
    .from('shift_assignments')
    .update({
      shift_id: shiftId,
      is_manual: true,
      ...(existing?.is_extra ? {} : { is_confirmed: false }),
      geov_roster_downloaded_at: null,
    })
    .eq('id', assignmentId);

  if (error) return { success: false, error: error.message };
  safeRevalidateDaily();
  return { success: true };
}

export async function updateAssignmentDetails(
  assignmentId: string,
  shiftId: string,
  positionId: string,
  areaId: string
) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();

  // Fetch existing assignment for audit log
  const { data: existing } = await supabase
    .from('shift_assignments')
    .select('id, personnel_id, date, shift_id, is_published, is_extra')
    .eq('id', assignmentId)
    .single();

  if (existing && existing.shift_id !== shiftId) {
    try {
      await supabase.from('roster_audit_logs').insert({
        assignment_id: existing.id,
        personnel_id: existing.personnel_id,
        date: existing.date,
        previous_shift_id: existing.shift_id,
        new_shift_id: shiftId,
        was_published: existing.is_published === true,
        reason: 'Cambio rápido desde planificación diaria',
      });
    } catch (auditErr) {
      console.warn('[updateAssignmentDetails] Error inserting audit log:', auditErr);
    }
  }

  const { error } = await supabase
    .from('shift_assignments')
    .update({ 
      shift_id: shiftId,
      position_id: positionId,
      area_id: areaId,
      is_manual: true,
      is_validated: true,
      is_published: true,
      ...(existing?.is_extra ? {} : { is_confirmed: false }),
      geov_roster_downloaded_at: null,
    })
    .eq('id', assignmentId);

  if (error) return { success: false, error: error.message };
  revalidatePath('/shifts/daily');
  revalidatePath('/shifts/roster');
  return { success: true };
}


/**
 * Fetch all data for the daily operational view
 */
export async function getDailyOperationalData(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) {
    return { error: auth.error };
  }

  return fetchDailyOperationalData(date);
}


function getShiftInterval(dateStr: string, startTime: string, endTime: string): { start: Date; end: Date } | null {
  if (!dateStr || !startTime || !endTime) return null;
  const cleanStart = startTime.trim();
  const cleanEnd = endTime.trim();
  try {
    const start = new Date(`${dateStr}T${cleanStart}`);
    let end = new Date(`${dateStr}T${cleanEnd}`);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return null;
    }
    if (end <= start) {
      const parsedDate = parseISO(dateStr);
      const nextDayStr = format(addDays(parsedDate, 1), 'yyyy-MM-dd');
      end = new Date(`${nextDayStr}T${cleanEnd}`);
    }
    return { start, end };
  } catch (e) {
    return null;
  }
}

/**
 * Find personnel available for an extra shift on a specific date
 * Filters out those who already have a shift or are on leave.
 */
export async function getAvailableForExtra(date: string, positionId: string, extraShiftId?: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { error: auth.error };

  const supabase = createAdminClient();

  // 1. Get all personnel qualified for this position
  const { data: personnel, error: pErr } = await supabase
    .from('personnel')
    .select('*')
    .eq('is_active', true)
    .or(`main_position.eq.${positionId},secondary_positions.cs.{${positionId}}`);

  if (pErr) return { error: pErr.message };

  // Get details of the extra shift if ID is provided
  let extraShift: any = null;
  if (extraShiftId) {
    const { data: esData } = await supabase
      .from('shifts')
      .select('id, name, start_time, end_time')
      .eq('id', extraShiftId)
      .single();
    extraShift = esData;
  }

  // 2. Get all assignments and leaves for this day
  const { data: busyLeaves } = await supabase
    .from('leaves')
    .select('personnel_id')
    .lte('start_date', date)
    .gte('end_date', date)
    .eq('status', 'approved');

  const leaveIds = new Set((busyLeaves || []).map(l => l.personnel_id));

  // Exclude personnel on approved leave
  const available = (personnel || []).filter(p => {
    if (p.termination_date && date > p.termination_date) return false;
    return !leaveIds.has(p.id);
  });

  if (available.length === 0) return { data: [] };

  const yesterday = format(subDays(parseISO(date), 1), 'yyyy-MM-dd');
  const tomorrow = format(addDays(parseISO(date), 1), 'yyyy-MM-dd');

  // 3. Get all assignments for the 3-day window for the available personnel
  const { data: allAssignments } = await supabase
    .from('shift_assignments')
    .select('personnel_id, date, shift:shifts(id, name, start_time, end_time)')
    .in('personnel_id', available.map(p => p.id))
    .in('date', [yesterday, date, tomorrow])
    .neq('status', 'cancelled');

  // Create a map to store current assignments for this day
  const assignmentMap = new Map<string, string>();
  if (allAssignments) {
    allAssignments.forEach(a => {
      if (a.date === date) {
        const shiftData: any = Array.isArray(a.shift) ? a.shift[0] : a.shift;
        if (shiftData?.name) {
          assignmentMap.set(a.personnel_id, shiftData.name);
        }
      }
    });
  }

  const results = available.map(p => {
    const warnings: string[] = [];
    let isOverlapping = false;
    let overlappingShiftName: string | null = null;
    
    // Find all assignments for this person in the 3-day window
    const pAssignments = allAssignments?.filter(s => s.personnel_id === p.id) || [];
    
    // Check if worked yesterday night (fatigue check)
    const yestShift = pAssignments.find(s => s.date === yesterday);
    if (yestShift && yestShift.shift) {
       const shiftData: any = Array.isArray(yestShift.shift) ? yestShift.shift[0] : yestShift.shift;
       if (shiftData?.start_time) {
         const startHour = parseInt(shiftData.start_time.split(':')[0], 10);
         if (startHour >= 20 || startHour < 4) {
           warnings.push('Trabajó anoche (Turno Nocturno)');
         }
       }
    }

    // Check if works tomorrow morning (fatigue check)
    const tomShift = pAssignments.find(s => s.date === tomorrow);
    if (tomShift && tomShift.shift) {
       const shiftData: any = Array.isArray(tomShift.shift) ? tomShift.shift[0] : tomShift.shift;
       if (shiftData?.start_time) {
         const startHour = parseInt(shiftData.start_time.split(':')[0], 10);
         if (startHour < 9) {
           warnings.push('Entra temprano mañana');
         }
       }
    }

    // Check physical overlap with the target extra shift (if extraShift is provided)
    if (extraShift && extraShift.start_time && extraShift.end_time) {
      for (const ass of pAssignments) {
        const assShift: any = Array.isArray(ass.shift) ? ass.shift[0] : ass.shift;
        if (assShift && assShift.start_time && assShift.end_time) {
          const int1 = getShiftInterval(ass.date, assShift.start_time, assShift.end_time);
          const int2 = getShiftInterval(date, extraShift.start_time, extraShift.end_time);
          if (int1 && int2 && int1.start < int2.end && int2.start < int1.end) {
            isOverlapping = true;
            overlappingShiftName = assShift.name;
            break;
          }
        }
      }
    }

    const currentShiftName = assignmentMap.get(p.id) || null;
    const finalAlreadyAssigned = currentShiftName !== null || isOverlapping;
    const finalShiftName = currentShiftName || (overlappingShiftName ? `${overlappingShiftName} (Traslape)` : null);

    return {
      ...p,
      fatigue_warnings: warnings,
      already_assigned: finalAlreadyAssigned,
      current_shift_name: finalShiftName
    };
  });

  // Sort by restriction level:
  // 1. Negros sin símbolo (!already_assigned, no fatigue warnings)
  // 2. Negros con símbolo (!already_assigned, has fatigue warnings)
  // 3. Naranjos sin símbolo (already_assigned, no fatigue warnings)
  // 4. Naranjos con símbolo (already_assigned, has fatigue warnings)
  // Alphabetical within same tier
  results.sort((a, b) => {
    const getTier = (item: typeof a) => {
      const hasWarning = Array.isArray(item.fatigue_warnings) && item.fatigue_warnings.length > 0;
      if (!item.already_assigned && !hasWarning) return 0;
      if (!item.already_assigned && hasWarning) return 1;
      if (item.already_assigned && !hasWarning) return 2;
      return 3;
    };

    const tierA = getTier(a);
    const tierB = getTier(b);

    if (tierA !== tierB) {
      return tierA - tierB;
    }

    const nameA = `${a.first_name || ''} ${a.last_name_father || ''}`.trim();
    const nameB = `${b.first_name || ''} ${b.last_name_father || ''}`.trim();
    return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
  });

  return { data: results };
}

/**
 * Add an extra requirement for a specific day
 */
export async function addExtraRequirement(formData: FormData) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();
  
  const date = formData.get('date') as string;
  const shiftId = formData.get('shift_id') as string;
  const areaId = formData.get('area_id') as string;
  const positionId = formData.get('position_id') as string;
  const count = parseInt(formData.get('count') as string, 10) || 1;

  // 1. Check if an EXTRA requirement already exists for this slot
  const { data: existing } = await supabase
    .from('shift_requirements')
    .select('id, required_count')
    .eq('date', date)
    .eq('shift_id', shiftId)
    .eq('area_id', areaId)
    .eq('position_id', positionId)
    .eq('is_extra', true)
    .maybeSingle();

  if (existing) {
    // Increment the count of the existing extra requirement
    await supabase
      .from('shift_requirements')
      .update({ required_count: existing.required_count + count })
      .eq('id', existing.id);
  } else {
    // Create a new extra requirement
    const { error } = await supabase.from('shift_requirements').insert({
      date,
      shift_id: shiftId,
      area_id: areaId,
      position_id: positionId,
      required_count: count,
      is_extra: true
    });
    if (error) return { success: false, error: error.message };
  }

  safeRevalidateDaily();
  return { success: true };
}

/**
 * Ajusta (por ejemplo -1 ante cancelación de camión por cliente) el requerimiento ordinario del día.
 * Afecta únicamente (date, area_id, position_id, shift_id, is_extra = false) y registra auditoría reversible.
 */
export async function adjustOrdinaryRequirementCount(params: {
  date: string;
  areaId: string;
  positionId: string;
  shiftId: string;
  delta: number;
  reason: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const cleanReason = (params.reason || '').trim();
  if (!cleanReason) {
    return { success: false, error: 'Debe ingresar el motivo del ajuste de requerimiento.' };
  }

  const supabase = createAdminClient();
  const { data: existing, error: fetchErr } = await supabase
    .from('shift_requirements')
    .select('id, required_count')
    .eq('date', params.date)
    .eq('area_id', params.areaId)
    .eq('position_id', params.positionId)
    .eq('shift_id', params.shiftId)
    .eq('is_extra', false)
    .maybeSingle();

  if (fetchErr) return { success: false, error: fetchErr.message };
  if (!existing) return { success: false, error: 'Requerimiento ordinario no encontrado.' };

  const previousCount = Number(existing.required_count || 0);
  const newCount = Math.max(0, previousCount + params.delta);
  if (newCount === previousCount) {
    return { success: false, error: 'El requerimiento no presentó cambios.' };
  }

  if (newCount <= 0) {
    const { error: delErr } = await supabase
      .from('shift_requirements')
      .delete()
      .eq('id', existing.id);
    if (delErr) return { success: false, error: delErr.message };
  } else {
    const { error: updErr } = await supabase
      .from('shift_requirements')
      .update({ required_count: newCount })
      .eq('id', existing.id);
    if (updErr) return { success: false, error: updErr.message };
  }

  const { data: actorUser } = await supabase
    .from('users')
    .select('full_name, email')
    .eq('id', auth.userId)
    .maybeSingle();
  const adjustedByName = actorUser?.full_name || actorUser?.email || auth.email || auth.role;

  await supabase.from('shift_requirement_adjustments').insert({
    date: params.date,
    area_id: params.areaId,
    position_id: params.positionId,
    shift_id: params.shiftId,
    previous_count: previousCount,
    new_count: newCount,
    delta: newCount - previousCount,
    reason: cleanReason,
    adjusted_by: auth.userId,
    adjusted_by_name: adjustedByName,
  });

  safeRevalidateDaily();
  return { success: true, previousCount, newCount };
}

/**
 * Revierte un ajuste previo de requerimiento ordinario en la misma fecha/cargo/turno.
 */
export async function revertOrdinaryRequirementAdjustment(adjustmentId: string, revertReason?: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();
  const { data: adj, error: adjErr } = await supabase
    .from('shift_requirement_adjustments')
    .select('*')
    .eq('id', adjustmentId)
    .maybeSingle();

  if (adjErr) return { success: false, error: adjErr.message };
  if (!adj) return { success: false, error: 'Registro de ajuste no encontrado.' };
  if (adj.reverted_at) return { success: false, error: 'Este ajuste ya fue revertido.' };

  const { data: existing } = await supabase
    .from('shift_requirements')
    .select('id, required_count')
    .eq('date', adj.date)
    .eq('area_id', adj.area_id)
    .eq('position_id', adj.position_id)
    .eq('shift_id', adj.shift_id)
    .eq('is_extra', false)
    .maybeSingle();

  const restoreAmount = Math.abs(Number(adj.delta || 0)) || 1;
  if (existing) {
    const { error: updErr } = await supabase
      .from('shift_requirements')
      .update({ required_count: Number(existing.required_count || 0) + restoreAmount })
      .eq('id', existing.id);
    if (updErr) return { success: false, error: updErr.message };
  } else {
    const { error: insErr } = await supabase
      .from('shift_requirements')
      .insert({
        date: adj.date,
        area_id: adj.area_id,
        position_id: adj.position_id,
        shift_id: adj.shift_id,
        required_count: adj.previous_count > 0 ? adj.previous_count : restoreAmount,
        is_extra: false,
      });
    if (insErr) return { success: false, error: insErr.message };
  }

  await supabase
    .from('shift_requirement_adjustments')
    .update({
      reverted_at: new Date().toISOString(),
      reverted_by: auth.userId,
      revert_reason: (revertReason || 'Reversión manual desde Planificación Diaria').trim(),
    })
    .eq('id', adjustmentId);

  safeRevalidateDaily();
  return { success: true };
}

/**
 * Sincronización idempotente de permisos operacionales pagados (-12) publicados que aún no han sido encolados en GeoVictoria.
 */
export async function syncPendingOperationalLeavesToGeoVictoria(date?: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: 'Solo ADMIN puede sincronizar permisos operacionales pendientes.' };

  const supabase = createAdminClient();
  let query = supabase
    .from('shift_assignments')
    .select('id')
    .eq('operational_leave_paid', true)
    .eq('is_published', true)
    .eq('is_extra', false)
    .neq('status', 'cancelled')
    .is('geov_permisos_downloaded_at', null);

  if (date) query = query.eq('date', date);
  const { data: rows, error } = await query;
  if (error) return { success: false, error: error.message };

  let queued = 0;
  let unchanged = 0;
  for (const row of rows || []) {
    const res = await enqueueAssignmentGeoVictoriaSync(supabase, row.id, auth.userId);
    if (res && 'queued' in res && res.queued) queued += 1;
    else unchanged += 1;
  }

  safeRevalidateDaily();
  return { success: true, total: (rows || []).length, queued, unchanged };
}

/**
 * Assign a person to an extra slot
 */
export async function assignExtraPersonnel(
  date: string,
  shiftId: string,
  areaId: string,
  positionId: string,
  personnelId: string,
  options?: {
    extraTarget?: 'manual' | 'v2_vacancy';
    linkedRequirementId?: string | null;
    testHooks?: {
      supabase?: any;
      skipAvailability?: boolean;
    };
  }
) {
  const isIsolatedTest =
    process.env.ROSTER_ISOLATED_TEST === 'true' && Boolean(options?.testHooks?.supabase);
  if (!isIsolatedTest) {
    const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
    if (!auth.ok) return { success: false, error: auth.error };
  }

  const supabase = isIsolatedTest ? options!.testHooks!.supabase : createAdminClient();
  const persistV2Link = process.env.ROSTER_V2_EXTRA_LINKS === 'true';

  // Validate personnel availability
  if (!isIsolatedTest || !options?.testHooks?.skipAvailability) {
    const validation = await validatePersonnelAvailabilityForDates(personnelId, [date]);
    if (!validation.success) {
      return { success: false, error: validation.error };
    }
  }

  // Check if the extra assignment already exists (could be active or cancelled)
  const selectCols = persistV2Link
    ? 'id, status, area_id, position_id, extra_target, linked_requirement_id'
    : 'id, status';
  const { data: existing } = await supabase
    .from('shift_assignments')
    .select(selectCols)
    .eq('date', date)
    .eq('shift_id', shiftId)
    .eq('personnel_id', personnelId)
    .eq('is_extra', true)
    .maybeSingle();

  const existingRow = existing as
    | {
        id: string;
        status: string;
        area_id?: string;
        position_id?: string;
        extra_target?: 'manual' | 'v2_vacancy' | null;
        linked_requirement_id?: string | null;
      }
    | null;

  if (existingRow) {
    if (existingRow.status === 'cancelled') {
      // Re-activate the cancelled assignment instead of inserting a new one
      console.log(`[assignExtraPersonnel] Reactivating cancelled assignment ${existingRow.id}`);
      const reactivatePayload: Record<string, unknown> = {
        status: 'scheduled',
        area_id: areaId,
        position_id: positionId,
        is_manual: true,
      };
      if (persistV2Link) {
        reactivatePayload.extra_target = options?.extraTarget ?? null;
        reactivatePayload.linked_requirement_id = options?.linkedRequirementId ?? null;
      }
      const { error } = await supabase
        .from('shift_assignments')
        .update(reactivatePayload)
        .eq('id', existingRow.id);
      if (error) return { success: false, error: error.message };
    } else {
      if (persistV2Link) {
        const sameSlot =
          existingRow.area_id === areaId &&
          existingRow.position_id === positionId &&
          (existingRow.extra_target ?? null) === (options?.extraTarget ?? null) &&
          (existingRow.linked_requirement_id ?? null) === (options?.linkedRequirementId ?? null);
        if (!sameSlot) {
          return {
            success: false,
            error:
              'El trabajador ya tiene un turno extra activo en otro cupo para esta fecha y horario; su vínculo original se conserva.',
          };
        }
      }
      console.log(`[assignExtraPersonnel] Already active: ${existingRow.id}`);
    }
    safeRevalidateDaily();
    return { success: true };
  }

  const insertPayload: Record<string, unknown> = {
    date,
    shift_id: shiftId,
    area_id: areaId,
    position_id: positionId,
    personnel_id: personnelId,
    is_extra: true,
    is_manual: true,
    status: 'scheduled',
  };
  if (persistV2Link && options?.extraTarget) {
    insertPayload.extra_target = options.extraTarget;
    insertPayload.linked_requirement_id = options.linkedRequirementId ?? null;
  }

  const { error } = await supabase.from('shift_assignments').insert(insertPayload);

  if (error) {
    console.error(`[assignExtraPersonnel] Insert error: ${error.message}`);
    return { success: false, error: error.message };
  }

  safeRevalidateDaily();
  return { success: true };
}

/**
 * Confirm the daily plan (sets is_confirmed = true for all assignments of that day)
 */
export async function confirmDailyPlan(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();

  const { error } = await supabase
    .from('shift_assignments')
    .update({ is_confirmed: true })
    .eq('date', date);

  if (error) return { success: false, error: error.message };

  await generateTransportRequestsForDate(date);

  safeRevalidateDaily();
  return { success: true };
}

/**
 * Cancel an assignment (mark as cancelled instead of deleting)
 */
export async function cancelAssignment(id: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();
  const { data: existing } = await supabase
    .from('shift_assignments')
    .select('id, is_extra, operational_leave_paid')
    .eq('id', id)
    .maybeSingle();

  if (existing?.operational_leave_paid) {
    return {
      success: false,
      error: 'Este turno tiene un Permiso Operacional Pagado (-12). Debe ser revertido por un ADMIN antes de cancelarse.',
    };
  }

  const { error } = await supabase
    .from('shift_assignments')
    .update({
      status: 'cancelled',
      ...(existing?.is_extra ? {} : { is_confirmed: false }),
      geov_roster_downloaded_at: null,
    })
    .eq('id', id);
  if (error) return { success: false, error: error.message };

  // Remove pending transport requests for this cancelled assignment
  await supabase
    .from('transport_requests')
    .delete()
    .eq('assignment_id', id)
    .eq('status', 'ABIERTO');

  revalidatePath('/shifts/daily');
  revalidatePath('/shifts/roster');
  revalidatePath('/transport');
  return { success: true };
}

/**
 * Otorga Permiso Operacional Pagado (-12 GeoVictoria) conservando el turno original.
 * Exclusivo para rol ADMIN. Ejecución atómica vía RPC transaccional.
 */
export async function grantOperationalPaidLeave(assignmentId: string, reason: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: 'Solo ADMIN puede otorgar un Permiso Operacional Pagado.' };

  const trimmedReason = (reason || '').trim();
  if (!trimmedReason) {
    return { success: false, error: 'Debe ingresar el motivo del permiso operacional pagado.' };
  }

  const supabase = createAdminClient();
  const { data: rpcRes, error: rpcErr } = await supabase.rpc('grant_operational_paid_leave_tx', {
    p_assignment_id: assignmentId,
    p_admin_user_id: auth.userId,
    p_reason: trimmedReason,
  });

  if (rpcErr) return { success: false, error: rpcErr.message };
  if (!rpcRes?.ok) {
    return { success: false, error: rpcRes?.error || 'No se pudo otorgar el permiso operacional pagado.' };
  }

  await enqueueAssignmentGeoVictoriaSync(supabase, assignmentId, auth.userId);

  safeRevalidateDaily();
  if (process.env.ROSTER_ISOLATED_TEST !== 'true') {
    revalidatePath('/shifts/roster');
    revalidatePath('/transport');
    revalidatePath('/reports/geovictoria');
    revalidatePath('/reports/geovictoria-permisos');
  }

  return {
    success: true,
    managedTransportCount: Number(rpcRes.managed_transport_count ?? 0),
  };
}

/**
 * Revierte un Permiso Operacional Pagado (-12). Exclusivo para rol ADMIN.
 * Ejecución atómica vía RPC transaccional.
 */
export async function revokeOperationalPaidLeave(assignmentId: string, reason?: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: 'Solo ADMIN puede revertir un Permiso Operacional Pagado.' };

  const supabase = createAdminClient();
  const { data: rpcRes, error: rpcErr } = await supabase.rpc('revoke_operational_paid_leave_tx', {
    p_assignment_id: assignmentId,
    p_admin_user_id: auth.userId,
    p_reason: reason?.trim() || null,
  });

  if (rpcErr) return { success: false, error: rpcErr.message };
  if (!rpcRes?.ok) {
    return { success: false, error: rpcRes?.error || 'No se pudo revertir el permiso operacional pagado.' };
  }

  await enqueueAssignmentGeoVictoriaSync(supabase, assignmentId, auth.userId);

  safeRevalidateDaily();
  if (process.env.ROSTER_ISOLATED_TEST !== 'true') {
    revalidatePath('/shifts/roster');
    revalidatePath('/transport');
    revalidatePath('/reports/geovictoria');
    revalidatePath('/reports/geovictoria-permisos');
  }

  return {
    success: true,
    wasPreviouslyExported: Boolean(rpcRes.was_previously_exported),
  };
}

/**
 * Reactivate a cancelled assignment (return worker to shift)
 */
export async function reactivateAssignment(id: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();

  const { data: assignment } = await supabase
    .from('shift_assignments')
    .select('*, personnel(first_name, last_name_father)')
    .eq('id', id)
    .single();

  if (!assignment) {
    return { success: false, error: 'Asignación no encontrada' };
  }

  // Prevent reactivating if the worker has an approved leave on this date
  const { data: activeLeave } = await supabase
    .from('leaves')
    .select('id, type')
    .eq('personnel_id', assignment.personnel_id)
    .eq('status', 'approved')
    .lte('start_date', assignment.date)
    .gte('end_date', assignment.date)
    .maybeSingle();

  if (activeLeave) {
    return {
      success: false,
      error: 'El trabajador se encuentra con licencia médica o permiso aprobado para esta fecha y no puede ser devuelto a turno.',
    };
  }

  const { error } = await supabase
    .from('shift_assignments')
    .update({ 
      status: 'scheduled',
      is_manual: true,
      ...(assignment.is_extra ? {} : { is_confirmed: false }),
      geov_roster_downloaded_at: null,
      geov_permisos_downloaded_at: null,
    })
    .eq('id', id);

  if (error) return { success: false, error: error.message };

  if (assignment) {
    try {
      await supabase.from('roster_audit_logs').insert({
        assignment_id: assignment.id,
        personnel_id: assignment.personnel_id,
        date: assignment.date,
        previous_shift_id: assignment.shift_id,
        new_shift_id: assignment.shift_id,
        was_published: assignment.is_published === true,
        reason: 'Reactivación / Devolución a turno desde planificación diaria',
      });
    } catch (auditErr) {
      console.warn('[reactivateAssignment] Error inserting audit log:', auditErr);
    }
  }

  revalidatePath('/shifts/daily');
  revalidatePath('/shifts/roster');
  return { success: true };
}

export async function resetDailyPlan(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();

  // 1. Remove all extra assignments for this day
  await supabase
    .from('shift_assignments')
    .delete()
    .eq('date', date)
    .eq('is_extra', true);

  // 2. Remove extra requirements
  await supabase
    .from('shift_requirements')
    .delete()
    .eq('date', date)
    .eq('is_extra', true);

  // 3. Reset status of regular assignments to 'scheduled' and is_confirmed to false
  await supabase
    .from('shift_assignments')
    .update({ status: 'scheduled', is_confirmed: false })
    .eq('date', date)
    .eq('is_extra', false);

  // 3.1. Re-cancel assignments for personnel on approved leave today
  const { data: leaves } = await supabase
    .from('leaves')
    .select('personnel_id')
    .eq('status', 'approved')
    .lte('start_date', date)
    .gte('end_date', date);

  if (leaves && leaves.length > 0) {
    const leavePersonnelIds = leaves.map(l => l.personnel_id);
    await supabase
      .from('shift_assignments')
      .update({ status: 'cancelled' })
      .eq('date', date)
      .in('personnel_id', leavePersonnelIds);
  }

  // 3.2. Re-cancel assignments for personnel deactivated or terminated today or prior
  const { data: inactivePersonnel } = await supabase
    .from('personnel')
    .select('id')
    .or(`is_active.eq.false,termination_date.lte.${date}`);

  if (inactivePersonnel && inactivePersonnel.length > 0) {
    const inactivePersonnelIds = inactivePersonnel.map(p => p.id);
    await supabase
      .from('shift_assignments')
      .update({ status: 'cancelled' })
      .eq('date', date)
      .in('personnel_id', inactivePersonnelIds);
  }

  // 4. Delete transport requests for this day to allow regeneration
  await supabase
    .from('transport_requests')
    .delete()
    .eq('date', date);

  revalidatePath('/shifts/daily');
  revalidatePath('/transport');
  return { success: true };
}

export async function confirmPlan(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();
  
  // Mark all active assignments for this day as confirmed
  const { error } = await supabase
    .from('shift_assignments')
    .update({ is_confirmed: true })
    .eq('date', date)
    .neq('status', 'cancelled');

  if (error) return { success: false, error: error.message };
  
  const transportRes = await generateTransportRequestsForDate(date);
  const gvSync = await enqueueDailyPlanGeoVictoriaSync(supabase, date, auth.userId);

  const gvOutbox: Awaited<ReturnType<typeof processGeoVictoriaOutbox>> | null = null;
  try {
    const { data: gvSettings } = await supabase
      .from('geovictoria_integration_settings')
      .select('sync_writes_enabled')
      .eq('id', 1)
      .maybeSingle();

    if (gvSettings?.sync_writes_enabled === true && process.env.GEOVICTORIA_ALLOW_WRITES === 'true') {
      const dispatchOutbox = async () => {
        try {
          await processGeoVictoriaOutbox(supabase, {
            simulationMode: false,
            actorUserId: auth.userId,
            targetDate: date,
            limit: 200,
          });
        } catch (outboxErr) {
          console.warn('[confirmPlan] GeoVictoria outbox async dispatch error:', outboxErr);
        }
      };
      try {
        after(dispatchOutbox);
      } catch {
        void dispatchOutbox();
      }
    }
  } catch (outboxErr) {
    console.warn('[confirmPlan] GeoVictoria outbox dispatch scheduling error:', outboxErr);
  }

  const gvSyncStatus = await getGeoVictoriaDailySyncStatus(supabase, date);

  revalidatePath('/shifts/daily');
  return { ...transportRes, gvSync, gvOutbox, gvSyncStatus };
}

export async function swapAssignments(id1: string, id2: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const supabase = createAdminClient();

  // 1. Fetch both assignments with shift details
  const { data: ass1, error: err1 } = await supabase
    .from('shift_assignments')
    .select('*, shift:shifts(*)')
    .eq('id', id1)
    .single();

  const { data: ass2, error: err2 } = await supabase
    .from('shift_assignments')
    .select('*, shift:shifts(*)')
    .eq('id', id2)
    .single();

  if (err1 || err2 || !ass1 || !ass2) {
    return { success: false, error: 'No se encontraron las asignaciones' };
  }

  // 2. Validate same date
  if (ass1.date !== ass2.date) {
    return { success: false, error: 'Las asignaciones deben ser de la misma fecha' };
  }

  // 3. Validate same position (role)
  if (ass1.position_id !== ass2.position_id) {
    return { success: false, error: 'Las asignaciones deben tener el mismo cargo o puesto para ser intercambiadas' };
  }

  // 4. Validate same schedule (shift_id must be the same, or start and end times must match)
  const shift1 = Array.isArray(ass1.shift) ? ass1.shift[0] : ass1.shift;
  const shift2 = Array.isArray(ass2.shift) ? ass2.shift[0] : ass2.shift;

  const sameShift = ass1.shift_id === ass2.shift_id || 
    (shift1 && shift2 && shift1.start_time === shift2.start_time && shift1.end_time === shift2.end_time);

  if (!sameShift) {
    return { success: false, error: 'Las asignaciones deben tener el mismo horario para ser intercambiadas' };
  }

  // 5. Swap the personnel (and is_extra) sequentially to bypass unique(personnel_id, date, shift_id) constraint
  // is_extra follows the PERSON, not the assignment row
  const originalDate = ass1.date;
  const isExtra1 = ass1.is_extra ?? false;
  const isExtra2 = ass2.is_extra ?? false;
  
  // Step 1: Temporarily move assignment 1 to a dummy date to free up its personnel_id on TODAY
  const { error: step1Err } = await supabase
    .from('shift_assignments')
    .update({ date: '1970-01-01', is_manual: true })
    .eq('id', id1);

  if (step1Err) {
    console.error('Error in swap step 1:', step1Err);
    return { success: false, error: 'Error al iniciar el intercambio de personal' };
  }

  // Step 2: Assign personnel 1 to assignment 2 (with its is_extra flag)
  const { error: step2Err } = await supabase
    .from('shift_assignments')
    .update({
      personnel_id: ass1.personnel_id,
      is_extra: isExtra1,
      is_manual: true,
      ...(isExtra1 ? {} : { is_confirmed: false }),
    })
    .eq('id', id2);

  if (step2Err) {
    console.error('Error in swap step 2:', step2Err);
    // Rollback step 1
    await supabase.from('shift_assignments').update({ date: originalDate }).eq('id', id1);
    return { success: false, error: 'Error al completar el paso 2 del intercambio' };
  }

  // Step 3: Assign personnel 2 to assignment 1 (with its is_extra flag) and restore its date
  const { error: step3Err } = await supabase
    .from('shift_assignments')
    .update({
      personnel_id: ass2.personnel_id,
      is_extra: isExtra2,
      date: originalDate,
      is_manual: true,
      ...(isExtra2 ? {} : { is_confirmed: false }),
    })
    .eq('id', id1);

  if (step3Err) {
    console.error('Error in swap step 3:', step3Err);
    // Rollback step 2 & 1
    await supabase.from('shift_assignments').update({ personnel_id: ass2.personnel_id, is_extra: isExtra2 }).eq('id', id2);
    await supabase.from('shift_assignments').update({ date: originalDate }).eq('id', id1);
    return { success: false, error: 'Error al finalizar el intercambio de personal' };
  }

  // 5. Clean up transport requests for these assignments (if confirmed)
  if (ass1.is_confirmed || ass2.is_confirmed) {
    await supabase
      .from('transport_requests')
      .delete()
      .in('assignment_id', [id1, id2]);
      
    // Regenerate transport requests for this date
    await generateTransportRequestsForDate(ass1.date);
  }

  safeRevalidateDaily();
  return { success: true };
}
