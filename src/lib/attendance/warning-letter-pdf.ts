import { jsPDF } from 'jspdf';

export interface WarningLetterPdfInput {
  companyName: string;
  companyRut?: string | null;
  workerName: string;
  workerRut: string;
  positionName?: string | null;
  issueDate: string;
  triggerType?: string;
  triggerLabel: string;
  summaryReason: string;
  eventDates: Array<{ date: string; detail: string; scheduled?: string }>;
}

export function generateWarningLetterPdfArrayBuffer(input: WarningLetterPdfInput): ArrayBuffer {
  const doc = new jsPDF({ unit: 'mm', format: 'letter' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text(input.companyName || 'GRUPO MINERQUIM', 195, 22, { align: 'right' });
  if (input.companyRut) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`RUT Empleador: ${input.companyRut}`, 195, 28, { align: 'right' });
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  const title = 'CARTA DE AMONESTACIÓN ESCRITA';
  doc.text(title, 105, 42, { align: 'center' });
  const titleWidth = doc.getTextWidth(title);
  doc.line(105 - titleWidth / 2, 43.5, 105 + titleWidth / 2, 43.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`Fecha de emisión: ${input.issueDate}`, 20, 54);
  doc.text(`Trabajador(a): ${input.workerName}`, 20, 62);
  doc.text(`RUT: ${input.workerRut}`, 20, 68);
  if (input.positionName) {
    doc.text(`Cargo: ${input.positionName}`, 20, 74);
  }

  doc.setFont('helvetica', 'bold');
  doc.text(`Causal: ${input.triggerLabel}`, 20, 86);

  doc.setFont('helvetica', 'normal');
  const intro =
    'Por medio de la presente, y conforme a las obligaciones establecidas en su Contrato de Trabajo y en el Reglamento Interno de Orden, Higiene y Seguridad vigente, se deja constancia de la siguiente amonestación formal por los hechos objetivos que se detallan:';
  const introLines = doc.splitTextToSize(intro, 170);
  doc.text(introLines, 20, 95);

  const reasonLines = doc.splitTextToSize(input.summaryReason, 170);
  doc.text(reasonLines, 20, 114);

  let y = 114 + reasonLines.length * 6 + 6;
  if (input.eventDates.length > 0) {
    doc.setFont('helvetica', 'bold');
    doc.text('Detalle de jornadas registradas:', 20, y);
    y += 7;
    if (input.triggerType === 'omission_x3') {
      doc.setFontSize(9);
      doc.text('Fecha', 22, y);
      doc.text('Tipo de Omisión', 62, y);
      doc.text('Horario Programado', 140, y);
      doc.line(20, y + 1.5, 190, y + 1.5);
      y += 6;
      doc.setFont('helvetica', 'normal');
      for (const ev of input.eventDates) {
        doc.text(String(ev.date || '—'), 22, y);
        doc.text(String(ev.detail || 'Omisión de marcación'), 62, y);
        doc.text(String(ev.scheduled || 'Según turno'), 140, y);
        y += 6;
      }
      doc.setFontSize(10);
    } else {
      doc.setFont('helvetica', 'normal');
      for (const ev of input.eventDates) {
        doc.text(`• ${ev.date} — ${ev.detail}`, 24, y);
        y += 6;
      }
    }
  }

  const closing =
    'Se solicita dar estricto cumplimiento a las normas de control de asistencia y puntualidad de la empresa. Copia de la presente carta será archivada en su Hoja de Vida y remitida a Recursos Humanos / Inspección del Trabajo cuando corresponda.';
  const closingLines = doc.splitTextToSize(closing, 170);
  doc.text(closingLines, 20, Math.max(y + 8, 165));

  const sigY = 235;
  doc.line(25, sigY, 88, sigY);
  doc.line(122, sigY, 185, sigY);
  doc.setFontSize(9);
  doc.text('Firma Trabajador(a)', 56, sigY + 6, { align: 'center' });
  doc.text('Firma Representante Empresa', 153, sigY + 6, { align: 'center' });
  doc.text(`RUT: ${input.workerRut}`, 56, sigY + 11, { align: 'center' });

  return doc.output('arraybuffer');
}
