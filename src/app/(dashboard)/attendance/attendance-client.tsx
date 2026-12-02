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
  FileDown,
  Lock,
  Unlock,
  Settings2,
  BellRing,
  Upload,
  X,
  Eye,
} from 'lucide-react';
import {
  annulServiceExtensionAction,
  authorizeEarlyExitAction,
  classifyIncidentAction,
  closeMonthlyAttendanceAction,
  fetchAttendanceControlAction,
  getDisciplinaryDashboardAction,
  getMonthlyClosureAction,
  managePendingAlertAction,
  previewDailyOperationalReportAction,
  rectifyAttendanceAction,
  rectifyServiceExtensionAction,
  registerServiceExtensionAction,
  reopenMonthlyAttendanceAction,
  seedDefaultClientPoliciesAction,
  syncDisciplinaryLettersAction,
  toggleServicePolicyActiveAction,
  updateWarningLetterWorkflowAction,
  uploadSignedWarningLetterAction,
  upsertClientAndServiceRuleAction,
  validateTardinessAction,
} from './actions';
import type {
  AttendanceControlRecord,
  AttendanceKpiBucket,
  IncidentClassification,
} from '@/lib/attendance/control-view';
import {
  computeAttendanceKpis,
  doesClientAllowEarlyExitByDefault,
  filterAttendanceBaseRecords,
  getDetectedOvertimeMinutes,
  matchesAttendanceBucket,
  sortAttendanceControlRecords,
} from '@/lib/attendance/control-view';

function getChileDateIso(offsetDays = 0): string {
  const now = new Date();
  const chileStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(now);
  if (offsetDays === 0) return chileStr;
  const [y, m, d] = chileStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return dt.toISOString().slice(0, 10);
}

function getQuickDateRange(preset: 'today' | 'yesterday' | 'week' | 'month'): { startDate: string; endDate: string } {
  const today = getChileDateIso(0);
  if (preset === 'today') return { startDate: today, endDate: today };
  if (preset === 'yesterday') {
    const yest = getChileDateIso(-1);
    return { startDate: yest, endDate: yest };
  }
  const [y, m, d] = today.split('-').map(Number);
  const utcToday = new Date(Date.UTC(y, m - 1, d));
  if (preset === 'week') {
    const dayOfWeek = utcToday.getUTCDay();
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const mon = new Date(Date.UTC(y, m - 1, d + diffToMon));
    const sun = new Date(Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate() + 6));
    return { startDate: mon.toISOString().slice(0, 10), endDate: sun.toISOString().slice(0, 10) };
  }
  const monthStart = `${today.slice(0, 7)}-01`;
  const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { startDate: monthStart, endDate: monthEnd };
}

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
  client_id?: string | null;
  allow_early_exit: boolean;
  allowed_marking_modality: string;
  authorized_box_sns?: string[];
  is_active?: boolean;
}

interface PendingAlertRow {
  id: string;
  alert_type: string;
  status: string;
  message_preview: string | null;
  created_at?: string | null;
  sent_at?: string | null;
  managed_at?: string | null;
  recipient_corporate_phone?: string | null;
  recipient?: { first_name: string; last_name_father: string } | null;
  attendance_record?: {
    operational_date?: string | null;
    scheduled_start_at?: string | null;
    personnel?: { first_name: string; last_name_father: string } | null;
    company?: { name: string } | null;
    area?: { name: string } | null;
    client?: { name: string } | null;
    service?: { name: string } | null;
  } | null;
}

interface ServiceExtensionRow {
  id: string;
  client_name: string;
  extension_date: string;
  extension_minutes: number;
  observation?: string | null;
  status: string;
  registered_by_name: string | null;
  created_at: string;
}

function fmtHoursMin(totalMinutes: number): string {
  const mins = Math.max(0, Math.round(totalMinutes));
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
}

