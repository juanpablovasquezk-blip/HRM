import type { SupabaseClient } from '@supabase/supabase-js';
import { getCurrentChileDateStr } from './operational-period';

interface OmissionRow {
  id: string;
  personnel_id: string;
  operational_date: string;
  omission_slot: 'entry' | 'exit';
}

export const BONUS_REFERENCE_AMOUNTS = {
  FIRST_ABSENCE: 25000,
  OTHER_WARNING_LETTER: 10000,
} as const;

export interface DisciplinarySyncResult {
  omissionsConfirmed: number;
  lettersCreated: number;
  bonusIncidentsRecorded: number;
}

/**
 * Consolida omisiones confirmadas (x3 con arrastre entre períodos), atrasos individuales >= umbral
 * y ausencias injustificadas confirmadas, generando cartas formales y antecedentes del bono de
 * responsabilidad (sin aplicar descuentos monetarios automáticos hasta validación jurídica).
 */
export async function syncDisciplinaryFromAttendance(
  supabase: SupabaseClient,
  opts: { operationalPeriod: string; periodStart: string; periodEnd: string; actorUserId: string }
): Promise<DisciplinarySyncResult> {
  const { operationalPeriod, periodStart, periodEnd, actorUserId } = opts;

  const { data: settings } = await supabase
    .from('geovictoria_integration_settings')
    .select('auto_warning_letters_enabled, tardiness_warning_threshold_minutes')
    .eq('id', 1)
    .maybeSingle();

  if (settings?.auto_warning_letters_enabled !== true) {
    return { omissionsConfirmed: 0, lettersCreated: 0, bonusIncidentsRecorded: 0 };
  }

  const tardinessThreshold = Number(settings?.tardiness_warning_threshold_minutes ?? 25);

  const { data: records } = await supabase
    .from('attendance_records')
    .select(`
      id, personnel_id, operational_date, status, tardiness_minutes,
      actual_entry_at, actual_exit_at, incident_type, incident_status
    `)
    .gte('operational_date', periodStart)
    .lte('operational_date', periodEnd)
    .order('operational_date', { ascending: true });

  let omissionsConfirmed = 0;
  let lettersCreated = 0;
  let bonusIncidentsRecorded = 0;

  // 1. Registrar omisiones confirmadas (1 entrada, 1 salida, 2 si faltan ambas; excluye fallas de sistema)
  for (const rec of records || []) {
    const isSystemFailure = rec.incident_type === 'device_or_system_failure';
    const isTransportJustified = rec.incident_type === 'transport_delay';
    const isConfirmedAttendanceNoPunch = rec.incident_type === 'attended_no_punch';
    const isUnexcusedAbsence = rec.incident_type === 'unexcused_no_notice';
    const isJustifiedOrSick = rec.incident_type === 'justified_absence' || rec.incident_type === 'called_sick';

    // Omisiones disciplinarias solo cuando están confirmadas y atribuibles al trabajador
    if (isConfirmedAttendanceNoPunch && !isSystemFailure) {
      const slots: Array<'entry' | 'exit'> = [];
      if (!rec.actual_entry_at) slots.push('entry');
      if (!rec.actual_exit_at) slots.push('exit');

      for (const slot of slots) {
        const { error } = await supabase.from('disciplinary_omissions_ledger').insert({
          attendance_record_id: rec.id,
          personnel_id: rec.personnel_id,
          operational_date: rec.operational_date,
          omission_slot: slot,
          status: 'confirmed',
          confirmed_by: actorUserId,
          confirmed_at: new Date().toISOString(),
        });
        if (!error) omissionsConfirmed++;
      }
    } else if (isSystemFailure) {
      // Marcar eventuales omisiones previas como exentas por falla del sistema
      await supabase
        .from('disciplinary_omissions_ledger')
        .update({ status: 'system_failure_exempt' })
        .eq('attendance_record_id', rec.id)
        .eq('status', 'pending_confirmation');
    }

    // 2. Carta por atraso individual >= umbral (sin acumulación entre jornadas, excluye transporte justificado)
    if (
      rec.tardiness_minutes >= tardinessThreshold &&
      !isSystemFailure &&
      !isTransportJustified &&
      !isJustifiedOrSick &&
      rec.status !== 'day_off' &&
      rec.status !== 'leave'
    ) {
      const { data: existingTardinessLetter } = await supabase
        .from('disciplinary_warning_letters')
        .select('id')
        .eq('personnel_id', rec.personnel_id)
        .eq('trigger_type', 'tardiness_threshold')
        .contains('event_dates', [{ attendance_record_id: rec.id }])
        .limit(1);

      if (!existingTardinessLetter || existingTardinessLetter.length === 0) {
        const reason = `Atraso injustificado de ${rec.tardiness_minutes} minutos el día ${rec.operational_date} (umbral ${tardinessThreshold} min).`;
        const { data: pLetter } = await supabase
          .from('personnel_letters')
          .insert({
            personnel_id: rec.personnel_id,
            type: 'AMONESTACION',
            date: rec.operational_date,
            reason,
          })
          .select('id')
          .single();

        const { data: dwl } = await supabase
          .from('disciplinary_warning_letters')
          .insert({
            personnel_id: rec.personnel_id,
            personnel_letter_id: pLetter?.id || null,
            trigger_type: 'tardiness_threshold',
            operational_period: operationalPeriod,
            event_dates: [
              {
                attendance_record_id: rec.id,
                date: rec.operational_date,
                detail: `Atraso de ${rec.tardiness_minutes} minutos`,
              },
            ],
            summary_reason: reason,
            status: 'draft_pdf',
            created_by: actorUserId,
          })
          .select('id')
          .single();

        if (dwl?.id) {
          lettersCreated++;
          const { error: bErr } = await supabase.from('responsibility_bonus_incidents').insert({
            personnel_id: rec.personnel_id,
            operational_period: operationalPeriod,
            source_type: 'warning_letter_other',
            source_id: dwl.id,
            occurrence_order: 1,
            suggested_rule_code: 'OTHER_WARNING_10000',
            reference_amount: BONUS_REFERENCE_AMOUNTS.OTHER_WARNING_LETTER,
            legal_validation_pending: true,
            notes: 'Antecedente por amonestación de atraso (pendiente validación jurídica antes de aplicar descuento).',
          });
          if (!bErr) bonusIncidentsRecorded++;
        }
      }
    }

    // 3. Carta por ausencia injustificada confirmada (nunca por falta de marca sin confirmar)
    if (isUnexcusedAbsence) {
      const { data: existingAbsLetter } = await supabase
        .from('disciplinary_warning_letters')
        .select('id')
        .eq('personnel_id', rec.personnel_id)
        .eq('trigger_type', 'unexcused_absence')
        .contains('event_dates', [{ attendance_record_id: rec.id }])
        .limit(1);

      if (!existingAbsLetter || existingAbsLetter.length === 0) {
        const reason = `Ausencia injustificada sin aviso confirmada el día ${rec.operational_date}.`;
        const { data: pLetter } = await supabase
          .from('personnel_letters')
          .insert({
            personnel_id: rec.personnel_id,
            type: 'AMONESTACION',
            date: rec.operational_date,
            reason,
          })
          .select('id')
          .single();

        const { data: dwl } = await supabase
          .from('disciplinary_warning_letters')
          .insert({
            personnel_id: rec.personnel_id,
            personnel_letter_id: pLetter?.id || null,
            trigger_type: 'unexcused_absence',
            operational_period: operationalPeriod,
            event_dates: [
              {
                attendance_record_id: rec.id,
                date: rec.operational_date,
                detail: 'Inasistencia injustificada sin aviso',
              },
            ],
            summary_reason: reason,
            status: 'draft_pdf',
            created_by: actorUserId,
          })
          .select('id')
          .single();

        if (dwl?.id) lettersCreated++;

        // Antecedente bono de responsabilidad por ausencia (1ª vs 2ª del período; la carta no suma $10.000 extra)
        const { count: priorAbsences } = await supabase
          .from('responsibility_bonus_incidents')
          .select('id', { count: 'exact', head: true })
          .eq('personnel_id', rec.personnel_id)
          .eq('operational_period', operationalPeriod)
          .eq('source_type', 'unexcused_absence');

        const order = Number(priorAbsences || 0) + 1;
        const { error: bErr } = await supabase.from('responsibility_bonus_incidents').insert({
          personnel_id: rec.personnel_id,
          operational_period: operationalPeriod,
          source_type: 'unexcused_absence',
          source_id: rec.id,
          occurrence_order: order,
          suggested_rule_code: order === 1 ? 'FIRST_ABSENCE_25000' : 'SECOND_ABSENCE_FULL_LOSS',
          reference_amount: order === 1 ? BONUS_REFERENCE_AMOUNTS.FIRST_ABSENCE : 0,
          legal_validation_pending: true,
          notes:
            order === 1
              ? '1ª ausencia injustificada del período (rebaja ref. $25.000; carta por ausencia sin cobro adicional).'
              : '2ª o posterior ausencia injustificada del período (pérdida completa ref. de bono de responsabilidad).',
        });
        if (!bErr) bonusIncidentsRecorded++;
      }
    }
  }

  // 4. Agrupar omisiones confirmadas de a 3 (con arrastre histórico entre períodos y sin reutilización)
  const { data: availableOmissions } = await supabase
    .from('disciplinary_omissions_ledger')
    .select('*')
    .eq('status', 'confirmed')
    .is('warning_letter_id', null)
    .order('operational_date', { ascending: true })
    .order('omission_slot', { ascending: true });

  const omissionsByPerson = new Map<string, OmissionRow[]>();
  for (const om of (availableOmissions || []) as OmissionRow[]) {
    const arr = omissionsByPerson.get(om.personnel_id) || [];
    arr.push(om);
    omissionsByPerson.set(om.personnel_id, arr);
  }

  const todayStr = getCurrentChileDateStr();
  for (const [personnelId, list] of omissionsByPerson.entries()) {
    while (list.length >= 3) {
      const batch = list.splice(0, 3);
      const byDate = new Map<string, Set<string>>();
      for (const item of batch) {
        const set = byDate.get(item.operational_date) || new Set<string>();
        set.add(item.omission_slot);
        byDate.set(item.operational_date, set);
      }

      const eventDates = Array.from(byDate.entries()).map(([date, slots]) => ({
        date,
        detail:
          slots.has('entry') && slots.has('exit')
            ? 'Omisión de entrada y salida'
            : slots.has('entry')
            ? 'Omisión de entrada'
            : 'Omisión de salida',
      }));

      const detailText = eventDates.map((e) => `${e.date} (${e.detail})`).join(', ');
      const reason = `Acumulación de 3 omisiones de marcación confirmadas: ${detailText}.`;

      const { data: pLetter } = await supabase
        .from('personnel_letters')
        .insert({
          personnel_id: personnelId,
          type: 'AMONESTACION',
          date: todayStr,
          reason,
        })
        .select('id')
        .single();

      const { data: dwl } = await supabase
        .from('disciplinary_warning_letters')
        .insert({
          personnel_id: personnelId,
          personnel_letter_id: pLetter?.id || null,
          trigger_type: 'omission_x3',
          operational_period: operationalPeriod,
          event_dates: eventDates,
          summary_reason: reason,
          status: 'draft_pdf',
          created_by: actorUserId,
        })
        .select('id')
        .single();

      if (dwl?.id) {
        await supabase
          .from('disciplinary_omissions_ledger')
          .update({ status: 'consumed_in_letter', warning_letter_id: dwl.id })
          .in(
            'id',
            batch.map((b) => b.id)
          );
        lettersCreated++;

        const { error: bErr } = await supabase.from('responsibility_bonus_incidents').insert({
          personnel_id: personnelId,
          operational_period: operationalPeriod,
          source_type: 'warning_letter_other',
          source_id: dwl.id,
          occurrence_order: 1,
          suggested_rule_code: 'OTHER_WARNING_10000',
          reference_amount: BONUS_REFERENCE_AMOUNTS.OTHER_WARNING_LETTER,
          legal_validation_pending: true,
          notes: 'Antecedente por amonestación de 3 omisiones (pendiente validación jurídica).',
        });
        if (!bErr) bonusIncidentsRecorded++;
      }
    }
  }

  return { omissionsConfirmed, lettersCreated, bonusIncidentsRecorded };
}
