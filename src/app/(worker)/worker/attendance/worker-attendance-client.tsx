'use client';

import { useState, useTransition } from 'react';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import { CalendarDays, ChevronLeft, ChevronRight, Clock, Info } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  shiftWorkerAttendanceAnchor,
  type WorkerAttendanceItem,
  type WorkerAttendanceViewMode,
  type WorkerAttendanceViewResult,
} from '@/lib/attendance/worker-attendance';
import { getMyAttendanceAction } from './actions';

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

export default function WorkerAttendanceClient({
  initialData,
}: {
  initialData: WorkerAttendanceViewResult;
}) {
  const [data, setData] = useState<WorkerAttendanceViewResult>(initialData);
  const [isPending, startTransition] = useTransition();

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

  const { viewMode, anchorDate } = data.range;

  return (
    <div className="p-4 space-y-4 max-w-lg mx-auto pb-24">
      <div>
        <h2 className="text-xl font-black text-slate-900 flex items-center gap-2">
          <Clock className="h-5 w-5 text-slate-700" />
          Mi Asistencia
        </h2>
        <p className="text-xs text-slate-500">
          Consulta individual de solo lectura (horario America/Santiago).
        </p>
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
    </div>
  );
}
