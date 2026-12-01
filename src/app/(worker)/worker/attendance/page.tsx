import React from 'react';
import { redirect } from 'next/navigation';
import { format, parseISO, subDays } from 'date-fns';
import { es } from 'date-fns/locale';
import { getWorkerSession } from '../../actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { AlertCircle, Clock, MapPinOff, CheckCircle2, Info } from 'lucide-react';
import { getCurrentChileDateStr, formatChileTime } from '@/lib/attendance/operational-period';

export const dynamic = 'force-dynamic';

interface WorkerAttendanceRow {
  id: string;
  operational_date: string;
  status: string;
  actual_entry_at: string | null;
  actual_exit_at: string | null;
  tardiness_minutes: number | null;
  approved_overtime_minutes: number | null;
  early_exit_minutes: number | null;
  early_exit_authorized: boolean | null;
  geofence_status: string | null;
  auto_comment: string | null;
  regularization_status: string | null;
  shift: { name?: string; start_time?: string; end_time?: string } | null;
}

const STATUS_BADGE: Record<string, { label: string; color: string }> = {
  present: { label: 'Presente', color: 'bg-emerald-100 text-emerald-800' },
  late: { label: 'Atraso', color: 'bg-amber-100 text-amber-800' },
  missing_entry: { label: 'Falta Entrada', color: 'bg-red-100 text-red-800' },
  missing_exit: { label: 'Falta Salida', color: 'bg-red-100 text-red-800' },
  missing_both: { label: 'Sin Marcas', color: 'bg-red-100 text-red-800' },
  absent: { label: 'Inasistencia', color: 'bg-red-100 text-red-800' },
  early_exit: { label: 'Salida Anticipada', color: 'bg-orange-100 text-orange-800' },
  leave: { label: 'Permiso / Licencia', color: 'bg-blue-100 text-blue-800' },
  day_off: { label: 'Día Libre', color: 'bg-slate-100 text-slate-700' },
  scheduled: { label: 'Programado', color: 'bg-slate-100 text-slate-700' },
  sync_pending: { label: 'Sincronización Pendiente', color: 'bg-slate-100 text-slate-700' },
};

