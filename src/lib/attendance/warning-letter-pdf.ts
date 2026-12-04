import { jsPDF } from 'jspdf';

export interface WarningLetterEventDetail {
  date: string;
  detail: string;
  scheduled?: string;
  actualEntry?: string;
  originalMinutes?: number;
  authorizedMinutes?: number;
  unjustifiedMinutes?: number;
}

export interface WarningLetterPdfInput {
  letterKind?: 'AMONESTACION' | 'FELICITACION';
  status?: string;
  companyName: string;
  companyRut?: string | null;
  workerName: string;
  workerRut: string;
  positionName?: string | null;
  issueDate: string;
  triggerType?: string;
  triggerLabel: string;
  summaryReason: string;
  eventDates: WarningLetterEventDetail[];
}

const MONTHS_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

export function formatLongSpanishDate(isoDate?: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || '').trim());
  if (!m) return String(isoDate || '—');
  const monthIdx = Math.max(0, Math.min(11, Number(m[2]) - 1));
  return `${m[3]} de ${MONTHS_ES[monthIdx]} de ${m[1]}`;
}

export function formatShortDdMmYyyy(isoDate?: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(isoDate || '').trim());
  if (!m) return String(isoDate || '—');
  return `${m[3]}/${m[2]}/${m[1]}`;
}

export function sanitizeCorporateReason(text?: string | null): string {
  return String(text || '')
    .replace(/\[(E2E_R2|H3|TEST|SYNTHETIC)\]\s*/gi, '')
    .trim();
}

