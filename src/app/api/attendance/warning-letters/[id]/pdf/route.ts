import { NextResponse } from 'next/server';
import { requireApiAuth } from '@/lib/auth/api-guard';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  generateWarningLetterPdfArrayBuffer,
  type WarningLetterEventDetail,
} from '@/lib/attendance/warning-letter-pdf';

export const runtime = 'nodejs';

const TRIGGER_LABELS: Record<string, string> = {
  omission_x3: 'Acumulación de 3 omisiones confirmadas de marcación',
  tardiness_threshold: 'Atraso individual igual o superior al umbral reglamentario',
  unexcused_absence: 'Inasistencia injustificada sin aviso confirmada',
  manual_operational: 'Incumplimiento operacional o de procedimiento',
  manual_safety: 'Incumplimiento de normativa de seguridad o HSEC',
  manual_conduct: 'Conducta laboral o trato inapropiado',
  manual_documentation: 'Incumplimiento o atraso en documentación obligatoria',
  manual_other: 'Amonestación laboral — causal específica',
};

function fmtTime24(isoOrTime?: string | null): string | undefined {
  if (!isoOrTime) return undefined;
  const s = String(isoOrTime).trim();
  if (/^\d{2}:\d{2}/.test(s)) return s.slice(0, 5);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return undefined;
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

async function resolvePersonAndCompany(
  admin: ReturnType<typeof createAdminClient>,
  personnelId: string
) {
  const { data: person } = await admin
    .from('personnel')
    .select('id, first_name, last_name_father, last_name_mother, rut, main_position, company_id')
    .eq('id', personnelId)
    .maybeSingle();

  if (!person) return null;

  let companyRow: { name?: string | null; legal_name?: string | null; rut?: string | null } | null = null;
  if (person.company_id) {
    const { data: comp } = await admin
      .from('companies')
      .select('name, legal_name, rut')
      .eq('id', person.company_id)
      .maybeSingle();
    companyRow = comp;
  }

  let positionName: string | null = null;
  if (person.main_position) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      String(person.main_position)
    );
    if (isUuid) {
      const { data: pos } = await admin
        .from('positions')
        .select('name')
        .eq('id', person.main_position)
        .maybeSingle();
      positionName = pos?.name || null;
    } else {
      positionName = String(person.main_position);
    }
  }

  if (!positionName) {
    const { data: latestAtt } = await admin
      .from('attendance_records')
      .select('position:positions(name)')
      .eq('personnel_id', personnelId)
      .not('position_id', 'is', null)
      .order('operational_date', { ascending: false })
      .limit(1)
      .maybeSingle();
    const attPos = latestAtt?.position as { name?: string | null } | Array<{ name?: string | null }> | null;
    positionName = (Array.isArray(attPos) ? attPos[0]?.name : attPos?.name) || null;
  }

  if (!positionName) {
    const { data: latestAsg } = await admin
      .from('shift_assignments')
      .select('position:positions(name)')
      .eq('personnel_id', personnelId)
      .not('position_id', 'is', null)
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle();
    const asgPos = latestAsg?.position as { name?: string | null } | Array<{ name?: string | null }> | null;
    positionName = (Array.isArray(asgPos) ? asgPos[0]?.name : asgPos?.name) || null;
  }

  return {
    workerName: `${person.first_name} ${person.last_name_father} ${person.last_name_mother || ''}`.trim(),
    workerRut: String(person.rut || '').trim(),
    positionName,
    companyName: companyRow?.legal_name || companyRow?.name || 'Transportes Minerquim SpA',
    companyRut: companyRow?.rut || null,
  };
}

