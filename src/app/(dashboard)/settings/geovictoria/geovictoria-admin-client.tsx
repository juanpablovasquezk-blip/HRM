'use client';

import React, { useState, useTransition } from 'react';
import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from 'sonner';
import {
  ArrowLeft,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Plug,
  Play,
  RotateCcw,
  ShieldAlert,
  Clock,
  Link2,
} from 'lucide-react';
import {
  classifyFailedPlanningDateAction,
  getGeoVictoriaAdminDashboard,
  inspectLeaveInGeoVictoriaAction,
  inspectPlanningItemInGeoVictoriaAction,
  markNonPendingPlanningItemsSkippedAction,
  processOutboxAction,
  recoverPendingPlanningItemsAction,
  retryFailedSyncItemsAction,
  runControlledSingleLeaveWriteAction,
  runControlledSinglePlanningWriteAction,
  runManualPunchImportAction,
  saveGeoVictoriaSettingsAction,
  syncCatalogsAction,
  testGeoVictoriaConnectionAction,
  verifyMonthlyRosterAction,
} from './actions';

interface GeoVictoriaSettingsRow {
  sync_writes_enabled?: boolean;
  punch_import_enabled?: boolean;
  alerts_enabled?: boolean;
  auto_warning_letters_enabled?: boolean;
  worker_attendance_visible?: boolean;
  punch_import_interval_minutes?: number;
  general_poll_interval_minutes?: number;
  daily_reconciliation_days?: number;
  max_frequent_retries?: number;
  max_api_calls_per_minute?: number;
  allow_early_overtime?: boolean;
  allow_post_overtime?: boolean;
  missing_entry_alert_minutes?: number;
  missing_entry_escalate_minutes?: number;
  missing_exit_alert_minutes?: number;
  daily_report_hour?: string;
  tardiness_warning_threshold_minutes?: number;
  last_punch_sync_status?: string | null;
}

interface WorkerLinkItem {
  personnel_id: string;
  personnel_name: string;
  rut_normalized: string;
  link_status: string;
}

interface ShiftMapItem {
  id: string;
  external_shift_id: string;
  gv_description: string | null;
  shift_id: string | null;
}

interface SyncItemRow {
  id: string;
  operation_type: string;
  user_identifier: string;
  target_date: string;
  status: string;
  attempts: number;
  error_message: string | null;
  idempotency_key: string;
}

interface SyncRunRow {
  id: string;
  run_type: string;
  status: string;
  records_fetched: number;
  started_at: string;
  error_message: string | null;
}

export interface GeoVictoriaMonitoring {
  apiCallsToday: number;
  authCallsToday: number;
  retriesToday: number;
  errorsToday: number;
  skippedCyclesToday: number;
  skippedWorkerQueriesToday: number;
  apiCallsMonth: number;
  skippedCyclesMonth: number;
  skippedWorkerQueriesMonth: number;
  retriesMonth: number;
  errorsMonth: number;
  pendingWorkersCount: number;
  nextScheduledPollAt: string | null;
  lastGeneralPollAt: string | null;
  lastPunchSyncError: string | null;
}

export interface GeoVictoriaAdminInitialData {
  success: boolean;
  credsConfigured: boolean;
  writesAllowedByEnv: boolean;
  settings: GeoVictoriaSettingsRow | null;
  monitoring?: GeoVictoriaMonitoring;
  workerLinks: WorkerLinkItem[];
  shiftMaps: ShiftMapItem[];
  syncItems: SyncItemRow[];
  syncRuns: SyncRunRow[];
}

interface VerifyRosterResult {
  success: boolean;
  error?: string;
  checkedDays?: number;
  matches?: number;
  period?: { periodStart: string; periodEnd: string };
  discrepancies?: Array<{
    personnelName: string;
    date: string;
    hrmShiftCode: string;
    hrmLeaveLabel?: string | null;
    gvShiftDisplay: string;
    gvTimeOffDisplay?: string | null;
    reason: string;
  }>;
}

