'use client';

import { useMemo, useState, useTransition } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertTriangle,
  CalendarRange,
  CheckCircle2,
  Clock,
  Eye,
  FileSpreadsheet,
  Lock,
  RefreshCw,
  Search,
  Unlock,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  buildPayrollExportRows,
  type ClosureChecklist,
  type ClosurePeriodMode,
  type ClosureRecordItem,
  type ClosureWorkerSummary,
  type FlexibleClosurePeriod,
} from '@/lib/attendance/closure';
import {
  closeAttendancePeriodAction,
  getAttendanceClosureAction,
  reopenAttendancePeriodAction,
  resolveHolidayBreakReviewAction,
  setWorkerClosureReviewStatusAction,
  validateOvertimeRecordAction,
} from './actions';

interface ClosureDashboardState {
  period: FlexibleClosurePeriod;
  closure: {
    id: string;
    status: string;
    closed_at: string | null;
    closed_by: string | null;
    reopened_at: string | null;
    reopen_reason: string | null;
  } | null;
  overlappingClosedConflicts: Array<{ operational_period: string; period_start: string; period_end: string }>;
  events: Array<{ id: string; action: string; reason: string | null; created_at: string; actor_user_id: string }>;
  checklist: ClosureChecklist;
  workers: ClosureWorkerSummary[];
  records: ClosureRecordItem[];
  progress: {
    reviewedWorkersCount: number;
    pendingWorkersCount: number;
    totalWorkersCount: number;
    completionPercent: number;
  };
}

