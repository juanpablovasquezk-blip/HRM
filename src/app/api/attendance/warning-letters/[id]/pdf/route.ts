import { NextResponse } from 'next/server';
import { requireApiAuth } from '@/lib/auth/api-guard';
import { createAdminClient } from '@/lib/supabase/admin';
import { generateWarningLetterPdfArrayBuffer } from '@/lib/attendance/warning-letter-pdf';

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
    .select(`
      *,
      personnel:personnel(
        id, first_name, last_name_father, last_name_mother, rut, main_position, company_id
      )
    `)
    .eq('id', id)
    .maybeSingle();

  let letter = byId;
  if (!letter) {
    const { data: byMirror } = await admin
      .from('disciplinary_warning_letters')
      .select(`
        *,
        personnel:personnel(
          id, first_name, last_name_father, last_name_mother, rut, main_position, company_id
        )
      `)
      .eq('personnel_letter_id', id)
      .maybeSingle();
    letter = byMirror;
  }

  // Fallback para cartas históricas almacenadas únicamente en personnel_letters
  if (!letter) {
    const { data: legacyPl } = await admin
      .from('personnel_letters')
      .select(`
        id, personnel_id, type, date, reason, created_at,
        personnel:personnel(
          id, first_name, last_name_father, last_name_mother, rut, main_position, company_id
        )
      `)
      .eq('id', id)
      .maybeSingle();

    if (legacyPl) {
      const pObj = (Array.isArray(legacyPl.personnel) ? legacyPl.personnel[0] : legacyPl.personnel) as {
        first_name?: string | null;
        last_name_father?: string | null;
        last_name_mother?: string | null;
        rut?: string | null;
        main_position?: string | null;
        company_id?: string | null;
      } | null;
      let cObj: { name?: string | null; legal_name?: string | null; rut?: string | null } | null = null;
      if (pObj?.company_id) {
        const { data: comp } = await admin
          .from('companies')
          .select('name, legal_name, rut')
          .eq('id', pObj.company_id)
          .maybeSingle();
        cObj = comp;
      }
      const workerName = pObj
        ? `${pObj.first_name} ${pObj.last_name_father} ${pObj.last_name_mother || ''}`.trim()
        : 'Colaborador';
      const pdfBuffer = generateWarningLetterPdfArrayBuffer({
        companyName: cObj?.legal_name || cObj?.name || 'GRUPO MINERQUIM',
        companyRut: cObj?.rut || null,
        workerName,
        workerRut: pObj?.rut || '',
        positionName: pObj?.main_position || null,
        issueDate: String(legacyPl.date || legacyPl.created_at).slice(0, 10),
        triggerLabel: legacyPl.type === 'FELICITACION' ? 'Reconocimiento / Felicitación' : 'Amonestación registrada',
        summaryReason: legacyPl.reason,
        eventDates: [{ date: String(legacyPl.date || '').slice(0, 10), detail: legacyPl.reason }],
      });
      return new NextResponse(Buffer.from(pdfBuffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="Amonestacion_${legacyPl.id.slice(0, 8)}.pdf"`,
        },
      });
    }
  }

  if (!letter) {
    return NextResponse.json({ success: false, error: 'Carta de amonestación no encontrada.' }, { status: 404 });
  }

  let companyRow: { name?: string | null; legal_name?: string | null; rut?: string | null } | null = null;
  if (letter.personnel?.company_id) {
    const { data: comp } = await admin
      .from('companies')
      .select('name, legal_name, rut')
      .eq('id', letter.personnel.company_id)
      .maybeSingle();
    companyRow = comp;
  }

  let positionName: string | null = null;
  if (letter.personnel?.main_position) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      String(letter.personnel.main_position)
    );
    if (isUuid) {
      const { data: pos } = await admin
        .from('positions')
        .select('name')
        .eq('id', letter.personnel.main_position)
        .maybeSingle();
      positionName = pos?.name || null;
    } else {
      positionName = String(letter.personnel.main_position);
    }
  }

  const workerName = letter.personnel
    ? `${letter.personnel.first_name} ${letter.personnel.last_name_father} ${letter.personnel.last_name_mother || ''}`.trim()
    : 'Colaborador';

  const pdfBuffer = generateWarningLetterPdfArrayBuffer({
    companyName: companyRow?.legal_name || companyRow?.name || 'GRUPO MINERQUIM',
    companyRut: companyRow?.rut || null,
    workerName,
    workerRut: letter.personnel?.rut || '',
    positionName,
    issueDate: String(letter.created_at).slice(0, 10),
    triggerType: letter.trigger_type,
    triggerLabel: TRIGGER_LABELS[letter.trigger_type] || letter.trigger_type,
    summaryReason: letter.summary_reason,
    eventDates: Array.isArray(letter.event_dates) ? letter.event_dates : [],
  });

  return new NextResponse(Buffer.from(pdfBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="Amonestacion_${letter.id.slice(0, 8)}.pdf"`,
    },
  });
}