async function enrichEventDates(
  admin: ReturnType<typeof createAdminClient>,
  personnelId: string,
  triggerType: string,
  rawEventDates: unknown[]
): Promise<{ eventDates: WarningLetterEventDetail[]; fallbackPosition: string | null }> {
  const dates = rawEventDates
    .map((ev) => (typeof ev === 'string' ? ev.slice(0, 10) : String((ev as { date?: string })?.date || '').slice(0, 10)))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));

  if (dates.length === 0) {
    return { eventDates: [], fallbackPosition: null };
  }

  const [{ data: attRows }, { data: asgRows }, { data: omRows }, { data: shifts }, { data: positions }] = await Promise.all([
    admin
      .from('attendance_records')
      .select('operational_date, status, scheduled_start_at, scheduled_end_at, actual_entry_at, raw_tardiness_minutes, tardiness_minutes, authorized_tardiness_minutes, shift_id, position_id')
      .eq('personnel_id', personnelId)
      .in('operational_date', dates),
    admin
      .from('shift_assignments')
      .select('date, shift_id, position_id')
      .eq('personnel_id', personnelId)
      .in('date', dates),
    admin
      .from('disciplinary_omissions_ledger')
      .select('operational_date, omission_slot')
      .eq('personnel_id', personnelId)
      .in('operational_date', dates),
    admin.from('shifts').select('id, name, start_time, end_time'),
    admin.from('positions').select('id, name'),
  ]);

  const shiftById = new Map(((shifts || []) as Array<{ id: string; name: string; start_time?: string | null; end_time?: string | null }>).map((s) => [s.id, s]));
  const posById = new Map(((positions || []) as Array<{ id: string; name: string }>).map((p) => [p.id, p.name]));
  const attByDate = new Map(((attRows || []) as Array<Record<string, unknown>>).map((r) => [String(r.operational_date).slice(0, 10), r]));
  const asgByDate = new Map(((asgRows || []) as Array<Record<string, unknown>>).map((a) => [String(a.date).slice(0, 10), a]));
  const omByDate = new Map(((omRows || []) as Array<Record<string, unknown>>).map((o) => [String(o.operational_date).slice(0, 10), o]));

  let fallbackPosition: string | null = null;
  const result: WarningLetterEventDetail[] = dates.map((d, idx) => {
    const rawObj = typeof rawEventDates[idx] === 'object' && rawEventDates[idx] ? (rawEventDates[idx] as Record<string, unknown>) : null;
    const att = attByDate.get(d);
    const asg = asgByDate.get(d);
    const om = omByDate.get(d);
    const shiftId = att?.shift_id || asg?.shift_id;
    const shiftObj = shiftId ? shiftById.get(String(shiftId)) : null;
    const posId = att?.position_id || asg?.position_id;
    if (!fallbackPosition && posId) {
      fallbackPosition = posById.get(String(posId)) || null;
    }

    const schedFromShift = shiftObj?.start_time
      ? `${shiftObj.name} (${String(shiftObj.start_time).slice(0, 5)}–${String(shiftObj.end_time || '').slice(0, 5)})`
      : undefined;
    const schedFromAtt =
      att?.scheduled_start_at && att?.scheduled_end_at
        ? `${fmtTime24(String(att.scheduled_start_at))}–${fmtTime24(String(att.scheduled_end_at))}`
        : undefined;
    const scheduled = String(rawObj?.scheduled || schedFromShift || schedFromAtt || 'Según turno programado');

    const origMin = att ? Number(att.raw_tardiness_minutes ?? att.tardiness_minutes ?? 0) : undefined;
    const authMin = att ? Number(att.authorized_tardiness_minutes ?? 0) : undefined;
    const unjMin = origMin != null ? Math.max(0, origMin - (authMin ?? 0)) : undefined;
    const actualEntry = att?.actual_entry_at ? fmtTime24(String(att.actual_entry_at)) : undefined;

    let detail = rawObj?.detail ? String(rawObj.detail) : '';
    if (!detail) {
      if (triggerType === 'omission_x3') {
        const slot = String(om?.omission_slot || rawObj?.omission_slot || att?.status || '');
        detail =
          slot === 'both' || slot === 'missing_both'
            ? 'Omisión de entrada y salida (1 omisión disciplinaria)'
            : slot === 'entry' || slot === 'missing_entry'
            ? 'Omisión de marcación de entrada'
            : slot === 'exit' || slot === 'missing_exit'
            ? 'Omisión de marcación de salida'
            : 'Omisión de marcación';
      } else if (triggerType === 'tardiness_threshold') {
        detail = origMin != null
          ? `Atraso original: ${origMin} min (Injustificados: ${unjMin ?? origMin} min)`
          : 'Atraso registrado sobre umbral reglamentario';
      } else if (triggerType === 'unexcused_absence') {
        detail = 'Inasistencia injustificada sin aviso';
      } else {
        detail = 'Jornada asociada al hecho';
      }
    }

    return {
      date: d,
      detail,
      scheduled,
      actualEntry,
      originalMinutes: origMin,
      authorizedMinutes: authMin,
      unjustifiedMinutes: unjMin,
    };
  });

  return { eventDates: result, fallbackPosition };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireApiAuth(['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT']);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const url = new URL(request.url);
  const inline = url.searchParams.get('inline') === '1';
  const admin = createAdminClient();

  const { data: byId } = await admin
    .from('disciplinary_warning_letters')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  let letter = byId;
  if (!letter) {
    const { data: byMirror } = await admin
      .from('disciplinary_warning_letters')
      .select('*')
      .eq('personnel_letter_id', id)
      .maybeSingle();
    letter = byMirror;
  }

  // Fallback para cartas almacenadas en personnel_letters (ej. felicitaciones o históricas)
  if (!letter) {
    const { data: legacyPl } = await admin
      .from('personnel_letters')
      .select('id, personnel_id, type, date, reason, created_at')
      .eq('id', id)
      .maybeSingle();

    if (legacyPl) {
      const resolved = await resolvePersonAndCompany(admin, String(legacyPl.personnel_id));
      if (!resolved || !resolved.workerName || !resolved.workerRut) {
        return NextResponse.json(
          { success: false, error: 'Faltan datos esenciales del trabajador (nombre o RUT) para emitir el PDF.' },
          { status: 400 }
        );
      }

      const isComm = legacyPl.type === 'FELICITACION';
      const pdfBuffer = generateWarningLetterPdfArrayBuffer({
        letterKind: isComm ? 'FELICITACION' : 'AMONESTACION',
        companyName: resolved.companyName,
        companyRut: resolved.companyRut,
        workerName: resolved.workerName,
        workerRut: resolved.workerRut,
        positionName: resolved.positionName,
        issueDate: String(legacyPl.date || legacyPl.created_at).slice(0, 10),
        triggerLabel: isComm ? 'Desempeño destacado y compromiso laboral' : 'Amonestación registrada',
        summaryReason: String(legacyPl.reason || ''),
        eventDates: [{ date: String(legacyPl.date || '').slice(0, 10), detail: String(legacyPl.reason || '') }],
      });

      const prefix = isComm ? 'Felicitacion' : 'Amonestacion';
      return new NextResponse(Buffer.from(pdfBuffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${prefix}_${legacyPl.id.slice(0, 8)}.pdf"`,
        },
      });
    }
  }

  if (!letter) {
    return NextResponse.json({ success: false, error: 'Documento no encontrado.' }, { status: 404 });
  }

  const resolved = await resolvePersonAndCompany(admin, String(letter.personnel_id));
  if (!resolved || !resolved.workerName || !resolved.workerRut || !letter.summary_reason) {
    return NextResponse.json(
      { success: false, error: 'Faltan antecedentes esenciales (trabajador, RUT o motivo) para emitir el PDF formal.' },
      { status: 400 }
    );
  }

  const rawEvents = Array.isArray(letter.event_dates) ? letter.event_dates : [];
  const { eventDates, fallbackPosition } = await enrichEventDates(
    admin,
    String(letter.personnel_id),
    String(letter.trigger_type || ''),
    rawEvents
  );

  const isDeliveredOrArchived = [
    'signed_uploaded',
    'delivered',
    'worker_refused_signature',
    'dt_submitted',
    'voided',
    'annulled',
  ].includes(String(letter.status || ''));

  if (letter.trigger_type === 'tardiness_threshold' && !isDeliveredOrArchived) {
    const { data: settingsRow } = await admin
      .from('geovictoria_integration_settings')
      .select('tardiness_warning_threshold_minutes')
      .eq('id', 1)
      .maybeSingle();
    const threshold = Math.max(1, Number(settingsRow?.tardiness_warning_threshold_minutes ?? 25));
    const maxUnjustified = eventDates.reduce(
      (max, ev) => Math.max(max, Number(ev.unjustifiedMinutes ?? ev.originalMinutes ?? 0)),
      0
    );
    if (maxUnjustified < threshold) {
      return NextResponse.json(
        {
          success: false,
          error: `No corresponde emitir amonestación por atraso: los minutos injustificados (${maxUnjustified} min) son inferiores al umbral reglamentario (${threshold} min).`,
        },
        { status: 400 }
      );
    }
  }

  const pdfBuffer = generateWarningLetterPdfArrayBuffer({
    letterKind: letter.trigger_type === 'FELICITACION' ? 'FELICITACION' : 'AMONESTACION',
    status: String(letter.status || ''),
    companyName: resolved.companyName,
    companyRut: resolved.companyRut,
    workerName: resolved.workerName,
    workerRut: resolved.workerRut,
    positionName: resolved.positionName || fallbackPosition,
    issueDate: String(letter.created_at).slice(0, 10),
    triggerType: String(letter.trigger_type || ''),
    triggerLabel: TRIGGER_LABELS[String(letter.trigger_type || '')] || String(letter.trigger_type || 'Amonestación laboral'),
    summaryReason: String(letter.summary_reason),
    eventDates,
  });

  return new NextResponse(Buffer.from(pdfBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="Amonestacion_${letter.id.slice(0, 8)}.pdf"`,
    },
  });
}
