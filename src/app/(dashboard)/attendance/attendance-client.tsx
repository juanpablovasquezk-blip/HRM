'use client';

import React, { useState, useTransition } from 'react';
import Link from 'next/link';
import * as XLSX from 'xlsx';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from 'sonner';
import {
  Search,
  FileSpreadsheet,
  MapPinOff,
  FileDown,
  Lock,
  Unlock,
  Settings2,
  BellRing,
  Upload,
} from 'lucide-react';
import {
  classifyIncidentAction,
  closeMonthlyAttendanceAction,
  fetchAttendanceControlAction,
  getDisciplinaryDashboardAction,
  getMonthlyClosureAction,
  managePendingAlertAction,
  rectifyAttendanceAction,
  registerServiceExtensionAction,
  reopenMonthlyAttendanceAction,
  syncDisciplinaryLettersAction,
  updateWarningLetterWorkflowAction,
  uploadSignedWarningLetterAction,
  upsertClientAndServiceRuleAction,
} from './actions';
import type { AttendanceControlRecord, IncidentClassification } from '@/lib/attendance/service';
import { sortAttendanceControlRecords } from '@/lib/attendance/service';

const INCIDENT_OPTIONS: Array<{ value: IncidentClassification; label: string }> = [
  { value: 'attended_no_punch', label: 'Asistió, pero no marcó' },
  { value: 'called_sick', label: 'Avisó que está enfermo' },
  { value: 'justified_absence', label: 'Ausencia justificada' },
  { value: 'unexcused_no_notice', label: 'No asistió y no avisó' },
  { value: 'pending_confirmation', label: 'Pendiente de confirmar' },
  { value: 'device_or_system_failure', label: 'Falla del dispositivo o sistema de marcación' },
  { value: 'transport_delay', label: 'Atraso justificado por transporte' },
];

const STATUS_LABELS: Record<string, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
  scheduled: { label: 'Programado', variant: 'outline' },
  present: { label: 'Presente', variant: 'default' },
  late: { label: 'Atrasado', variant: 'secondary' },
  missing_entry: { label: 'Falta Entrada', variant: 'destructive' },
  missing_exit: { label: 'Falta Salida', variant: 'destructive' },
  missing_both: { label: 'Sin Marcas', variant: 'destructive' },
  absent: { label: 'Inasistencia', variant: 'destructive' },
  early_exit: { label: 'Salida Anticipada', variant: 'secondary' },
  leave: { label: 'Permiso/Licencia', variant: 'outline' },
  day_off: { label: 'Libre', variant: 'outline' },
  sync_pending: { label: 'Sin Sync GV', variant: 'outline' },
};

function fmtTime(iso: string | null) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
}

interface CatalogOption {
  id: string;
  name: string;
}

interface ServiceCatalogOption extends CatalogOption {
  allow_early_exit: boolean;
  allowed_marking_modality: string;
  authorized_box_sns?: string[];
}

interface PendingAlertRow {
  id: string;
  alert_type: string;
  status: string;
  message_preview: string | null;
}

interface ServiceExtensionRow {
  id: string;
  client_name: string;
  extension_date: string;
  extension_minutes: number;
  status: string;
  registered_by_name: string | null;
  created_at: string;
}

interface AttendanceDashboardData {
  startDate: string;
  endDate: string;
  records: AttendanceControlRecord[];
  kpis: {
    programmed: number;
    present: number;
    late: number;
    missingPunch: number;
    absent: number;
    earlyExit: number;
    overtimeMinutes: number;
    outsideGeofence: number;
    pendingIncidents: number;
    serviceExtensions: number;
  };
  pendingAlerts: PendingAlertRow[];
  extensions: ServiceExtensionRow[];
  catalogs: {
    companies: CatalogOption[];
    areas: CatalogOption[];
    positions: CatalogOption[];
    shifts: CatalogOption[];
    clients: CatalogOption[];
    services: ServiceCatalogOption[];
  };
}

interface WarningLetterRow {
  id: string;
  trigger_type: string;
  status: string;
  summary_reason: string;
  personnel: { first_name: string; last_name_father: string; rut: string } | null;
}

interface BonusIncidentRow {
  id: string;
  suggested_rule_code: string;
  reference_amount: number;
  personnel: { first_name: string; last_name_father: string } | null;
}

interface DisciplinaryDashboardData {
  letters: WarningLetterRow[];
  bonusIncidents: BonusIncidentRow[];
}

interface ClosureDashboardData {
  period: { operationalPeriod: string; periodStart: string; periodEnd: string; weeksCount: number };
  closure: { status: string } | null;
  checklist: Record<string, number>;
}

type GeofenceChoice = 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data';

