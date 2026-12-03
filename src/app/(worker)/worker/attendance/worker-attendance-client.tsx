'use client';

import { useEffect, useState, useTransition } from 'react';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import { CalendarDays, ChevronLeft, ChevronRight, Clock, FileUp, Info, PlusCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  ABSENCE_REASON_LABELS,
  DOCUMENT_TYPE_LABELS,
  JUSTIFICATION_STATUS_LABELS,
  type AbsenceReasonType,
  type JustificationDocumentType,
  type JustificationStatus,
} from '@/lib/attendance/absence-justifications';
import {
  shiftWorkerAttendanceAnchor,
  type WorkerAttendanceItem,
  type WorkerAttendanceViewMode,
  type WorkerAttendanceViewResult,
} from '@/lib/attendance/worker-attendance';
import {
  appendMyComplementaryFileAction,
  getMyAbsenceJustificationsAction,
  getMyAttendanceAction,
  submitMyAbsenceJustificationAction,
} from './actions';

function getStatusBadgeClass(item: WorkerAttendanceItem): string {
  if (item.kind === 'day_off') return 'bg-slate-100 text-slate-700';
  if (item.kind === 'authorized_absence') return 'bg-blue-100 text-blue-800';
  if (item.kind === 'future_shift') return 'bg-indigo-100 text-indigo-800';
  if (item.actualEntryTime && item.actualExitTime) return 'bg-emerald-100 text-emerald-800';
  if (item.statusLabel.startsWith('En curso')) return 'bg-sky-100 text-sky-800';
  return 'bg-amber-100 text-amber-800';
}

function formatPeriodHeading(result: WorkerAttendanceViewResult): string {
  const { viewMode, startDate, endDate } = result.range;
  if (viewMode === 'day') {
    return format(parseISO(startDate), "EEEE d 'de' MMMM", { locale: es });
  }
  if (viewMode === 'week') {
    return `${format(parseISO(startDate), 'd MMM', { locale: es })} – ${format(parseISO(endDate), 'd MMM yyyy', { locale: es })}`;
  }
  return format(parseISO(startDate), "MMMM 'de' yyyy", { locale: es });
}

interface WorkerJustificationRequest {
  id: string;
  covered_dates: string[];
  validated_dates: string[];
  rejected_dates: string[];
  absence_reason_type: AbsenceReasonType;
  document_type: JustificationDocumentType;
  status: JustificationStatus;
  validation_notes: string | null;
  uploaded_at: string;
  files: Array<{ id: string; file_name: string; is_complementary: boolean }>;
}