interface AttendanceDashboardData {
  startDate: string;
  endDate: string;
  records: AttendanceControlRecord[];
  kpis: {
    programmed: number;
    present: number;
    toStart: number;
    inService: number;
    latePending: number;
    lateValidated: number;
    lateJustified: number;
    missingEntry: number;
    missingExit: number;
    absent: number;
    earlyExit: number;
    overtimeCount: number;
    overtimeMinutes: number;
    holidayCount?: number;
    holidayMinutes?: number;
    pendingIncidents: number;
    serviceExtensions: number;
    serviceExtensionMinutes: number;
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

  const [activeTab, setActiveTab] = useState('control');
  const [page, setPage] = useState(1);
  const pageSize = 50;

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
    attendanceStatus: 'all',
    incidentType: 'all',
    statusBucket: null as AttendanceKpiBucket | null,
  });

  const [incidentTarget, setIncidentTarget] = useState<AttendanceControlRecord | null>(null);
  const [incidentType, setIncidentType] = useState<IncidentClassification>('pending_confirmation');
  const [incidentNotes, setIncidentNotes] = useState('');

  const [rectifyTarget, setRectifyTarget] = useState<AttendanceControlRecord | null>(null);
  const [rectifyOvertime, setRectifyOvertime] = useState(0);
  const [rectifyGeo, setRectifyGeo] = useState<GeofenceChoice>('ok');
  const [rectifyReason, setRectifyReason] = useState('');

  const [tardinessTarget, setTardinessTarget] = useState<AttendanceControlRecord | null>(null);
  const [tardinessDecision, setTardinessDecision] = useState<'pending' | 'attributable' | 'transport' | 'other'>('pending');
  const [tardinessNotes, setTardinessNotes] = useState('');

  const [earlyExitTarget, setEarlyExitTarget] = useState<AttendanceControlRecord | null>(null);
  const [earlyExitReason, setEarlyExitReason] = useState('');

  const [extClient, setExtClient] = useState('');
  const [extDate, setExtDate] = useState(initialData.startDate || '');
  const [extMinutes, setExtMinutes] = useState(60);
  const [extObs, setExtObs] = useState('');
  const [extFilterClient, setExtFilterClient] = useState('all');
  const [extActionTarget, setExtActionTarget] = useState<ServiceExtensionRow | null>(null);
  const [extActionMode, setExtActionMode] = useState<'rectify' | 'annul'>('rectify');
  const [extActionMinutes, setExtActionMinutes] = useState(60);
  const [extActionObs, setExtActionObs] = useState('');
  const [extActionReason, setExtActionReason] = useState('');

  const [reportPreviewOpen, setReportPreviewOpen] = useState(false);
  const [reportPreviewDate, setReportPreviewDate] = useState(() => getChileDateIso(-1));
  const [reportPreviewHtml, setReportPreviewHtml] = useState('');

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

  const baseRecords = filterAttendanceBaseRecords(data.records || [], {
    workerSearch: filters.workerSearch,
    attendanceStatus: filters.attendanceStatus,
    incidentType: filters.incidentType,
  });
  const liveKpis = computeAttendanceKpis(baseRecords, data.extensions || []);
  const visibleRecords = sortAttendanceControlRecords(
    filters.statusBucket ? baseRecords.filter((r) => matchesAttendanceBucket(r, filters.statusBucket!)) : baseRecords
  );
  const totalPages = Math.max(1, Math.ceil(visibleRecords.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedRecords = visibleRecords.slice((safePage - 1) * pageSize, safePage * pageSize);

  const applyQuickRange = (preset: 'today' | 'yesterday' | 'week' | 'month') => {
    const range = getQuickDateRange(preset);
    const next = { ...filters, startDate: range.startDate, endDate: range.endDate, operationalPeriod: '' };
    setFilters(next);
    setPage(1);
    refreshControl(next);
  };

  const handleClearFilters = () => {
    const today = getChileDateIso(0);
    const next = {
      startDate: today,
      endDate: today,
      operationalPeriod: '',
      companyId: 'all',
      areaId: 'all',
      clientId: 'all',
      serviceId: 'all',
      positionId: 'all',
      shiftId: 'all',
      workerSearch: '',
      attendanceStatus: 'all',
      incidentType: 'all',
      statusBucket: null as AttendanceKpiBucket | null,
    };
    setFilters(next);
    setPage(1);
    refreshControl(next);
  };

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
        observation: extObs,
      });
      if (res.success) {
        toast.success('Extensión de servicio registrada');
        setExtClient('');
        setExtObs('');
        refreshControl();
      } else {
        toast.error(res.error || 'Error registrando extensión');
      }
    });
  };

  const activeExtensions = (data.extensions || []).filter((ex) => ex.status !== 'annulled');
  const filteredExtensions = (data.extensions || []).filter(
    (ex) => extFilterClient === 'all' || ex.client_name === extFilterClient
  );
  const activeFilteredExtensions = filteredExtensions.filter((ex) => ex.status !== 'annulled');
  const clientSummaryMap = new Map<string, { client: string; count: number; minutes: number }>();
  for (const ex of activeFilteredExtensions) {
    const cur = clientSummaryMap.get(ex.client_name) || { client: ex.client_name, count: 0, minutes: 0 };
    cur.count += 1;
    cur.minutes += Number(ex.extension_minutes || 0);
    clientSummaryMap.set(ex.client_name, cur);
  }
  const clientSummaryList = Array.from(clientSummaryMap.values()).sort((a, b) => b.minutes - a.minutes);

  const exportExtensionsExcel = () => {
    if (filteredExtensions.length === 0) {
      toast.info('Sin extensiones para exportar');
      return;
    }
    const totalMin = activeFilteredExtensions.reduce((a, e) => a + Number(e.extension_minutes || 0), 0);
    const rows = [
      ...filteredExtensions.map((e) => ({
        Cliente: e.client_name,
        Fecha: e.extension_date,
        'Tiempo (min)': e.extension_minutes,
        'Equivalencia (h m)': fmtHoursMin(e.extension_minutes),
        Observación: e.observation || '—',
        Estado:
          e.status === 'annulled'
            ? 'Anulada'
            : e.status === 'rectified'
            ? 'Rectificada'
            : e.status === 'pending_supervisor'
            ? 'Pendiente supervisor'
            : 'Registrada',
        Responsable: e.registered_by_name || '—',
        'Fecha Registro': new Date(e.created_at).toLocaleString('es-CL'),
      })),
      {
        Cliente: 'TOTAL VIGENTE PERÍODO',
        Fecha: '',
        'Tiempo (min)': totalMin,
        'Equivalencia (h m)': fmtHoursMin(totalMin),
        Observación: '',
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

  const loadReportPreview = (targetDate = reportPreviewDate) => {
    startTransition(async () => {
      const res = await previewDailyOperationalReportAction(targetDate);
      if (res.success && 'html' in res) {
        setReportPreviewHtml(res.html);
        setReportPreviewOpen(true);
      } else {
        toast.error(res.error || 'Error generando vista previa');
      }
    });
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

  const kpiCards: Array<{
    label: string;
    val: string | number;
    bucket: AttendanceKpiBucket | 'extensions';
    tone: 'neutral' | 'ok' | 'review' | 'alert';
  }> = [
    { label: 'Programados', val: liveKpis.programmed, bucket: 'all', tone: 'neutral' },
    { label: 'Presentes', val: liveKpis.present, bucket: 'present', tone: 'ok' },
    { label: 'Por Iniciar Turno', val: liveKpis.toStart, bucket: 'to_start', tone: 'neutral' },
    { label: 'En Servicio Ahora', val: liveKpis.inService, bucket: 'in_service', tone: 'ok' },
    { label: 'Atrasos Pendientes', val: liveKpis.latePending, bucket: 'late_pending', tone: 'review' },
    { label: 'Atrasos Validados', val: liveKpis.lateValidated, bucket: 'late_validated', tone: 'review' },
    { label: 'Atrasos Justificados', val: liveKpis.lateJustified, bucket: 'late_justified', tone: 'ok' },
    { label: 'Omisiones Entrada', val: liveKpis.missingEntry, bucket: 'missing_entry', tone: 'alert' },
    { label: 'Omisiones Salida', val: liveKpis.missingExit, bucket: 'missing_exit', tone: 'alert' },
    { label: 'Inasistencias Injust.', val: liveKpis.absent, bucket: 'absent', tone: 'alert' },
    { label: 'Salidas Anticipadas', val: liveKpis.earlyExit, bucket: 'early_exit', tone: 'review' },
    { label: 'HE Detectadas', val: `${liveKpis.overtimeCount} (${liveKpis.overtimeMinutes}m)`, bucket: 'overtime', tone: 'review' },
    { label: 'Horas en Feriado', val: `${liveKpis.holidayCount} (${liveKpis.holidayMinutes}m)`, bucket: 'holiday', tone: 'review' },
    { label: 'Incidencias Pendientes', val: liveKpis.pendingIncidents, bucket: 'pending_incidents', tone: 'alert' },
    { label: 'Ext. de Servicio', val: liveKpis.serviceExtensions, bucket: 'extensions', tone: 'neutral' },
  ];

  const toneStyle: Record<'neutral' | 'ok' | 'review' | 'alert', string> = {
    neutral: 'border-slate-200 hover:border-slate-400',
    ok: 'border-emerald-200 bg-emerald-50/30 hover:border-emerald-400',
    review: 'border-amber-200 bg-amber-50/30 hover:border-amber-400',
    alert: 'border-rose-200 bg-rose-50/30 hover:border-rose-400',
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Control de Asistencia</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Conciliación operacional GeoVictoria vs Planificación HRM (regularizaciones se realizan exclusivamente en GeoVictoria).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdminOrHr && (
            <Button variant="outline" size="sm" onClick={() => loadReportPreview()} disabled={isPending}>
              <Eye className="h-4 w-4 mr-2" /> Vista Previa Informe Diario
            </Button>
          )}
          {isAdmin && (
            <Link href="/settings/geovictoria">
              <Button variant="outline" size="sm">
                <Settings2 className="h-4 w-4 mr-2" /> Panel GeoVictoria
              </Button>
            </Link>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
        {kpiCards.map((card) => {
          const isSelected = card.bucket !== 'extensions' && filters.statusBucket === card.bucket;
          return (
            <Card
              key={card.label}
              className={`cursor-pointer transition-all ${toneStyle[card.tone]} ${isSelected ? 'ring-2 ring-orange-500 border-orange-500' : ''}`}
              onClick={() => {
                if (card.bucket === 'extensions') {
                  setActiveTab('extensions');
                  return;
                }
                setPage(1);
                setFilters((f) => ({
                  ...f,
                  statusBucket: f.statusBucket === card.bucket ? null : (card.bucket as AttendanceKpiBucket),
                }));
              }}
            >
              <CardContent className="p-3">
                <p className="text-[11px] text-muted-foreground leading-tight">{card.label}</p>
                <p className="text-lg font-bold mt-1">{card.val}</p>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {filters.statusBucket && (
        <div className="flex items-center gap-2 text-xs">
          <Badge variant="secondary">
            Filtro indicador activo: {kpiCards.find((c) => c.bucket === filters.statusBucket)?.label || filters.statusBucket} ({visibleRecords.length})
          </Badge>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => {
              setPage(1);
              setFilters((f) => ({ ...f, statusBucket: null }));
            }}
          >
            <X className="h-3 w-3 mr-1" /> Quitar filtro de indicador
          </Button>
        </div>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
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
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => applyQuickRange('today')} disabled={isPending}>Hoy</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => applyQuickRange('yesterday')} disabled={isPending}>Ayer</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => applyQuickRange('week')} disabled={isPending}>Esta semana</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => applyQuickRange('month')} disabled={isPending}>Este mes</Button>
                </div>
                <Button type="button" variant="ghost" size="sm" onClick={handleClearFilters} disabled={isPending}>
                  <X className="h-4 w-4 mr-1" /> Limpiar filtros
                </Button>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Desde</Label>
                  <Input type="date" value={filters.startDate} onChange={(e) => { setPage(1); setFilters({ ...filters, startDate: e.target.value, operationalPeriod: '' }); }} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Hasta</Label>
                  <Input type="date" value={filters.endDate} onChange={(e) => { setPage(1); setFilters({ ...filters, endDate: e.target.value, operationalPeriod: '' }); }} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Período Operacional</Label>
                  <Input type="month" value={filters.operationalPeriod} onChange={(e) => { setPage(1); setFilters({ ...filters, operationalPeriod: e.target.value }); }} />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Empresa</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.companyId} onChange={(e) => { setPage(1); setFilters({ ...filters, companyId: e.target.value }); }}>
                    <option value="all">Todas</option>
                    {(data.catalogs?.companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Área</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.areaId} onChange={(e) => { setPage(1); setFilters({ ...filters, areaId: e.target.value }); }}>
                    <option value="all">Todas</option>
                    {(data.catalogs?.areas || []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Cliente</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.clientId} onChange={(e) => { setPage(1); setFilters({ ...filters, clientId: e.target.value }); }}>
                    <option value="all">Todos</option>
                    {(data.catalogs?.clients || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Servicio</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.serviceId} onChange={(e) => { setPage(1); setFilters({ ...filters, serviceId: e.target.value }); }}>
                    <option value="all">Todos</option>
                    {(data.catalogs?.services || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Cargo</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.positionId} onChange={(e) => { setPage(1); setFilters({ ...filters, positionId: e.target.value }); }}>
                    <option value="all">Todos</option>
                    {(data.catalogs?.positions || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Turno</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.shiftId} onChange={(e) => { setPage(1); setFilters({ ...filters, shiftId: e.target.value }); }}>
                    <option value="all">Todos</option>
                    {(data.catalogs?.shifts || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Estado de asistencia</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.attendanceStatus} onChange={(e) => { setPage(1); setFilters({ ...filters, attendanceStatus: e.target.value }); }}>
                    <option value="all">Todos</option>
                    {Object.entries(STATUS_LABELS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Tipo de incidencia</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.incidentType} onChange={(e) => { setPage(1); setFilters({ ...filters, incidentType: e.target.value }); }}>
                    <option value="all">Todas</option>
                    <option value="none">Sin incidencia</option>
                    {INCIDENT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Trabajador (Nombre / RUT)</Label>
                  <div className="flex gap-2">
                    <Input placeholder="Buscar..." value={filters.workerSearch} onChange={(e) => { setPage(1); setFilters({ ...filters, workerSearch: e.target.value }); }} />
                    <Button size="sm" onClick={() => refreshControl()} disabled={isPending}>
                      <Search className="h-4 w-4" />
                    </Button>
                  </div>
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
                    <TableHead>Modalidad</TableHead>
                    <TableHead>Estado / Incidencia</TableHead>
                    <TableHead>Acciones</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedRecords.length === 0 ? (
                    <TableRow><TableCell colSpan={9} className="text-center py-8 text-muted-foreground">No hay registros para los filtros seleccionados.</TableCell></TableRow>
                  ) : paginatedRecords.map((r) => {
                    const st = STATUS_LABELS[r.status] || { label: r.status, variant: 'outline' as const };
                    const detectedOvertime = r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r);
                    const holidayMins = Number(r.holiday_worked_minutes || 0);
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
                          {detectedOvertime > 0 && <span className="text-emerald-700 font-medium block">HE ord: {detectedOvertime}m</span>}
                          {holidayMins > 0 && (
                            <span className="text-indigo-700 font-medium block">
                              Feriado: {holidayMins}m {r.holiday_names?.length ? `(${r.holiday_names.join(', ')})` : ''}
                            </span>
                          )}
                          {r.holiday_break_review_required && (
                            <Badge variant="outline" className="mt-0.5 text-[10px] border-amber-300 text-amber-800 bg-amber-50">
                              Colación feriado por revisar
                            </Badge>
                          )}
                          {r.early_exit_minutes > 0 && <span className="text-orange-700 block">Sal. ant: {r.early_exit_minutes}m</span>}
                        </TableCell>
                        <TableCell className="text-xs">
                          <div>{r.entry_modality || r.exit_modality || '—'} {r.entry_box_sn ? `(${r.entry_box_sn})` : ''}</div>
                          {r.transport_modality === 'coordinated' && (
                            <Badge variant="outline" className="mt-1 text-[10px] border-blue-300 text-blue-700 bg-blue-50">
                              Transp. Coordinado
                            </Badge>
                          )}
                          {r.transport_modality === 'own_or_none' && (
                            <span className="text-[10px] text-muted-foreground block mt-0.5">Transp. propio / sin req.</span>
                          )}
                          {r.transport_modality === 'unknown' && r.tardiness_minutes > 0 && (
                            <span className="text-[10px] text-amber-700 block mt-0.5">Transp. por confirmar</span>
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
                            {(r.tardiness_minutes >= 1 || r.auto_comment?.startsWith('ATRASO ')) && (
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => {
                                  setTardinessTarget(r);
                                  setTardinessDecision(
                                    r.auto_comment === 'ATRASO JUSTIFICADO POR TRANSPORTE'
                                      ? 'transport'
                                      : r.auto_comment === 'ATRASO JUSTIFICADO POR OTRO MOTIVO'
                                      ? 'other'
                                      : r.incident_status === 'admin_resolved'
                                      ? 'attributable'
                                      : 'pending'
                                  );
                                  setTardinessNotes(r.incident_notes || '');
                                }}
                              >
                                Validar Atraso
                              </Button>
                            )}
                            {r.early_exit_minutes > 0 && !r.early_exit_authorized && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setEarlyExitTarget(r);
                                  setEarlyExitReason(
                                    doesClientAllowEarlyExitByDefault(r.client?.name)
                                      ? `Término efectivo de operación (${r.client?.name})`
                                      : ''
                                  );
                                }}
                              >
                                Autorizar Salida
                              </Button>
                            )}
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
              {visibleRecords.length > pageSize && (
                <div className="flex items-center justify-between px-4 py-3 border-t text-xs text-muted-foreground">
                  <span>
                    Mostrando {(safePage - 1) * pageSize + 1}–{Math.min(safePage * pageSize, visibleRecords.length)} de {visibleRecords.length} registros
                  </span>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                      Anterior
                    </Button>
                    <span>Página {safePage} / {totalPages}</span>
                    <Button variant="outline" size="sm" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
                      Siguiente
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="alerts">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2"><BellRing className="h-4 w-4 text-orange-600" /> Incidencias y Alertas Pendientes</CardTitle>
              <CardDescription>Incluye alertas generadas en turnos sin supervisor disponible para gestión del siguiente turno, ADMIN o RRHH.</CardDescription>
            </CardHeader>
            <CardContent className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Tipo</TableHead>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Empresa / Área / Cliente / Servicio</TableHead>
                    <TableHead>Prog. / Detección</TableHead>
                    <TableHead>Supervisor</TableHead>
                    <TableHead>Envío</TableHead>
                    <TableHead>Gestión</TableHead>
                    <TableHead>Acción</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(data.pendingAlerts || []).length === 0 ? (
                    <TableRow><TableCell colSpan={8} className="text-center py-6 text-muted-foreground">Sin alertas registradas.</TableCell></TableRow>
                  ) : (data.pendingAlerts || []).map((al) => {
                    const ar = al.attendance_record;
                    const worker = ar?.personnel ? `${ar.personnel.first_name} ${ar.personnel.last_name_father}` : '—';
                    const supName = al.recipient
                      ? `${al.recipient.first_name} ${al.recipient.last_name_father}`
                      : al.recipient_corporate_phone || 'Sin supervisor';
                    const mgmtLabel =
                      al.status === 'managed'
                        ? 'Resuelta'
                        : al.status === 'sent'
                        ? 'En gestión'
                        : 'Pendiente';
                    const sendLabel =
                      al.status === 'sent'
                        ? 'Enviada'
                        : al.status === 'failed'
                        ? 'Error envío'
                        : al.status === 'managed'
                        ? 'Atendida'
                        : 'En espera';
                    return (
                      <TableRow key={al.id}>
                        <TableCell className="text-xs font-mono">{al.alert_type}</TableCell>
                        <TableCell className="text-xs font-medium">{worker}</TableCell>
                        <TableCell className="text-xs">
                          <div>{[ar?.company?.name, ar?.area?.name].filter(Boolean).join(' · ') || '—'}</div>
                          <div className="text-muted-foreground">{[ar?.client?.name, ar?.service?.name].filter(Boolean).join(' / ') || 'Sin cliente/servicio'}</div>
                        </TableCell>
                        <TableCell className="text-xs font-mono">
                          <div>Prog: {fmtTime(ar?.scheduled_start_at || null)}</div>
                          <div className="text-muted-foreground">Det: {fmtTime(al.created_at || null)}</div>
                        </TableCell>
                        <TableCell className="text-xs">{supName}</TableCell>
                        <TableCell className="text-xs"><Badge variant="outline">{sendLabel}</Badge></TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={mgmtLabel === 'Resuelta' ? 'default' : 'secondary'}>{mgmtLabel}</Badge>
                        </TableCell>
                        <TableCell>
                          {al.status !== 'managed' ? (
                            <Button size="sm" variant="outline" disabled={isPending} onClick={() => startTransition(async () => {
                              const r = await managePendingAlertAction(al.id);
                              if (r.success) { toast.success('Alerta marcada como resuelta'); refreshControl(); }
                            })}>
                              Resolver
                            </Button>
                          ) : (
                            <span className="text-[11px] text-muted-foreground">{fmtTime(al.managed_at || null)}</span>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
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
                    {(data.catalogs?.clients || []).length > 0 && (
                      <select
                        className="flex h-9 w-full rounded-md border px-2 text-sm mb-1"
                        value={(data.catalogs?.clients || []).find((c) => c.name === extClient)?.id || ''}
                        onChange={(e) => {
                          const ch = (data.catalogs?.clients || []).find((c) => c.id === e.target.value);
                          if (ch) setExtClient(ch.name);
                        }}
                      >
                        <option value="">Seleccionar cliente...</option>
                        {(data.catalogs?.clients || []).map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                    )}
                    <Input required value={extClient} onChange={(e) => setExtClient(e.target.value)} placeholder="Ej: BLUE EXPRESS / DHL" list="ext-clients-list" />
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
                    <p className="text-[11px] text-muted-foreground">Equivalencia: {fmtHoursMin(extMinutes)}</p>
                  </div>
                  <div className="space-y-1">
                    <Label>Observación (opcional)</Label>
                    <Textarea value={extObs} onChange={(e) => setExtObs(e.target.value)} placeholder="Detalle operacional..." rows={2} />
                  </div>
                  <Button type="submit" className="w-full" disabled={isPending}>Registrar Extensión</Button>
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader className="flex flex-row items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">Reporte de Extensiones ({activeExtensions.length} vigentes)</CardTitle>
                  <CardDescription>
                    Total período filtrado: {activeFilteredExtensions.length} ext. ·{' '}
                    {activeFilteredExtensions.reduce((a, e) => a + Number(e.extension_minutes || 0), 0)} min (
                    {fmtHoursMin(activeFilteredExtensions.reduce((a, e) => a + Number(e.extension_minutes || 0), 0))})
                  </CardDescription>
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
              <CardContent className="space-y-4">
                {clientSummaryList.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {clientSummaryList.map((cs) => (
                      <div key={cs.client} className="border rounded p-2 text-xs bg-muted/30">
                        <div className="font-semibold truncate">{cs.client}</div>
                        <div className="text-muted-foreground">
                          {cs.count} ext. · {cs.minutes}m ({fmtHoursMin(cs.minutes)})
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Cliente</TableHead>
                      <TableHead>Fecha</TableHead>
                      <TableHead>Tiempo</TableHead>
                      <TableHead>Observación</TableHead>
                      <TableHead>Estado / Resp.</TableHead>
                      <TableHead>Acciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredExtensions.length === 0 ? (
                      <TableRow><TableCell colSpan={6} className="text-center py-6 text-muted-foreground">Sin extensiones en el período.</TableCell></TableRow>
                    ) : filteredExtensions.map((ex) => (
                      <TableRow key={ex.id} className={ex.status === 'annulled' ? 'opacity-60' : ''}>
                        <TableCell className="text-xs font-medium">{ex.client_name}</TableCell>
                        <TableCell className="text-xs font-mono">{ex.extension_date}</TableCell>
                        <TableCell className="text-xs">{ex.extension_minutes} min ({fmtHoursMin(ex.extension_minutes)})</TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate">{ex.observation || '—'}</TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={ex.status === 'annulled' ? 'destructive' : ex.status === 'pending_supervisor' ? 'secondary' : 'outline'}>
                            {ex.status}
                          </Badge>
                          <div className="text-[11px] text-muted-foreground mt-0.5">{ex.registered_by_name || '—'}</div>
                        </TableCell>
                        <TableCell className="text-xs">
                          {ex.status !== 'annulled' && (
                            <div className="flex gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setExtActionTarget(ex);
                                  setExtActionMode('rectify');
                                  setExtActionMinutes(ex.extension_minutes);
                                  setExtActionObs(ex.observation || '');
                                  setExtActionReason('');
                                }}
                              >
                                Rectificar
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setExtActionTarget(ex);
                                  setExtActionMode('annul');
                                  setExtActionReason('');
                                }}
                              >
                                Anular
                              </Button>
                            </div>
                          )}
                        </TableCell>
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
              <CardHeader className="flex flex-row items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">Configuración por Cliente y Servicio</CardTitle>
                  <CardDescription>Blue Express y DHL permiten salida anticipada al término efectivo de operación; los demás clientes requieren autorización expresa.</CardDescription>
                </div>
                {isAdmin && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isPending}
                    onClick={() => startTransition(async () => {
                      const r = await seedDefaultClientPoliciesAction();
                      if (r.success) { toast.success('Políticas base Blue Express y DHL inicializadas'); refreshControl(); }
                      else toast.error(r.error);
                    })}
                  >
                    Inicializar Blue Express / DHL
                  </Button>
                )}
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 border p-3 rounded-lg">
                  <div className="space-y-1">
                    <Label className="text-xs">Cliente * (catálogo o nuevo)</Label>
                    <select
                      className="flex h-9 w-full rounded-md border px-2 text-sm mb-1"
                      value={(data.catalogs?.clients || []).find((c) => c.name === svcForm.clientName)?.id || ''}
                      onChange={(e) => {
                        const chosen = (data.catalogs?.clients || []).find((c) => c.id === e.target.value);
                        if (chosen) {
                          setSvcForm({
                            ...svcForm,
                            clientName: chosen.name,
                            serviceName: '',
                            allowEarlyExit: doesClientAllowEarlyExitByDefault(chosen.name),
                          });
                        }
                      }}
                    >
                      <option value="">Seleccionar cliente existente...</option>
                      {(data.catalogs?.clients || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <Input
                      value={svcForm.clientName}
                      onChange={(e) => setSvcForm({
                        ...svcForm,
                        clientName: e.target.value,
                        allowEarlyExit: doesClientAllowEarlyExitByDefault(e.target.value),
                      })}
                      placeholder="BLUE EXPRESS"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Servicio * (vinculado o nuevo)</Label>
                    <select
                      className="flex h-9 w-full rounded-md border px-2 text-sm mb-1"
                      value=""
                      onChange={(e) => {
                        const chosen = (data.catalogs?.services || []).find((s) => s.id === e.target.value);
                        if (chosen) {
                          setSvcForm({
                            ...svcForm,
                            serviceName: chosen.name,
                            allowEarlyExit: chosen.allow_early_exit,
                            allowedMarkingModality: (chosen.allowed_marking_modality as 'clock' | 'mobile_app' | 'mixed') || 'mixed',
                            authorizedBoxSnsCsv: (chosen.authorized_box_sns || []).join(', '),
                          });
                        }
                      }}
                    >
                      <option value="">Seleccionar servicio del cliente...</option>
                      {(data.catalogs?.services || [])
                        .filter((s) => {
                          const clientObj = (data.catalogs?.clients || []).find((c) => c.name === svcForm.clientName.trim().toUpperCase());
                          return !clientObj || s.client_id === clientObj.id;
                        })
                        .map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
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
                    <TableRow><TableHead>Cliente</TableHead><TableHead>Servicio</TableHead><TableHead>Salida Anticipada</TableHead><TableHead>Modalidad</TableHead><TableHead>BoxSn</TableHead><TableHead>Estado</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.catalogs?.services || []).map((sv) => {
                      const clName = (data.catalogs?.clients || []).find((c) => c.id === sv.client_id)?.name || '—';
                      return (
                        <TableRow key={sv.id}>
                          <TableCell className="text-xs font-medium">{clName}</TableCell>
                          <TableCell className="text-xs">{sv.name}</TableCell>
                          <TableCell className="text-xs">{sv.allow_early_exit ? 'Permitida al término operación' : 'Requiere autorización expresa'}</TableCell>
                          <TableCell className="text-xs">{sv.allowed_marking_modality}</TableCell>
                          <TableCell className="text-xs font-mono">{(sv.authorized_box_sns || []).join(', ') || 'Cualquiera'}</TableCell>
                          <TableCell className="text-xs">
                            {isAdmin ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={isPending}
                                onClick={() => startTransition(async () => {
                                  const r = await toggleServicePolicyActiveAction({ serviceId: sv.id, isActive: sv.is_active === false });
                                  if (r.success) { toast.success('Estado actualizado'); refreshControl(); }
                                })}
                              >
                                {sv.is_active === false ? 'Inactiva (Activar)' : 'Activa (Desactivar)'}
                              </Button>
                            ) : (
                              <span>{sv.is_active === false ? 'Inactiva' : 'Activa'}</span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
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

      <Dialog open={Boolean(tardinessTarget)} onOpenChange={(o) => !o && setTardinessTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Validación de Atraso</DialogTitle>
            <DialogDescription>
              {tardinessTarget?.personnel?.first_name} {tardinessTarget?.personnel?.last_name_father} · Modalidad detectada:{' '}
              {tardinessTarget?.transport_modality === 'coordinated'
                ? 'Transporte coordinado por Minerquim (sin descuento ni amonestación)'
                : tardinessTarget?.transport_modality === 'own_or_none'
                ? 'Transporte propio / Sin requerimiento'
                : 'Información insuficiente (pendiente de confirmación)'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Resolución</Label>
              <select
                className="flex h-10 w-full rounded-md border px-3 text-sm"
                value={tardinessDecision}
                onChange={(e) => setTardinessDecision(e.target.value as 'pending' | 'attributable' | 'transport' | 'other')}
              >
                <option value="pending">Atraso pendiente de validación</option>
                <option value="attributable">Atraso validado atribuible al trabajador</option>
                <option value="transport">ATRASO JUSTIFICADO POR TRANSPORTE</option>
                <option value="other">Atraso justificado por otro motivo</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label>Motivo / Respaldo</Label>
              <Textarea value={tardinessNotes} onChange={(e) => setTardinessNotes(e.target.value)} placeholder="Detalle de transporte o justificación..." />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTardinessTarget(null)}>Cancelar</Button>
            <Button
              disabled={isPending}
              onClick={() => {
                if (!tardinessTarget) return;
                startTransition(async () => {
                  const r = await validateTardinessAction({
                    recordId: tardinessTarget.id,
                    decision: tardinessDecision,
                    notes: tardinessNotes,
                  });
                  if (r.success) {
                    toast.success('Validación de atraso guardada');
                    setTardinessTarget(null);
                    refreshControl();
                  } else {
                    toast.error(r.error);
                  }
                });
              }}
            >
              Guardar Validación
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(earlyExitTarget)} onOpenChange={(o) => !o && setEarlyExitTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Autorizar Salida Anticipada</DialogTitle>
            <DialogDescription>
              Conserva la marcación real ({fmtTime(earlyExitTarget?.actual_exit_at || null)}) y registra trazabilidad.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Justificación / Término de operación *</Label>
              <Textarea value={earlyExitReason} onChange={(e) => setEarlyExitReason(e.target.value)} placeholder="Ej: Término efectivo de operación Blue Express..." />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEarlyExitTarget(null)}>Cancelar</Button>
            <Button
              disabled={isPending}
              onClick={() => {
                if (!earlyExitTarget) return;
                startTransition(async () => {
                  const r = await authorizeEarlyExitAction({
                    recordId: earlyExitTarget.id,
                    authorized: true,
                    reason: earlyExitReason,
                  });
                  if (r.success) {
                    toast.success('Salida anticipada autorizada');
                    setEarlyExitTarget(null);
                    refreshControl();
                  } else {
                    toast.error(r.error);
                  }
                });
              }}
            >
              Autorizar Salida
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(extActionTarget)} onOpenChange={(o) => !o && setExtActionTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{extActionMode === 'rectify' ? 'Rectificar Extensión de Servicio' : 'Anular Extensión de Servicio'}</DialogTitle>
            <DialogDescription>
              {extActionTarget?.client_name} · {extActionTarget?.extension_date}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {extActionMode === 'rectify' && (
              <>
                <div className="space-y-1">
                  <Label>Tiempo (minutos) *</Label>
                  <Input type="number" min={1} max={1440} value={extActionMinutes} onChange={(e) => setExtActionMinutes(Number(e.target.value))} />
                  <p className="text-[11px] text-muted-foreground">Equivalencia: {fmtHoursMin(extActionMinutes)}</p>
                </div>
                <div className="space-y-1">
                  <Label>Observación</Label>
                  <Textarea value={extActionObs} onChange={(e) => setExtActionObs(e.target.value)} rows={2} />
                </div>
              </>
            )}
            <div className="space-y-1">
              <Label>Motivo obligatorio *</Label>
              <Textarea value={extActionReason} onChange={(e) => setExtActionReason(e.target.value)} placeholder="Justificación con trazabilidad..." />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setExtActionTarget(null)}>Cancelar</Button>
            <Button
              variant={extActionMode === 'annul' ? 'destructive' : 'default'}
              disabled={isPending}
              onClick={() => {
                if (!extActionTarget) return;
                startTransition(async () => {
                  const r =
                    extActionMode === 'rectify'
                      ? await rectifyServiceExtensionAction({
                          extensionId: extActionTarget.id,
                          extensionMinutes: extActionMinutes,
                          observation: extActionObs,
                          reason: extActionReason,
                        })
                      : await annulServiceExtensionAction({
                          extensionId: extActionTarget.id,
                          reason: extActionReason,
                        });
                  if (r.success) {
                    toast.success(extActionMode === 'rectify' ? 'Extensión rectificada' : 'Extensión anulada');
                    setExtActionTarget(null);
                    refreshControl();
                  } else {
                    toast.error(r.error);
                  }
                });
              }}
            >
              Confirmar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={reportPreviewOpen} onOpenChange={setReportPreviewOpen}>
        <DialogContent className="max-w-4xl max-h-[88vh] overflow-auto">
          <DialogHeader>
            <DialogTitle>Vista Previa — Informe Diario de Gestión Operacional y Asistencia</DialogTitle>
            <DialogDescription>Previsualización local sin envío de correos reales.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 pb-2">
            <Input type="date" className="w-44" value={reportPreviewDate} onChange={(e) => setReportPreviewDate(e.target.value)} />
            <Button size="sm" variant="outline" disabled={isPending} onClick={() => loadReportPreview(reportPreviewDate)}>
              Actualizar Vista Previa
            </Button>
          </div>
          {reportPreviewHtml && (
            <iframe
              title="Vista Previa Informe Diario"
              srcDoc={reportPreviewHtml}
              className="w-full h-[540px] border rounded-md bg-white"
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
