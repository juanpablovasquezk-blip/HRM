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
  Settings2,
  BellRing,
  X,
  Eye,
} from 'lucide-react';
import ClosureTabClient from './closure-tab-client';
import JustificationsTabClient from './justifications-tab-client';
import {
  annulEarlyExitAuthorizationAction,
  annulServiceExtensionAction,
  authorizeEarlyExitAction,
  classifyIncidentAction,
  fetchAttendanceControlAction,
  fetchEarlyExitEligibleWorkersAction,
  fetchOperationalShiftsForDateAction,
  managePendingAlertAction,
  previewDailyOperationalReportAction,
  rectifyAttendanceAction,
  rectifyServiceExtensionAction,
  registerEarlyExitAuthorizationAction,
  registerServiceExtensionAction,
  saveOperationalClientConfigAction,
  toggleServicePolicyActiveAction,
  upsertClientAndServiceRuleAction,
  validateOvertimeRecordAction,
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
  isLateJustifiedRecord,
  matchesAttendanceBucket,
  sortAttendanceControlRecords,
} from '@/lib/attendance/control-view';
import { resolvePositionPolicy, type PositionAttendancePolicy } from '@/lib/attendance/position-policies';

function fmtDateCl(dateStr?: string | null): string {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || '—';
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}

function getChileDateIso(offsetDays = 0): string {
  const now = new Date();
  const chileStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(now);
  if (offsetDays === 0) return chileStr;
  const [y, m, d] = chileStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return dt.toISOString().slice(0, 10);
}