export default function AttendanceControlClient({
  initialData,
  userRole,
}: {
  initialData: AttendanceDashboardData;
  userRole: string;
}) {
  const [data, setData] = useState<AttendanceDashboardData>(initialData);
  const [isPending, startTransition] = useTransition();
  const isAdmin = userRole === 'ADMIN';
  const isAdminOrHr = userRole === 'ADMIN' || userRole === 'HR';

  const [filters, setFilters] = useState({
    startDate: initialData.startDate || '',
    endDate: initialData.endDate || '',
    operationalPeriod: '',
    companyId: 'all',
    areaId: 'all',
    clientId: 'all',
    serviceId: 'all',
    positionId: 'all',
    shiftId: 'all',
    workerSearch: '',
    statusBucket: 'all',
  });

  const [incidentTarget, setIncidentTarget] = useState<AttendanceControlRecord | null>(null);
  const [incidentType, setIncidentType] = useState<IncidentClassification>('pending_confirmation');
  const [incidentNotes, setIncidentNotes] = useState('');

  const [rectifyTarget, setRectifyTarget] = useState<AttendanceControlRecord | null>(null);
  const [rectifyOvertime, setRectifyOvertime] = useState(0);
  const [rectifyGeo, setRectifyGeo] = useState<GeofenceChoice>('ok');
  const [rectifyReason, setRectifyReason] = useState('');

  const [extClient, setExtClient] = useState('');
  const [extDate, setExtDate] = useState(initialData.startDate || '');
  const [extMinutes, setExtMinutes] = useState(60);
  const [extFilterClient, setExtFilterClient] = useState('all');

  const [opMonth, setOpMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [discData, setDiscData] = useState<DisciplinaryDashboardData | null>(null);
  const [closureData, setClosureData] = useState<ClosureDashboardData | null>(null);
  const [reopenReason, setReopenReason] = useState('');

  const [svcForm, setSvcForm] = useState({
    clientName: '',
    serviceName: '',
    areaId: '',
    positionId: '',
    allowEarlyExit: false,
    allowedMarkingModality: 'mixed' as 'clock' | 'mobile_app' | 'mixed',
    authorizedBoxSnsCsv: '',
  });

  const refreshControl = (nextFilters = filters) => {
    startTransition(async () => {
      const res = await fetchAttendanceControlAction({
        startDate: nextFilters.operationalPeriod ? undefined : nextFilters.startDate,
        endDate: nextFilters.operationalPeriod ? undefined : nextFilters.endDate,
        operationalPeriod: nextFilters.operationalPeriod || undefined,
        companyId: nextFilters.companyId,
        areaId: nextFilters.areaId,
        clientId: nextFilters.clientId,
        serviceId: nextFilters.serviceId,
        positionId: nextFilters.positionId,
        shiftId: nextFilters.shiftId,
      });
      if (res.success && 'data' in res && res.data) {
        setData(res.data as unknown as AttendanceDashboardData);
      } else {
        toast.error(res.error || 'Error consultando asistencia');
      }
    });
  };

  const visibleRecords = sortAttendanceControlRecords(
    (data.records || []).filter((r) => {
      if (filters.workerSearch.trim()) {
        const q = filters.workerSearch.trim().toLowerCase();
        const full = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.rut || ''}`.toLowerCase();
        if (!full.includes(q)) return false;
      }
      if (filters.statusBucket === 'present') return ['present', 'late', 'early_exit'].includes(r.status);
      if (filters.statusBucket === 'late') return r.tardiness_minutes >= 1;
      if (filters.statusBucket === 'missing') return ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status);
      if (filters.statusBucket === 'absent') return r.status === 'absent';
      if (filters.statusBucket === 'early_exit') return r.early_exit_minutes > 0;
      if (filters.statusBucket === 'overtime') return r.approved_overtime_minutes > 0;
      if (filters.statusBucket === 'outside_geofence') return r.geofence_status === 'outside_geofence';
      if (filters.statusBucket === 'pending_incidents') {
        return (
          (['missing_entry', 'missing_exit', 'missing_both', 'absent', 'early_exit'].includes(r.status) ||
            r.entry_modality === 'unknown' ||
            r.exit_modality === 'unknown') &&
          !['admin_resolved', 'dismissed'].includes(r.incident_status)
        );
      }
      return true;
    })
  );

  const handleClassifySubmit = () => {
    if (!incidentTarget) return;
    startTransition(async () => {
      const res = await classifyIncidentAction({
        recordId: incidentTarget.id,
        incidentType,
        notes: incidentNotes,
      });
      if (res.success) {
        toast.success('Incidencia clasificada');
        setIncidentTarget(null);
        refreshControl();
      } else {
        toast.error(res.error || 'Error clasificando incidencia');
      }
    });
  };

  const handleRectifySubmit = () => {
    if (!rectifyTarget) return;
    startTransition(async () => {
      const res = await rectifyAttendanceAction({
        recordId: rectifyTarget.id,
        approvedOvertimeMinutes: rectifyOvertime,
        geofenceStatus: rectifyGeo,
        reason: rectifyReason,
      });
      if (res.success) {
        toast.success('Registro rectificado con auditoría');
        setRectifyTarget(null);
        refreshControl();
      } else {
        toast.error(res.error || 'Error al rectificar');
      }
    });
  };

  const handleCreateExtension = (e: React.FormEvent) => {
    e.preventDefault();
    startTransition(async () => {
      const matchedClient = (data.catalogs?.clients || []).find(
        (c) => c.name.toLowerCase() === extClient.trim().toLowerCase()
      );
      const res = await registerServiceExtensionAction({
        clientId: matchedClient?.id || null,
        clientName: extClient,
        extensionDate: extDate,
        extensionMinutes: extMinutes,
      });
      if (res.success) {
        toast.success('Extensión de servicio registrada');
        setExtClient('');
        refreshControl();
      } else {
        toast.error(res.error || 'Error registrando extensión');
      }
    });
  };

  const filteredExtensions = (data.extensions || []).filter(
    (ex) => extFilterClient === 'all' || ex.client_name === extFilterClient
  );

  const exportExtensionsExcel = () => {
    if (filteredExtensions.length === 0) {
      toast.info('Sin extensiones para exportar');
      return;
    }
    const totalMin = filteredExtensions.reduce((a, e) => a + Number(e.extension_minutes || 0), 0);
    const rows = [
      ...filteredExtensions.map((e) => ({
        Cliente: e.client_name,
        Fecha: e.extension_date,
        'Tiempo (min)': e.extension_minutes,
        'Tiempo (hrs)': Number((e.extension_minutes / 60).toFixed(2)),
        Estado: e.status === 'pending_supervisor' ? 'Pendiente supervisor' : 'Registrada',
        Responsable: e.registered_by_name || '—',
        'Fecha Registro': new Date(e.created_at).toLocaleString('es-CL'),
      })),
      {
        Cliente: 'TOTAL PERÍODO',
        Fecha: '',
        'Tiempo (min)': totalMin,
        'Tiempo (hrs)': Number((totalMin / 60).toFixed(2)),
        Estado: '',
        Responsable: '',
        'Fecha Registro': '',
      },
    ];
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Extensiones');
    XLSX.writeFile(wb, `Extensiones_Servicio_${data.startDate}_al_${data.endDate}.xlsx`);
  };

  const loadDisciplinary = () => {
    startTransition(async () => {
      const res = await getDisciplinaryDashboardAction(opMonth);
      if (res.success && 'letters' in res) {
        setDiscData(res as unknown as DisciplinaryDashboardData);
      } else {
        toast.error(res.error || 'Error cargando amonestaciones');
      }
    });
  };

  const handleSyncDisciplinary = () => {
    startTransition(async () => {
      const res = await syncDisciplinaryLettersAction(opMonth);
      if (res.success && 'omissionsConfirmed' in res) {
        toast.success(`Evaluado: ${res.omissionsConfirmed} omisiones, ${res.lettersCreated} cartas nuevas`);
        loadDisciplinary();
      } else {
        toast.error(res.error || 'Error evaluando amonestaciones');
      }
    });
  };

  const handleUploadSigned = async (letterId: string, file: File | null) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('letter_id', letterId);
    fd.append('file', file);
    startTransition(async () => {
      const res = await uploadSignedWarningLetterAction(fd);
      if (res.success) {
        toast.success('Carta firmada cargada en Hoja de Vida y notificada a RRHH');
        loadDisciplinary();
      } else {
        toast.error(res.error || 'Error cargando carta firmada');
      }
    });
  };

  const loadClosure = () => {
    startTransition(async () => {
      const res = await getMonthlyClosureAction(opMonth);
      if (res.success && 'data' in res) {
        setClosureData(res.data as unknown as ClosureDashboardData);
      } else {
        toast.error(res.error || 'Error cargando cierre mensual');
      }
    });
  };

  const k = data.kpis;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Control de Asistencia</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Conciliación operacional GeoVictoria vs Planificación HRM (regularizaciones se realizan exclusivamente en GeoVictoria).
          </p>
        </div>
        {isAdmin && (
          <Link href="/settings/geovictoria">
            <Button variant="outline" size="sm">
              <Settings2 className="h-4 w-4 mr-2" /> Panel GeoVictoria
            </Button>
          </Link>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {[
          { label: 'Programados', val: k.programmed ?? 0, bucket: 'all' },
          { label: 'Presentes', val: k.present ?? 0, bucket: 'present' },
          { label: 'Atrasados', val: k.late ?? 0, bucket: 'late' },
          { label: 'Sin Marca Ent/Sal', val: k.missingPunch ?? 0, bucket: 'missing' },
          { label: 'Inasistencias', val: k.absent ?? 0, bucket: 'absent' },
          { label: 'Salidas Anticipadas', val: k.earlyExit ?? 0, bucket: 'early_exit' },
          { label: 'HE (min)', val: k.overtimeMinutes ?? 0, bucket: 'overtime' },
          { label: 'Fuera Geocerca', val: k.outsideGeofence ?? 0, bucket: 'outside_geofence' },
          { label: 'Incidencias Pend.', val: k.pendingIncidents ?? 0, bucket: 'pending_incidents' },
          { label: 'Ext. Servicio', val: k.serviceExtensions ?? 0, bucket: 'all' },
        ].map((card) => (
          <Card
            key={card.label}
            className={`cursor-pointer transition-colors ${filters.statusBucket === card.bucket && card.bucket !== 'all' ? 'border-orange-500 bg-orange-50/40' : ''}`}
            onClick={() => setFilters((f) => ({ ...f, statusBucket: card.bucket }))}
          >
            <CardContent className="p-3">
              <p className="text-[11px] text-muted-foreground">{card.label}</p>
              <p className="text-xl font-bold mt-0.5">{card.val}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Tabs defaultValue="control" className="space-y-4">
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="control">Asistencia Programada vs Real</TabsTrigger>
          <TabsTrigger value="alerts">Alertas Pendientes ({data.pendingAlerts?.length || 0})</TabsTrigger>
          <TabsTrigger value="extensions">Extensiones de Servicio</TabsTrigger>
          <TabsTrigger value="warnings" onClick={() => !discData && loadDisciplinary()}>Amonestaciones</TabsTrigger>
          {isAdminOrHr && (
            <TabsTrigger value="closure" onClick={() => !closureData && loadClosure()}>Cierre Mensual</TabsTrigger>
          )}
          {isAdminOrHr && <TabsTrigger value="clients">Clientes y Servicios</TabsTrigger>}
        </TabsList>

        <TabsContent value="control" className="space-y-4">
          <Card>
            <CardContent className="p-4 grid grid-cols-2 md:grid-cols-5 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">Desde</Label>
                <Input type="date" value={filters.startDate} onChange={(e) => setFilters({ ...filters, startDate: e.target.value, operationalPeriod: '' })} />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Hasta</Label>
                <Input type="date" value={filters.endDate} onChange={(e) => setFilters({ ...filters, endDate: e.target.value, operationalPeriod: '' })} />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Período Operacional</Label>
                <Input type="month" value={filters.operationalPeriod} onChange={(e) => setFilters({ ...filters, operationalPeriod: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Empresa</Label>
                <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.companyId} onChange={(e) => setFilters({ ...filters, companyId: e.target.value })}>
                  <option value="all">Todas</option>
                  {(data.catalogs?.companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Área</Label>
                <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.areaId} onChange={(e) => setFilters({ ...filters, areaId: e.target.value })}>
                  <option value="all">Todas</option>
                  {(data.catalogs?.areas || []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Cliente</Label>
                <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.clientId} onChange={(e) => setFilters({ ...filters, clientId: e.target.value })}>
                  <option value="all">Todos</option>
                  {(data.catalogs?.clients || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Servicio</Label>
                <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.serviceId} onChange={(e) => setFilters({ ...filters, serviceId: e.target.value })}>
                  <option value="all">Todos</option>
                  {(data.catalogs?.services || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Cargo</Label>
                <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.positionId} onChange={(e) => setFilters({ ...filters, positionId: e.target.value })}>
                  <option value="all">Todos</option>
                  {(data.catalogs?.positions || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Turno</Label>
                <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.shiftId} onChange={(e) => setFilters({ ...filters, shiftId: e.target.value })}>
                  <option value="all">Todos</option>
                  {(data.catalogs?.shifts || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Trabajador (Nombre / RUT)</Label>
                <div className="flex gap-2">
                  <Input placeholder="Buscar..." value={filters.workerSearch} onChange={(e) => setFilters({ ...filters, workerSearch: e.target.value })} />
                  <Button size="sm" onClick={() => refreshControl()} disabled={isPending}>
                    <Search className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-0 overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Fecha Op.</TableHead>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Turno / Área</TableHead>
                    <TableHead>Prog.</TableHead>
                    <TableHead>Real (Ent / Sal)</TableHead>
                    <TableHead>Atraso / HE</TableHead>
                    <TableHead>Modalidad / Geocerca</TableHead>
                    <TableHead>Estado / Incidencia</TableHead>
                    <TableHead>Acciones</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleRecords.length === 0 ? (
                    <TableRow><TableCell colSpan={9} className="text-center py-8 text-muted-foreground">No hay registros para los filtros seleccionados.</TableCell></TableRow>
                  ) : visibleRecords.map((r) => {
                    const st = STATUS_LABELS[r.status] || { label: r.status, variant: 'outline' as const };
                    return (
                      <TableRow key={r.id}>
                        <TableCell className="text-xs font-mono">{r.operational_date}</TableCell>
                        <TableCell className="text-xs">
                          <div className="font-medium">{r.personnel?.first_name} {r.personnel?.last_name_father}</div>
                          <div className="text-muted-foreground">{r.personnel?.rut}</div>
                        </TableCell>
                        <TableCell className="text-xs">
                          <div>{r.shift?.name || '—'}</div>
                          <div className="text-muted-foreground">{r.area?.name || '—'} / {r.position?.name || '—'}</div>
                        </TableCell>
                        <TableCell className="text-xs font-mono">
                          {r.shift?.start_time?.slice(0, 5)}–{r.shift?.end_time?.slice(0, 5)}
                        </TableCell>
                        <TableCell className="text-xs font-mono">
                          {fmtTime(r.actual_entry_at)} / {fmtTime(r.actual_exit_at)}
                        </TableCell>
                        <TableCell className="text-xs">
                          {r.tardiness_minutes > 0 && <span className="text-amber-700 font-medium block">Atraso: {r.tardiness_minutes}m</span>}
                          {r.approved_overtime_minutes > 0 && <span className="text-emerald-700 font-medium block">HE: {r.approved_overtime_minutes}m</span>}
                          {r.approved_overtime_minutes === 0 && r.auto_comment === 'HE PENDIENTE VALIDACIÓN GEOCERCA' && (
                            <span className="text-amber-700 font-medium block">HE pendiente geocerca</span>
                          )}
                          {r.early_exit_minutes > 0 && <span className="text-orange-700 block">Sal. ant: {r.early_exit_minutes}m</span>}
                        </TableCell>
                        <TableCell className="text-xs">
                          <div>{r.entry_modality || r.exit_modality || '—'} {r.entry_box_sn ? `(${r.entry_box_sn})` : ''}</div>
                          {r.geofence_status === 'outside_geofence' && (
                            <Badge variant="destructive" className="mt-1 text-[10px]">
                              <MapPinOff className="h-3 w-3 mr-1" /> {r.auto_comment || 'MARCAJE FUERA DE GEOCERCA'}
                            </Badge>
                          )}
                          {(r.geofence_status === 'not_reported' || r.geofence_status === 'insufficient_data') &&
                            (r.entry_modality === 'mobile_app' || r.exit_modality === 'mobile_app' || r.geofence_status === 'insufficient_data') && (
                            <Badge variant="outline" className="mt-1 text-[10px] border-amber-300 text-amber-800 bg-amber-50">
                              Geocerca pendiente validación
                            </Badge>
                          )}
                          {r.geofence_status === 'ok' && (
                            <Badge variant="outline" className="mt-1 text-[10px] border-emerald-300 text-emerald-700 bg-emerald-50">
                              Geocerca OK
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-xs space-y-1">
                          <Badge variant={st.variant}>{st.label}</Badge>
                          {r.auto_comment === 'ATRASO JUSTIFICADO POR TRANSPORTE' && (
                            <div className="text-[10px] font-semibold text-blue-700">ATRASO JUSTIFICADO POR TRANSPORTE</div>
                          )}
                          {r.incident_type && (
                            <div className="text-[11px] text-muted-foreground">
                              {INCIDENT_OPTIONS.find((o) => o.value === r.incident_type)?.label || r.incident_type}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">
                          <div className="flex flex-col gap-1">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setIncidentTarget(r);
                                setIncidentType(r.incident_type || 'pending_confirmation');
                                setIncidentNotes(r.incident_notes || '');
                              }}
                            >
                              Clasificar
                            </Button>
                            {isAdminOrHr && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setRectifyTarget(r);
                                  setRectifyOvertime(r.approved_overtime_minutes || 0);
                                  setRectifyGeo((r.geofence_status as GeofenceChoice) || 'ok');
                                  setRectifyReason(r.rectification_reason || '');
                                }}
                              >
                                Rectificar
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="alerts">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2"><BellRing className="h-4 w-4 text-orange-600" /> Incidencias y Alertas Pendientes</CardTitle>
              <CardDescription>Incluye alertas generadas en turnos sin supervisor disponible para gestión del siguiente turno, ADMIN o RRHH.</CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow><TableHead>Tipo</TableHead><TableHead>Estado</TableHead><TableHead>Mensaje</TableHead><TableHead>Acción</TableHead></TableRow>
                </TableHeader>
                <TableBody>
                  {(data.pendingAlerts || []).length === 0 ? (
                    <TableRow><TableCell colSpan={4} className="text-center py-6 text-muted-foreground">Sin alertas pendientes.</TableCell></TableRow>
                  ) : (data.pendingAlerts || []).map((al) => (
                    <TableRow key={al.id}>
                      <TableCell className="text-xs font-mono">{al.alert_type}</TableCell>
                      <TableCell><Badge variant="secondary">{al.status}</Badge></TableCell>
                      <TableCell className="text-xs whitespace-pre-line">{al.message_preview}</TableCell>
                      <TableCell>
                        <Button size="sm" variant="outline" disabled={isPending} onClick={() => startTransition(async () => {
                          const r = await managePendingAlertAction(al.id);
                          if (r.success) { toast.success('Alerta marcada como gestionada'); refreshControl(); }
                        })}>
                          Marcar Gestionada
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="extensions" className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Registrar Extensión de Servicio</CardTitle>
                <CardDescription>Únicamente 3 campos obligatorios (independiente de HE y sin montos comerciales).</CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleCreateExtension} className="space-y-3">
                  <div className="space-y-1">
                    <Label>Cliente *</Label>
                    <Input required value={extClient} onChange={(e) => setExtClient(e.target.value)} placeholder="Ej: BLUE EXPRESS / FEDEX / DHL" list="ext-clients-list" />
                    <datalist id="ext-clients-list">
                      {(data.catalogs?.clients || []).map((c) => <option key={c.id} value={c.name} />)}
                    </datalist>
                  </div>
                  <div className="space-y-1">
                    <Label>Fecha *</Label>
                    <Input type="date" required value={extDate} onChange={(e) => setExtDate(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label>Tiempo de extensión (minutos) *</Label>
                    <Input type="number" min={1} max={1440} required value={extMinutes} onChange={(e) => setExtMinutes(Number(e.target.value))} />
                  </div>
                  <Button type="submit" className="w-full" disabled={isPending}>Registrar Extensión</Button>
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader className="flex flex-row items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">Reporte Mensual de Extensiones</CardTitle>
                  <CardDescription>Total acumulado: {filteredExtensions.reduce((a, e) => a + Number(e.extension_minutes || 0), 0)} min</CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <select className="h-9 rounded-md border px-2 text-sm" value={extFilterClient} onChange={(e) => setExtFilterClient(e.target.value)}>
                    <option value="all">Todos los clientes</option>
                    {Array.from(new Set((data.extensions || []).map((e) => e.client_name))).map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                  <Button variant="outline" size="sm" onClick={exportExtensionsExcel}>
                    <FileSpreadsheet className="h-4 w-4 mr-1" /> Excel
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Cliente</TableHead><TableHead>Fecha</TableHead><TableHead>Tiempo</TableHead><TableHead>Estado</TableHead><TableHead>Responsable</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredExtensions.length === 0 ? (
                      <TableRow><TableCell colSpan={5} className="text-center py-6 text-muted-foreground">Sin extensiones en el período.</TableCell></TableRow>
                    ) : filteredExtensions.map((ex) => (
                      <TableRow key={ex.id}>
                        <TableCell className="text-xs font-medium">{ex.client_name}</TableCell>
                        <TableCell className="text-xs">{ex.extension_date}</TableCell>
                        <TableCell className="text-xs">{ex.extension_minutes} min</TableCell>
                        <TableCell><Badge variant={ex.status === 'pending_supervisor' ? 'secondary' : 'outline'}>{ex.status}</Badge></TableCell>
                        <TableCell className="text-xs text-muted-foreground">{ex.registered_by_name || '—'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="warnings" className="space-y-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">Cartas de Amonestación y Omisiones (x3)</CardTitle>
                <CardDescription>Sin amonestaciones verbales. Omisiones acumuladas se arrastran entre períodos y nunca se reutilizan.</CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <Input type="month" value={opMonth} onChange={(e) => setOpMonth(e.target.value)} className="w-40" />
                <Button variant="outline" size="sm" onClick={loadDisciplinary} disabled={isPending}>Actualizar</Button>
                {isAdminOrHr && (
                  <Button size="sm" onClick={handleSyncDisciplinary} disabled={isPending}>Evaluar y Generar Cartas</Button>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-6">
              <Table>
                <TableHeader>
                  <TableRow><TableHead>Trabajador</TableHead><TableHead>Causal</TableHead><TableHead>Estado</TableHead><TableHead>Detalle</TableHead><TableHead>Flujo Documental</TableHead></TableRow>
                </TableHeader>
                <TableBody>
                  {(discData?.letters || []).length === 0 ? (
                    <TableRow><TableCell colSpan={5} className="text-center py-6 text-muted-foreground">Sin cartas registradas (presione Actualizar o Evaluar).</TableCell></TableRow>
                  ) : (discData?.letters || []).map((l) => (
                    <TableRow key={l.id}>
                      <TableCell className="text-xs">
                        <div className="font-medium">{l.personnel?.first_name} {l.personnel?.last_name_father}</div>
                        <div className="text-muted-foreground">{l.personnel?.rut}</div>
                      </TableCell>
                      <TableCell className="text-xs font-mono">{l.trigger_type}</TableCell>
                      <TableCell><Badge variant={l.status === 'annulled' ? 'destructive' : 'secondary'}>{l.status}</Badge></TableCell>
                      <TableCell className="text-xs max-w-[260px]">{l.summary_reason}</TableCell>
                      <TableCell className="text-xs">
                        <div className="flex flex-wrap gap-1.5 items-center">
                          <a href={`/api/attendance/warning-letters/${l.id}/pdf`} target="_blank" rel="noreferrer">
                            <Button size="sm" variant="outline"><FileDown className="h-3.5 w-3.5 mr-1" /> PDF</Button>
                          </a>
                          <label className="inline-flex items-center gap-1 cursor-pointer border rounded px-2 py-1 text-xs hover:bg-slate-50">
                            <Upload className="h-3.5 w-3.5" /> Subir Firmada
                            <input type="file" className="hidden" accept=".pdf,image/*" onChange={(e) => handleUploadSigned(l.id, e.target.files?.[0] || null)} />
                          </label>
                          <Button size="sm" variant="ghost" onClick={() => startTransition(async () => {
                            const notes = window.prompt('Constancia negativa de firma:');
                            if (notes === null) return;
                            const r = await updateWarningLetterWorkflowAction({ letterId: l.id, action: 'refuse_signature', notes });
                            if (r.success) { toast.success('Negativa de firma registrada'); loadDisciplinary(); }
                          })}>Negativa Firma</Button>
                          {isAdminOrHr && (
                            <>
                              <Button size="sm" variant="ghost" onClick={() => startTransition(async () => {
                                const receipt = window.prompt('N° comprobante Inspección del Trabajo (DT):') || '';
                                const r = await updateWarningLetterWorkflowAction({ letterId: l.id, action: 'dt_submit', dtReceiptNumber: receipt });
                                if (r.success) { toast.success('Trámite DT registrado'); loadDisciplinary(); }
                              })}>Trámite DT</Button>
                              <Button size="sm" variant="ghost" className="text-red-600" onClick={() => startTransition(async () => {
                                const notes = window.prompt('Justificación de anulación:');
                                if (!notes) return;
                                const r = await updateWarningLetterWorkflowAction({ letterId: l.id, action: 'annul', notes });
                                if (r.success) { toast.success('Carta anulada'); loadDisciplinary(); }
                                else toast.error(r.error);
                              })}>Anular</Button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>

              <div>
                <h3 className="text-sm font-semibold mb-2">Antecedentes Bono de Responsabilidad (Solo registro — pendiente validación jurídica, sin descuentos automáticos)</h3>
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Trabajador</TableHead><TableHead>Regla Referencial</TableHead><TableHead>Monto Ref.</TableHead><TableHead>Estado Legal</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {(discData?.bonusIncidents || []).length === 0 ? (
                      <TableRow><TableCell colSpan={4} className="text-center py-4 text-muted-foreground text-xs">Sin antecedentes en este período.</TableCell></TableRow>
                    ) : (discData?.bonusIncidents || []).map((b) => (
                      <TableRow key={b.id}>
                        <TableCell className="text-xs">{b.personnel?.first_name} {b.personnel?.last_name_father}</TableCell>
                        <TableCell className="text-xs font-mono">{b.suggested_rule_code}</TableCell>
                        <TableCell className="text-xs">${Number(b.reference_amount || 0).toLocaleString('es-CL')}</TableCell>
                        <TableCell><Badge variant="outline">Validación jurídica pendiente</Badge></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {isAdminOrHr && (
          <TabsContent value="closure">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle className="text-base">Cierre Mensual de Asistencia (4 o 5 Semanas Completas)</CardTitle>
                  <CardDescription>Checklist de revisión previo a remuneraciones. Firmas o extensiones comerciales pendientes no bloquean el pago.</CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <Input type="month" value={opMonth} onChange={(e) => setOpMonth(e.target.value)} className="w-40" />
                  <Button variant="outline" size="sm" onClick={loadClosure} disabled={isPending}>Cargar Checklist</Button>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {closureData && (
                  <>
                    <div className="flex items-center justify-between bg-slate-50 p-3 rounded-lg border">
                      <div className="text-sm">
                        <strong>Período {closureData.period.operationalPeriod}:</strong> {closureData.period.periodStart} al {closureData.period.periodEnd} ({closureData.period.weeksCount} semanas)
                      </div>
                      <Badge variant={closureData.closure?.status === 'closed' ? 'default' : 'secondary'}>
                        {closureData.closure?.status || 'open'}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                      {Object.entries(closureData.checklist || {}).map(([key, val]) => (
                        <div key={key} className="border rounded p-2.5">
                          <div className="text-muted-foreground">{key}</div>
                          <div className="text-base font-bold">{String(val)}</div>
                        </div>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-3 pt-2 border-t items-center justify-between">
                      {closureData.closure?.status !== 'closed' ? (
                        <Button onClick={() => startTransition(async () => {
                          const r = await closeMonthlyAttendanceAction(opMonth);
                          if (r.success) { toast.success('Asistencia mensual cerrada con snapshot reproducible'); loadClosure(); }
                          else toast.error(r.error);
                        })} disabled={isPending}>
                          <Lock className="h-4 w-4 mr-2" /> Cerrar Período Mensual
                        </Button>
                      ) : isAdmin ? (
                        <div className="flex gap-2 w-full max-w-xl">
                          <Input placeholder="Justificación obligatoria para reabrir (solo ADMIN)..." value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} />
                          <Button variant="destructive" onClick={() => startTransition(async () => {
                            const r = await reopenMonthlyAttendanceAction(opMonth, reopenReason);
                            if (r.success) { toast.success('Cierre reabierto con auditoría'); setReopenReason(''); loadClosure(); }
                            else toast.error(r.error);
                          })} disabled={isPending}>
                            <Unlock className="h-4 w-4 mr-1" /> Reabrir
                          </Button>
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">Período cerrado. Solo ADMIN puede reabrir con justificación.</p>
                      )}
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}

        {isAdminOrHr && (
          <TabsContent value="clients">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Configuración por Cliente y Servicio</CardTitle>
                <CardDescription>Define autorización de salida anticipada al terminar operación y modalidad/relojes permitidos.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 border p-3 rounded-lg">
                  <div className="space-y-1">
                    <Label className="text-xs">Cliente *</Label>
                    <Input value={svcForm.clientName} onChange={(e) => setSvcForm({ ...svcForm, clientName: e.target.value })} placeholder="BLUE EXPRESS" />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Servicio *</Label>
                    <Input value={svcForm.serviceName} onChange={(e) => setSvcForm({ ...svcForm, serviceName: e.target.value })} placeholder="OPERACION NOCTURNA" />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Modalidad Marcación</Label>
                    <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={svcForm.allowedMarkingModality} onChange={(e) => setSvcForm({ ...svcForm, allowedMarkingModality: e.target.value as 'clock' | 'mobile_app' | 'mixed' })}>
                      <option value="mixed">Mixta (Reloj + App)</option>
                      <option value="clock">Solo Reloj Control</option>
                      <option value="mobile_app">Solo App Geocerca</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Relojes Autorizados (BoxSn coma-sep)</Label>
                    <Input value={svcForm.authorizedBoxSnsCsv} onChange={(e) => setSvcForm({ ...svcForm, authorizedBoxSnsCsv: e.target.value })} placeholder="CJIJ212460078" />
                  </div>
                  <div className="flex items-center gap-2 pt-5">
                    <Switch checked={svcForm.allowEarlyExit} onCheckedChange={(v) => setSvcForm({ ...svcForm, allowEarlyExit: v })} />
                    <Label className="text-xs">Permite salida anticipada al finalizar operación</Label>
                  </div>
                  <div className="pt-4">
                    <Button onClick={() => startTransition(async () => {
                      const r = await upsertClientAndServiceRuleAction(svcForm);
                      if (r.success) { toast.success('Regla cliente/servicio guardada'); refreshControl(); }
                      else toast.error(r.error);
                    })} disabled={isPending}>Guardar Regla</Button>
                  </div>
                </div>

                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Servicio</TableHead><TableHead>Salida Anticipada</TableHead><TableHead>Modalidad</TableHead><TableHead>BoxSn</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.catalogs?.services || []).map((sv) => (
                      <TableRow key={sv.id}>
                        <TableCell className="text-xs font-medium">{sv.name}</TableCell>
                        <TableCell className="text-xs">{sv.allow_early_exit ? 'Permitida' : 'No permitida (genera incidencia)'}</TableCell>
                        <TableCell className="text-xs">{sv.allowed_marking_modality}</TableCell>
                        <TableCell className="text-xs font-mono">{(sv.authorized_box_sns || []).join(', ') || 'Cualquiera'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>

      <Dialog open={Boolean(incidentTarget)} onOpenChange={(o) => !o && setIncidentTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Clasificar Incidencia de Asistencia</DialogTitle>
            <DialogDescription>
              Las marcaciones faltantes o correcciones se regularizan exclusivamente en GeoVictoria. HRM conserva historial y clasificación.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Clasificación</Label>
              <select className="flex h-10 w-full rounded-md border px-3 text-sm" value={incidentType} onChange={(e) => setIncidentType(e.target.value as IncidentClassification)}>
                {INCIDENT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <Label>Observaciones</Label>
              <Textarea value={incidentNotes} onChange={(e) => setIncidentNotes(e.target.value)} placeholder="Detalle de respaldo..." />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIncidentTarget(null)}>Cancelar</Button>
            <Button onClick={handleClassifySubmit} disabled={isPending}>Guardar Clasificación</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(rectifyTarget)} onOpenChange={(o) => !o && setRectifyTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rectificación Administrativa (ADMIN / RRHH)</DialogTitle>
            <DialogDescription>Requiere justificación cuando se acredite trabajo efectivo o ajuste de geocerca.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Minutos adicionales aprobados (HE)</Label>
              <Input type="number" min={0} value={rectifyOvertime} onChange={(e) => setRectifyOvertime(Number(e.target.value))} />
            </div>
            <div className="space-y-1">
              <Label>Estado Geocerca</Label>
              <select className="flex h-10 w-full rounded-md border px-3 text-sm" value={rectifyGeo} onChange={(e) => setRectifyGeo(e.target.value as GeofenceChoice)}>
                <option value="ok">Dentro de geocerca / Validado</option>
                <option value="authorized_clock">Reloj autorizado</option>
                <option value="outside_geofence">Fuera de geocerca (sin HE)</option>
                <option value="not_reported">No informado</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label>Justificación obligatoria *</Label>
              <Textarea value={rectifyReason} onChange={(e) => setRectifyReason(e.target.value)} placeholder="Ej: Aprobado trabajo efectivo en bodega..." />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRectifyTarget(null)}>Cancelar</Button>
            <Button onClick={handleRectifySubmit} disabled={isPending}>Guardar Rectificación</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