export default async function WorkerAttendancePage() {
  const session = await getWorkerSession();
  if (!session) redirect('/worker/login');

  const todayStr = getCurrentChileDateStr();
  const fromStr = format(subDays(parseISO(todayStr), 30), 'yyyy-MM-dd');

  const admin = createAdminClient();
  const { data: gvSettings } = await admin
    .from('geovictoria_integration_settings')
    .select('worker_attendance_visible')
    .eq('id', 1)
    .maybeSingle();

  if (gvSettings?.worker_attendance_visible !== true) {
    return (
      <div className="p-5 space-y-5 max-w-lg mx-auto pb-24">
        <div>
          <h2 className="text-xl font-black text-slate-900">Mi Asistencia</h2>
          <p className="text-xs text-slate-500">Consulta individual de asistencia.</p>
        </div>
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 flex items-start gap-2.5 text-xs text-amber-900">
          <Info className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-bold">Sección en validación operacional</p>
            <p className="leading-relaxed">
              Los registros de asistencia se encuentran en proceso de validación previa antes de su habilitación en Mi Turno.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const { data: records } = await admin
    .from('attendance_records')
    .select(`
      id, operational_date, status, scheduled_start_at, scheduled_end_at,
      actual_entry_at, actual_exit_at, tardiness_minutes, approved_overtime_minutes,
      early_exit_minutes, early_exit_authorized, geofence_status, auto_comment,
      regularization_status, shift:shifts(name, start_time, end_time)
    `)
    .eq('personnel_id', session.id)
    .gte('operational_date', fromStr)
    .lte('operational_date', todayStr)
    .order('operational_date', { ascending: false });

  const list = (records || []) as unknown as WorkerAttendanceRow[];
  const totalTardiness = list.reduce((a, r) => a + Number(r.tardiness_minutes || 0), 0);
  const totalOvertime = list.reduce((a, r) => a + Number(r.approved_overtime_minutes || 0), 0);
  const missingCount = list.filter((r) =>
    ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status)
  ).length;
  const earlyExitCount = list.filter((r) => Number(r.early_exit_minutes || 0) > 0).length;

  return (
    <div className="p-5 space-y-5 max-w-lg mx-auto pb-24">
      <div>
        <h2 className="text-xl font-black text-slate-900">Mi Asistencia</h2>
        <p className="text-xs text-slate-500">Últimos 30 días — consulta individual de solo lectura.</p>
      </div>

      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3.5 flex items-start gap-2.5 text-xs text-amber-900">
        <Info className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-bold">Resultados preliminares hasta cierre mensual</p>
          <p className="leading-relaxed">
            La información reflejada proviene de GeoVictoria y es preliminar hasta el cierre mensual de asistencia.
            Cualquier regularización o corrección de marcaciones se realiza exclusivamente en GeoVictoria según procedimiento vigente.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Card className="border-slate-100 shadow-sm">
          <CardContent className="p-3.5">
            <p className="text-[10px] font-bold uppercase text-slate-400">HE Acumuladas</p>
            <p className="text-xl font-black text-emerald-700 mt-0.5">{totalOvertime} min</p>
          </CardContent>
        </Card>
        <Card className="border-slate-100 shadow-sm">
          <CardContent className="p-3.5">
            <p className="text-[10px] font-bold uppercase text-slate-400">Atraso Acumulado</p>
            <p className="text-xl font-black text-amber-700 mt-0.5">{totalTardiness} min</p>
          </CardContent>
        </Card>
        <Card className="border-slate-100 shadow-sm">
          <CardContent className="p-3.5">
            <p className="text-[10px] font-bold uppercase text-slate-400">Marcas Faltantes</p>
            <p className="text-xl font-black text-red-700 mt-0.5">{missingCount}</p>
          </CardContent>
        </Card>
        <Card className="border-slate-100 shadow-sm">
          <CardContent className="p-3.5">
            <p className="text-[10px] font-bold uppercase text-slate-400">Salidas Anticipadas</p>
            <p className="text-xl font-black text-orange-700 mt-0.5">{earlyExitCount}</p>
          </CardContent>
        </Card>
      </div>

      {list.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="p-8 text-center text-xs text-slate-500">
            No existen registros de asistencia conciliados en los últimos 30 días.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {list.map((r) => {
            const st = STATUS_BADGE[r.status] || { label: r.status, color: 'bg-slate-100 text-slate-700' };
            return (
              <Card key={r.id} className="border-slate-100 shadow-sm">
                <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between">
                  <div>
                    <CardTitle className="text-sm font-bold capitalize">
                      {format(parseISO(r.operational_date), "EEEE d 'de' MMM", { locale: es })}
                    </CardTitle>
                    <p className="text-[11px] text-slate-500">
                      Turno: {r.shift?.name || '—'} ({r.shift?.start_time?.slice(0, 5)}–{r.shift?.end_time?.slice(0, 5)})
                    </p>
                  </div>
                  <span className={`text-[10px] font-bold px-2.5 py-1 rounded-full ${st.color}`}>
                    {st.label}
                  </span>
                </CardHeader>
                <CardContent className="p-4 pt-2 space-y-2 text-xs">
                  <div className="grid grid-cols-2 gap-2 bg-slate-50 rounded-xl p-2.5">
                    <div>
                      <span className="text-[10px] text-slate-400 uppercase font-bold block">Entrada</span>
                      <span className="font-bold text-slate-800 flex items-center gap-1">
                        <Clock className="h-3 w-3 text-slate-400" /> {formatChileTime(r.actual_entry_at)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-400 uppercase font-bold block">Salida</span>
                      <span className="font-bold text-slate-800 flex items-center gap-1">
                        <Clock className="h-3 w-3 text-slate-400" /> {formatChileTime(r.actual_exit_at)}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {Number(r.tardiness_minutes || 0) > 0 && (
                      <Badge variant="secondary" className="text-[10px]">Atraso: {r.tardiness_minutes}m</Badge>
                    )}
                    {Number(r.approved_overtime_minutes || 0) > 0 && (
                      <Badge className="text-[10px] bg-emerald-600">HE: {r.approved_overtime_minutes}m</Badge>
                    )}
                    {Number(r.early_exit_minutes || 0) > 0 && (
                      <Badge variant="outline" className="text-[10px]">
                        Salida ant.: {r.early_exit_minutes}m ({r.early_exit_authorized ? 'Autorizada' : 'En revisión'})
                      </Badge>
                    )}
                    {r.geofence_status === 'outside_geofence' && (
                      <Badge variant="destructive" className="text-[10px]">
                        <MapPinOff className="h-3 w-3 mr-1" /> {r.auto_comment || 'MARCAJE FUERA DE GEOCERCA'} (sin HE iniciales)
                      </Badge>
                    )}
                    {r.regularization_status === 'detected_in_gv' && (
                      <Badge variant="outline" className="text-[10px] border-blue-300 text-blue-700">
                        <CheckCircle2 className="h-3 w-3 mr-1" /> Regularizada en GeoVictoria
                      </Badge>
                    )}
                    {r.regularization_status === 'pending_gv' && (
                      <Badge variant="outline" className="text-[10px] border-amber-300 text-amber-700">
                        <AlertCircle className="h-3 w-3 mr-1" /> Pendiente en GeoVictoria
                      </Badge>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