function getQuickDateRange(preset: 'today' | 'yesterday' | 'last48h' | 'week' | 'month'): { startDate: string; endDate: string } {
  const today = getChileDateIso(0);
  if (preset === 'today') return { startDate: today, endDate: today };
  if (preset === 'yesterday') {
    const yest = getChileDateIso(-1);
    return { startDate: yest, endDate: yest };
  }
  if (preset === 'last48h') {
    return { startDate: getChileDateIso(-2), endDate: today };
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
  { value: 'called_sick', label: 'Enfermedad informada sin respaldo' },
  { value: 'medical_attention_receipt', label: 'Enfermedad con comprobante de atención' },
  { value: 'justified_absence', label: 'Ausencia justificada' },
  { value: 'unexcused_no_notice', label: 'No asistió y no avisó' },
  { value: 'pending_confirmation', label: 'Pendiente de confirmar' },
  { value: 'device_or_system_failure', label: 'Falla del dispositivo o sistema de marcación' },
  { value: 'transport_delay', label: 'Atraso justificado por transporte' },
  { value: 'authorized_tardiness', label: 'Atraso autorizado' },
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
  shift_id?: string | null;
  shift_name?: string | null;
  shift_time_range?: string | null;
  extension_date: string;
  extension_minutes: number;
  observation?: string | null;
  status: string;
  registered_by_name: string | null;
  created_at: string;
}

interface EarlyExitAuthorizationRow {
  id: string;
  mode: 'collective' | 'individual';
  client_name?: string | null;
  shift_name?: string | null;
  shift_time_range?: string | null;
  personnel_id?: string | null;
  personnel?: { id: string; first_name: string; last_name_father: string; rut: string } | null;
  authorization_date: string;
  authorized_minutes: number;
  all_minutes?: boolean;
  reason?: string | null;
  observations?: string | null;
  created_at: string;
}

interface EarlyExitEligibleWorker {
  personnelId: string;
  name: string;
  rut: string;
  positionName: string;
  areaName: string;
  clientName: string;
  shiftId: string;
  shiftName: string;
  startTime: string;
  endTime: string;
}

function computeEarlyExitAllowedFrom(endTime: string, minutes: number): string {
  if (!endTime || !/^\d{2}:\d{2}$/.test(endTime) || !Number.isFinite(minutes) || minutes <= 0) return '';
  const [h, m] = endTime.split(':').map(Number);
  const total = ((h * 60 + m - Math.round(minutes)) % 1440 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function fmtHoursMin(totalMinutes: number): string {
  const mins = Math.max(0, Math.round(totalMinutes));
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
}

interface AttendanceDashboardData {
  startDate: string;
  endDate: string;
  records: AttendanceControlRecord[];
  approvedLeaveRecords?: AttendanceControlRecord[];
  positionPolicies?: PositionAttendancePolicy[];
  earlyExitAuthorizations?: EarlyExitAuthorizationRow[];
  kpis: {
    programmed: number;
    present: number;
    operationalPresence?: number;
    toStart: number;
    inService: number;
    latePending: number;
    lateValidated: number;
    lateJustified: number;
    omissions?: number;
    missingEntry: number;
    missingExit: number;
    overtimePendingCount?: number;
    overtimePendingMinutes?: number;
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
  extensionToleranceMinutes?: number;
  catalogs: {
    companies: CatalogOption[];
    areas: CatalogOption[];
    positions: CatalogOption[];
    shifts: CatalogOption[];
    clients: CatalogOption[];
    services: ServiceCatalogOption[];
  };
}

type GeofenceChoice = 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data';

const SELF_AUTHORIZATION_ERROR =
  'No puedes autorizar incidencias correspondientes a tu propia asistencia. Esta gestión debe ser realizada por Administración o Recursos Humanos.';

const FAVORABLE_SELF_AUTH_INCIDENTS = new Set<IncidentClassification>([
  'attended_no_punch',
  'medical_attention_receipt',
  'justified_absence',
  'device_or_system_failure',
  'transport_delay',
  'authorized_tardiness',
]);

export default function AttendanceControlClient({
  initialData,
  userRole,
  actorPersonnelId = null,
  actorLabel = 'Sesión autenticada',
}: {
  initialData: AttendanceDashboardData;
  userRole: string;
  actorPersonnelId?: string | null;
  actorLabel?: string;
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
  const [omissionReason, setOmissionReason] = useState<
    'unexcused_omission' | 'forgot_punch' | 'phone_issue' | 'geovictoria_failure' | 'clock_classification_error' | 'justified_technical' | 'other_justified'
  >('phone_issue');
  const [regEntryTime, setRegEntryTime] = useState('');
  const [regExitTime, setRegExitTime] = useState('');
  const [regConfirmed, setRegConfirmed] = useState(false);

  const [rectifyTarget, setRectifyTarget] = useState<AttendanceControlRecord | null>(null);
  const [rectifyOvertime, setRectifyOvertime] = useState(0);
  const [rectifyTardiness, setRectifyTardiness] = useState(0);
  const [rectifyAuthorizedTardiness, setRectifyAuthorizedTardiness] = useState(0);
  const [rectifyIncidentType, setRectifyIncidentType] = useState<IncidentClassification | ''>('');
  const [rectifyEarlyExitAuthorized, setRectifyEarlyExitAuthorized] = useState(false);
  const [rectifyCreditedEntry, setRectifyCreditedEntry] = useState('');
  const [rectifyCreditedExit, setRectifyCreditedExit] = useState('');
  const [rectifyGeo, setRectifyGeo] = useState<GeofenceChoice>('ok');
  const [rectifyReason, setRectifyReason] = useState('');

  const [tardinessTarget, setTardinessTarget] = useState<AttendanceControlRecord | null>(null);
  const [tardinessDecision, setTardinessDecision] = useState<'pending' | 'attributable' | 'transport' | 'authorized' | 'other'>('pending');
  const [tardinessAuthorizedMinutes, setTardinessAuthorizedMinutes] = useState<number>(0);
  const [tardinessAllMinutes, setTardinessAllMinutes] = useState<boolean>(true);
  const [tardinessStructuredReason, setTardinessStructuredReason] = useState<string>('Autorización operativa de jefatura');
  const [tardinessNotes, setTardinessNotes] = useState('');

  const [overtimeTarget, setOvertimeTarget] = useState<AttendanceControlRecord | null>(null);
  const [overtimeDecision, setOvertimeDecision] = useState<'validated' | 'rejected'>('validated');
  const [overtimeMinutes, setOvertimeMinutes] = useState(0);
  const [overtimeAllMinutes, setOvertimeAllMinutes] = useState<boolean>(true);
  const [overtimeNotes, setOvertimeNotes] = useState('');

  const [earlyExitTarget, setEarlyExitTarget] = useState<AttendanceControlRecord | null>(null);
  const [earlyExitReason, setEarlyExitReason] = useState('');

  const [extClient, setExtClient] = useState('');
  const [extDate, setExtDate] = useState(initialData.startDate || '');
  const [extShiftId, setExtShiftId] = useState('');
  const [extAvailableShifts, setExtAvailableShifts] = useState<Array<{ id: string; name: string; start_time?: string | null; end_time?: string | null }>>([]);
  const [extMinutes, setExtMinutes] = useState(60);
  const [extObs, setExtObs] = useState('');
  const [eeMode, setEeMode] = useState<'collective' | 'individual'>('collective');
  const [eeClient, setEeClient] = useState('');
  const [eeShiftId, setEeShiftId] = useState('');
  const [eeAvailableShifts, setEeAvailableShifts] = useState<Array<{ id: string; name: string; start_time?: string | null; end_time?: string | null }>>([]);
  const [eePersonnelId, setEePersonnelId] = useState('');
  const [eeWorkerSearch, setEeWorkerSearch] = useState('');
  const [eeEligibleWorkers, setEeEligibleWorkers] = useState<EarlyExitEligibleWorker[]>([]);
  const [eeDate, setEeDate] = useState(initialData.startDate || '');
  const [eeMinutes, setEeMinutes] = useState(60);
  const [eeAllMinutes, setEeAllMinutes] = useState(false);
  const [eeReason, setEeReason] = useState('');
  const [eeObs, setEeObs] = useState('');
  const [eeFilterMode, setEeFilterMode] = useState<'all' | 'collective' | 'individual'>('all');
  const [eeFilterClient, setEeFilterClient] = useState('all');
  const [justifPrefill, setJustifPrefill] = useState<{ personnelId: string; date: string } | null>(null);

  const [clientMasterForm, setClientMasterForm] = useState({
    id: '' as string,
    name: '',
    areaId: '' as string,
    positionIds: [] as string[],
    isActive: true,
    enabledForExtensions: true,
    enabledForEarlyExits: true,
    requiresShiftSelection: false,
  });
  const [extFilterClient, setExtFilterClient] = useState('all');
  const [extActionTarget, setExtActionTarget] = useState<ServiceExtensionRow | null>(null);
  const [extActionMode, setExtActionMode] = useState<'rectify' | 'annul'>('rectify');
  const [extActionMinutes, setExtActionMinutes] = useState(60);
  const [extActionObs, setExtActionObs] = useState('');
  const [extActionReason, setExtActionReason] = useState('');

  const [reportPreviewOpen, setReportPreviewOpen] = useState(false);
  const [reportPreviewDate, setReportPreviewDate] = useState(() => getChileDateIso(-1));
  const [reportPreviewHtml, setReportPreviewHtml] = useState('');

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

  const baseRecords =
    filters.attendanceStatus === 'approved_leaves'
      ? filterAttendanceBaseRecords(data.approvedLeaveRecords || [], {
          workerSearch: filters.workerSearch,
          attendanceStatus: 'all',
          incidentType: filters.incidentType,
        })
      : filterAttendanceBaseRecords(data.records || [], {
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

  const applyQuickRange = (preset: 'today' | 'yesterday' | 'last48h' | 'week' | 'month') => {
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
    let finalNotes = incidentNotes.trim();
    if (incidentType === 'attended_no_punch') {
      const reasonTag = `[OMISION:${omissionReason}]`;
      const regTag =
        regConfirmed && regEntryTime && regExitTime
          ? ` [HORARIO_ACREDITADO:${regEntryTime}-${regExitTime}]`
          : '';
      finalNotes = `${reasonTag}${regTag}${finalNotes ? ` ${finalNotes}` : ''}`;
    }
    startTransition(async () => {
      const res = await classifyIncidentAction({
        recordId: incidentTarget.id,
        incidentType,
        notes: finalNotes,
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
        tardinessMinutes: rectifyTardiness,
        authorizedTardinessMinutes: rectifyAuthorizedTardiness,
        incidentType: rectifyIncidentType || null,
        earlyExitAuthorized: rectifyEarlyExitAuthorized,
        creditedEntryTime: rectifyCreditedEntry || undefined,
        creditedExitTime: rectifyCreditedExit || undefined,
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
      const matchedShift = extAvailableShifts.find((s) => s.id === extShiftId);
      const res = await registerServiceExtensionAction({
        clientId: matchedClient?.id || null,
        clientName: extClient,
        shiftId: extShiftId || null,
        shiftName: matchedShift?.name || null,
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
        Fecha: fmtDateCl(e.extension_date),
        Turno: e.shift_name ? `${e.shift_name}${e.shift_time_range ? ` (${e.shift_time_range})` : ''}` : 'General',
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
        Responsable: e.registered_by_name || 'Sin registro histórico',
        'Fecha Registro': new Date(e.created_at).toLocaleString('es-CL'),
      })),
      {
        Cliente: 'TOTAL VIGENTE PERÍODO',
        Fecha: '',
        Turno: '',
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

  const loadReportPreview = (targetDate = filters.startDate || reportPreviewDate) => {
    window.open(`/reports/daily-executive?date=${encodeURIComponent(targetDate)}`, '_blank', 'noopener,noreferrer');
  };

  const kpiCards: Array<{
    label: string;
    val: string | number;
    sublabel?: string;
    bucket: AttendanceKpiBucket;
    tone: 'neutral' | 'ok' | 'review' | 'alert';
  }> = [
    { label: 'Programados', val: liveKpis.programmed, sublabel: 'Dotación esperada', bucket: 'all', tone: 'neutral' },
    {
      label: 'Presentes',
      val: liveKpis.present,
      sublabel: liveKpis.operationalPresence > 0 ? `${liveKpis.operationalPresence} presencia op.` : 'Confirmados / op.',
      bucket: 'present',
      tone: 'ok',
    },
    { label: 'Por iniciar turno', val: liveKpis.toStart, sublabel: 'Turnos futuros', bucket: 'to_start', tone: 'neutral' },
    { label: 'Atrasos pendientes', val: liveKpis.latePending, sublabel: 'Requieren resolución', bucket: 'late_pending', tone: 'review' },
    { label: 'Omisiones de marcación', val: liveKpis.omissions, sublabel: 'Por trabajador / fecha', bucket: 'omissions', tone: 'alert' },
    { label: 'Ausencias pendientes', val: liveKpis.absent, sublabel: 'Sin licencia aprobada', bucket: 'absent', tone: 'alert' },
    {
      label: 'HE pendientes',
      val: `${liveKpis.overtimePendingCount ?? 0} (${liveKpis.overtimePendingMinutes ?? 0}m)`,
      sublabel: 'Por validar',
      bucket: 'overtime_pending',
      tone: 'review',
    },
    { label: 'Salidas anticipadas pendientes', val: liveKpis.earlyExit, sublabel: 'Sin autorización', bucket: 'early_exit', tone: 'review' },
  ];

  const toneStyle: Record<'neutral' | 'ok' | 'review' | 'alert', string> = {
    neutral: 'border-slate-200 hover:border-slate-400',
    ok: 'border-emerald-200 bg-emerald-50/40 hover:border-emerald-400',
    review: 'border-amber-200 bg-amber-50/40 hover:border-amber-400',
    alert: 'border-rose-200 bg-rose-50/40 hover:border-rose-400',
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Control de Asistencia</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Gestión por excepción de asistencia, omisiones, atrasos, HE y respaldos documentales en HRM (sincronización GeoVictoria diferenciada).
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

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
        {kpiCards.map((card) => {
          const isSelected = filters.statusBucket === card.bucket;
          return (
            <Card
              key={card.label}
              className={`cursor-pointer transition-all ${toneStyle[card.tone]} ${isSelected ? 'ring-2 ring-orange-500 border-orange-500' : ''}`}
              onClick={() => {
                setPage(1);
                setFilters((f) => ({
                  ...f,
                  statusBucket: f.statusBucket === card.bucket ? null : card.bucket,
                }));
              }}
            >
              <CardContent className="p-3">
                <p className="text-xs font-medium text-muted-foreground leading-tight">{card.label}</p>
                <p className="text-xl font-bold mt-1">{card.val}</p>
                {card.sublabel && <p className="text-[11px] text-muted-foreground mt-0.5">{card.sublabel}</p>}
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
        <TabsList className="flex-wrap !h-auto gap-1 w-full justify-start">
          <TabsTrigger value="control">Asistencia Programada vs Real</TabsTrigger>
          <TabsTrigger value="alerts">Alertas Pendientes ({data.pendingAlerts?.length || 0})</TabsTrigger>
          <TabsTrigger value="extensions">Extensiones de Servicio</TabsTrigger>
          <TabsTrigger value="early-exits">Salidas Anticipadas</TabsTrigger>
          <TabsTrigger value="justifications">Respaldos Documentales</TabsTrigger>
          {isAdminOrHr && (
            <TabsTrigger value="closure">Cierre de Asistencia</TabsTrigger>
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
                  <Button type="button" variant="outline" size="sm" onClick={() => applyQuickRange('last48h')} disabled={isPending}>Últimas 48 horas</Button>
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
                  <Input
                    type="date"
                    value={filters.startDate}
                    onChange={(e) => {
                      const next = { ...filters, startDate: e.target.value, operationalPeriod: '' };
                      setPage(1);
                      setFilters(next);
                      if (next.startDate && next.endDate) refreshControl(next);
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Hasta</Label>
                  <Input
                    type="date"
                    value={filters.endDate}
                    onChange={(e) => {
                      const next = { ...filters, endDate: e.target.value, operationalPeriod: '' };
                      setPage(1);
                      setFilters(next);
                      if (next.startDate && next.endDate) refreshControl(next);
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Período Operacional</Label>
                  <Input
                    type="month"
                    value={filters.operationalPeriod}
                    onChange={(e) => {
                      const next = { ...filters, operationalPeriod: e.target.value };
                      setPage(1);
                      setFilters(next);
                      if (next.operationalPeriod) refreshControl(next);
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Empresa</Label>
                  <select
                    className="flex h-9 w-full rounded-md border px-2 text-sm"
                    value={filters.companyId}
                    onChange={(e) => {
                      const next = { ...filters, companyId: e.target.value };
                      setPage(1);
                      setFilters(next);
                      refreshControl(next);
                    }}
                  >
                    <option value="all">Todas</option>
                    {(data.catalogs?.companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Área</Label>
                  <select
                    className="flex h-9 w-full rounded-md border px-2 text-sm"
                    value={filters.areaId}
                    onChange={(e) => {
                      const next = { ...filters, areaId: e.target.value };
                      setPage(1);
                      setFilters(next);
                      refreshControl(next);
                    }}
                  >
                    <option value="all">Todas</option>
                    {(data.catalogs?.areas || []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Cliente</Label>
                  <select
                    className="flex h-9 w-full rounded-md border px-2 text-sm"
                    value={filters.clientId}
                    onChange={(e) => {
                      const next = { ...filters, clientId: e.target.value };
                      setPage(1);
                      setFilters(next);
                      refreshControl(next);
                    }}
                  >
                    <option value="all">Todos</option>
                    {(data.catalogs?.clients || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Servicio</Label>
                  <select
                    className="flex h-9 w-full rounded-md border px-2 text-sm"
                    value={filters.serviceId}
                    onChange={(e) => {
                      const next = { ...filters, serviceId: e.target.value };
                      setPage(1);
                      setFilters(next);
                      refreshControl(next);
                    }}
                  >
                    <option value="all">Todos</option>
                    {(data.catalogs?.services || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Cargo</Label>
                  <select
                    className="flex h-9 w-full rounded-md border px-2 text-sm"
                    value={filters.positionId}
                    onChange={(e) => {
                      const next = { ...filters, positionId: e.target.value };
                      setPage(1);
                      setFilters(next);
                      refreshControl(next);
                    }}
                  >
                    <option value="all">Todos</option>
                    {(data.catalogs?.positions || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Turno</Label>
                  <select
                    className="flex h-9 w-full rounded-md border px-2 text-sm"
                    value={filters.shiftId}
                    onChange={(e) => {
                      const next = { ...filters, shiftId: e.target.value };
                      setPage(1);
                      setFilters(next);
                      refreshControl(next);
                    }}
                  >
                    <option value="all">Todos</option>
                    {(data.catalogs?.shifts || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Estado de asistencia</Label>
                  <select className="flex h-9 w-full rounded-md border px-2 text-sm" value={filters.attendanceStatus} onChange={(e) => { setPage(1); setFilters({ ...filters, attendanceStatus: e.target.value }); }}>
                    <option value="all">Todos</option>
                    <option value="approved_leaves">Ausencias aprobadas (Licencias / Vacaciones)</option>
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
                    const effectiveStatus = r.effective_status || r.status;
                    const st = STATUS_LABELS[effectiveStatus] || { label: effectiveStatus, variant: 'outline' as const };
                    const isOwnSupervisorRow = userRole === 'SUPERVISOR' && Boolean(actorPersonnelId) && r.personnel_id === actorPersonnelId;
                    const detectedOvertime = r.ordinary_overtime_detected_minutes ?? r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r);
                    const authOvertime = r.ordinary_overtime_authorized_minutes ?? 0;
                    const nonAuthOvertime = r.ordinary_overtime_non_authorized_minutes ?? 0;
                    const pendOvertime = r.ordinary_overtime_pending_minutes ?? 0;
                    const holidayMins = Number(r.holiday_worked_minutes || 0);
                    const approvedMedicalLeave = Boolean((r as AttendanceControlRecord & { approved_medical_leave?: boolean }).approved_medical_leave);
                    const hasScheduledLeaveConflict = Boolean((r as AttendanceControlRecord & { has_scheduled_leave_conflict?: boolean }).has_scheduled_leave_conflict);
                    const posPolicy = resolvePositionPolicy(r.position?.name, data.positionPolicies);
                    const pendingLateMins = r.pending_tardiness_minutes ?? (isLateJustifiedRecord(r) || r.incident_status === 'admin_resolved' ? 0 : Number(r.tardiness_minutes || 0));
                    const tardinessResolved = pendingLateMins === 0;
                    const showClassifyBtn =
                      posPolicy.usesPunchControl &&
                      (effectiveStatus !== 'present' || Boolean(r.has_pending_omission) || pendingLateMins > 0);
                    const badgeClass =
                      effectiveStatus === 'present'
                        ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                        : ['late', 'early_exit', 'scheduled'].includes(effectiveStatus)
                        ? 'bg-amber-100 text-amber-900 border-amber-300'
                        : ['missing_entry', 'missing_exit', 'missing_both', 'absent'].includes(effectiveStatus)
                        ? 'bg-rose-100 text-rose-900 border-rose-300'
                        : '';
                    return (
                      <TableRow key={r.id}>
                        <TableCell className="text-xs font-mono">{fmtDateCl(r.operational_date)}</TableCell>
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
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={
                                r.entry_interpretation_status === 'correct'
                                  ? 'text-emerald-700 font-semibold'
                                  : r.entry_interpretation_status === 'interpreted'
                                  ? 'text-emerald-700 font-semibold underline decoration-dotted'
                                  : r.entry_interpretation_status === 'ambiguous'
                                  ? 'text-amber-700 font-semibold'
                                  : r.entry_interpretation_status === 'omission'
                                  ? 'text-red-700 font-semibold'
                                  : 'text-slate-500'
                              }
                            >
                              {fmtTime(r.interpreted_entry_at || r.actual_entry_at)}
                            </span>
                            <span className="text-slate-400">/</span>
                            <span
                              className={
                                r.exit_interpretation_status === 'correct'
                                  ? 'text-emerald-700 font-semibold'
                                  : r.exit_interpretation_status === 'interpreted'
                                  ? 'text-emerald-700 font-semibold underline decoration-dotted'
                                  : r.exit_interpretation_status === 'ambiguous'
                                  ? 'text-amber-700 font-semibold'
                                  : r.exit_interpretation_status === 'omission'
                                  ? 'text-red-700 font-semibold'
                                  : 'text-slate-500'
                              }
                            >
                              {fmtTime(r.interpreted_exit_at || r.actual_exit_at)}
                            </span>
                          </div>
                          {(r.entry_interpretation_status === 'interpreted' || r.exit_interpretation_status === 'interpreted') && (
                            <div className="mt-0.5 inline-block rounded bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 text-[10px] font-sans font-semibold text-emerald-800">
                              Interpretada HRM (error reloj)
                            </div>
                          )}
                          {(r.entry_interpretation_status === 'ambiguous' || r.exit_interpretation_status === 'ambiguous') && (
                            <div className="mt-0.5 inline-block rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-sans font-semibold text-amber-800">
                              Interpretación ambigua
                            </div>
                          )}
                          {(r.rectified_entry_at || r.rectified_exit_at) && (
                            <div className="mt-0.5 inline-block rounded bg-sky-50 border border-sky-200 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800">
                              Acred: {r.rectified_entry_at ? fmtTime(r.rectified_entry_at) : fmtTime(r.interpreted_entry_at || r.actual_entry_at)} / {r.rectified_exit_at ? fmtTime(r.rectified_exit_at) : fmtTime(r.interpreted_exit_at || r.actual_exit_at)}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">
                          {Number(r.authorized_tardiness_minutes || 0) > 0 && (
                            <span className="text-sky-700 font-medium block">
                              Atraso autorizado: {r.authorized_tardiness_minutes}m
                            </span>
                          )}
                          {pendingLateMins > 0 ? (
                            <span className="text-amber-700 font-medium block">Atraso pendiente: {pendingLateMins}m</span>
                          ) : Number(r.raw_tardiness_minutes || r.tardiness_minutes || 0) > 0 && (
                            <span className="text-slate-600 block">
                              Atraso original: {Number(r.raw_tardiness_minutes || r.tardiness_minutes || 0)}m
                              {isLateJustifiedRecord(r) ? ' (justificado)' : !posPolicy.standardTardinessTreatment ? ' (política cargo)' : ''}
                            </span>
                          )}
                          {detectedOvertime > 0 && (() => {
                            const valNotes = (r as AttendanceControlRecord & { overtime_validation_notes?: string | null }).overtime_validation_notes;
                            return (
                              <div className="space-y-0.5">
                                <span className="text-slate-700 font-medium block">HE detectada: {detectedOvertime}m</span>
                                {!posPolicy.standardOvertimeTreatment ? (
                                  <span className="text-[10px] text-slate-600 block">Excluida de validación habitual ({posPolicy.positionName})</span>
                                ) : (
                                  <>
                                    {authOvertime > 0 && (
                                      <span className="text-[10px] text-emerald-700 font-medium block">
                                        HE autorizadas: {authOvertime}m {r.overtime_resolution_reason ? `(${r.overtime_resolution_reason})` : ''}
                                      </span>
                                    )}
                                    {nonAuthOvertime > 0 && (
                                      <span className="text-[10px] text-rose-700 block">
                                        HE no autorizadas: {nonAuthOvertime}m
                                      </span>
                                    )}
                                    {pendOvertime > 0 && (
                                      <span className="text-[10px] text-amber-700 font-medium block">
                                        HE pendientes: {pendOvertime}m
                                      </span>
                                    )}
                                  </>
                                )}
                                {valNotes && <span className="text-[10px] text-muted-foreground block truncate max-w-[180px]" title={valNotes}>{valNotes}</span>}
                              </div>
                            );
                          })()}
                          {holidayMins > 0 && (
                            <span className="text-indigo-700 font-medium block">
                              Feriado (colación incl.): {holidayMins}m {r.holiday_names?.length ? `(${r.holiday_names.join(', ')})` : ''}
                            </span>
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
                          {approvedMedicalLeave ? (
                            <>
                              <Badge variant="secondary" className="bg-sky-100 text-sky-900 border-sky-300">
                                Licencia médica
                              </Badge>
                              {hasScheduledLeaveConflict && (
                                <div className="text-[10px] font-medium text-amber-700">
                                  Turno programado incompatible
                                </div>
                              )}
                            </>
                          ) : (
                            <Badge variant={st.variant} className={badgeClass}>{st.label}</Badge>
                          )}
                          {r.is_operational_presence && (
                            <div className="text-[10px] font-medium text-emerald-700">
                              Presencia operacional presunta ({posPolicy.positionName})
                            </div>
                          )}
                          {!posPolicy.standardTardinessTreatment && posPolicy.usesPunchControl && (
                            <div className="text-[10px] text-slate-600">
                              Política {posPolicy.positionName}: conserva marcas reales
                            </div>
                          )}
                          {!approvedMedicalLeave && r.auto_comment === 'ATRASO JUSTIFICADO POR TRANSPORTE' && (
                            <div className="text-[10px] font-semibold text-blue-700">ATRASO JUSTIFICADO POR TRANSPORTE</div>
                          )}
                          {r.incident_type &&
                            !(approvedMedicalLeave && ['called_sick', 'attended_no_punch'].includes(r.incident_type)) && (
                              <div className="text-[11px] text-muted-foreground">
                                {INCIDENT_OPTIONS.find((o) => o.value === r.incident_type)?.label || r.incident_type}
                              </div>
                            )}
                          {isOwnSupervisorRow && (
                            <Badge variant="outline" className="text-[10px] border-amber-400 text-amber-800 bg-amber-50">
                              Propia asistencia: resolución exclusiva ADMIN / RRHH
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">
                          {approvedMedicalLeave ? (
                            <span className="text-[11px] text-muted-foreground">Cubierto por licencia</span>
                          ) : (
                            <div className="flex flex-col gap-1">
                              {showClassifyBtn && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    setIncidentTarget(r);
                                    setIncidentType(r.incident_type || 'pending_confirmation');
                                    const rawNotes = r.incident_notes || '';
                                    const omMatch = /\[OMISION:([^\]]+)\]/i.exec(rawNotes);
                                    if (omMatch?.[1]) {
                                      setOmissionReason(omMatch[1] as typeof omissionReason);
                                    } else {
                                      setOmissionReason('unexcused_omission');
                                    }
                                    const cleanedNotes = rawNotes
                                      .replace(/\[OMISION:[^\]]+\]/gi, '')
                                      .replace(/\[HORARIO_ACREDITADO:[^\]]+\]/gi, '')
                                      .trim();
                                    setIncidentNotes(cleanedNotes);
                                    const toHHmm = (iso?: string | null) =>
                                      iso
                                        ? new Intl.DateTimeFormat('es-CL', {
                                            timeZone: 'America/Santiago',
                                            hour: '2-digit',
                                            minute: '2-digit',
                                            hour12: false,
                                          }).format(new Date(iso))
                                        : '';
                                    setRegEntryTime(
                                      toHHmm(r.rectified_entry_at || r.interpreted_entry_at || r.actual_entry_at) ||
                                        r.shift?.start_time?.slice(0, 5) ||
                                        '08:00'
                                    );
                                    setRegExitTime(
                                      toHHmm(r.rectified_exit_at || r.interpreted_exit_at || r.actual_exit_at) ||
                                        r.shift?.end_time?.slice(0, 5) ||
                                        '17:00'
                                    );
                                    setRegConfirmed(Boolean(r.rectified_entry_at || r.rectified_exit_at));
                                  }}
                                >
                                  Clasificar
                                </Button>
                              )}
                              {posPolicy.standardTardinessTreatment && !tardinessResolved && pendingLateMins >= 1 && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={isOwnSupervisorRow}
                                  title={isOwnSupervisorRow ? SELF_AUTHORIZATION_ERROR : undefined}
                                  onClick={() => {
                                    const detLate = Math.max(Number(r.raw_tardiness_minutes || 0), Number(r.tardiness_minutes || 0));
                                    setTardinessTarget(r);
                                    setTardinessAllMinutes(true);
                                    setTardinessAuthorizedMinutes(detLate);
                                    setTardinessStructuredReason('Autorización operativa de jefatura');
                                    setTardinessDecision(
                                      r.incident_type === 'authorized_tardiness'
                                        ? 'authorized'
                                        : r.auto_comment === 'ATRASO JUSTIFICADO POR TRANSPORTE'
                                        ? 'transport'
                                        : r.auto_comment === 'ATRASO JUSTIFICADO POR OTRO MOTIVO'
                                        ? 'other'
                                        : r.incident_status === 'admin_resolved'
                                        ? 'attributable'
                                        : 'authorized'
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
                                  disabled={isOwnSupervisorRow}
                                  title={isOwnSupervisorRow ? SELF_AUTHORIZATION_ERROR : undefined}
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
                              {isAdminOrHr && posPolicy.standardOvertimeTreatment && pendOvertime > 0 && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    setOvertimeTarget(r);
                                    setOvertimeDecision('validated');
                                    setOvertimeAllMinutes(true);
                                    setOvertimeMinutes(detectedOvertime);
                                    setOvertimeNotes((r as AttendanceControlRecord & { overtime_validation_notes?: string | null }).overtime_validation_notes || '');
                                  }}
                                >
                                  Validar HE
                                </Button>
                              )}
                              {isAdminOrHr && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    setRectifyTarget(r);
                                    setRectifyOvertime(r.ordinary_overtime_authorized_minutes ?? r.approved_overtime_minutes ?? 0);
                                    setRectifyTardiness(Number(r.tardiness_minutes || 0));
                                    setRectifyAuthorizedTardiness(Number(r.authorized_tardiness_minutes || 0));
                                    setRectifyIncidentType(r.incident_type || '');
                                    setRectifyEarlyExitAuthorized(Boolean(r.early_exit_authorized));
                                    setRectifyCreditedEntry(
                                      r.rectified_entry_at
                                        ? fmtTime(r.rectified_entry_at)
                                        : r.actual_entry_at
                                        ? fmtTime(r.actual_entry_at)
                                        : ''
                                    );
                                    setRectifyCreditedExit(
                                      r.rectified_exit_at
                                        ? fmtTime(r.rectified_exit_at)
                                        : r.actual_exit_at
                                        ? fmtTime(r.actual_exit_at)
                                        : ''
                                    );
                                    setRectifyGeo((r.geofence_status as GeofenceChoice) || 'ok');
                                    setRectifyReason(
                                      (r.rectification_reason || '')
                                        .replace(/\s*\[(?:Entrada|Salida) acreditada:\s*\d{2}:\d{2}(?:\s*·\s*(?:Entrada|Salida) acreditada:\s*\d{2}:\d{2})*\]/gi, '')
                                        .trim()
                                    );
                                  }}
                                >
                                  Rectificar
                                </Button>
                              )}
                            </div>
                          )}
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
                <CardDescription>
                  Complete los campos obligatorios (si el cliente requiere turno operacional, debe seleccionarlo). Independiente de HE y sin montos comerciales.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleCreateExtension} className="space-y-3">
                  <div className="space-y-1">
                    <Label>Cliente operacional *</Label>
                    <select
                      required
                      className="flex h-9 w-full rounded-md border px-2 text-sm"
                      value={(data.catalogs?.clients || []).find((c) => c.name === extClient)?.id || ''}
                      onChange={async (e) => {
                        const ch = (data.catalogs?.clients || []).find((c) => c.id === e.target.value) as
                          | (CatalogOption & { requires_shift_selection?: boolean })
                          | undefined;
                        setExtClient(ch ? ch.name : '');
                        setExtShiftId('');
                        if (ch?.requires_shift_selection && extDate) {
                          const shRes = await fetchOperationalShiftsForDateAction(extDate, ch.name, ch.id);
                          if (shRes.success) setExtAvailableShifts(shRes.shifts);
                          else setExtAvailableShifts([]);
                        } else {
                          setExtAvailableShifts([]);
                        }
                      }}
                    >
                      <option value="">Seleccionar cliente habilitado...</option>
                      {(data.catalogs?.clients || [])
                        .filter((c) => {
                          const meta = c as CatalogOption & { is_active?: boolean; enabled_for_extensions?: boolean };
                          if (meta.is_active === false) return false;
                          if (meta.enabled_for_extensions === false) return false;
                          return c.name.trim().toUpperCase() !== 'AEROPUERTO';
                        })
                        .map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label>Fecha *</Label>
                    <Input
                      type="date"
                      required
                      value={extDate}
                      onChange={async (e) => {
                        const nextDate = e.target.value;
                        setExtDate(nextDate);
                        setExtShiftId('');
                        const ch = (data.catalogs?.clients || []).find((c) => c.name === extClient) as
                          | (CatalogOption & { requires_shift_selection?: boolean })
                          | undefined;
                        if (ch?.requires_shift_selection && nextDate) {
                          const shRes = await fetchOperationalShiftsForDateAction(nextDate, ch.name, ch.id);
                          if (shRes.success) setExtAvailableShifts(shRes.shifts);
                          else setExtAvailableShifts([]);
                        }
                      }}
                    />
                  </div>
                  {((data.catalogs?.clients || []).find((c) => c.name === extClient) as (CatalogOption & { requires_shift_selection?: boolean }) | undefined)?.requires_shift_selection && (
                    <div className="space-y-1">
                      <Label>Turno operacional *</Label>
                      {extAvailableShifts.length === 0 ? (
                        <div className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
                          No existen turnos publicados para {extClient} en la fecha {fmtDateCl(extDate)}. No se puede registrar sin turno.
                        </div>
                      ) : (
                        <select
                          required
                          className="flex h-9 w-full rounded-md border px-2 text-sm"
                          value={extShiftId}
                          onChange={(e) => setExtShiftId(e.target.value)}
                        >
                          <option value="">Seleccionar turno de la fecha...</option>
                          {extAvailableShifts.map((sh) => (
                            <option key={sh.id} value={sh.id}>
                              {sh.name} {sh.start_time ? `(${sh.start_time.slice(0, 5)}–${sh.end_time?.slice(0, 5) || ''})` : ''}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}
                  <div className="space-y-1">
                    <Label>Tiempo de extensión (minutos) *</Label>
                    <Input type="number" min={1} max={1440} required value={extMinutes} onChange={(e) => setExtMinutes(Number(e.target.value))} />
                    <p className="text-[11px] text-muted-foreground">Equivalencia: {fmtHoursMin(extMinutes)} (+ {Number(data.extensionToleranceMinutes ?? 30)}m tol. auto HE)</p>
                  </div>
                  <div className="space-y-1">
                    <Label>Observación (opcional)</Label>
                    <Textarea value={extObs} onChange={(e) => setExtObs(e.target.value)} placeholder="Detalle operacional..." rows={2} />
                  </div>
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={
                      isPending ||
                      (Boolean(
                        ((data.catalogs?.clients || []).find((c) => c.name === extClient) as (CatalogOption & { requires_shift_selection?: boolean }) | undefined)
                          ?.requires_shift_selection
                      ) && !extShiftId)
                    }
                  >
                    Registrar Extensión
                  </Button>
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
                      <TableHead>Turno / Horario</TableHead>
                      <TableHead>Duración</TableHead>
                      <TableHead>Observación</TableHead>
                      <TableHead>Estado / Responsable</TableHead>
                      <TableHead>Acciones</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredExtensions.length === 0 ? (
                      <TableRow><TableCell colSpan={7} className="text-center py-6 text-muted-foreground">Sin extensiones en el período.</TableCell></TableRow>
                    ) : filteredExtensions.map((ex) => {
                      const statusLabel =
                        ex.status === 'annulled'
                          ? 'Anulada'
                          : ex.status === 'rectified'
                          ? 'Rectificada'
                          : ex.status === 'pending_supervisor'
                          ? 'Pendiente supervisor'
                          : 'Registrada';
                      return (
                        <TableRow key={ex.id} className={ex.status === 'annulled' ? 'opacity-60' : ''}>
                          <TableCell className="text-xs font-medium">{ex.client_name}</TableCell>
                          <TableCell className="text-xs font-mono">{fmtDateCl(ex.extension_date)}</TableCell>
                          <TableCell className="text-xs">
                            <div>{ex.shift_name || 'General'}</div>
                            {ex.shift_time_range && <div className="text-[11px] text-muted-foreground font-mono">{ex.shift_time_range}</div>}
                          </TableCell>
                          <TableCell className="text-xs">{ex.extension_minutes} min ({fmtHoursMin(ex.extension_minutes)})</TableCell>
                          <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate" title={ex.observation || ''}>{ex.observation || '—'}</TableCell>
                          <TableCell className="text-xs">
                            <Badge variant={ex.status === 'annulled' ? 'destructive' : ex.status === 'pending_supervisor' ? 'secondary' : 'outline'}>
                              {statusLabel}
                            </Badge>
                            <div className="text-[11px] text-muted-foreground mt-0.5">{ex.registered_by_name || 'Sin registro histórico'}</div>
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
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="early-exits" className="space-y-4">
          {(() => {
            const eeClientMeta = (data.catalogs?.clients || []).find((c) => c.name === eeClient) as
              | (CatalogOption & { requires_shift_selection?: boolean; enabled_for_early_exits?: boolean })
              | undefined;
            const requiresShift = Boolean(eeClientMeta?.requires_shift_selection);
            const selectedWorker = eeEligibleWorkers.find((w) => w.personnelId === eePersonnelId) || null;
            const filteredWorkersForSelect = eeEligibleWorkers.filter((w) => {
              const q = eeWorkerSearch.trim().toLowerCase();
              if (!q) return true;
              return `${w.name} ${w.rut}`.toLowerCase().includes(q);
            });
            const allowedFromTime =
              selectedWorker && !eeAllMinutes && eeMinutes > 0
                ? computeEarlyExitAllowedFrom(selectedWorker.endTime, eeMinutes)
                : '';
            const allEarlyExits = data.earlyExitAuthorizations || [];
            const filteredEarlyExits = allEarlyExits.filter((ee) => {
              if (eeFilterMode !== 'all' && ee.mode !== eeFilterMode) return false;
              if (eeFilterClient !== 'all' && (ee.client_name || 'Individual') !== eeFilterClient) return false;
              return true;
            });

            const loadShiftsAndWorkers = async (nextDate: string, nextClientName: string, nextShiftId = '') => {
              if (!nextDate) return;
              const cliObj = (data.catalogs?.clients || []).find((c) => c.name === nextClientName) as
                | (CatalogOption & { requires_shift_selection?: boolean })
                | undefined;
              if (cliObj?.requires_shift_selection) {
                const shRes = await fetchOperationalShiftsForDateAction(nextDate, nextClientName, cliObj.id);
                if (shRes.success) setEeAvailableShifts(shRes.shifts);
                else setEeAvailableShifts([]);
              } else {
                setEeAvailableShifts([]);
              }
              const wRes = await fetchEarlyExitEligibleWorkersAction({
                date: nextDate,
                clientName: eeMode === 'collective' ? nextClientName : undefined,
                clientId: eeMode === 'collective' ? cliObj?.id : undefined,
                shiftId: nextShiftId || undefined,
              });
              if (wRes.success) setEeEligibleWorkers(wRes.workers);
            };

            const exportEarlyExitsExcel = () => {
              if (filteredEarlyExits.length === 0) {
                toast.info('Sin salidas anticipadas para exportar');
                return;
              }
              const rows = filteredEarlyExits.map((ee) => ({
                Modalidad: ee.mode === 'collective' ? 'Colectiva' : 'Individual',
                Fecha: fmtDateCl(ee.authorization_date),
                'Cliente / Trabajador':
                  ee.mode === 'collective'
                    ? ee.client_name || '—'
                    : ee.personnel
                    ? `${ee.personnel.first_name} ${ee.personnel.last_name_father} (${ee.personnel.rut})`
                    : ee.personnel_id || '—',
                Turno: ee.shift_name ? `${ee.shift_name}${ee.shift_time_range ? ` (${ee.shift_time_range})` : ''}` : 'General',
                'Minutos Autorizados': ee.all_minutes ? 'Todos los minutos' : ee.authorized_minutes,
                Motivo: ee.reason || '—',
                Observaciones: ee.observations || '—',
                'Fecha Registro': new Date(ee.created_at).toLocaleString('es-CL'),
              }));
              const ws = XLSX.utils.json_to_sheet(rows);
              const wb = XLSX.utils.book_new();
              XLSX.utils.book_append_sheet(wb, ws, 'Salidas_Anticipadas');
              XLSX.writeFile(wb, `Salidas_Anticipadas_${data.startDate}_al_${data.endDate}.xlsx`);
            };

            return (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">Autorización de Salida Anticipada</CardTitle>
                    <CardDescription>
                      Requiere autorización expresa colectiva o individual. Responsable autenticado: <strong>{actorLabel}</strong> ({userRole}).
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={eeMode === 'collective' ? 'default' : 'outline'}
                        onClick={() => {
                          setEeMode('collective');
                          setEePersonnelId('');
                        }}
                      >
                        Colectiva (Cliente)
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={eeMode === 'individual' ? 'default' : 'outline'}
                        onClick={async () => {
                          setEeMode('individual');
                          if (eeDate) {
                            const wRes = await fetchEarlyExitEligibleWorkersAction({ date: eeDate });
                            if (wRes.success) setEeEligibleWorkers(wRes.workers);
                          }
                        }}
                      >
                        Individual
                      </Button>
                    </div>

                    <div className="space-y-1">
                      <Label>Fecha *</Label>
                      <Input
                        type="date"
                        value={eeDate}
                        onChange={async (e) => {
                          const nextDate = e.target.value;
                          setEeDate(nextDate);
                          setEeShiftId('');
                          setEePersonnelId('');
                          await loadShiftsAndWorkers(nextDate, eeClient, '');
                        }}
                      />
                    </div>

                    {eeMode === 'collective' ? (
                      <>
                        <div className="space-y-1">
                          <Label>Cliente operacional *</Label>
                          <select
                            className="flex h-9 w-full rounded-md border px-2 text-sm"
                            value={eeClient}
                            onChange={async (e) => {
                              const nextClient = e.target.value;
                              setEeClient(nextClient);
                              setEeShiftId('');
                              await loadShiftsAndWorkers(eeDate, nextClient, '');
                            }}
                          >
                            <option value="">Seleccionar cliente habilitado...</option>
                            {(data.catalogs?.clients || [])
                              .filter((c) => {
                                const meta = c as CatalogOption & { is_active?: boolean; enabled_for_early_exits?: boolean };
                                if (meta.is_active === false) return false;
                                if (meta.enabled_for_early_exits === false) return false;
                                return c.name.trim().toUpperCase() !== 'AEROPUERTO';
                              })
                              .map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
                          </select>
                        </div>

                        {requiresShift && (
                          <div className="space-y-1">
                            <Label>Turno operacional *</Label>
                            {eeAvailableShifts.length === 0 ? (
                              <div className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
                                No existen turnos publicados para {eeClient} en la fecha {fmtDateCl(eeDate)}.
                              </div>
                            ) : (
                              <select
                                className="flex h-9 w-full rounded-md border px-2 text-sm"
                                value={eeShiftId}
                                onChange={async (e) => {
                                  const nextShift = e.target.value;
                                  setEeShiftId(nextShift);
                                  const wRes = await fetchEarlyExitEligibleWorkersAction({
                                    date: eeDate,
                                    clientName: eeClient,
                                    clientId: eeClientMeta?.id,
                                    shiftId: nextShift,
                                  });
                                  if (wRes.success) setEeEligibleWorkers(wRes.workers);
                                }}
                              >
                                <option value="">Seleccionar turno...</option>
                                {eeAvailableShifts.map((sh) => (
                                  <option key={sh.id} value={sh.id}>
                                    {sh.name} {sh.start_time ? `(${sh.start_time.slice(0, 5)}–${sh.end_time?.slice(0, 5) || ''})` : ''}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        )}

                        {eeClient && (!requiresShift || eeShiftId) && (
                          <div className="rounded-md border bg-muted/30 p-2 text-xs text-muted-foreground">
                            Trabajadores programados en el ámbito seleccionado: <strong>{eeEligibleWorkers.length}</strong>
                            {userRole === 'SUPERVISOR' ? ' (su propia asistencia queda excluida automáticamente).' : '.'}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="space-y-1">
                          <Label>Buscar trabajador (Nombre, Apellido o RUT)</Label>
                          <Input
                            placeholder="Ej: Pérez o 12.345.678-9..."
                            value={eeWorkerSearch}
                            onChange={(e) => setEeWorkerSearch(e.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label>Trabajador con programación efectiva *</Label>
                          <select
                            className="flex h-9 w-full rounded-md border px-2 text-sm"
                            value={eePersonnelId}
                            onChange={(e) => setEePersonnelId(e.target.value)}
                          >
                            <option value="">Seleccionar trabajador ({filteredWorkersForSelect.length} disponibles)...</option>
                            {filteredWorkersForSelect.map((w) => (
                              <option key={w.personnelId} value={w.personnelId}>
                                {w.name} · {w.rut} ({w.shiftName})
                              </option>
                            ))}
                          </select>
                        </div>
                        {selectedWorker && (
                          <div className="rounded-md border bg-muted/30 p-2.5 text-xs space-y-1">
                            <div><strong>Cargo:</strong> {selectedWorker.positionName}</div>
                            <div><strong>Cliente / Área:</strong> {selectedWorker.clientName} · {selectedWorker.areaName}</div>
                            <div><strong>Turno:</strong> {selectedWorker.shiftName} ({selectedWorker.startTime || '—'}–{selectedWorker.endTime || '—'})</div>
                            {allowedFromTime && (
                              <div className="text-emerald-700 font-semibold">
                                Hora autorizada de salida: desde las {allowedFromTime} hrs
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}

                    <div className="space-y-2 rounded-md border p-2.5 bg-muted/20">
                      <label className="flex items-center gap-2 text-xs font-medium">
                        <input
                          type="checkbox"
                          checked={eeAllMinutes}
                          onChange={(e) => setEeAllMinutes(e.target.checked)}
                        />
                        <span>Autorizar todos los minutos de salida anticipada de la jornada</span>
                      </label>
                      {eeAllMinutes ? (
                        <div className="rounded border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs text-emerald-800 font-medium">
                          Se autoriza la totalidad de los minutos de salida anticipada correspondientes.
                        </div>
                      ) : (
                        <div className="space-y-1">
                          <Label className="text-xs">Minutos autorizados</Label>
                          <Input
                            type="number"
                            min={1}
                            max={720}
                            value={eeMinutes}
                            onChange={(e) => setEeMinutes(Number(e.target.value))}
                          />
                        </div>
                      )}
                    </div>

                    <div className="space-y-1">
                      <Label>Motivo *</Label>
                      <Input value={eeReason} onChange={(e) => setEeReason(e.target.value)} placeholder="Ej: Término efectivo de operación / autorización particular" />
                    </div>
                    <div className="space-y-1">
                      <Label>Observaciones (opcional)</Label>
                      <Textarea value={eeObs} onChange={(e) => setEeObs(e.target.value)} rows={2} placeholder="Antecedentes adicionales..." />
                    </div>
                    <Button
                      type="button"
                      className="w-full"
                      disabled={isPending || (eeMode === 'collective' && requiresShift && !eeShiftId)}
                      onClick={() => {
                        const matchedSh = eeAvailableShifts.find((s) => s.id === eeShiftId);
                        startTransition(async () => {
                          const r = await registerEarlyExitAuthorizationAction({
                            mode: eeMode,
                            clientId: eeClientMeta?.id || null,
                            clientName: eeMode === 'collective' ? eeClient : null,
                            shiftId: eeMode === 'collective' ? eeShiftId || null : selectedWorker?.shiftId || null,
                            shiftName: eeMode === 'collective' ? matchedSh?.name || null : selectedWorker?.shiftName || null,
                            personnelId: eeMode === 'individual' ? eePersonnelId : null,
                            authorizationDate: eeDate,
                            authorizedMinutes: eeMinutes,
                            allMinutes: eeAllMinutes,
                            reason: eeReason,
                            observations: eeObs,
                          });
                          if (r.success) {
                            toast.success(
                              (r as { excludedSelf?: boolean }).excludedSelf
                                ? 'Autorización colectiva registrada (su propia asistencia quedó excluida para resolución ADMIN/RRHH)'
                                : 'Salida anticipada autorizada'
                            );
                            setEeReason('');
                            setEeObs('');
                            refreshControl();
                          } else {
                            toast.error(r.error || 'Error autorizando salida');
                          }
                        });
                      }}
                    >
                      Autorizar Salida Anticipada
                    </Button>
                  </CardContent>
                </Card>

                <Card className="lg:col-span-2">
                  <CardHeader className="flex flex-row items-center justify-between gap-2 flex-wrap">
                    <div>
                      <CardTitle className="text-base">Historial de Salidas Anticipadas ({filteredEarlyExits.length})</CardTitle>
                      <CardDescription>Autorizaciones colectivas e individuales del período filtrado.</CardDescription>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        className="h-9 rounded-md border px-2 text-sm"
                        value={eeFilterMode}
                        onChange={(e) => setEeFilterMode(e.target.value as 'all' | 'collective' | 'individual')}
                      >
                        <option value="all">Todas las modalidades</option>
                        <option value="collective">Colectivas</option>
                        <option value="individual">Individuales</option>
                      </select>
                      <select
                        className="h-9 rounded-md border px-2 text-sm"
                        value={eeFilterClient}
                        onChange={(e) => setEeFilterClient(e.target.value)}
                      >
                        <option value="all">Todos</option>
                        {Array.from(new Set(allEarlyExits.map((ee) => ee.client_name || 'Individual'))).map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                      <Button variant="outline" size="sm" onClick={exportEarlyExitsExcel}>
                        <FileSpreadsheet className="h-4 w-4 mr-1" /> Excel
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Fecha</TableHead>
                          <TableHead>Modalidad</TableHead>
                          <TableHead>Cliente / Trabajador</TableHead>
                          <TableHead>Turno</TableHead>
                          <TableHead>Autorización</TableHead>
                          <TableHead>Motivo</TableHead>
                          <TableHead>Acciones</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredEarlyExits.length === 0 ? (
                          <TableRow><TableCell colSpan={7} className="text-center py-6 text-muted-foreground">Sin autorizaciones en el período.</TableCell></TableRow>
                        ) : filteredEarlyExits.map((ee) => (
                          <TableRow key={ee.id}>
                            <TableCell className="text-xs font-mono">{fmtDateCl(ee.authorization_date)}</TableCell>
                            <TableCell className="text-xs">
                              <Badge variant="outline">{ee.mode === 'collective' ? 'Colectiva' : 'Individual'}</Badge>
                            </TableCell>
                            <TableCell className="text-xs font-medium">
                              {ee.mode === 'collective'
                                ? ee.client_name || '—'
                                : ee.personnel
                                ? `${ee.personnel.first_name} ${ee.personnel.last_name_father} (${ee.personnel.rut})`
                                : ee.personnel_id || '—'}
                            </TableCell>
                            <TableCell className="text-xs">
                              <div>{ee.shift_name || 'General'}</div>
                              {ee.shift_time_range && <div className="text-[11px] text-muted-foreground font-mono">{ee.shift_time_range}</div>}
                            </TableCell>
                            <TableCell className="text-xs">
                              {ee.all_minutes ? <Badge variant="secondary">Todos los minutos</Badge> : `${ee.authorized_minutes} min`}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate" title={ee.reason || ''}>{ee.reason || '—'}</TableCell>
                            <TableCell className="text-xs">
                              {isAdminOrHr && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={isPending}
                                  onClick={() => startTransition(async () => {
                                    const r = await annulEarlyExitAuthorizationAction({
                                      authorizationId: ee.id,
                                      reason: 'Anulada por administración en Control de Asistencia',
                                    });
                                    if (r.success) {
                                      toast.success('Autorización anulada');
                                      refreshControl();
                                    } else {
                                      toast.error(r.error);
                                    }
                                  })}
                                >
                                  Anular
                                </Button>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              </div>
            );
          })()}
        </TabsContent>

        <TabsContent value="justifications">
          <JustificationsTabClient
            isAdminOrHr={isAdminOrHr}
            userRole={userRole}
            actorPersonnelId={actorPersonnelId}
            actorLabel={actorLabel}
            prefillTarget={justifPrefill}
          />
        </TabsContent>

        {isAdminOrHr && (
          <TabsContent value="closure">
            <ClosureTabClient isAdmin={isAdmin} />
          </TabsContent>
        )}

        {isAdminOrHr && (
          <TabsContent value="clients" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Maestro Operacional de Clientes</CardTitle>
                <CardDescription>
                  Administración de clientes habilitados para Extensiones de Servicio, Salidas Anticipadas Colectivas y selección obligatoria de turno.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {isAdmin && (
                  <div className="space-y-3 border p-3 rounded-lg bg-muted/20">
                    <div className="grid grid-cols-1 md:grid-cols-7 gap-3 items-end">
                      <div className="md:col-span-2 space-y-1">
                        <Label className="text-xs">Nombre del cliente *</Label>
                        <Input
                          value={clientMasterForm.name}
                          onChange={(e) => setClientMasterForm({ ...clientMasterForm, name: e.target.value })}
                          placeholder="Ej: Blue Express"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">Área operacional</Label>
                        <select
                          className="flex h-9 w-full rounded-md border px-2 text-xs"
                          value={clientMasterForm.areaId}
                          onChange={(e) => setClientMasterForm({ ...clientMasterForm, areaId: e.target.value })}
                        >
                          <option value="">Sin vínculo directo</option>
                          {(data.catalogs?.areas || []).map((a) => (
                            <option key={a.id} value={a.id}>{a.name}</option>
                          ))}
                        </select>
                      </div>
                      <label className="flex items-center gap-2 text-xs pb-2">
                        <input
                          type="checkbox"
                          checked={clientMasterForm.enabledForExtensions}
                          onChange={(e) => setClientMasterForm({ ...clientMasterForm, enabledForExtensions: e.target.checked })}
                        />
                        <span>Extensiones</span>
                      </label>
                      <label className="flex items-center gap-2 text-xs pb-2">
                        <input
                          type="checkbox"
                          checked={clientMasterForm.enabledForEarlyExits}
                          onChange={(e) => setClientMasterForm({ ...clientMasterForm, enabledForEarlyExits: e.target.checked })}
                        />
                        <span>Salidas ant.</span>
                      </label>
                      <label className="flex items-center gap-2 text-xs pb-2">
                        <input
                          type="checkbox"
                          checked={clientMasterForm.requiresShiftSelection}
                          onChange={(e) => setClientMasterForm({ ...clientMasterForm, requiresShiftSelection: e.target.checked })}
                        />
                        <span>Requiere turno</span>
                      </label>
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          disabled={isPending || !clientMasterForm.name.trim()}
                          onClick={() => startTransition(async () => {
                            const r = await saveOperationalClientConfigAction({
                              id: clientMasterForm.id || undefined,
                              name: clientMasterForm.name,
                              areaId: clientMasterForm.areaId || null,
                              positionIds: clientMasterForm.positionIds,
                              isActive: clientMasterForm.isActive,
                              requiresShiftSelection: clientMasterForm.requiresShiftSelection,
                              enabledForExtensions: clientMasterForm.enabledForExtensions,
                              enabledForEarlyExits: clientMasterForm.enabledForEarlyExits,
                            });
                            if (r.success) {
                              toast.success(clientMasterForm.id ? 'Cliente actualizado' : 'Cliente agregado');
                              setClientMasterForm({
                                id: '',
                                name: '',
                                areaId: '',
                                positionIds: [],
                                isActive: true,
                                enabledForExtensions: true,
                                enabledForEarlyExits: true,
                                requiresShiftSelection: false,
                              });
                              refreshControl();
                            } else {
                              toast.error(r.error);
                            }
                          })}
                        >
                          {clientMasterForm.id ? 'Guardar Cambios' : 'Agregar Cliente'}
                        </Button>
                        {clientMasterForm.id && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setClientMasterForm({
                                id: '',
                                name: '',
                                areaId: '',
                                positionIds: [],
                                isActive: true,
                                enabledForExtensions: true,
                                enabledForEarlyExits: true,
                                requiresShiftSelection: false,
                              })
                            }
                          >
                            Cancelar
                          </Button>
                        )}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">
                        Cargos vinculados (opcional — sin selección aplica a todos los cargos del área)
                      </Label>
                      <div className="flex flex-wrap gap-2 rounded-md border bg-background p-2 max-h-28 overflow-y-auto">
                        {(data.catalogs?.positions || []).map((pos) => {
                          const checked = clientMasterForm.positionIds.includes(pos.id);
                          return (
                            <label key={pos.id} className="inline-flex items-center gap-1.5 text-xs cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const next = e.target.checked
                                    ? [...clientMasterForm.positionIds, pos.id]
                                    : clientMasterForm.positionIds.filter((id) => id !== pos.id);
                                  setClientMasterForm({ ...clientMasterForm, positionIds: next });
                                }}
                              />
                              <span>{pos.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Cliente</TableHead>
                      <TableHead>Área Vinculada</TableHead>
                      <TableHead>Cargos Vinculados</TableHead>
                      <TableHead>Extensiones</TableHead>
                      <TableHead>Salidas Anticipadas</TableHead>
                      <TableHead>Requiere Turno</TableHead>
                      <TableHead>Estado</TableHead>
                      {isAdmin && <TableHead>Acciones</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(data.catalogs?.clients || []).length === 0 ? (
                      <TableRow><TableCell colSpan={isAdmin ? 8 : 7} className="text-center py-4 text-muted-foreground">Sin clientes registrados.</TableCell></TableRow>
                    ) : (data.catalogs?.clients || []).map((c) => {
                      const meta = c as CatalogOption & {
                        area_id?: string | null;
                        is_active?: boolean;
                        enabled_for_extensions?: boolean;
                        enabled_for_early_exits?: boolean;
                        requires_shift_selection?: boolean;
                      };
                      const active = meta.is_active !== false;
                      const linkedAreaName = meta.area_id
                        ? (data.catalogs?.areas || []).find((a) => a.id === meta.area_id)?.name || meta.area_id
                        : '—';
                      const clientServices = ((data.catalogs?.services || []) as Array<{
                        client_id?: string | null;
                        position_id?: string | null;
                        is_active?: boolean | null;
                      }>).filter((sv) => sv.client_id === c.id && sv.is_active !== false && Boolean(sv.position_id));
                      const linkedPositionIds = Array.from(
                        new Set(clientServices.map((sv) => String(sv.position_id)))
                      );
                      const linkedPositionNames = linkedPositionIds.map(
                        (pid) => (data.catalogs?.positions || []).find((p) => p.id === pid)?.name || pid
                      );
                      return (
                        <TableRow key={c.id} className={!active ? 'opacity-60' : ''}>
                          <TableCell className="text-xs font-semibold">{c.name}</TableCell>
                          <TableCell className="text-xs">{linkedAreaName}</TableCell>
                          <TableCell className="text-xs">
                            {linkedPositionNames.length === 0 ? (
                              <span className="text-muted-foreground">Todos los cargos del área</span>
                            ) : (
                              <div className="flex flex-wrap gap-1">
                                {linkedPositionNames.map((pn) => (
                                  <Badge key={pn} variant="outline" className="text-[10px]">{pn}</Badge>
                                ))}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">{meta.enabled_for_extensions !== false ? 'Sí' : 'No'}</TableCell>
                          <TableCell className="text-xs">{meta.enabled_for_early_exits !== false ? 'Sí' : 'No'}</TableCell>
                          <TableCell className="text-xs">{meta.requires_shift_selection ? 'Sí (obligatorio)' : 'No'}</TableCell>
                          <TableCell className="text-xs">
                            <Badge variant={active ? 'default' : 'secondary'}>{active ? 'Activo' : 'Inactivo'}</Badge>
                          </TableCell>
                          {isAdmin && (
                            <TableCell className="text-xs flex gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setClientMasterForm({
                                    id: c.id,
                                    name: c.name,
                                    areaId: meta.area_id || '',
                                    positionIds: linkedPositionIds,
                                    isActive: active,
                                    enabledForExtensions: meta.enabled_for_extensions !== false,
                                    enabledForEarlyExits: meta.enabled_for_early_exits !== false,
                                    requiresShiftSelection: Boolean(meta.requires_shift_selection),
                                  })
                                }
                              >
                                Editar
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={isPending}
                                onClick={() => startTransition(async () => {
                                  const r = await saveOperationalClientConfigAction({
                                    id: c.id,
                                    name: c.name,
                                    areaId: meta.area_id || null,
                                    positionIds: linkedPositionIds,
                                    isActive: !active,
                                    requiresShiftSelection: Boolean(meta.requires_shift_selection),
                                    enabledForExtensions: meta.enabled_for_extensions !== false,
                                    enabledForEarlyExits: meta.enabled_for_early_exits !== false,
                                  });
                                  if (r.success) {
                                    toast.success(active ? 'Cliente desactivado' : 'Cliente activado');
                                    refreshControl();
                                  } else {
                                    toast.error(r.error);
                                  }
                                })}
                              >
                                {active ? 'Desactivar' : 'Activar'}
                              </Button>
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div>
                  <CardTitle className="text-base">Servicios y Reglas de Marcación</CardTitle>
                  <CardDescription>
                    Configuración específica por servicio (modalidad de reloj/app y relojes autorizados). La salida anticipada requiere autorización expresa colectiva o individual.
                  </CardDescription>
                </div>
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
                          <TableCell className="text-xs">{sv.allow_early_exit ? 'Cliente habilitado (requiere autorización expresa)' : 'Requiere autorización expresa'}</TableCell>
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
              Regularización administrativa en HRM. Las marcaciones originales se conservan intactas (sincronización GeoVictoria diferenciada).
            </DialogDescription>
          </DialogHeader>
          {(() => {
            const isSelfClassifyTarget = Boolean(
              incidentTarget && userRole === 'SUPERVISOR' && actorPersonnelId && incidentTarget.personnel_id === actorPersonnelId
            );
            const isBlockedSelfClassify = isSelfClassifyTarget && FAVORABLE_SELF_AUTH_INCIDENTS.has(incidentType);
            return (
              <>
                <div className="space-y-3">
                  {isSelfClassifyTarget && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
                      {SELF_AUTHORIZATION_ERROR}
                    </div>
                  )}
                  <div className="space-y-1">
                    <Label>Clasificación</Label>
                    <select className="flex h-10 w-full rounded-md border px-3 text-sm" value={incidentType} onChange={(e) => setIncidentType(e.target.value as IncidentClassification)}>
                      {INCIDENT_OPTIONS.map((o) => {
                        const hasBothPunches = Boolean(incidentTarget?.actual_entry_at && incidentTarget?.actual_exit_at);
                        const incompatibleWithBothPunches =
                          hasBothPunches && (o.value === 'attended_no_punch' || o.value === 'unexcused_no_notice');
                        return (
                          <option
                            key={o.value}
                            value={o.value}
                            disabled={(isSelfClassifyTarget && FAVORABLE_SELF_AUTH_INCIDENTS.has(o.value)) || incompatibleWithBothPunches}
                          >
                            {o.label}{incompatibleWithBothPunches ? ' (incompatible con ambas marcas)' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                  {incidentType === 'attended_no_punch' && (
                    <>
                      <div className="space-y-1">
                        <Label>Motivo de la omisión (tratamiento disciplinario)</Label>
                        <select
                          className="flex h-10 w-full rounded-md border px-3 text-sm"
                          value={omissionReason}
                          onChange={(e) => setOmissionReason(e.target.value as typeof omissionReason)}
                        >
                          <option value="unexcused_omission">Sin justificación (suma al contador)</option>
                          <option value="forgot_punch">Olvido de marcación (suma al contador)</option>
                          <option value="phone_issue">Problemas con el celular (justificada)</option>
                          <option value="geovictoria_failure">Falla de GeoVictoria (justificada)</option>
                          <option value="clock_classification_error">Error de clasificación del reloj (sin omisión)</option>
                          <option value="justified_technical">Problemas técnicos justificados</option>
                          <option value="other_justified">Otro motivo justificado</option>
                        </select>
                      </div>
                      <div className="rounded-md border p-2.5 space-y-2 bg-muted/30">
                        <div className="text-xs font-medium">Regularización de horarios acreditados (opcional)</div>
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <Label className="text-[11px]">Entrada acreditada</Label>
                            <Input type="time" value={regEntryTime} onChange={(e) => setRegEntryTime(e.target.value)} />
                          </div>
                          <div className="space-y-1">
                            <Label className="text-[11px]">Salida acreditada</Label>
                            <Input type="time" value={regExitTime} onChange={(e) => setRegExitTime(e.target.value)} />
                          </div>
                        </div>
                        <label className="flex items-start gap-2 text-[11px] text-muted-foreground">
                          <input type="checkbox" checked={regConfirmed} onChange={(e) => setRegConfirmed(e.target.checked)} className="mt-0.5" />
                          <span>Confirmar jornada completa (acredita internamente entrada y salida, muestra estado Presente y conserva marcas originales).</span>
                        </label>
                      </div>
                    </>
                  )}
                  <div className="space-y-1">
                    <Label>Observaciones</Label>
                    <Textarea value={incidentNotes} onChange={(e) => setIncidentNotes(e.target.value)} placeholder="Detalle de respaldo..." />
                  </div>
                </div>
                <DialogFooter className="flex-wrap gap-2">
                  {incidentTarget && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setJustifPrefill({
                          personnelId: incidentTarget.personnel_id,
                          date: incidentTarget.operational_date,
                        });
                        setIncidentTarget(null);
                        setActiveTab('justifications');
                      }}
                    >
                      Adjuntar respaldo documental
                    </Button>
                  )}
                  <Button variant="outline" onClick={() => setIncidentTarget(null)}>Cancelar</Button>
                  <Button onClick={handleClassifySubmit} disabled={isPending || isBlockedSelfClassify}>Guardar Clasificación</Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(rectifyTarget)} onOpenChange={(o) => !o && setRectifyTarget(null)}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Rectificación Administrativa Integral ({userRole})</DialogTitle>
            <DialogDescription>
              Modificación auditada de antecedentes de jornada. Las marcaciones originales del reloj se conservan intactas.
            </DialogDescription>
          </DialogHeader>
          {rectifyTarget && (
            <div className="space-y-4">
              <div className="rounded-md border bg-muted/40 p-3 text-xs grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div><strong>Trabajador:</strong> {rectifyTarget.personnel?.first_name} {rectifyTarget.personnel?.last_name_father}</div>
                <div><strong>Fecha operacional:</strong> {fmtDateCl(rectifyTarget.operational_date)}</div>
                <div><strong>Cargo / Turno:</strong> {rectifyTarget.position?.name || '—'} · {rectifyTarget.shift?.name || '—'}</div>
                <div><strong>Programado:</strong> {rectifyTarget.shift?.start_time?.slice(0, 5)}–{rectifyTarget.shift?.end_time?.slice(0, 5)}</div>
                <div><strong>Marcaciones reales GV:</strong> {fmtTime(rectifyTarget.actual_entry_at)} / {fmtTime(rectifyTarget.actual_exit_at)}</div>
                {(rectifyTarget.rectified_entry_at || rectifyTarget.rectified_exit_at) && (
                  <div className="text-emerald-800">
                    <strong>Marcaciones acreditadas:</strong> {rectifyTarget.rectified_entry_at ? fmtTime(rectifyTarget.rectified_entry_at) : fmtTime(rectifyTarget.actual_entry_at)} / {rectifyTarget.rectified_exit_at ? fmtTime(rectifyTarget.rectified_exit_at) : fmtTime(rectifyTarget.actual_exit_at)}
                  </div>
                )}
                <div><strong>Responsable:</strong> {actorLabel} ({userRole})</div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <Label>HE autorizadas (anterior: {rectifyTarget.ordinary_overtime_authorized_minutes ?? rectifyTarget.approved_overtime_minutes ?? 0}m)</Label>
                  <Input type="number" min={0} value={rectifyOvertime} onChange={(e) => setRectifyOvertime(Number(e.target.value))} />
                </div>
                <div className="space-y-1">
                  <Label>Atraso pendiente (anterior: {rectifyTarget.tardiness_minutes ?? 0}m)</Label>
                  <Input type="number" min={0} value={rectifyTardiness} onChange={(e) => setRectifyTardiness(Number(e.target.value))} />
                </div>
                <div className="space-y-1">
                  <Label>Atraso autorizado (anterior: {rectifyTarget.authorized_tardiness_minutes ?? 0}m)</Label>
                  <Input type="number" min={0} value={rectifyAuthorizedTardiness} onChange={(e) => setRectifyAuthorizedTardiness(Number(e.target.value))} />
                </div>
                <div className="space-y-1">
                  <Label>Clasificación de asistencia</Label>
                  <select
                    className="flex h-10 w-full rounded-md border px-3 text-sm"
                    value={rectifyIncidentType}
                    onChange={(e) => setRectifyIncidentType(e.target.value as IncidentClassification | '')}
                  >
                    <option value="">Sin cambio / Ninguna</option>
                    {INCIDENT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label>Entrada acreditada (opcional)</Label>
                  <Input type="time" value={rectifyCreditedEntry} onChange={(e) => setRectifyCreditedEntry(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Salida acreditada (opcional)</Label>
                  <Input type="time" value={rectifyCreditedExit} onChange={(e) => setRectifyCreditedExit(e.target.value)} />
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={rectifyEarlyExitAuthorized}
                  onChange={(e) => setRectifyEarlyExitAuthorized(e.target.checked)}
                />
                <span>Autorizar salida anticipada (anterior: {rectifyTarget.early_exit_authorized ? 'Sí' : 'No'})</span>
              </label>

              {Number(rectifyTarget.holiday_worked_minutes || 0) > 0 && (
                <div className="rounded-md border border-indigo-200 bg-indigo-50/50 p-2 text-xs text-indigo-900">
                  Horas en feriado detectadas (colación incluida): <strong>{rectifyTarget.holiday_worked_minutes}m</strong>
                </div>
              )}

              <div className="space-y-1">
                <Label>Motivo de rectificación (obligatorio) *</Label>
                <Textarea value={rectifyReason} onChange={(e) => setRectifyReason(e.target.value)} placeholder="Describa el motivo y respaldo de la rectificación..." />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRectifyTarget(null)}>Cancelar</Button>
            <Button onClick={handleRectifySubmit} disabled={isPending || rectifyReason.trim().length < 3}>Guardar Rectificación</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(tardinessTarget)} onOpenChange={(o) => !o && setTardinessTarget(null)}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Validación y Autorización de Atraso</DialogTitle>
            <DialogDescription>
              {tardinessTarget?.personnel?.first_name} {tardinessTarget?.personnel?.last_name_father} · Modalidad detectada:{' '}
              {tardinessTarget?.transport_modality === 'coordinated'
                ? 'Transporte coordinado por Minerquim (sin descuento ni amonestación)'
                : tardinessTarget?.transport_modality === 'own_or_none'
                ? 'Transporte propio / Sin requerimiento'
                : 'Información insuficiente (pendiente de confirmación)'}
            </DialogDescription>
          </DialogHeader>
          {tardinessTarget && (
            <div className="space-y-3">
              <div className="rounded-md border bg-muted/40 p-2.5 text-xs grid grid-cols-2 gap-1.5">
                <div><strong>Trabajador:</strong> {tardinessTarget.personnel?.first_name} {tardinessTarget.personnel?.last_name_father}</div>
                <div><strong>Fecha:</strong> {fmtDateCl(tardinessTarget.operational_date)}</div>
                <div><strong>Entrada prog.:</strong> {tardinessTarget.shift?.start_time?.slice(0, 5) || '—'}</div>
                <div><strong>Entrada real:</strong> {fmtTime(tardinessTarget.actual_entry_at)}</div>
                <div><strong>Detectado original:</strong> {Math.max(Number(tardinessTarget.raw_tardiness_minutes || 0), Number(tardinessTarget.tardiness_minutes || 0))}m</div>
                <div><strong>Responsable:</strong> {actorLabel}</div>
              </div>
              <div className="space-y-1">
                <Label>Resolución</Label>
                <select
                  className="flex h-10 w-full rounded-md border px-3 text-sm"
                  value={tardinessDecision}
                  onChange={(e) => {
                    const val = e.target.value as 'pending' | 'attributable' | 'transport' | 'authorized' | 'other';
                    setTardinessDecision(val);
                    if (val === 'authorized' && tardinessTarget) {
                      const det = Math.max(Number(tardinessTarget.raw_tardiness_minutes || 0), Number(tardinessTarget.tardiness_minutes || 0));
                      if (tardinessAllMinutes) setTardinessAuthorizedMinutes(det);
                    }
                  }}
                >
                  <option value="authorized">Atraso autorizado (total o parcial)</option>
                  <option value="attributable">Atraso validado atribuible al trabajador</option>
                  <option value="transport">ATRASO JUSTIFICADO POR TRANSPORTE</option>
                  <option value="other">Atraso justificado por otro motivo</option>
                  <option value="pending">Atraso pendiente de validación</option>
                </select>
              </div>
              {tardinessDecision === 'authorized' && (() => {
                const detected = Math.max(
                  Number(tardinessTarget.raw_tardiness_minutes || 0),
                  Number(tardinessTarget.tardiness_minutes || 0)
                );
                const effectiveAuth = tardinessAllMinutes
                  ? detected
                  : Math.min(detected, Math.max(0, Math.round(tardinessAuthorizedMinutes || 0)));
                const rem = Math.max(0, detected - effectiveAuth);
                return (
                  <div className="rounded-md border p-2.5 space-y-2 bg-muted/30 text-xs">
                    <label className="flex items-center gap-2 font-medium">
                      <input
                        type="checkbox"
                        checked={tardinessAllMinutes}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setTardinessAllMinutes(checked);
                          if (checked) setTardinessAuthorizedMinutes(detected);
                        }}
                      />
                      <span>Autorizar todos los minutos ({detected}m)</span>
                    </label>
                    <div className="grid grid-cols-3 gap-2 pt-1">
                      <div>Detectados: <strong>{detected}m</strong></div>
                      <div>Autorizados: <strong className="text-emerald-700">{effectiveAuth}m</strong></div>
                      <div>No autorizados: <strong className="text-amber-700">{rem}m</strong></div>
                    </div>
                    {tardinessAllMinutes ? (
                      <div className="rounded border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs text-emerald-800 font-medium">
                        Se autoriza la totalidad de los minutos detectados ({detected}m).
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <Label className="text-xs">Minutos de atraso a autorizar</Label>
                        <Input
                          type="number"
                          min={0}
                          max={detected}
                          value={effectiveAuth}
                          onChange={(e) => setTardinessAuthorizedMinutes(Number(e.target.value))}
                        />
                      </div>
                    )}
                    <div className="space-y-1">
                      <Label className="text-xs">Motivo estructurado</Label>
                      <select
                        className="flex h-9 w-full rounded-md border px-2 text-xs"
                        value={tardinessStructuredReason}
                        onChange={(e) => setTardinessStructuredReason(e.target.value)}
                      >
                        <option value="Autorización operativa de jefatura">Autorización operativa de jefatura</option>
                        <option value="Desfase de traslado o acceso autorizado">Desfase de traslado o acceso autorizado</option>
                        <option value="Trámite personal previamente autorizado">Trámite personal previamente autorizado</option>
                        <option value="Otro motivo autorizado">Otro motivo autorizado</option>
                      </select>
                    </div>
                  </div>
                );
              })()}
              <div className="space-y-1">
                <Label>Observaciones / Respaldo (obligatorio)</Label>
                <Textarea value={tardinessNotes} onChange={(e) => setTardinessNotes(e.target.value)} placeholder="Ingrese observaciones y respaldo de la resolución..." />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setTardinessTarget(null)}>Cancelar</Button>
            <Button
              disabled={isPending || tardinessNotes.trim().length < 3}
              onClick={() => {
                if (!tardinessTarget) return;
                if (tardinessNotes.trim().length < 3) {
                  toast.error('Debe ingresar un motivo obligatorio (mínimo 3 caracteres).');
                  return;
                }
                const det = Math.max(
                  Number(tardinessTarget.raw_tardiness_minutes || 0),
                  Number(tardinessTarget.tardiness_minutes || 0)
                );
                const finalAuthMin = tardinessAllMinutes ? det : tardinessAuthorizedMinutes;
                const combinedNotes =
                  tardinessDecision === 'authorized' && tardinessStructuredReason
                    ? `[${tardinessStructuredReason}] ${tardinessNotes.trim()}`
                    : tardinessNotes.trim();
                startTransition(async () => {
                  const r = await validateTardinessAction({
                    recordId: tardinessTarget.id,
                    decision: tardinessDecision,
                    authorizedMinutes: tardinessDecision === 'authorized' ? finalAuthMin : undefined,
                    notes: combinedNotes,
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

      <Dialog open={Boolean(overtimeTarget)} onOpenChange={(o) => !o && setOvertimeTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Validar Horas Extraordinarias</DialogTitle>
            <DialogDescription>
              Conserva las marcaciones reales y registra trazabilidad. Autoriza exclusivamente los minutos evaluados de esta jornada.
            </DialogDescription>
          </DialogHeader>
          {overtimeTarget && (() => {
            const detOt = overtimeTarget.ordinary_overtime_detected_minutes ?? overtimeTarget.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(overtimeTarget);
            const effectiveOt = overtimeAllMinutes ? detOt : overtimeMinutes;
            return (
              <div className="space-y-3 py-2">
                <div className="rounded-md border bg-muted/40 p-2 text-xs flex justify-between">
                  <span><strong>{overtimeTarget.personnel?.first_name} {overtimeTarget.personnel?.last_name_father}</strong> ({fmtDateCl(overtimeTarget.operational_date)})</span>
                  <span>Detectadas: <strong>{detOt}m</strong></span>
                </div>
                <div className="space-y-1">
                  <Label>Decisión</Label>
                  <select
                    className="flex h-10 w-full rounded-md border px-3 text-sm"
                    value={overtimeDecision}
                    onChange={(e) => setOvertimeDecision(e.target.value as 'validated' | 'rejected')}
                  >
                    <option value="validated">Validar HE</option>
                    <option value="rejected">Rechazar HE (0 min)</option>
                  </select>
                </div>
                {overtimeDecision === 'validated' && (
                  <div className="space-y-2">
                    <label className="flex items-center gap-2 text-xs font-medium">
                      <input
                        type="checkbox"
                        checked={overtimeAllMinutes}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setOvertimeAllMinutes(checked);
                          if (checked) setOvertimeMinutes(detOt);
                        }}
                      />
                      <span>Autorizar todos los minutos detectados ({detOt}m)</span>
                    </label>
                    {overtimeAllMinutes ? (
                      <div className="rounded border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs text-emerald-800 font-medium">
                        Se autoriza la totalidad de los minutos detectados ({detOt}m).
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <Label>Minutos HE aprobados</Label>
                        <Input
                          type="number"
                          min={0}
                          max={detOt}
                          value={effectiveOt}
                          onChange={(e) => setOvertimeMinutes(Number(e.target.value))}
                        />
                      </div>
                    )}
                  </div>
                )}
                <div className="space-y-1">
                  <Label>Motivo rápido</Label>
                  <select
                    className="flex h-10 w-full rounded-md border px-3 text-sm"
                    value=""
                    onChange={(e) => {
                      if (e.target.value) setOvertimeNotes(e.target.value);
                    }}
                  >
                    <option value="">Seleccionar motivo predefinido...</option>
                    <option value="Extensión operacional solicitada por cliente">Extensión operacional solicitada por cliente</option>
                    <option value="Necesidad operativa autorizada por jefatura">Necesidad operativa autorizada por jefatura</option>
                    <option value="Autorización parcial por exceso no autorizado">Autorización parcial por exceso no autorizado</option>
                    <option value="Tiempo adicional sin autorización previa">Tiempo adicional sin autorización previa</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <Label>Motivo de validación (obligatorio)</Label>
                  <Textarea value={overtimeNotes} onChange={(e) => setOvertimeNotes(e.target.value)} placeholder="Ej: Extensión operativa FedEx / respaldo operacional..." />
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setOvertimeTarget(null)}>Cancelar</Button>
                  <Button
                    disabled={isPending || overtimeNotes.trim().length < 3}
                    onClick={() => {
                      startTransition(async () => {
                        const r = await validateOvertimeRecordAction({
                          recordId: overtimeTarget.id,
                          decision: overtimeDecision,
                          approvedMinutes: overtimeDecision === 'rejected' ? 0 : effectiveOt,
                          notes: overtimeNotes,
                        });
                        if (r.success) {
                          toast.success('Validación de HE guardada');
                          setOvertimeTarget(null);
                          refreshControl();
                        } else {
                          toast.error(r.error);
                        }
                      });
                    }}
                  >
                    Guardar Validación HE
                  </Button>
                </DialogFooter>
              </div>
            );
          })()}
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
            {earlyExitTarget && (
              <div className="rounded-md border bg-muted/40 p-2 text-xs grid grid-cols-2 gap-1">
                <div><strong>Trabajador:</strong> {earlyExitTarget.personnel?.first_name} {earlyExitTarget.personnel?.last_name_father}</div>
                <div><strong>Salida anticipada:</strong> {earlyExitTarget.early_exit_minutes}m</div>
                <div className="col-span-2"><strong>Responsable:</strong> {actorLabel} ({userRole})</div>
              </div>
            )}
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