export function generateWarningLetterPdfArrayBuffer(input: WarningLetterPdfInput): ArrayBuffer {
  const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  const isCommendation = input.letterKind === 'FELICITACION';
  const isAnnulled = input.status === 'voided' || input.status === 'annulled';

  // Header corporativo
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('GRUPO MINERQUIM', 20, 20);
  doc.setFontSize(11);
  doc.text((input.companyName || 'Transportes Minerquim SpA').toUpperCase(), 195, 20, { align: 'right' });
  if (input.companyRut) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`RUT Empleador: ${input.companyRut}`, 195, 26, { align: 'right' });
  }
  doc.setDrawColor(210, 214, 220);
  doc.line(20, 30, 195, 30);

  if (isAnnulled) {
    doc.setFillColor(254, 226, 226);
    doc.rect(20, 33, 175, 9, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(185, 28, 28);
    doc.text('DOCUMENTO ANULADO / DEJADO SIN EFECTO', 107.5, 39, { align: 'center' });
    doc.setTextColor(0, 0, 0);
  }

  // Título
  const titleY = isAnnulled ? 50 : 42;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  const title = isCommendation
    ? 'CARTA DE FELICITACIÓN Y RECONOCIMIENTO'
    : 'CARTA DE AMONESTACIÓN ESCRITA';
  doc.text(title, 107.5, titleY, { align: 'center' });
  const titleWidth = doc.getTextWidth(title);
  doc.setDrawColor(0, 0, 0);
  doc.line(107.5 - titleWidth / 2, titleY + 1.5, 107.5 + titleWidth / 2, titleY + 1.5);

  // Destinatario y fecha (formato corporativo referencias_h3)
  let y = titleY + 12;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text('Señor(a):', 20, y);
  y += 6;
  doc.setFont('helvetica', 'bold');
  doc.text(input.workerName, 20, y);
  y += 5.5;
  doc.setFont('helvetica', 'normal');
  doc.text(`RUT: ${input.workerRut}`, 20, y);
  y += 5.5;
  if (input.positionName) {
    doc.text(`Cargo: ${input.positionName}`, 20, y);
    y += 5.5;
  }
  doc.text('Presente.', 20, y);
  doc.text(`Santiago, ${formatLongSpanishDate(input.issueDate)}`, 195, y, { align: 'right' });

  y += 10;
  doc.setFont('helvetica', 'bold');
  doc.text(isCommendation ? `Motivo: ${input.triggerLabel}` : `Causal: ${input.triggerLabel}`, 20, y);
  y += 8;

  const cleanReason = sanitizeCorporateReason(input.summaryReason);
  doc.setFont('helvetica', 'normal');

  if (isCommendation) {
    const meritDetail = cleanReason.replace(/^Desempeño destacado:\s*/i, '').trim() || 'Cumplimiento ejemplar de sus funciones operacionales y compromiso con el equipo.';
    const body =
      `Por medio de la presente, la empresa ${input.companyName} expresa formalmente su reconocimiento y felicitación a usted por su destacado desempeño, responsabilidad y compromiso laboral demostrados en el ejercicio de sus funciones como ${input.positionName || 'colaborador(a)'}.`;
    const bodyLines = doc.splitTextToSize(body, 175);
    doc.text(bodyLines, 20, y);
    y += bodyLines.length * 5.5 + 4;

    const detailLines = doc.splitTextToSize(`Méritos y antecedentes del reconocimiento: ${meritDetail}`, 175);
    doc.text(detailLines, 20, y);
    y += detailLines.length * 5.5 + 4;

    const closing =
      'Agradecemos sinceramente su aporte al buen funcionamiento operacional y a la calidad del servicio entregado a nuestros clientes. Copia de la presente carta será archivada como antecedente positivo en su Hoja de Vida.';
    const closingLines = doc.splitTextToSize(closing, 175);
    doc.text(closingLines, 20, y + 4);
  } else {
    let narrative = '';
    const firstEv = input.eventDates[0];
    if (input.triggerType === 'tardiness_threshold' && firstEv) {
      const schedTxt = firstEv.scheduled ? `cuando su horario programado de ingreso era ${firstEv.scheduled}` : 'según su horario programado';
      const entryTxt = firstEv.actualEntry ? `registrando ingreso real a las ${firstEv.actualEntry} hrs` : '';
      const minsTxt =
        firstEv.originalMinutes != null
          ? ` (atraso original: ${firstEv.originalMinutes} min; autorizados/justificados: ${firstEv.authorizedMinutes ?? 0} min; efectivamente injustificados: ${firstEv.unjustifiedMinutes ?? firstEv.originalMinutes} min)`
          : '';
      narrative = `Por medio de la presente, se hace de su conocimiento que hemos constatado que el día ${formatLongSpanishDate(firstEv.date)} usted registró atraso en su ingreso a turno ${schedTxt}${entryTxt ? `, ${entryTxt}` : ''}${minsTxt}. Lo anterior perjudica el buen funcionamiento de sus labores y la entrega oportuna de servicio al cliente.`;
    } else if (input.triggerType === 'unexcused_absence' && firstEv) {
      const schedTxt = firstEv.scheduled ? ` (${firstEv.scheduled})` : '';
      narrative = `Por medio de la presente, se hace de su conocimiento que hemos constatado que usted ha faltado injustificadamente a su turno programado${schedTxt} durante la jornada del día ${formatLongSpanishDate(firstEv.date)}, sin haber presentado notificación ni respaldo que justifique su inasistencia, lo cual constituye una falta grave que afecta el funcionamiento operacional.`;
    } else if (input.triggerType === 'omission_x3') {
      narrative =
        'Por medio de la presente, se hace de su conocimiento que hemos constatado la acumulación de tres (3) omisiones confirmadas de marcación dentro de un período móvil de 30 días corridos, incumpliendo las obligaciones de registro de asistencia establecidas en su Contrato de Trabajo y en el Reglamento Interno de Orden, Higiene y Seguridad vigente.';
    } else {
      narrative = `Por medio de la presente, y conforme a las obligaciones establecidas en su Contrato de Trabajo y en el Reglamento Interno de Orden, Higiene y Seguridad vigente, se deja constancia de la siguiente amonestación formal por los hechos objetivos que se detallan: ${cleanReason}`;
    }

    const introLines = doc.splitTextToSize(narrative, 175);
    doc.text(introLines, 20, y);
    y += introLines.length * 5.5 + 5;

    if (cleanReason && !narrative.includes(cleanReason)) {
      const reasonLines = doc.splitTextToSize(`Antecedentes objetivos: ${cleanReason}`, 175);
      doc.text(reasonLines, 20, y);
      y += reasonLines.length * 5.5 + 5;
    }

    if (input.eventDates.length > 0) {
      doc.setFont('helvetica', 'bold');
      doc.text('Detalle de jornadas registradas:', 20, y);
      y += 6;
      doc.setFontSize(9);
      doc.text('Fecha', 22, y);
      doc.text('Detalle / Tipo', 54, y);
      doc.text('Horario Programado', 142, y);
      doc.line(20, y + 1.5, 195, y + 1.5);
      y += 6;
      doc.setFont('helvetica', 'normal');
      for (const ev of input.eventDates) {
        const lineDetail = doc.splitTextToSize(String(ev.detail || 'Registro de asistencia'), 84);
        doc.text(formatShortDdMmYyyy(ev.date), 22, y);
        doc.text(lineDetail, 54, y);
        doc.text(String(ev.scheduled || 'Según programación'), 142, y);
        y += Math.max(6, lineDetail.length * 4.5 + 1.5);
      }
      doc.setFontSize(10);
    }

    const closing =
      'Por la presente carta de amonestación se requiere el estricto cumplimiento de sus deberes y obligaciones establecidas en su Contrato de Trabajo y Reglamento Interno de la empresa, de lo contrario se adoptarán las medidas pertinentes conforme a la normativa laboral vigente. Saluda a usted,';
    const closingLines = doc.splitTextToSize(closing, 175);
    doc.text(closingLines, 20, Math.max(y + 6, 170));
  }

  // Firmas físicas y distribución (referencias_h3)
  const sigY = 232;
  doc.setDrawColor(0, 0, 0);
  doc.line(22, sigY, 88, sigY);
  doc.line(124, sigY, 190, sigY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text(input.workerName, 55, sigY + 5, { align: 'center' });
  doc.text(input.companyName || 'Transportes Minerquim SpA', 157, sigY + 5, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.text(`RUT: ${input.workerRut}`, 55, sigY + 10, { align: 'center' });
  if (input.companyRut) {
    doc.text(`RUT: ${input.companyRut}`, 157, sigY + 10, { align: 'center' });
  }
  doc.text('Firma Trabajador(a)', 55, sigY + 15, { align: 'center' });
  doc.text('Firma Gerencia / Empleador', 157, sigY + 15, { align: 'center' });

  doc.setFontSize(8);
  doc.setTextColor(90, 95, 105);
  doc.text(
    `Distribución: 1. Trabajador(a)   2. ${input.companyName || 'Empleador'} (Hoja de Vida)   3. Inspección del Trabajo.`,
    20,
    262
  );

  return doc.output('arraybuffer');
}