export default function GeoVictoriaAdminClient({ initialData }: { initialData: GeoVictoriaAdminInitialData }) {
  const [data, setData] = useState<GeoVictoriaAdminInitialData>(initialData);
  const [isPending, startTransition] = useTransition();
  const [connResult, setConnResult] = useState<Record<string, unknown> | null>(null);
  const [verifyMonth, setVerifyMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [verifyMode, setVerifyMode] = useState<'month' | 'range'>('month');
  const [verifyStartDate, setVerifyStartDate] = useState('');
  const [verifyEndDate, setVerifyEndDate] = useState('');
  const [verifyResult, setVerifyResult] = useState<VerifyRosterResult | null>(null);
  const [controlledLeaveId, setControlledLeaveId] = useState('');
  const [controlledResult, setControlledResult] = useState<Record<string, unknown> | null>(null);
  const [controlledPlanId, setControlledPlanId] = useState('');
  const [controlledPlanResult, setControlledPlanResult] = useState<Record<string, unknown> | null>(null);
  const [recoveryDate, setRecoveryDate] = useState('2026-12-03');
  const [recoveryResult, setRecoveryResult] = useState<Record<string, unknown> | null>(null);
  const [importDays, setImportDays] = useState(2);

  const s = data.settings || {};
  const [form, setForm] = useState({
    sync_writes_enabled: Boolean(s.sync_writes_enabled),
    punch_import_enabled: Boolean(s.punch_import_enabled),
    alerts_enabled: Boolean(s.alerts_enabled),
    auto_warning_letters_enabled: Boolean(s.auto_warning_letters_enabled),
    worker_attendance_visible: Boolean(s.worker_attendance_visible),
    punch_import_interval_minutes: Number(s.punch_import_interval_minutes ?? 5),
    general_poll_interval_minutes: Number(s.general_poll_interval_minutes ?? 60),
    daily_reconciliation_days: Number(s.daily_reconciliation_days ?? 3),
    max_frequent_retries: Number(s.max_frequent_retries ?? 6),
    max_api_calls_per_minute: Number(s.max_api_calls_per_minute ?? 30),
    allow_early_overtime: Boolean(s.allow_early_overtime),
    allow_post_overtime: Boolean(s.allow_post_overtime ?? true),
    missing_entry_alert_minutes: Number(s.missing_entry_alert_minutes ?? 10),
    missing_entry_escalate_minutes: Number(s.missing_entry_escalate_minutes ?? 30),
    missing_exit_alert_minutes: Number(s.missing_exit_alert_minutes ?? 15),
    daily_report_hour: String(s.daily_report_hour || '08:00'),
    tardiness_warning_threshold_minutes: Number(s.tardiness_warning_threshold_minutes ?? 25),
  });

  const refresh = async () => {
    const next = await getGeoVictoriaAdminDashboard();
    if (next.success && 'workerLinks' in next) {
      setData(next as unknown as GeoVictoriaAdminInitialData);
    }
  };

  const handleTestConnection = () => {
    startTransition(async () => {
      const res = await testGeoVictoriaConnectionAction();
      setConnResult(res as Record<string, unknown>);
      if (res.success) toast.success('Conexión dual GeoVictoria (OAuth 1.0 + Bearer) operativa');
      else toast.error(res.error || 'Falla parcial o total en conexión GeoVictoria');
    });
  };

  const handleSyncCatalogs = () => {
    startTransition(async () => {
      const res = await syncCatalogsAction();
      if (res.success && 'summary' in res) {
        toast.success('Catálogos vinculados correctamente', {
          description: `Vinculados: ${res.summary?.linkedWorkers ?? 0} trabajadores, ${res.summary?.mappedShifts ?? 0} turnos.`,
        });
      } else {
        toast.error(res.error || 'Error al sincronizar catálogos');
      }
      await refresh();
    });
  };

  const handleSaveSettings = () => {
    startTransition(async () => {
      const res = await saveGeoVictoriaSettingsAction(form);
      if (res.success) {
        toast.success('Parámetros guardados');
        await refresh();
      } else {
        toast.error(res.error || 'Error guardando parámetros');
      }
    });
  };

  const handleVerifyRoster = () => {
    startTransition(async () => {
      const payload =
        verifyMode === 'range' && verifyStartDate && verifyEndDate
          ? { startDate: verifyStartDate, endDate: verifyEndDate }
          : { monthKey: verifyMonth };
      const res = (await verifyMonthlyRosterAction(payload)) as VerifyRosterResult;
      setVerifyResult(res);
      if (res.success) {
        toast.success(`Verificados ${res.checkedDays} días (${res.discrepancies?.length || 0} discrepancias)`);
      } else {
        toast.error(res.error || 'Error verificando roster mensual');
      }
      await refresh();
    });
  };

  const handleInspectLeave = () => {
    const id = controlledLeaveId.trim();
    if (!id) {
      toast.error('Ingrese el ID de la licencia/ausencia en HRM.');
      return;
    }
    startTransition(async () => {
      const res = await inspectLeaveInGeoVictoriaAction(id);
      setControlledResult(res as Record<string, unknown>);
      if (res.success) {
        toast.success(
          res.hasExactMatch
            ? 'Permiso ya existe exactamente en GeoVictoria'
            : res.hasConflict
            ? 'Conflicto o superposición detectada en GeoVictoria'
            : 'Pre-chequeo OK: sin conflictos ni registro previo'
        );
      } else {
        toast.error(res.error || 'Error consultando TimeOff/Get');
      }
    });
  };

  const handleControlledSingleWrite = () => {
    const id = controlledLeaveId.trim();
    if (!id) {
      toast.error('Ingrese el ID de la licencia/ausencia en HRM.');
      return;
    }
    startTransition(async () => {
      const res = await runControlledSingleLeaveWriteAction(id);
      setControlledResult(res as Record<string, unknown>);
      if (res.success) {
        toast.success('Escritura única controlada completada y escrituras bloqueadas nuevamente.');
      } else {
        toast.error(res.error || 'La prueba controlada no se ejecutó o reportó errores.');
      }
      await refresh();
    });
  };

  const handleInspectPlanItem = () => {
    const id = controlledPlanId.trim();
    if (!id) {
      toast.error('Ingrese el ID del ítem Outbox o source_id de planificación.');
      return;
    }
    startTransition(async () => {
      const res = await inspectPlanningItemInGeoVictoriaAction(id);
      setControlledPlanResult(res as Record<string, unknown>);
      if (res.success) {
        toast.success('Pre-chequeo AttendanceBook completado (solo lectura).');
      } else {
        toast.error(res.error || 'Error consultando AttendanceBook');
      }
    });
  };

  const handleControlledSinglePlanWrite = () => {
    const id = controlledPlanId.trim();
    if (!id) {
      toast.error('Ingrese el ID del ítem Outbox o source_id de planificación.');
      return;
    }
    startTransition(async () => {
      const res = await runControlledSinglePlanningWriteAction(id);
      setControlledPlanResult(res as Record<string, unknown>);
      if (res.success) {
        toast.success('Escritura única de turno completada y escrituras bloqueadas nuevamente.');
      } else {
        toast.error(res.error || 'La prueba controlada de turno no se ejecutó o reportó errores.');
      }
      await refresh();
    });
  };

  const handleClassifyFailedDate = () => {
    startTransition(async () => {
      const res = await classifyFailedPlanningDateAction(recoveryDate);
      setRecoveryResult(res as Record<string, unknown>);
      if (res.success && 'summary' in res) {
        toast.success(`Clasificados: ${res.summary.pending_real_change} pendientes reales, ${res.summary.already_matches} coincidentes.`);
      } else {
        toast.error(res.error || 'Error clasificando ítems fallidos');
      }
    });
  };

  const handleMarkSkippedDate = () => {
    startTransition(async () => {
      const res = await markNonPendingPlanningItemsSkippedAction(recoveryDate);
      setRecoveryResult(res as Record<string, unknown>);
      if (res.success && 'skippedCount' in res) {
        toast.success(`${res.skippedCount} ítem(s) coincidentes u obsoletos cerrados sin escribir.`);
      } else {
        toast.error(res.error || 'Error cerrando ítems coincidentes');
      }
      await refresh();
    });
  };

  const handleRecoverPendingDate = () => {
    startTransition(async () => {
      const res = await recoverPendingPlanningItemsAction(recoveryDate);
      setRecoveryResult(res as Record<string, unknown>);
      if (res.success && 'dispatched' in res) {
        toast.success(`Recuperación completada (${res.dispatched} enviados) y escrituras re-bloqueadas.`);
      } else {
        toast.error(res.error || 'La recuperación controlada reportó errores');
      }
      await refresh();
    });
  };

  const handleProcessOutbox = (simulationMode: boolean) => {
    startTransition(async () => {
      const res = await processOutboxAction(simulationMode);
      if (res.success && 'confirmed' in res) {
        toast.success(
          simulationMode
            ? `Simulación outbox: ${res.confirmed} ítem(s) simulado(s)`
            : `Outbox procesado: ${res.confirmed} confirmado(s), ${res.failed} fallido(s)`
        );
      } else if ('error' in res) {
        toast.error(res.error || 'Error procesando outbox');
      }
      await refresh();
    });
  };

  const handleRetryFailed = () => {
    startTransition(async () => {
      const res = await retryFailedSyncItemsAction();
      if (res.success) {
        toast.success('Ítems fallidos reencolados');
        await refresh();
      } else toast.error(res.error || 'Error al reintentar');
    });
  };

  const handleImportPunches = () => {
    startTransition(async () => {
      const res = await runManualPunchImportAction(importDays);
      if (res.success && 'fetched' in res) {
        toast.success(`Marcaciones importadas: ${res.fetched} leídas, ${res.reconciled} jornadas conciliadas`);
      } else if ('error' in res) {
        toast.error(res.error || 'Error importando marcaciones');
      }
      await refresh();
    });
  };

  const syncItems = data.syncItems || [];
  const pendingCount = syncItems.filter((i) => i.status === 'pending' || i.status === 'queued').length;
  const confirmedCount = syncItems.filter((i) => i.status === 'confirmed' || i.status === 'simulated').length;
  const failedCount = syncItems.filter((i) => i.status === 'failed').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <Link href="/settings" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-orange-600 mb-2">
            <ArrowLeft className="h-3.5 w-3.5" /> Volver a Ajustes
          </Link>
          <h1 className="text-2xl font-bold tracking-tight">Panel de Integración GeoVictoria (ADMIN)</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Conexión híbrida (OAuth 1.0 + Bearer), vinculación de entidades, importación 24/7, cola outbox y parámetros de asistencia.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={handleTestConnection} disabled={isPending}>
            <Plug className="h-4 w-4 mr-2" /> Probar Conexión
          </Button>
          <Button onClick={handleSyncCatalogs} disabled={isPending} className="bg-orange-600 hover:bg-orange-700 text-white">
            <RefreshCw className="h-4 w-4 mr-2" /> Sincronizar Catálogos
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Credenciales Servidor</p>
              <p className="font-bold text-sm mt-1">{data.credsConfigured ? 'Configuradas (ENV)' : 'No configuradas'}</p>
            </div>
            {data.credsConfigured ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : <AlertTriangle className="h-5 w-5 text-amber-500" />}
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Escrituras Productivas</p>
              <p className="font-bold text-sm mt-1">
                {form.sync_writes_enabled && data.writesAllowedByEnv ? 'HABILITADAS' : 'BLOQUEADAS (Seguro)'}
              </p>
            </div>
            <ShieldAlert className={`h-5 w-5 ${form.sync_writes_enabled && data.writesAllowedByEnv ? 'text-red-600' : 'text-emerald-600'}`} />
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Cola Outbox (Pend / Conf / Err)</p>
              <p className="font-bold text-sm mt-1">{pendingCount} / {confirmedCount} / {failedCount}</p>
            </div>
            <Link2 className="h-5 w-5 text-slate-500" />
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Última Importación Marcas</p>
              <p className="font-bold text-sm mt-1">{s.last_punch_sync_status || 'Sin ejecuciones'}</p>
            </div>
            <Clock className="h-5 w-5 text-slate-500" />
          </CardContent>
        </Card>
      </div>

      {data.monitoring && (
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Llamadas API Hoy</p>
              <p className="font-bold text-base mt-0.5">{data.monitoring.apiCallsToday}</p>
              <p className="text-[10px] text-muted-foreground">Auth: {data.monitoring.authCallsToday}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Llamadas API Mes</p>
              <p className="font-bold text-base mt-0.5">{data.monitoring.apiCallsMonth}</p>
              <p className="text-[10px] text-muted-foreground">Mes en curso</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Consultas Omitidas</p>
              <p className="font-bold text-base mt-0.5 text-emerald-700">{data.monitoring.skippedWorkerQueriesToday}</p>
              <p className="text-[10px] text-muted-foreground">Ciclos hoy: {data.monitoring.skippedCyclesToday}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Pendientes Marca</p>
              <p className="font-bold text-base mt-0.5">{data.monitoring.pendingWorkersCount}</p>
              <p className="text-[10px] text-muted-foreground">Trabajadores hoy</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Próxima Consulta</p>
              <p className="font-bold text-xs mt-1">
                {data.monitoring.nextScheduledPollAt
                  ? new Date(data.monitoring.nextScheduledPollAt).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })
                  : 'Según ventana'}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Últ. Consulta Gral.</p>
              <p className="font-bold text-xs mt-1">
                {data.monitoring.lastGeneralPollAt
                  ? new Date(data.monitoring.lastGeneralPollAt).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })
                  : 'Pendiente'}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">Errores / Reintentos</p>
              <p className="font-bold text-base mt-0.5">
                {data.monitoring.errorsToday} / {data.monitoring.retriesToday}
              </p>
              <p className="text-[10px] text-muted-foreground truncate" title={data.monitoring.lastPunchSyncError || ''}>
                Mes: {data.monitoring.errorsMonth} / {data.monitoring.retriesMonth}
              </p>
            </CardContent>
          </Card>
        </div>
      )}

      {connResult && (
        <Card className="border-slate-200">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Resultado de Prueba de Conexión</CardTitle>
          </CardHeader>
          <CardContent className="text-xs space-y-1">
            <pre className="bg-slate-50 p-3 rounded-lg overflow-auto">{JSON.stringify(connResult, null, 2)}</pre>
          </CardContent>
        </Card>
      )}

      <Tabs defaultValue="config" className="space-y-4">
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="config">Configuración y Políticas</TabsTrigger>
          <TabsTrigger value="outbox">Outbox y Reintentos</TabsTrigger>
          <TabsTrigger value="verify">Verificar Roster Mensual</TabsTrigger>
          <TabsTrigger value="links">Vinculación ({data.workerLinks?.length || 0})</TabsTrigger>
          <TabsTrigger value="history">Historial de Corridas</TabsTrigger>
        </TabsList>

        <TabsContent value="config">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Parámetros de Sincronización, Marcas y Políticas</CardTitle>
              <CardDescription>
                Las escrituras reales hacia GeoVictoria permanecen desactivadas por defecto (además requieren GEOVICTORIA_ALLOW_WRITES=true en servidor).
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>Habilitar escrituras hacia GeoVictoria</Label>
                    <p className="text-xs text-muted-foreground">Desactivado por defecto por seguridad</p>
                  </div>
                  <Switch checked={form.sync_writes_enabled} onCheckedChange={(v) => setForm({ ...form, sync_writes_enabled: v })} />
                </div>
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>Importación automática 24/7 de marcaciones</Label>
                    <p className="text-xs text-muted-foreground">Vía Punch/ListByUsersDates (sin modificar checkpoints)</p>
                  </div>
                  <Switch checked={form.punch_import_enabled} onCheckedChange={(v) => setForm({ ...form, punch_import_enabled: v })} />
                </div>
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>Alertas WhatsApp a teléfonos corporativos</Label>
                    <p className="text-xs text-muted-foreground">Desactivado hasta validar asistencia real</p>
                  </div>
                  <Switch checked={form.alerts_enabled} onCheckedChange={(v) => setForm({ ...form, alerts_enabled: v })} />
                </div>
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>Generación automática de amonestaciones</Label>
                    <p className="text-xs text-muted-foreground">Desactivado hasta validar asistencia real</p>
                  </div>
                  <Switch checked={form.auto_warning_letters_enabled} onCheckedChange={(v) => setForm({ ...form, auto_warning_letters_enabled: v })} />
                </div>
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>Publicar Mi Asistencia en Mi Turno</Label>
                    <p className="text-xs text-muted-foreground">Desactivado hasta validar datos operacionales</p>
                  </div>
                  <Switch checked={form.worker_attendance_visible} onCheckedChange={(v) => setForm({ ...form, worker_attendance_visible: v })} />
                </div>
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>HE por llegadas anticipadas</Label>
                    <p className="text-xs text-muted-foreground">Por defecto desactivadas</p>
                  </div>
                  <Switch checked={form.allow_early_overtime} onCheckedChange={(v) => setForm({ ...form, allow_early_overtime: v })} />
                </div>
                <div className="flex items-center justify-between border rounded-lg p-3">
                  <div>
                    <Label>HE por salidas posteriores al turno</Label>
                    <p className="text-xs text-muted-foreground">Por defecto activadas desde minuto 1</p>
                  </div>
                  <Switch checked={form.allow_post_overtime} onCheckedChange={(v) => setForm({ ...form, allow_post_overtime: v })} />
                </div>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <div className="space-y-1.5">
                  <Label>Frecuencia importación (min)</Label>
                  <Input type="number" min={1} max={60} value={form.punch_import_interval_minutes} onChange={(e) => setForm({ ...form, punch_import_interval_minutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Consulta general (min)</Label>
                  <Input type="number" min={15} max={360} value={form.general_poll_interval_minutes} onChange={(e) => setForm({ ...form, general_poll_interval_minutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Conciliación diaria (días)</Label>
                  <Input type="number" min={1} max={14} value={form.daily_reconciliation_days} onChange={(e) => setForm({ ...form, daily_reconciliation_days: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Máx. reintentos frecuentes</Label>
                  <Input type="number" min={1} max={30} value={form.max_frequent_retries} onChange={(e) => setForm({ ...form, max_frequent_retries: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Límite API calls / min</Label>
                  <Input type="number" min={5} max={120} value={form.max_api_calls_per_minute} onChange={(e) => setForm({ ...form, max_api_calls_per_minute: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Alerta falta entrada (min)</Label>
                  <Input type="number" min={1} max={180} value={form.missing_entry_alert_minutes} onChange={(e) => setForm({ ...form, missing_entry_alert_minutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Escalamiento entrada (min)</Label>
                  <Input type="number" min={5} max={240} value={form.missing_entry_escalate_minutes} onChange={(e) => setForm({ ...form, missing_entry_escalate_minutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Alerta falta salida (min)</Label>
                  <Input type="number" min={1} max={240} value={form.missing_exit_alert_minutes} onChange={(e) => setForm({ ...form, missing_exit_alert_minutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Umbral carta atraso (min)</Label>
                  <Input type="number" min={1} max={240} value={form.tardiness_warning_threshold_minutes} onChange={(e) => setForm({ ...form, tardiness_warning_threshold_minutes: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label>Hora informe diario</Label>
                  <Input value={form.daily_report_hour} onChange={(e) => setForm({ ...form, daily_report_hour: e.target.value })} placeholder="08:00" />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t">
                <div className="flex items-center gap-2">
                  <Input type="number" min={1} max={30} value={importDays} onChange={(e) => setImportDays(Number(e.target.value))} className="w-20" />
                  <Button variant="outline" onClick={handleImportPunches} disabled={isPending}>
                    <Play className="h-4 w-4 mr-2" /> Importar Marcas ({importDays}d solo lectura)
                  </Button>
                </div>
                <Button onClick={handleSaveSettings} disabled={isPending}>Guardar Configuración</Button>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="outbox">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-base">Cola Outbox de Cambios Posteriores</CardTitle>
                <CardDescription>Solo cambios en turnos publicados, vacaciones, licencias y permisos -12.</CardDescription>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={handleRetryFailed} disabled={isPending}>
                  <RotateCcw className="h-4 w-4 mr-1" /> Reintentar Fallidos
                </Button>
                <Button variant="outline" size="sm" onClick={() => handleProcessOutbox(true)} disabled={isPending}>
                  Simular Outbox
                </Button>
                <Button
                  size="sm"
                  onClick={() => handleProcessOutbox(false)}
                  disabled={isPending || !form.sync_writes_enabled || !data.writesAllowedByEnv}
                >
                  Despachar Real
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Operación</TableHead>
                    <TableHead>RUT</TableHead>
                    <TableHead>Fecha</TableHead>
                    <TableHead>Estado</TableHead>
                    <TableHead>Intentos</TableHead>
                    <TableHead>Detalle</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {syncItems.length === 0 ? (
                    <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-6">Sin ítems en cola outbox.</TableCell></TableRow>
                  ) : syncItems.map((it) => (
                    <TableRow key={it.id}>
                      <TableCell className="font-mono text-xs">{it.operation_type}</TableCell>
                      <TableCell className="text-xs">{it.user_identifier}</TableCell>
                      <TableCell className="text-xs">{it.target_date}</TableCell>
                      <TableCell><Badge variant={it.status === 'failed' ? 'destructive' : 'secondary'}>{it.status}</Badge></TableCell>
                      <TableCell className="text-xs">{it.attempts}</TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[260px] truncate">{it.error_message || it.idempotency_key.slice(0, 12)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="verify">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Verificación de Correspondencia Roster Mensual ↔ GeoVictoria</CardTitle>
              <CardDescription>Compara turnos publicados en HRM contra attendancebook tras carga mensual Excel (solo lectura).</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label>Modo</Label>
                  <select
                    value={verifyMode}
                    onChange={(e) => setVerifyMode(e.target.value === 'range' ? 'range' : 'month')}
                    className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="month">Mes operacional</option>
                    <option value="range">Rango de fechas</option>
                  </select>
                </div>
                {verifyMode === 'month' ? (
                  <div className="space-y-1">
                    <Label>Mes operacional (YYYY-MM)</Label>
                    <Input type="month" value={verifyMonth} onChange={(e) => setVerifyMonth(e.target.value)} className="w-44" />
                  </div>
                ) : (
                  <>
                    <div className="space-y-1">
                      <Label>Desde</Label>
                      <Input type="date" value={verifyStartDate} onChange={(e) => setVerifyStartDate(e.target.value)} className="w-40" />
                    </div>
                    <div className="space-y-1">
                      <Label>Hasta</Label>
                      <Input type="date" value={verifyEndDate} onChange={(e) => setVerifyEndDate(e.target.value)} className="w-40" />
                    </div>
                  </>
                )}
                <Button onClick={handleVerifyRoster} disabled={isPending}>Verificar Correspondencia</Button>
              </div>
              {verifyResult?.success && (
                <div className="space-y-3">
                  <p className="text-sm font-medium">
                    Período {verifyResult.period?.periodStart} al {verifyResult.period?.periodEnd}: {verifyResult.matches}/{verifyResult.checkedDays} coincidencias, {verifyResult.discrepancies?.length || 0} discrepancias.
                  </p>
                  {verifyResult.discrepancies && verifyResult.discrepancies.length > 0 && (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Colaborador</TableHead>
                          <TableHead>Fecha</TableHead>
                          <TableHead>HRM (Turno / Permiso)</TableHead>
                          <TableHead>GeoVictoria (Turno / Permiso)</TableHead>
                          <TableHead>Motivo</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {verifyResult.discrepancies.slice(0, 50).map((d, idx) => (
                          <TableRow key={idx}>
                            <TableCell className="text-xs">{d.personnelName}</TableCell>
                            <TableCell className="text-xs">{d.date}</TableCell>
                            <TableCell className="text-xs font-mono">
                              {d.hrmShiftCode}
                              {d.hrmLeaveLabel ? ` · ${d.hrmLeaveLabel}` : ''}
                            </TableCell>
                            <TableCell className="text-xs">
                              {d.gvShiftDisplay}
                              {d.gvTimeOffDisplay && d.gvTimeOffDisplay !== 'Sin permiso' ? ` · ${d.gvTimeOffDisplay}` : ''}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">{d.reason}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Prueba Controlada de Licencia Única (Pre-chequeo / Escritura Aislada)</CardTitle>
              <CardDescription>
                Ejecuta consulta previa TimeOff/Get desde el servidor sin exponer credenciales y permite despachar exclusivamente una licencia autorizada, re-bloqueando escrituras automáticamente al finalizar.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1 flex-1 min-w-64">
                  <Label>ID de licencia en HRM (`leaves.id`)</Label>
                  <Input
                    placeholder="ej. 2f0ea9cb-91f9-4109-ab88-184313b9c234"
                    value={controlledLeaveId}
                    onChange={(e) => setControlledLeaveId(e.target.value)}
                  />
                </div>
                <Button variant="outline" onClick={handleInspectLeave} disabled={isPending}>
                  1. Pre-chequeo TimeOff/Get (Solo Lectura)
                </Button>
                <Button variant="destructive" onClick={handleControlledSingleWrite} disabled={isPending}>
                  2. Ejecutar Escritura Única Controlada
                </Button>
              </div>
              {controlledResult && (
                <pre className="p-3 bg-muted rounded text-xs overflow-auto max-h-72">
                  {JSON.stringify(controlledResult, null, 2)}
                </pre>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Prueba Controlada de Turno Único (`planning_upsert`)</CardTitle>
              <CardDescription>
                Inspecciona un ítem puntual de Outbox contra `AttendanceBook` y permite despachar exclusivamente ese cambio aislado, preservando el resto del historial y re-bloqueando escrituras al finalizar.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1 flex-1 min-w-64">
                  <Label>ID ítem Outbox o `source_id` (`shift_assignments.id`)</Label>
                  <Input
                    placeholder="ej. uuid de geovictoria_sync_items o shift_assignments"
                    value={controlledPlanId}
                    onChange={(e) => setControlledPlanId(e.target.value)}
                  />
                </div>
                <Button variant="outline" onClick={handleInspectPlanItem} disabled={isPending}>
                  1. Pre-chequeo AttendanceBook (Solo Lectura)
                </Button>
                <Button variant="destructive" onClick={handleControlledSinglePlanWrite} disabled={isPending}>
                  2. Ejecutar Turno Único Controlado
                </Button>
              </div>
              {controlledPlanResult && (
                <pre className="p-3 bg-muted rounded text-xs overflow-auto max-h-72">
                  {JSON.stringify(controlledPlanResult, null, 2)}
                </pre>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recuperación Controlada de Planificación Fallida por Fecha</CardTitle>
              <CardDescription>
                Clasifica ítems fallidos contra HRM y AttendanceBook sin reenviar turnos ya confirmados ni coincidentes, y despacha solo cambios reales pendientes re-bloqueando escrituras al finalizar.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label>Fecha operacional</Label>
                  <Input type="date" value={recoveryDate} onChange={(e) => setRecoveryDate(e.target.value)} className="w-44" />
                </div>
                <Button variant="outline" onClick={handleClassifyFailedDate} disabled={isPending}>
                  1. Clasificar Fallidos (Solo Lectura)
                </Button>
                <Button variant="outline" onClick={handleMarkSkippedDate} disabled={isPending}>
                  2. Cerrar Coincidentes / Obsoletos
                </Button>
                <Button
                  variant="destructive"
                  onClick={handleRecoverPendingDate}
                  disabled={isPending || !form.sync_writes_enabled || !data.writesAllowedByEnv}
                >
                  3. Despachar Solo Cambios Reales
                </Button>
              </div>
              {recoveryResult && (
                <pre className="p-3 bg-muted rounded text-xs overflow-auto max-h-80">
                  {JSON.stringify(recoveryResult, null, 2)}
                </pre>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="links">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card>
              <CardHeader><CardTitle className="text-sm">Trabajadores (RUT Normalizado)</CardTitle></CardHeader>
              <CardContent className="max-h-96 overflow-auto">
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Trabajador</TableHead><TableHead>RUT</TableHead><TableHead>Estado GV</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.workerLinks || []).map((w) => (
                      <TableRow key={w.personnel_id}>
                        <TableCell className="text-xs">{w.personnel_name}</TableCell>
                        <TableCell className="text-xs font-mono">{w.rut_normalized}</TableCell>
                        <TableCell><Badge variant={w.link_status === 'linked' ? 'default' : 'destructive'}>{w.link_status}</Badge></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle className="text-sm">Turnos (EXTERNAL_SHIFT_ID) y Permisos</CardTitle></CardHeader>
              <CardContent className="max-h-96 overflow-auto space-y-4">
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Ext ID</TableHead><TableHead>Descripción</TableHead><TableHead>Vinculado HRM</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.shiftMaps || []).map((m) => (
                      <TableRow key={m.id}>
                        <TableCell className="text-xs font-mono">{m.external_shift_id}</TableCell>
                        <TableCell className="text-xs">{m.gv_description}</TableCell>
                        <TableCell className="text-xs">{m.shift_id ? 'Sí' : 'No'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="history">
          <Card>
            <CardHeader><CardTitle className="text-sm">Historial de Ejecuciones</CardTitle></CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow><TableHead>Tipo</TableHead><TableHead>Estado</TableHead><TableHead>Leídos</TableHead><TableHead>Inicio</TableHead><TableHead>Error</TableHead></TableRow>
                </TableHeader>
                <TableBody>
                  {(data.syncRuns || []).map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="text-xs font-mono">{r.run_type}</TableCell>
                      <TableCell><Badge variant={r.status === 'failed' ? 'destructive' : 'secondary'}>{r.status}</Badge></TableCell>
                      <TableCell className="text-xs">{r.records_fetched}</TableCell>
                      <TableCell className="text-xs">{new Date(r.started_at).toLocaleString('es-CL')}</TableCell>
                      <TableCell className="text-xs text-red-600 max-w-[260px] truncate">{r.error_message || '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