export default function WorkerAttendanceClient({
  initialData,
}: {
  initialData: WorkerAttendanceViewResult;
}) {
  const [data, setData] = useState<WorkerAttendanceViewResult>(initialData);
  const [requests, setRequests] = useState<WorkerJustificationRequest[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [justStartDate, setJustStartDate] = useState(initialData.todayDate);
  const [justEndDate, setJustEndDate] = useState(initialData.todayDate);
  const [justReason, setJustReason] = useState<AbsenceReasonType>('illness');
  const [justDocType, setJustDocType] = useState<JustificationDocumentType>('medical_attention_certificate');
  const [justObs, setJustObs] = useState('');
  const [justFiles, setJustFiles] = useState<FileList | null>(null);
  const [isPending, startTransition] = useTransition();

  const loadRequests = () => {
    startTransition(async () => {
      const res = await getMyAbsenceJustificationsAction();
      if (res.success) {
        setRequests((res.requests || []) as WorkerJustificationRequest[]);
      }
    });
  };

  useEffect(() => {
    loadRequests();
  }, []);

  const loadView = (viewMode: WorkerAttendanceViewMode, anchorDate: string) => {
    startTransition(async () => {
      const res = await getMyAttendanceAction({ viewMode, anchorDate });
      if (res.success) {
        setData(res.data);
      } else {
        toast.error(res.error);
      }
    });
  };

  const expandDateRange = (start: string, end: string): string[] => {
    if (!start) return [];
    const safeEnd = end && end >= start ? end : start;
    const out: string[] = [];
    const cur = new Date(`${start}T12:00:00Z`);
    const last = new Date(`${safeEnd}T12:00:00Z`);
    while (cur <= last && out.length < 31) {
      out.push(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
  };

  const hasValidFiles = Boolean(justFiles && justFiles.length > 0);

  const handleSubmitJustification = (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasValidFiles) {
      toast.error('Debe adjuntar al menos un documento válido (PDF, JPG o PNG).');
      return;
    }
    const dates = expandDateRange(justStartDate, justEndDate);
    if (dates.length === 0) {
      toast.error('Seleccione fechas válidas.');
      return;
    }

    const fd = new FormData();
    fd.append('covered_dates', dates.join(','));
    fd.append('absence_reason_type', justReason);
    fd.append('document_type', justDocType);
    fd.append('observations', justObs);
    Array.from(justFiles!).forEach((f) => fd.append('files', f));

    startTransition(async () => {
      const res = await submitMyAbsenceJustificationAction(fd);
      if (res.success) {
        toast.success('Justificación documental enviada. Quedará sujeta a validación de RRHH.');
        setModalOpen(false);
        setJustObs('');
        setJustFiles(null);
        loadRequests();
      } else {
        toast.error(res.error || 'No se pudo enviar la justificación');
      }
    });
  };

  const handleAppendComplementary = (requestId: string, file: File | null) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('request_id', requestId);
    fd.append('file', file);
    startTransition(async () => {
      const res = await appendMyComplementaryFileAction(fd);
      if (res.success) {
        toast.success('Antecedente complementario agregado.');
        loadRequests();
      } else {
        toast.error(res.error || 'Error agregando antecedente');
      }
    });
  };

  const { viewMode, anchorDate } = data.range;

  return (
    <div className="p-4 space-y-4 max-w-lg mx-auto pb-24">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
            <Clock className="h-5 w-5 text-slate-700" />
            Mi Asistencia
          </h2>
          <p className="text-xs text-slate-500">
            Consulta individual de solo lectura (horario America/Santiago).
          </p>
        </div>
        <Button size="sm" onClick={() => setModalOpen(true)}>
          <PlusCircle className="h-4 w-4 mr-1" /> Justificar inasistencia
        </Button>
      </div>

      {/* Selector Día / Semana / Mes */}
      <div className="grid grid-cols-3 gap-1.5 bg-slate-100 p-1 rounded-xl">
        {(
          [
            { key: 'day', label: 'Día' },
            { key: 'week', label: 'Semana' },
            { key: 'month', label: 'Mes' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.key}
            type="button"
            disabled={isPending}
            onClick={() => loadView(tab.key, anchorDate)}
            className={`py-2 text-xs font-bold rounded-lg transition-colors ${
              viewMode === tab.key
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Navegación entre períodos */}
      <div className="flex items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl px-2.5 py-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isPending}
          onClick={() => loadView(viewMode, shiftWorkerAttendanceAnchor(viewMode, anchorDate, -1))}
          aria-label="Período anterior"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>

        <div className="text-center flex-1">
          <p className="text-xs font-bold text-slate-900 capitalize">
            {formatPeriodHeading(data)}
          </p>
          {anchorDate !== data.todayDate && (
            <button
              type="button"
              disabled={isPending}
              onClick={() => loadView(viewMode, data.todayDate)}
              className="text-[11px] font-semibold text-blue-600 underline mt-0.5"
            >
              Volver a hoy
            </button>
          )}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isPending}
          onClick={() => loadView(viewMode, shiftWorkerAttendanceAnchor(viewMode, anchorDate, 1))}
          aria-label="Período siguiente"
        >
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>

      <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 flex items-start gap-2 text-[11px] text-slate-600">
        <Info className="h-4 w-4 text-slate-500 shrink-0 mt-0.5" />
        <span>
          Información de solo lectura sincronizada automáticamente desde GeoVictoria. Si detectas una marcación faltante en una jornada ya finalizada, informa a tu supervisor.
        </span>
      </div>

      {/* Listado de jornadas */}
      <div className="space-y-3">
        {data.items.length === 0 ? (
          <Card className="border-slate-200">
            <CardContent className="p-6 text-center text-xs text-slate-500 flex flex-col items-center gap-2">
              <CalendarDays className="h-6 w-6 text-slate-400" />
              <span>Sin turnos ni marcaciones registradas en este período.</span>
            </CardContent>
          </Card>
        ) : (
          data.items.map((item) => {
            const dateLabel = format(parseISO(item.operationalDate), "EEE dd 'de' MMM", { locale: es });
            const scheduleStr =
              item.scheduledStartTime && item.scheduledEndTime
                ? `${item.scheduledStartTime} – ${item.scheduledEndTime}${item.crossesMidnight ? ' (+1d)' : ''}`
                : '—';

            return (
              <Card key={item.operationalDate} className="border-slate-200 shadow-sm">
                <CardContent className="p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-bold text-slate-900 capitalize">{dateLabel}</p>
                      <p className="text-xs text-slate-500">
                        {item.shiftName || 'Turno'}
                        {item.scheduledStartTime && item.scheduledEndTime ? ` · Prog: ${scheduleStr}` : ''}
                      </p>
                    </div>
                    <Badge className={`text-[10px] font-semibold ${getStatusBadgeClass(item)}`}>
                      {item.statusLabel}
                    </Badge>
                  </div>

                  {item.kind === 'work' && (
                    <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 text-xs">
                      <div className="bg-slate-50 rounded-lg px-3 py-2">
                        <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                          Entrada real
                        </span>
                        <span className="font-mono font-bold text-slate-900">
                          {item.actualEntryTime || 'Sin marca'}
                        </span>
                      </div>
                      <div className="bg-slate-50 rounded-lg px-3 py-2">
                        <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                          Salida real
                        </span>
                        <span className="font-mono font-bold text-slate-900">
                          {item.actualExitTime || 'Sin marca'}
                        </span>
                      </div>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })
        )}
      </div>

      {/* Estado de mis solicitudes de justificación documental */}
      <div className="space-y-2.5 pt-2 border-t border-slate-200">
        <h3 className="text-sm font-bold text-slate-900">Mis Solicitudes de Justificación</h3>
        {requests.length === 0 ? (
          <p className="text-xs text-slate-500">No has enviado solicitudes de justificación documental.</p>
        ) : (
          requests.map((req) => (
            <Card key={req.id} className="border-slate-200">
              <CardContent className="p-3.5 space-y-2 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-bold text-slate-900">
                      {ABSENCE_REASON_LABELS[req.absence_reason_type] || req.absence_reason_type}
                    </div>
                    <div className="text-slate-500">
                      Fechas: {req.covered_dates.join(', ')} · {DOCUMENT_TYPE_LABELS[req.document_type] || req.document_type}
                    </div>
                  </div>
                  <Badge variant="outline">
                    {JUSTIFICATION_STATUS_LABELS[req.status] || req.status}
                  </Badge>
                </div>
                {req.validation_notes && (
                  <div className="bg-slate-50 p-2 rounded text-[11px] text-slate-700">
                    Resolución: {req.validation_notes}
                  </div>
                )}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-slate-500">{req.files?.length || 0} documento(s) adjunto(s)</span>
                  {(req.status === 'requires_additional_info' || req.status === 'received_pending_validation') && (
                    <label className="inline-flex items-center gap-1 cursor-pointer border rounded px-2 py-1 text-[11px] font-medium hover:bg-slate-50">
                      <FileUp className="h-3.5 w-3.5" /> Agregar antecedente
                      <input
                        type="file"
                        className="hidden"
                        accept="application/pdf,image/jpeg,image/png"
                        capture="environment"
                        onChange={(e) => handleAppendComplementary(req.id, e.target.files?.[0] || null)}
                      />
                    </label>
                  )}
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>

      {/* Modal Justificar Inasistencia */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Justificar Inasistencia (Respaldo Documental)</DialogTitle>
            <DialogDescription>
              Para solicitar justificación documental es obligatorio adjuntar un respaldo válido (PDF, JPG o PNG). No ingreses diagnósticos médicos.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmitJustification} className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label className="text-xs">Desde fecha</Label>
                <Input type="date" value={justStartDate} onChange={(e) => setJustStartDate(e.target.value)} required />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Hasta fecha</Label>
                <Input type="date" value={justEndDate} onChange={(e) => setJustEndDate(e.target.value)} required />
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Motivo obligatorio</Label>
              <select
                className="w-full border rounded-md px-2.5 py-2 text-xs bg-white"
                value={justReason}
                onChange={(e) => {
                  const next = e.target.value as AbsenceReasonType;
                  setJustReason(next);
                  if (next === 'illness') setJustDocType('medical_attention_certificate');
                  else setJustDocType('official_receipt');
                }}
              >
                {Object.entries(ABSENCE_REASON_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>{lbl}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Tipo de documento obligatorio</Label>
              <select
                className="w-full border rounded-md px-2.5 py-2 text-xs bg-white"
                value={justDocType}
                onChange={(e) => setJustDocType(e.target.value as JustificationDocumentType)}
              >
                {justReason === 'illness' ? (
                  <>
                    <option value="medical_attention_certificate">Certificado de atención médica</option>
                    <option value="emergency_attention_receipt">Comprobante de atención de urgencia</option>
                    <option value="medical_leave">Licencia médica</option>
                  </>
                ) : (
                  <>
                    <option value="official_receipt">Comprobante oficial / institucional</option>
                    <option value="death_certificate">Certificado de defunción</option>
                    <option value="medical_attention_certificate">Certificado de atención médica</option>
                    <option value="emergency_attention_receipt">Comprobante de atención de urgencia</option>
                    <option value="medical_leave">Licencia médica</option>
                  </>
                )}
              </select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Archivo o fotografía (obligatorio: PDF, JPG o PNG)</Label>
              <Input
                type="file"
                multiple
                accept="application/pdf,image/jpeg,image/png"
                capture="environment"
                onChange={(e) => setJustFiles(e.target.files)}
                required
              />
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Observaciones adicionales (opcional, sin diagnóstico médico)</Label>
              <Textarea
                rows={2}
                placeholder="Ej. Comprobante entregado hoy..."
                value={justObs}
                onChange={(e) => setJustObs(e.target.value)}
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>Cancelar</Button>
              <Button type="submit" disabled={isPending || !hasValidFiles}>
                Enviar Justificación
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