function fmtMins(mins: number): string {
  const m = Math.max(0, Math.round(mins));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? `${h}h ${r}m (${m}m)` : `${m}m`;
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('es-CL', {
      timeZone: 'America/Santiago',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

export default function ClosureTabClient({ isAdmin }: { isAdmin: boolean }) {
  const [mode, setMode] = useState<ClosurePeriodMode>('calendar_month');
  const [monthKey, setMonthKey] = useState(() => new Date().toISOString().slice(0, 7));
  const [startDate, setStartDate] = useState(() => `${new Date().toISOString().slice(0, 7)}-01`);
  const [endDate, setEndDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<ClosureDashboardState | null>(null);
  const [search, setSearch] = useState('');
  const [reviewFilter, setReviewFilter] = useState<'all' | 'pending' | 'reviewed'>('all');
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [isPending, startTransition] = useTransition();

  const loadClosure = () => {
    startTransition(async () => {
      const res = await getAttendanceClosureAction({
        mode,
        monthKey,
        startDate,
        endDate,
      });
      if (res.success && res.data) {
        setData(res.data as unknown as ClosureDashboardState);
      } else {
        toast.error(res.error || 'Error cargando Cierre de Asistencia');
      }
    });
  };

  const filteredWorkers = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.workers.filter((w) => {
      if (reviewFilter !== 'all' && w.review_status !== reviewFilter) return false;
      if (!q) return true;
      return (
        w.worker_name.toLowerCase().includes(q) ||
        w.rut.toLowerCase().includes(q) ||
        w.company_name.toLowerCase().includes(q)
      );
    });
  }, [data, search, reviewFilter]);

  const selectedWorker = useMemo(
    () => data?.workers.find((w) => w.personnel_id === selectedWorkerId) || null,
    [data, selectedWorkerId]
  );

  const selectedWorkerRecords = useMemo(
    () => (data?.records || []).filter((r) => r.personnel_id === selectedWorkerId),
    [data, selectedWorkerId]
  );

  const isClosed = data?.closure?.status === 'closed';

  const handleExportExcel = () => {
    if (!data) return;
    const rows = buildPayrollExportRows(data.period, data.workers);
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Cierre_Asistencia');
    XLSX.writeFile(wb, `Cierre_Asistencia_${data.period.periodStart}_${data.period.periodEnd}.xlsx`);
    toast.success('Archivo Excel no monetario generado para Remuneraciones.');
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              <CalendarRange className="h-4 w-4" />
              Cierre de Asistencia (Períodos Flexibles)
            </CardTitle>
            <CardDescription>
              Consulte mes calendario o rangos personalizados entre meses. Cartas disciplinarias o extensiones comerciales pendientes no bloquean remuneraciones.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label className="text-[11px]">Tipo de Período</Label>
              <select
                className="border rounded-md px-2.5 py-1.5 text-sm bg-white"
                value={mode}
                onChange={(e) => setMode(e.target.value as ClosurePeriodMode)}
              >
                <option value="calendar_month">Mes Calendario</option>
                <option value="custom_range">Rango Personalizado (Desde/Hasta)</option>
              </select>
            </div>
            {mode === 'calendar_month' ? (
              <div className="space-y-1">
                <Label className="text-[11px]">Mes</Label>
                <Input type="month" value={monthKey} onChange={(e) => setMonthKey(e.target.value)} className="w-40" />
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <Label className="text-[11px]">Desde</Label>
                  <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="w-36" />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Hasta</Label>
                  <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="w-36" />
                </div>
              </>
            )}
            <Button variant="outline" size="sm" onClick={loadClosure} disabled={isPending}>
              <RefreshCw className="h-3.5 w-3.5 mr-1" /> Consultar / Cargar
            </Button>
            {data && (
              <Button variant="outline" size="sm" onClick={handleExportExcel}>
                <FileSpreadsheet className="h-3.5 w-3.5 mr-1" /> Exportar Excel Remuneraciones
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-5">
          {!data ? (
            <div className="text-center py-8 text-sm text-muted-foreground">
              Seleccione un mes calendario o rango personalizado y presione <strong>Consultar / Cargar</strong>.
            </div>
          ) : (
            <>
              {/* Estado del período + Progreso de revisión */}
              <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 bg-slate-50 p-3.5 rounded-lg border">
                <div className="space-y-1 text-sm">
                  <div>
                    <strong>{data.period.periodLabel}</strong>: {data.period.periodStart} al {data.period.periodEnd} ({data.period.daysCount} días)
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Avance de revisión individual: <strong>{data.progress.reviewedWorkersCount}/{data.progress.totalWorkersCount}</strong> trabajadores revisados ({data.progress.completionPercent}%), pendientes: <strong>{data.progress.pendingWorkersCount}</strong>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant={isClosed ? 'default' : 'secondary'}>
                    {isClosed ? 'CERRADO (INMUTABLE)' : data.closure?.status === 'reopened' ? 'REABIERTO' : 'ABIERTO / CONSULTA'}
                  </Badge>
                  {data.closure?.closed_at && isClosed && (
                    <span className="text-[11px] text-muted-foreground">
                      Cerrado el {new Date(data.closure.closed_at).toLocaleString('es-CL')}
                    </span>
                  )}
                </div>
              </div>

              {data.overlappingClosedConflicts.length > 0 && !isClosed && (
                <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 text-amber-900 p-3 rounded-lg text-xs">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>
                    Existen cierres definitivos superpuestos ({data.overlappingClosedConflicts.map((c) => `${c.period_start} al ${c.period_end}`).join(', ')}). Puede consultar este rango, pero no cerrarlo de forma definitiva mientras exista superposición.
                  </span>
                </div>
              )}

              {/* Checklist Etapa F.2 */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">Turnos Conciliados / Pend. Marcación</div>
                  <div className="text-base font-bold">{data.checklist.reconciled_shifts_count} / {data.checklist.pending_punches_unresolved}</div>
                </div>
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">Licencias / Vacaciones / Otras</div>
                  <div className="text-base font-bold">{data.checklist.sick_leaves_count} / {data.checklist.vacations_count} / {data.checklist.other_leaves_count}</div>
                </div>
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">Atrasos: Pend. / Valid. / Transp.</div>
                  <div className="text-base font-bold">
                    {data.checklist.tardiness_pending_minutes}m / {data.checklist.tardiness_validated_minutes}m / {data.checklist.tardiness_transport_justified_minutes}m
                  </div>
                </div>
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">Omisiones: Entrada / Salida</div>
                  <div className="text-base font-bold">{data.checklist.omissions_entry_count} / {data.checklist.omissions_exit_count}</div>
                </div>
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">HE Ordinarias: Detectadas / Validadas</div>
                  <div className="text-base font-bold">
                    {fmtMins(data.checklist.overtime_detected_minutes)} / {fmtMins(data.checklist.overtime_validated_minutes)}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Pendientes: {fmtMins(data.checklist.overtime_pending_minutes)} · Fuera geocerca (info): {data.checklist.overtime_outside_geofence_count}
                  </div>
                </div>
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">Feriados Trabajados / Colación Pend.</div>
                  <div className="text-base font-bold">
                    {fmtMins(data.checklist.holiday_worked_minutes)} / {data.checklist.holiday_break_review_pending_count}
                  </div>
                </div>
                <div className="border rounded p-2.5">
                  <div className="text-muted-foreground">Salidas Anticipadas / Turnos Extras</div>
                  <div className="text-base font-bold">
                    {data.checklist.early_exits_count} ({data.checklist.early_exits_minutes}m) / {data.checklist.extra_shifts_executed_count}
                  </div>
                </div>
                <div className="border rounded p-2.5 bg-slate-50">
                  <div className="text-muted-foreground">Info No Bloqueante (Cartas / Ext.)</div>
                  <div className="text-base font-bold">
                    {data.checklist.warning_letters_pending_signature} / {data.checklist.service_extensions_pending}
                  </div>
                  <div className="text-[11px] text-muted-foreground">No bloquea cierre ni pago</div>
                </div>
              </div>

              {/* Revisión individual por trabajador */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Revisión Individual por Trabajador</h3>
                  <div className="flex items-center gap-2">
                    <div className="relative">
                      <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                      <Input
                        placeholder="Buscar trabajador o empresa..."
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        className="pl-8 h-8 w-56 text-xs"
                      />
                    </div>
                    <select
                      className="border rounded-md px-2 py-1 text-xs bg-white h-8"
                      value={reviewFilter}
                      onChange={(e) => setReviewFilter(e.target.value as 'all' | 'pending' | 'reviewed')}
                    >
                      <option value="all">Todos ({data.workers.length})</option>
                      <option value="pending">Pendientes ({data.progress.pendingWorkersCount})</option>
                      <option value="reviewed">Revisados ({data.progress.reviewedWorkersCount})</option>
                    </select>
                  </div>
                </div>

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Trabajador</TableHead>
                      <TableHead>Asistencia / Aus.</TableHead>
                      <TableHead>Atrasos (Val/Just/Pend)</TableHead>
                      <TableHead>Omis. (E/S)</TableHead>
                      <TableHead>HE Ord. (Det/Val)</TableHead>
                      <TableHead>Feriado</TableHead>
                      <TableHead>Estado</TableHead>
                      <TableHead>Acciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredWorkers.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={8} className="text-center py-6 text-xs text-muted-foreground">
                          Sin trabajadores con asistencia registrada en este período.
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredWorkers.map((w) => (
                        <TableRow key={w.personnel_id}>
                          <TableCell className="text-xs">
                            <div className="font-medium">{w.worker_name}</div>
                            <div className="text-muted-foreground">{w.rut} · {w.company_name}</div>
                          </TableCell>
                          <TableCell className="text-xs">
                            {w.days_attended}d · {w.absences_count} aus. · {w.approved_leaves_days}d lic/vac
                          </TableCell>
                          <TableCell className="text-xs">
                            {w.tardiness_validated_minutes}m / {w.tardiness_justified_minutes}m / {w.tardiness_pending_minutes}m
                          </TableCell>
                          <TableCell className="text-xs">
                            {w.omissions_entry_count} / {w.omissions_exit_count}
                          </TableCell>
                          <TableCell className="text-xs">
                            {w.overtime_detected_minutes}m / {w.overtime_validated_minutes}m
                            {w.overtime_pending_minutes > 0 && (
                              <span className="text-amber-700 ml-1">({w.overtime_pending_minutes}m pend.)</span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            {w.holiday_worked_minutes}m
                            {w.holiday_break_pending_count > 0 && (
                              <Badge variant="outline" className="ml-1 text-[10px]">Colación pend.</Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            <Badge variant={w.review_status === 'reviewed' ? 'default' : 'secondary'}>
                              {w.review_status === 'reviewed' ? 'Revisado' : 'Pendiente'}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="flex items-center gap-1">
                              <Button size="sm" variant="outline" onClick={() => setSelectedWorkerId(w.personnel_id)}>
                                <Eye className="h-3.5 w-3.5 mr-1" /> Jornadas
                              </Button>
                              {!isClosed && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={isPending}
                                  onClick={() =>
                                    startTransition(async () => {
                                      const nextStatus = w.review_status === 'reviewed' ? 'pending' : 'reviewed';
                                      const res = await setWorkerClosureReviewStatusAction({
                                        periodKey: data.period.periodKey,
                                        periodStart: data.period.periodStart,
                                        periodEnd: data.period.periodEnd,
                                        personnelId: w.personnel_id,
                                        status: nextStatus,
                                      });
                                      if (res.success) {
                                        toast.success(nextStatus === 'reviewed' ? 'Trabajador marcado como revisado.' : 'Trabajador devuelto a pendiente.');
                                        loadClosure();
                                      } else {
                                        toast.error(res.error);
                                      }
                                    })
                                  }
                                >
                                  <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
                                  {w.review_status === 'reviewed' ? 'Pendiente' : 'Revisado'}
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Acciones de cierre definitivo / reapertura */}
              <div className="flex flex-wrap gap-3 pt-3 border-t items-center justify-between">
                {!isClosed ? (
                  <Button
                    disabled={isPending || data.overlappingClosedConflicts.length > 0}
                    onClick={() =>
                      startTransition(async () => {
                        const r = await closeAttendancePeriodAction({
                          mode: data.period.mode,
                          monthKey,
                          startDate,
                          endDate,
                        });
                        if (r.success) {
                          toast.success('Período de asistencia cerrado definitivamente con snapshot reproducible.');
                          loadClosure();
                        } else {
                          toast.error(r.error);
                        }
                      })
                    }
                  >
                    <Lock className="h-4 w-4 mr-2" /> Cerrar Período de Asistencia
                  </Button>
                ) : isAdmin ? (
                  <div className="flex gap-2 w-full max-w-xl">
                    <Input
                      placeholder="Justificación obligatoria para reabrir (solo ADMIN)..."
                      value={reopenReason}
                      onChange={(e) => setReopenReason(e.target.value)}
                    />
                    <Button
                      variant="destructive"
                      disabled={isPending}
                      onClick={() =>
                        startTransition(async () => {
                          const r = await reopenAttendancePeriodAction({
                            periodKey: data.period.periodKey,
                            reason: reopenReason,
                          });
                          if (r.success) {
                            toast.success('Cierre reabierto con trazabilidad de auditoría.');
                            setReopenReason('');
                            loadClosure();
                          } else {
                            toast.error(r.error);
                          }
                        })
                      }
                    >
                      <Unlock className="h-4 w-4 mr-1" /> Reabrir
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Período cerrado e inmutable. Solo ADMIN puede reabrir con justificación obligatoria.
                  </p>
                )}

                {data.events.length > 0 && (
                  <div className="text-[11px] text-muted-foreground">
                    Último evento: <strong>{data.events[0].action}</strong> ({new Date(data.events[0].created_at).toLocaleString('es-CL')})
                    {data.events[0].reason ? ` — ${data.events[0].reason}` : ''}
                  </div>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Modal revisión por jornada del trabajador */}
      <Dialog open={Boolean(selectedWorker)} onOpenChange={(open) => !open && setSelectedWorkerId(null)}>
        <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Revisión por Jornada — {selectedWorker?.worker_name} ({selectedWorker?.rut})
            </DialogTitle>
            <DialogDescription>
              Marcaciones originales preservadas. Valide horas extraordinarias o resuelva colaciones nocturnas en feriados sin alterar marcas originales ni descontar automáticamente por falta de geocerca.
            </DialogDescription>
          </DialogHeader>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fecha</TableHead>
                <TableHead>Marcación Original (E / S)</TableHead>
                <TableHead>Estado / Geocerca</TableHead>
                <TableHead>HE Ord. (Det / Val)</TableHead>
                <TableHead>Feriado / Colación</TableHead>
                <TableHead>Validaciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {selectedWorkerRecords.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="text-xs">
                    <div className="font-medium">{r.operational_date}</div>
                    <div className="text-muted-foreground">{r.shift?.name || 'Turno'}</div>
                  </TableCell>
                  <TableCell className="text-xs font-mono">
                    {fmtTime(r.actual_entry_at)} → {fmtTime(r.actual_exit_at)}
                    {r.transport_justified && (
                      <div className="text-[10px] text-blue-700 font-sans">Atraso justificado transporte</div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    <Badge variant="outline">{r.status}</Badge>
                    <div className="text-[10px] text-muted-foreground mt-0.5">Geocerca: {r.geofence_status}</div>
                  </TableCell>
                  <TableCell className="text-xs">
                    <div>
                      <Clock className="h-3 w-3 inline mr-1" />
                      {r.ordinary_overtime_detected_minutes}m / <strong>{r.ordinary_overtime_validated_minutes}m</strong>
                    </div>
                    <div className="text-[10px] text-muted-foreground">{r.overtime_validation_status}</div>
                    {r.overtime_validation_notes && (
                      <div className="text-[10px] text-slate-600">{r.overtime_validation_notes}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {r.holiday_worked_minutes > 0 ? (
                      <div>
                        <div>{r.holiday_worked_minutes}m ({r.holiday_names.join(', ')})</div>
                        {r.holiday_break_review_required && (
                          <Badge variant="destructive" className="text-[10px]">Colación nocturna pend.</Badge>
                        )}
                        {r.holiday_break_resolved_at && (
                          <div className="text-[10px] text-emerald-700">
                            Colación ajustada: {r.holiday_break_minutes_adjusted}m
                          </div>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {!isClosed && (
                      <div className="flex flex-wrap gap-1">
                        {r.ordinary_overtime_detected_minutes > 0 && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                startTransition(async () => {
                                  const minInput = window.prompt(
                                    `Minutos HE a validar (detectados: ${r.ordinary_overtime_detected_minutes}):`,
                                    String(r.ordinary_overtime_detected_minutes)
                                  );
                                  if (minInput === null) return;
                                  const notes = window.prompt('Motivo de validación HE:');
                                  if (!notes) return;
                                  const res = await validateOvertimeRecordAction({
                                    recordId: r.id,
                                    decision: 'validated',
                                    approvedMinutes: Number(minInput) || 0,
                                    notes,
                                  });
                                  if (res.success) {
                                    toast.success('HE validadas sin alterar marcaciones originales.');
                                    loadClosure();
                                  } else {
                                    toast.error(res.error);
                                  }
                                })
                              }
                            >
                              Validar HE
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-red-600"
                              onClick={() =>
                                startTransition(async () => {
                                  const notes = window.prompt('Motivo de rechazo HE:');
                                  if (!notes) return;
                                  const res = await validateOvertimeRecordAction({
                                    recordId: r.id,
                                    decision: 'rejected',
                                    approvedMinutes: 0,
                                    notes,
                                  });
                                  if (res.success) {
                                    toast.success('HE marcadas como no validadas.');
                                    loadClosure();
                                  } else {
                                    toast.error(res.error);
                                  }
                                })
                              }
                            >
                              Rechazar HE
                            </Button>
                          </>
                        )}
                        {r.holiday_break_review_required && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              startTransition(async () => {
                                const minInput = window.prompt('Minutos de colación a descontar del feriado:', '30');
                                if (minInput === null) return;
                                const notes = window.prompt('Observación de resolución de colación:');
                                if (!notes) return;
                                const res = await resolveHolidayBreakReviewAction({
                                  recordId: r.id,
                                  breakMinutes: Number(minInput) || 0,
                                  notes,
                                });
                                if (res.success) {
                                  toast.success('Colación de feriado resuelta.');
                                  loadClosure();
                                } else {
                                  toast.error(res.error);
                                }
                              })
                            }
                          >
                            Resolver Colación
                          </Button>
                        )}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedWorkerId(null)}>Cerrar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
