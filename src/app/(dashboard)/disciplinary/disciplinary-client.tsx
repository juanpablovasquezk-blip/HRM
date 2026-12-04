'use client';

import { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  Award,
  Ban,
  CheckCircle2,
  ClipboardList,
  FileDown,
  FileSignature,
  History,
  PlusCircle,
  RefreshCw,
  Scale,
  Search,
  Send,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { privateFileHref } from '@/lib/storage/signed-url-core';
import {
  DISCIPLINARY_STATUS_LABELS,
  DISCIPLINARY_TRIGGER_LABELS,
  type DisciplinaryKpis,
  type DisciplinaryPersonnelSummary,
  type DisciplinarySignatureMode,
  type UnifiedDisciplinaryRecord,
} from '@/lib/attendance/disciplinary-module';
import type { LaborAlertsKpis } from '@/lib/attendance/labor-alerts';
import {
  annulDisciplinaryLetterAction,
  createManualDisciplinaryRequestAction,
  deliverDisciplinaryLetterAction,
  registerWarningLetterDeliveryAction,
  getDisciplinaryModuleDashboardAction,
  recordWorkerRefusalOrDtAction,
  resolveLaborAlertAction,
  reviewDisciplinaryProposalAction,
  signDisciplinaryLetterByManagementAction,
  syncDisciplinaryEvaluationsAction,
  syncLaborAlertsAction,
  toggleDisciplinarySignerPermissionAction,
  uploadWorkerSignedLetterAction,
} from './actions';

function fmtDateCl(dateStr?: string | null): string {
  if (!dateStr) return '—';
  const clean = String(dateStr).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  const [y, m, d] = clean.split('-');
  return `${d}/${m}/${y}`;
}

function addDaysIso(dateStr: string, days: number): string {
  const dt = new Date(`${dateStr}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function matchesDisciplinaryCardFilter(
  status: string,
  cardFilter: 'ALL' | 'PENDING_DELIVERY' | 'PENDING_RECEPTION' | 'PENDING_DT' | 'ARCHIVED'
) {
  if (cardFilter === 'ALL') return true;
  if (cardFilter === 'PENDING_DELIVERY') {
    return ['requested', 'pending_management_review', 'draft_pdf', 'management_signed', 'printed_pending_signature'].includes(status);
  }
  if (cardFilter === 'PENDING_RECEPTION') return status === 'delivered';
  if (cardFilter === 'PENDING_DT') return status === 'worker_refused_signature';
  if (cardFilter === 'ARCHIVED') return ['signed_uploaded', 'dt_submitted', 'historical_recorded'].includes(status);
  return true;
}

const FELICITACION_MOTIVOS = [
  'Desempeño destacado',
  'Reconocimiento de cliente',
  'Compromiso',
  'Trabajo en equipo',
  'Seguridad operacional',
  'Iniciativa',
  'Otro motivo',
];

interface OmissionLedgerRow {
  id: string;
  personnel_id?: string;
  operational_date: string;
  omission_slot: string;
  status: string;
  warning_letter_id?: string | null;
  personnel: { id: string; first_name: string; last_name_father: string; rut: string } | null;
}

interface AdminSignerRow {
  id: string;
  full_name: string | null;
  email: string;
  role: string;
  can_sign_disciplinary_letters: boolean;
}

interface LaborAlertRow {
  id: string;
  alert_key: string;
  personnel_id: string;
  alert_category: string;
  severity: string;
  status: string;
  event_dates: string[];
  summary: string;
  legal_warning: string | null;
  last_attendance_at: string | null;
  reincorporation_at: string | null;
  linked_warning_letter_id: string | null;
  assigned_role: string;
  created_at: string;
  personnel?: { id: string; first_name: string; last_name_father: string; rut: string } | null;
  area?: { name: string } | null;
}

interface DashboardPayload {
  records: UnifiedDisciplinaryRecord[];
  kpis: DisciplinaryKpis;
  laborAlerts: LaborAlertRow[];
  laborAlertsKpis: LaborAlertsKpis;
  omissions: OmissionLedgerRow[];
  personnelList: DisciplinaryPersonnelSummary[];
  adminSigners: AdminSignerRow[];
}

export default function DisciplinaryClient({
  initialData,
  initialPeriod,
  userRole,
  userCanSign,
  currentUserId,
}: {
  initialData: DashboardPayload;
  initialPeriod: string;
  userRole: string;
  userCanSign: boolean;
  currentUserId: string | null;
}) {
  const [data, setData] = useState<DashboardPayload>(initialData);
  const [period, setPeriod] = useState(initialPeriod);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [cardFilter, setCardFilter] = useState<'ALL' | 'PENDING_DELIVERY' | 'PENDING_RECEPTION' | 'PENDING_DT' | 'ARCHIVED'>('ALL');
  const [activeTab, setActiveTab] = useState('workflow');
  const [unifiedView, setUnifiedView] = useState<'history' | 'audit'>('history');
  const [omissionDetailPersonnelId, setOmissionDetailPersonnelId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // Management Sign Modal State (legacy compatibility)
  const [signModalRecord, setSignModalRecord] = useState<UnifiedDisciplinaryRecord | null>(null);
  const [signMode, setSignMode] = useState<DisciplinarySignatureMode>('physical');
  const [electronicRef, setElectronicRef] = useState('');
  const [signFile, setSignFile] = useState<File | null>(null);

  // Signer Permissions Modal State (ADMIN)
  const [signersModalOpen, setSignersModalOpen] = useState(false);

  // Manual Warning Request Form State
  const [reqWorkerSearch, setReqWorkerSearch] = useState('');
  const [reqPersonnelId, setReqPersonnelId] = useState('');
  const [reqTrigger, setReqTrigger] = useState('manual_operational');
  const [reqDate, setReqDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [reqTime, setReqTime] = useState('');
  const [reqLocation, setReqLocation] = useState('');
  const [reqReason, setReqReason] = useState('');
  const [reqFiles, setReqFiles] = useState<FileList | null>(null);

  // New Recognition (Felicitacion) Modal State
  const [felicModalOpen, setFelicModalOpen] = useState(false);
  const [felicWorkerSearch, setFelicWorkerSearch] = useState('');
  const [felicPersonnelId, setFelicPersonnelId] = useState('');
  const [felicDate, setFelicDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [felicMotivo, setFelicMotivo] = useState(FELICITACION_MOTIVOS[0]);
  const [felicDesc, setFelicDesc] = useState('');
  const [felicFiles, setFelicFiles] = useState<FileList | null>(null);

  // Unified Delivery Modal State & Traceability Modal State
  const [deliveryTarget, setDeliveryTarget] = useState<UnifiedDisciplinaryRecord | null>(null);
  const [deliveryOutcome, setDeliveryOutcome] = useState<'delivered_signed' | 'worker_refused' | 'delivered_physical'>('delivered_signed');
  const [deliveryDateTime, setDeliveryDateTime] = useState(() => new Date().toISOString().slice(0, 16));
  const [deliveryObs, setDeliveryObs] = useState('');
  const [deliveryFile, setDeliveryFile] = useState<File | null>(null);
  const [traceTarget, setTraceTarget] = useState<UnifiedDisciplinaryRecord | null>(null);

  const isAdmin = userRole === 'ADMIN';
  const isAdminOrHr = userRole === 'ADMIN' || userRole === 'HR';
  const canSignNow = useMemo(() => {
    if (!currentUserId) return userCanSign;
    const match = data.adminSigners.find((u) => u.id === currentUserId);
    return match ? Boolean(match.can_sign_disciplinary_letters) : userCanSign;
  }, [currentUserId, data.adminSigners, userCanSign]);

  const reloadDashboard = (targetPeriod = period) => {
    startTransition(async () => {
      const res = await getDisciplinaryModuleDashboardAction(targetPeriod);
      if (res.success && res.data) {
        setData(res.data as DashboardPayload);
      } else {
        toast.error(res.error || 'Error actualizando Gestión Disciplinaria');
      }
    });
  };

  const handleSyncEvaluations = () => {
    startTransition(async () => {
      const res = await syncDisciplinaryEvaluationsAction(period);
      if (res.success && 'omissionsConfirmed' in res) {
        toast.success(`Evaluación completada: ${res.omissionsConfirmed} omisiones, ${res.lettersCreated} propuestas`);
        reloadDashboard(period);
      } else {
        toast.error(res.error || 'Error evaluando período');
      }
    });
  };

  const filteredWorkflowRecords = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.records.filter((r) => {
      if (r.sourceSystem !== 'workflow') return false;
      // Bandeja de Gestión muestra exclusivamente registros que requieren acción (archivadas -> Historial, anuladas -> Auditoría)
      if (
        cardFilter === 'ALL' &&
        statusFilter === 'ALL' &&
        ['signed_uploaded', 'dt_submitted', 'annulled', 'historical_recorded'].includes(r.status)
      ) {
        return false;
      }
      if (!matchesDisciplinaryCardFilter(r.status, cardFilter)) return false;
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      const fullName = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.rut || ''}`.toLowerCase();
      return fullName.includes(q) || r.summaryReason.toLowerCase().includes(q);
    });
  }, [data.records, search, statusFilter, cardFilter]);

  const unifiedWarnings = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.records.filter((r) => {
      if (r.letterKind !== 'AMONESTACION') return false;
      const isEffectiveHistory = ['delivered', 'signed_uploaded', 'worker_refused_signature', 'dt_submitted', 'historical_recorded'].includes(r.status);
      if (unifiedView === 'history' && !isEffectiveHistory) return false;
      if (unifiedView === 'audit' && isEffectiveHistory) return false;
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      const fullName = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.rut || ''}`.toLowerCase();
      return fullName.includes(q) || r.summaryReason.toLowerCase().includes(q);
    });
  }, [data.records, search, statusFilter, unifiedView]);

  const omissionsSummaryByWorker = useMemo(() => {
    const todayIso = new Date().toISOString().slice(0, 10);
    const windowStartIso = addDaysIso(todayIso, -30);
    const map = new Map<
      string,
      {
        personnelId: string;
        workerName: string;
        rut: string;
        activeCount: number;
        firstActiveDate: string | null;
        nextExpiryDate: string | null;
        items: Array<OmissionLedgerRow & { expiryDate: string; displayStatus: string }>;
      }
    >();

    for (const o of data.omissions || []) {
      const pid = o.personnel?.id || o.personnel_id || o.id;
      if (!map.has(pid)) {
        map.set(pid, {
          personnelId: pid,
          workerName: o.personnel ? `${o.personnel.first_name} ${o.personnel.last_name_father}` : 'Colaborador',
          rut: o.personnel?.rut || '',
          activeCount: 0,
          firstActiveDate: null,
          nextExpiryDate: null,
          items: [],
        });
      }
      const g = map.get(pid)!;
      const expiryDate = addDaysIso(o.operational_date, 30);
      const isExpired = expiryDate < todayIso || o.operational_date < windowStartIso;
      const isActive = o.status === 'active' || (o.status === 'confirmed' && !isExpired);
      const displayStatus =
        o.status === 'used_in_letter'
          ? 'Utilizada en carta'
          : o.status === 'justified' || o.status === 'annulled_exempt' || o.status === 'system_failure_exempt'
          ? 'Justificada / Sin efecto'
          : isExpired
          ? 'Vencida'
          : 'Vigente';

      if (isActive) {
        g.activeCount += 1;
        if (!g.firstActiveDate || o.operational_date < g.firstActiveDate) g.firstActiveDate = o.operational_date;
        if (!g.nextExpiryDate || expiryDate < g.nextExpiryDate) g.nextExpiryDate = expiryDate;
      }
      g.items.push({ ...o, expiryDate, displayStatus });
    }
    return Array.from(map.values()).sort((a, b) => b.activeCount - a.activeCount);
  }, [data.omissions]);

  const criticalOpenAlerts = useMemo(
    () =>
      (data.laborAlerts || []).filter(
        (a) => a.status === 'open' && (a.severity === 'critical' || /160|consec|causa/i.test(a.alert_category))
      ),
    [data.laborAlerts]
  );

  const felicitaciones = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.records.filter((r) => {
      if (r.letterKind !== 'FELICITACION') return false;
      if (!q) return true;
      const fullName = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.rut || ''}`.toLowerCase();
      return fullName.includes(q) || r.summaryReason.toLowerCase().includes(q);
    });
  }, [data.records, search]);

  const handleConfirmManagementSign = () => {
    if (!signModalRecord) return;
    const fd = new FormData();
    fd.append('letter_id', signModalRecord.id);
    fd.append('signature_mode', signMode);
    if (electronicRef.trim()) fd.append('electronic_signature_ref', electronicRef.trim());
    if (signFile) fd.append('file', signFile);

    startTransition(async () => {
      const res = await signDisciplinaryLetterByManagementAction(fd);
      if (res.success) {
        toast.success('Firma de Gerencia registrada. Carta lista para entrega.');
        setSignModalRecord(null);
        setSignFile(null);
        setElectronicRef('');
        reloadDashboard(period);
      } else {
        toast.error(res.error || 'No se pudo registrar la firma de Gerencia');
      }
    });
  };

  const handleUploadWorkerSigned = (letterId: string, file: File | null) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('letter_id', letterId);
    fd.append('file', file);
    startTransition(async () => {
      const res = await uploadWorkerSignedLetterAction(fd);
      if (res.success) {
        toast.success('Carta firmada por trabajador archivada y notificada a RRHH.');
        reloadDashboard(period);
      } else {
        toast.error(res.error || 'Error subiendo carta firmada');
      }
    });
  };

  const handleSubmitManualRequest = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reqPersonnelId || reqReason.trim().length < 10) {
      toast.error('Seleccione un trabajador y detalle los hechos (mínimo 10 caracteres).');
      return;
    }

    const extraHeader = [
      reqTime ? `Hora: ${reqTime}` : '',
      reqLocation.trim() ? `Lugar/Cliente: ${reqLocation.trim()}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const finalSummary = extraHeader ? `[${extraHeader}] ${reqReason.trim()}` : reqReason.trim();

    const fd = new FormData();
    fd.append('personnel_id', reqPersonnelId);
    fd.append('letter_kind', 'AMONESTACION');
    fd.append('trigger_type', reqTrigger);
    fd.append('event_date', reqDate);
    fd.append('summary_reason', finalSummary);
    if (reqFiles) {
      Array.from(reqFiles).forEach((f) => fd.append('attachments', f));
    }

    startTransition(async () => {
      const res = await createManualDisciplinaryRequestAction(fd);
      if (res.success) {
        toast.success('Solicitud de amonestación enviada a revisión administrativa.');
        setReqPersonnelId('');
        setReqTime('');
        setReqLocation('');
        setReqReason('');
        setReqFiles(null);
        setActiveTab('workflow');
        reloadDashboard(period);
      } else {
        toast.error(res.error || 'Error creando solicitud');
      }
    });
  };

  const handleSubmitFelicitacion = (e: React.FormEvent) => {
    e.preventDefault();
    if (!felicPersonnelId || felicDesc.trim().length < 5) {
      toast.error('Seleccione un trabajador e ingrese una descripción (mínimo 5 caracteres).');
      return;
    }
    const fd = new FormData();
    fd.append('personnel_id', felicPersonnelId);
    fd.append('letter_kind', 'FELICITACION');
    fd.append('trigger_type', 'manual_recognition');
    fd.append('event_date', felicDate);
    fd.append('summary_reason', `${felicMotivo}: ${felicDesc.trim()}`);
    if (felicFiles) {
      Array.from(felicFiles).forEach((f) => fd.append('attachments', f));
    }

    startTransition(async () => {
      const res = await createManualDisciplinaryRequestAction(fd);
      if (res.success) {
        toast.success('Reconocimiento / felicitación registrada en Hoja de Vida.');
        setFelicModalOpen(false);
        setFelicPersonnelId('');
        setFelicDesc('');
        setFelicFiles(null);
        reloadDashboard(period);
      } else {
        toast.error(res.error || 'Error registrando felicitación');
      }
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <Scale className="h-6 w-6 text-slate-800" />
            Gestión Disciplinaria y Reconocimientos
          </h1>
          <p className="text-sm text-muted-foreground">
            Módulo unificado de amonestaciones con firma física, solicitudes operacionales, entrega al trabajador y archivo histórico.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="month"
            value={period}
            onChange={(e) => {
              setPeriod(e.target.value);
              reloadDashboard(e.target.value);
            }}
            className="w-40"
          />
          <Button variant="outline" size="sm" onClick={() => reloadDashboard(period)} disabled={isPending}>
            <RefreshCw className="h-4 w-4 mr-1" /> Actualizar
          </Button>
          <Link href="/reports/warnings">
            <Button variant="ghost" size="sm">Reporte Histórico</Button>
          </Link>
        </div>
      </div>

      {/* 4 tarjetas definitivas (F.3) que actúan como filtros */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          {
            key: 'PENDING_DELIVERY' as const,
            title: 'Pendientes de entrega',
            val: data.kpis.pendingManagementReview,
            desc: 'Propuestas y cartas listas para impresión/entrega',
            color: 'text-amber-700',
          },
          {
            key: 'PENDING_RECEPTION' as const,
            title: 'Pendientes de recepción',
            val: data.kpis.pendingWorkerSignature,
            desc: 'Entrega física registrada, esperando firma',
            color: 'text-indigo-700',
          },
          {
            key: 'PENDING_DT' as const,
            title: 'Trámite DT pendiente',
            val: data.kpis.refusedOrDt,
            desc: 'Negativa de firma pendiente de ingreso DT',
            color: 'text-purple-700',
          },
          {
            key: 'ARCHIVED' as const,
            title: 'Archivadas',
            val: data.kpis.workerSigned,
            desc: 'Firmadas, ingresadas DT o históricas',
            color: 'text-emerald-700',
          },
        ].map((card) => {
          const active = cardFilter === card.key;
          return (
            <Card
              key={card.key}
              className={`cursor-pointer transition-all hover:border-slate-400 ${active ? 'ring-2 ring-orange-500 border-orange-500' : ''}`}
              onClick={() => {
                setCardFilter((prev) => (prev === card.key ? 'ALL' : card.key));
                setActiveTab('workflow');
              }}
            >
              <CardHeader className="pb-1 pt-3 px-4">
                <CardDescription className="text-xs">{card.title}</CardDescription>
                <CardTitle className={`text-2xl ${card.color}`}>{card.val}</CardTitle>
              </CardHeader>
              <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">{card.desc}</CardContent>
            </Card>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[240px] max-w-sm">
          <Search className="h-4 w-4 absolute left-3 top-2.5 text-muted-foreground" />
          <Input
            placeholder="Buscar por nombre, RUT o motivo..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        <select
          className="border rounded-md px-3 py-2 text-sm bg-white"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="ALL">Todos los estados</option>
          {Object.entries(DISCIPLINARY_STATUS_LABELS).map(([k, label]) => (
            <option key={k} value={k}>{label}</option>
          ))}
        </select>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <TabsList className="flex-wrap !h-auto gap-1 w-full justify-start">
          <TabsTrigger value="workflow">
            <FileSignature className="h-4 w-4 mr-1.5" />
            Bandeja de Gestión ({filteredWorkflowRecords.length})
          </TabsTrigger>
          <TabsTrigger value="omissions">
            <ClipboardList className="h-4 w-4 mr-1.5" />
            Omisiones Acumuladas ({omissionsSummaryByWorker.filter((w) => w.activeCount > 0).length})
          </TabsTrigger>
          <TabsTrigger value="unified">
            <History className="h-4 w-4 mr-1.5" />
            Historial Disciplinario ({unifiedWarnings.length})
          </TabsTrigger>
          <TabsTrigger value="felicitaciones">
            <Award className="h-4 w-4 mr-1.5" />
            Felicitaciones ({felicitaciones.length})
          </TabsTrigger>
          <TabsTrigger value="request">
            <PlusCircle className="h-4 w-4 mr-1.5" />
            Solicitar Amonestación
          </TabsTrigger>
          <TabsTrigger value="labor-alerts">
            <AlertTriangle className={`h-4 w-4 mr-1.5 ${criticalOpenAlerts.length > 0 ? 'text-rose-600' : 'text-amber-600'}`} />
            Alertas Laborales Críticas ({criticalOpenAlerts.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="workflow" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Flujo Operativo de Amonestaciones (Firma Física)</CardTitle>
              <CardDescription>
                Propuesta e impresión corporativa → Revisión de procedencia y entrega física → Recepción/carga de carta firmada (o negativa/DT) → Archivo.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Origen / Causal</TableHead>
                    <TableHead>Estado</TableHead>
                    <TableHead>Hechos y Trazabilidad</TableHead>
                    <TableHead>Acciones</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredWorkflowRecords.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                        Sin cartas en flujo para los filtros seleccionados.
                      </TableCell>
                    </TableRow>
                  ) : (
                    filteredWorkflowRecords.map((r) => {
                      const canDeliver = ['requested', 'pending_management_review', 'draft_pdf', 'management_signed', 'printed_pending_signature'].includes(r.status);
                      const canWorkerAct = canDeliver || r.status === 'delivered';
                      const canDtAct = canWorkerAct || r.status === 'signed_uploaded' || r.status === 'worker_refused_signature';
                      const canMgmtReview = isAdmin && (r.status === 'requested' || r.status === 'pending_management_review');

                      return (
                        <TableRow key={r.id}>
                          <TableCell className="text-xs">
                            <div className="font-semibold">
                              {r.personnel?.first_name} {r.personnel?.last_name_father}
                            </div>
                            <div className="text-muted-foreground">{r.personnel?.rut}</div>
                            <div className="text-[11px] text-muted-foreground mt-0.5">
                              {fmtDateCl(r.createdAt)}
                            </div>
                          </TableCell>
                          <TableCell className="text-xs">
                            <Badge variant="outline" className="mb-1">
                              {r.sourceOrigin === 'manual_request' ? 'Solicitud Manual' : 'Propuesta Automática'}
                            </Badge>
                            <div className="font-medium">
                              {DISCIPLINARY_TRIGGER_LABELS[r.triggerType] || r.triggerType}
                            </div>
                            {r.signatureMode !== 'physical' && (
                              <div className="text-[11px] text-blue-700 mt-0.5">
                                Firma: {r.signatureMode}
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            <Badge variant={r.status === 'annulled' ? 'destructive' : 'secondary'}>
                              {DISCIPLINARY_STATUS_LABELS[r.status] || r.status}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs max-w-[300px] space-y-1">
                            <div>{r.summaryReason}</div>
                            <div className="text-[10px] text-slate-600 bg-slate-50 p-1.5 rounded space-y-0.5">
                              {r.requestedAt && <div>Solicitada: {r.requestedAt.slice(0, 10)}</div>}
                              {r.authorizedAt && <div>Autorizada: {r.authorizedAt.slice(0, 10)}</div>}
                              {r.managementSignedAt && <div>Firmada Gerencia: {r.managementSignedAt.slice(0, 10)}</div>}
                              {r.issuedAt && <div>Emitida: {r.issuedAt.slice(0, 10)}</div>}
                              {r.deliveredAt && <div>Entregada: {r.deliveredAt.slice(0, 10)}</div>}
                            </div>
                            {r.regularizationReason && (
                              <div className="text-amber-800 bg-amber-50 p-1.5 rounded">
                                Regularización: {r.regularizationReason}
                              </div>
                            )}
                            {r.annulledReason && (
                              <div className="text-rose-700 bg-rose-50 p-1.5 rounded">
                                Anulada: {r.annulledReason}
                              </div>
                            )}
                            {r.workerRefusalNotes && (
                              <div className="text-purple-700 bg-purple-50 p-1.5 rounded">
                                Negativa firma: {r.workerRefusalNotes}
                              </div>
                            )}
                            {r.dtReceiptNumber && (
                              <div className="text-slate-700">Comprobante DT: {r.dtReceiptNumber}</div>
                            )}
                            {r.attachmentUrls.length > 0 && (
                              <div className="flex flex-wrap gap-1 pt-1">
                                {r.attachmentUrls.map((url, idx) => (
                                  <a
                                    key={url}
                                    href={url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-blue-600 underline text-[11px]"
                                  >
                                    Adjunto #{idx + 1}
                                  </a>
                                ))}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="flex flex-wrap gap-1.5 items-center">
                              <a href={`/api/attendance/warning-letters/${r.id}/pdf?inline=1`} target="_blank" rel="noreferrer">
                                <Button size="sm" variant="outline">
                                  <FileDown className="h-3.5 w-3.5 mr-1" /> Ver / Imprimir PDF
                                </Button>
                              </a>
                              <a href={`/api/attendance/warning-letters/${r.id}/pdf`} target="_blank" rel="noreferrer">
                                <Button size="sm" variant="ghost">Descargar</Button>
                              </a>

                              {r.fileUrl && r.personnelLetterId && (
                                <a href={privateFileHref('personnel_letter', r.personnelLetterId)} target="_blank" rel="noreferrer">
                                  <Button size="sm" variant="outline">Ver Firmada</Button>
                                </a>
                              )}

                              {canMgmtReview && (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={isPending}
                                  onClick={() =>
                                    startTransition(async () => {
                                      const res = await reviewDisciplinaryProposalAction({
                                        letterId: r.id,
                                        decision: 'approve_for_signature',
                                      });
                                      if (res.success) {
                                        toast.success('Solicitud aprobada y lista para impresión/entrega física.');
                                        reloadDashboard(period);
                                      } else {
                                        toast.error(res.error);
                                      }
                                    })
                                  }
                                >
                                  <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Aprobar Procedencia
                                </Button>
                              )}

                              {(canDeliver || canWorkerAct) && (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={isPending}
                                  onClick={() => {
                                    setDeliveryTarget(r);
                                    setDeliveryOutcome('delivered_signed');
                                    setDeliveryDateTime(new Date().toISOString().slice(0, 16));
                                    setDeliveryObs('');
                                    setDeliveryFile(null);
                                  }}
                                >
                                  <Send className="h-3.5 w-3.5 mr-1" /> Registrar entrega de amonestación
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setTraceTarget(r)}
                              >
                                <History className="h-3.5 w-3.5 mr-1" /> Ver trazabilidad
                              </Button>

                              {isAdminOrHr && canDtAct && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() =>
                                    startTransition(async () => {
                                      const receipt = window.prompt('N° comprobante Inspección del Trabajo (DT):') || '';
                                      const res = await recordWorkerRefusalOrDtAction({
                                        letterId: r.id,
                                        action: 'dt_submit',
                                        dtReceiptNumber: receipt,
                                      });
                                      if (res.success) {
                                        toast.success('Trámite DT registrado.');
                                        reloadDashboard(period);
                                      } else {
                                        toast.error(res.error);
                                      }
                                    })
                                  }
                                >
                                  Trámite DT
                                </Button>
                              )}

                              {isAdmin && r.status !== 'annulled' && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="text-red-600"
                                  onClick={() =>
                                    startTransition(async () => {
                                      const reason = window.prompt('Motivo obligatorio para dejar la carta sin efecto:');
                                      if (!reason) return;
                                      const res = await annulDisciplinaryLetterAction({ letterId: r.id, reason });
                                      if (res.success) {
                                        toast.success('Carta dejada sin efecto.');
                                        reloadDashboard(period);
                                      } else {
                                        toast.error(res.error);
                                      }
                                    })
                                  }
                                >
                                  <Ban className="h-3.5 w-3.5 mr-1" /> Dejar sin efecto
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="omissions">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Registro de Omisiones de Marcación (Ventana Móvil 30 Días)</CardTitle>
              <CardDescription>
                Ventana móvil de 30 días corridos independiente del mes calendario (umbral: 3 omisiones injustificadas). Nunca se reutilizan omisiones consumidas en cartas anuladas.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Contador Vigente</TableHead>
                    <TableHead>Primera Omisión Activa</TableHead>
                    <TableHead>Próximo Vencimiento</TableHead>
                    <TableHead>Detalle</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {omissionsSummaryByWorker.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                        Sin omisiones registradas en la ventana móvil vigente.
                      </TableCell>
                    </TableRow>
                  ) : (
                    omissionsSummaryByWorker.map((w) => (
                      <TableRow key={w.personnelId}>
                        <TableCell className="text-xs">
                          <div className="font-medium">{w.workerName}</div>
                          <div className="text-muted-foreground">{w.rut}</div>
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={w.activeCount >= 3 ? 'destructive' : w.activeCount > 0 ? 'secondary' : 'outline'}>
                            {w.activeCount} / 3
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs font-mono">{fmtDateCl(w.firstActiveDate)}</TableCell>
                        <TableCell className="text-xs font-mono">{fmtDateCl(w.nextExpiryDate)}</TableCell>
                        <TableCell className="text-xs">
                          <Button size="sm" variant="outline" onClick={() => setOmissionDetailPersonnelId(w.personnelId)}>
                            Ver Detalle ({w.items.length})
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="unified">
          <Card>
            <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <CardTitle className="text-base">
                  {unifiedView === 'history' ? 'Historial Disciplinario (Sanciones Entregadas / Archivadas)' : 'Auditoría y Cartas Dejadas sin Efecto'}
                </CardTitle>
                <CardDescription>
                  {unifiedView === 'history'
                    ? 'Incluye exclusivamente amonestaciones entregadas y archivadas en Hoja de Vida (excluye propuestas pendientes y cartas anuladas).'
                    : 'Trazabilidad histórica de propuestas anteriores, solicitudes pendientes y cartas dejadas sin efecto.'}
                </CardDescription>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant={unifiedView === 'history' ? 'default' : 'outline'} onClick={() => setUnifiedView('history')}>
                  Historial Disciplinario
                </Button>
                <Button size="sm" variant={unifiedView === 'audit' ? 'default' : 'outline'} onClick={() => setUnifiedView('audit')}>
                  Auditoría / Anuladas
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Fecha Hecho</TableHead>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Origen</TableHead>
                    <TableHead>Causal / Detalle</TableHead>
                    <TableHead>Estado</TableHead>
                    <TableHead>Documento</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {unifiedWarnings.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center py-8 text-muted-foreground">
                        No hay registros que coincidan con el filtro.
                      </TableCell>
                    </TableRow>
                  ) : (
                    unifiedWarnings.map((r) => (
                      <TableRow key={`${r.sourceSystem}-${r.id}`}>
                        <TableCell className="text-xs font-mono">{fmtDateCl(r.eventDates[0] || r.createdAt)}</TableCell>
                        <TableCell className="text-xs">
                          <div className="font-medium">
                            {r.personnel?.first_name} {r.personnel?.last_name_father}
                          </div>
                          <div className="text-muted-foreground">{r.personnel?.rut}</div>
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={r.isHistorical ? 'outline' : 'secondary'}>
                            {r.isHistorical ? 'Histórico (Hoja de Vida)' : 'Flujo Nuevo'}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs max-w-[320px]">
                          <div className="font-medium">
                            {DISCIPLINARY_TRIGGER_LABELS[r.triggerType] || r.triggerType}
                          </div>
                          <div className="text-muted-foreground">{r.summaryReason}</div>
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={r.status === 'annulled' ? 'destructive' : 'secondary'}>
                            {DISCIPLINARY_STATUS_LABELS[r.status] || r.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs">
                          {r.fileUrl && r.personnelLetterId ? (
                            <a
                              href={privateFileHref('personnel_letter', r.personnelLetterId)}
                              target="_blank"
                              rel="noreferrer"
                              className="text-blue-600 underline"
                            >
                              Ver Documento
                            </a>
                          ) : (
                            <a
                              href={`/api/attendance/warning-letters/${r.id}/pdf?inline=1`}
                              target="_blank"
                              rel="noreferrer"
                              className="text-blue-600 underline"
                            >
                              Ver PDF
                            </a>
                          )}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="felicitaciones">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">Cartas de Felicitación y Reconocimiento</CardTitle>
                <CardDescription>
                  Reconocimientos positivos registrados en la Hoja de Vida del trabajador.
                </CardDescription>
              </div>
              <Button size="sm" onClick={() => setFelicModalOpen(true)}>
                <PlusCircle className="h-4 w-4 mr-1.5" /> Nueva Felicitación
              </Button>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Fecha</TableHead>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Motivo y Descripción</TableHead>
                    <TableHead>Documento</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {felicitaciones.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-center py-8 text-muted-foreground">
                        Sin felicitaciones registradas.
                      </TableCell>
                    </TableRow>
                  ) : (
                    felicitaciones.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell className="text-xs font-mono">{fmtDateCl(r.eventDates[0] || r.createdAt)}</TableCell>
                        <TableCell className="text-xs font-medium">
                          {r.personnel?.first_name} {r.personnel?.last_name_father}
                        </TableCell>
                        <TableCell className="text-xs">{r.summaryReason}</TableCell>
                        <TableCell className="text-xs">
                          {r.fileUrl && r.personnelLetterId ? (
                            <a href={privateFileHref('personnel_letter', r.personnelLetterId)} target="_blank" rel="noreferrer" className="text-blue-600 underline">
                              Ver Documento
                            </a>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="request">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Solicitar Carta de Amonestación</CardTitle>
              <CardDescription>
                Una solicitud no constituye una sanción efectiva; ingresa a revisión de procedencia por ADMIN antes de su entrega física.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmitManualRequest} className="space-y-4 max-w-2xl">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-1.5 md:col-span-2">
                    <Label>Buscar Trabajador (Nombre o RUT)</Label>
                    <Input
                      placeholder="Buscar por nombre, apellido o RUT..."
                      value={reqWorkerSearch}
                      onChange={(e) => setReqWorkerSearch(e.target.value)}
                      className="mb-1"
                    />
                    <select
                      className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                      value={reqPersonnelId}
                      onChange={(e) => setReqPersonnelId(e.target.value)}
                      required
                    >
                      <option value="">Seleccione un trabajador...</option>
                      {data.personnelList
                        .filter((p) => {
                          const q = reqWorkerSearch.trim().toLowerCase();
                          if (!q) return true;
                          return `${p.first_name} ${p.last_name_father} ${p.last_name_mother || ''} ${p.rut}`.toLowerCase().includes(q);
                        })
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.first_name} {p.last_name_father} ({p.rut})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>Causal Disciplinaria</Label>
                    <select
                      className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                      value={reqTrigger}
                      onChange={(e) => setReqTrigger(e.target.value)}
                    >
                      <option value="manual_operational">Incumplimiento operacional / procedimiento</option>
                      <option value="manual_safety">Incumplimiento de seguridad / HSEC</option>
                      <option value="manual_conduct">Conducta laboral / trato inapropiado</option>
                      <option value="manual_documentation">Documentación obligatoria / atraso entrega</option>
                      <option value="manual_other">Otra causal disciplinaria</option>
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1.5">
                      <Label>Fecha del Hecho</Label>
                      <Input type="date" value={reqDate} onChange={(e) => setReqDate(e.target.value)} required />
                    </div>
                    <div className="space-y-1.5">
                      <Label>Hora (opcional)</Label>
                      <Input type="time" value={reqTime} onChange={(e) => setReqTime(e.target.value)} />
                    </div>
                  </div>
                  <div className="space-y-1.5 md:col-span-2">
                    <Label>Cliente / Área / Lugar (opcional)</Label>
                    <Input
                      placeholder="Ej: Blue Express / Bodega Central..."
                      value={reqLocation}
                      onChange={(e) => setReqLocation(e.target.value)}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label>Descripción objetiva de los hechos *</Label>
                  <Textarea
                    rows={4}
                    placeholder="Detalle hechos objetivos, conducta observada o incumplimiento..."
                    value={reqReason}
                    onChange={(e) => setReqReason(e.target.value)}
                    required
                  />
                </div>

                <div className="space-y-1.5">
                  <Label>Adjuntar evidencias o respaldos (opcional, PDF o imagen)</Label>
                  <Input
                    type="file"
                    multiple
                    accept=".pdf,image/*"
                    onChange={(e) => setReqFiles(e.target.files)}
                  />
                </div>

                <Button type="submit" disabled={isPending}>
                  Enviar Solicitud a Revisión
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="labor-alerts" className="space-y-4">
          <Card className={criticalOpenAlerts.length > 0 ? 'border-rose-400 bg-rose-50/40' : ''}>
            <CardHeader className="py-4">
              <CardDescription className="text-xs font-medium">
                Casos críticos pendientes de evaluación (Art. 160 N.º 3 CT)
              </CardDescription>
              <CardTitle className={`text-3xl ${criticalOpenAlerts.length > 0 ? 'text-rose-700' : 'text-slate-700'}`}>
                {criticalOpenAlerts.length}
              </CardTitle>
            </CardHeader>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">Detalle de Casos Críticos (Art. 160 N.º 3 CT)</CardTitle>
                <CardDescription>
                  Requiere evaluación humana por ADMIN / RRHH. Cerrar un aviso no resuelve el caso; nunca ejecuta despidos automáticos ni bloquea marcaciones.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Trabajador / Área</TableHead>
                    <TableHead>Categoría / Fechas</TableHead>
                    <TableHead>Detalle y Advertencia Legal</TableHead>
                    <TableHead>Responsable / Estado</TableHead>
                    <TableHead>Acción</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {criticalOpenAlerts.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                        Sin casos críticos pendientes de evaluación.
                      </TableCell>
                    </TableRow>
                  ) : (
                    criticalOpenAlerts.map((a) => (
                      <TableRow key={a.id}>
                        <TableCell className="text-xs">
                          <div className="font-medium">
                            {a.personnel?.first_name} {a.personnel?.last_name_father}
                          </div>
                          <div className="text-muted-foreground">{a.personnel?.rut}</div>
                          {a.area?.name && <div className="text-[11px] text-slate-600">{a.area.name}</div>}
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={a.severity === 'critical' ? 'destructive' : 'secondary'}>
                            {a.alert_category}
                          </Badge>
                          <div className="text-[11px] text-muted-foreground mt-1">
                            {(a.event_dates || []).join(', ') || '—'}
                          </div>
                          {a.reincorporation_at && (
                            <div className="text-[11px] text-purple-700">
                              Reincorp.: {new Date(a.reincorporation_at).toLocaleString('es-CL')}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs max-w-[320px] space-y-1">
                          <div>{a.summary}</div>
                          {a.legal_warning && (
                            <div className="text-rose-700 bg-rose-50 p-1.5 rounded text-[11px]">
                              {a.legal_warning}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">
                          <div className="font-medium">{a.assigned_role}</div>
                          <Badge variant="outline" className="mt-1">{a.status}</Badge>
                        </TableCell>
                        <TableCell className="text-xs">
                          {a.status === 'open' && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={isPending}
                              onClick={() =>
                                startTransition(async () => {
                                  const notes = window.prompt('Registre decisión humana / resolución de la alerta:');
                                  if (!notes) return;
                                  const res = await resolveLaborAlertAction({ alertId: a.id, resolutionNotes: notes });
                                  if (res.success) {
                                    toast.success('Alerta laboral resuelta con trazabilidad.');
                                    reloadDashboard(period);
                                  } else {
                                    toast.error(res.error);
                                  }
                                })
                              }
                            >
                              Resolver
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Modal Firma Gerencia */}
      <Dialog open={Boolean(signModalRecord)} onOpenChange={(open) => !open && setSignModalRecord(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Firma de Gerencia — Emisión Formal</DialogTitle>
            <DialogDescription>
              Al firmar como representante autorizado de la empresa, la carta queda habilitada para entrega al trabajador y vinculada a su Hoja de Vida.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1">
              <Label>Modalidad de Firma</Label>
              <select
                className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                value={signMode}
                onChange={(e) => setSignMode(e.target.value as DisciplinarySignatureMode)}
              >
                <option value="physical">Firma física / manuscrita</option>
                <option value="electronic_pending">Firma electrónica pendiente (Proyecto 3)</option>
                <option value="electronic_signed">Firma electrónica emitida (Proyecto 3)</option>
              </select>
            </div>
            {signMode !== 'physical' && (
              <div className="space-y-1">
                <Label>Referencia de firma electrónica (opcional)</Label>
                <Input
                  placeholder="ID o folio del proveedor de firma..."
                  value={electronicRef}
                  onChange={(e) => setElectronicRef(e.target.value)}
                />
              </div>
            )}
            <div className="space-y-1">
              <Label>PDF/Imagen firmado por Gerencia (opcional)</Label>
              <Input
                type="file"
                accept=".pdf,image/*"
                onChange={(e) => setSignFile(e.target.files?.[0] || null)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSignModalRecord(null)}>Cancelar</Button>
            <Button onClick={handleConfirmManagementSign} disabled={isPending}>Confirmar Firma Gerencia</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal Facultad de Firma (ADMIN) */}
      <Dialog open={signersModalOpen} onOpenChange={setSignersModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Facultad Explícita de Firma Empresarial</DialogTitle>
            <DialogDescription>
              No todo usuario ADMIN tiene representación legal. Habilite explícitamente quién puede aprobar, firmar o anular cartas disciplinarias.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            {data.adminSigners.map((u) => (
              <div key={u.id} className="flex items-center justify-between border rounded-md p-2.5 text-xs">
                <div>
                  <div className="font-medium">{u.full_name || u.email}</div>
                  <div className="text-muted-foreground">{u.email}</div>
                </div>
                <Button
                  size="sm"
                  variant={u.can_sign_disciplinary_letters ? 'default' : 'outline'}
                  disabled={isPending}
                  onClick={() =>
                    startTransition(async () => {
                      const res = await toggleDisciplinarySignerPermissionAction({
                        targetUserId: u.id,
                        canSign: !u.can_sign_disciplinary_letters,
                      });
                      if (res.success) {
                        toast.success('Permiso de firma actualizado.');
                        reloadDashboard(period);
                      } else {
                        toast.error(res.error);
                      }
                    })
                  }
                >
                  {u.can_sign_disciplinary_letters ? 'Autorizado' : 'Sin facultad'}
                </Button>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Modal Detalle de Omisiones (ventana móvil 30 días) */}
      <Dialog open={Boolean(omissionDetailPersonnelId)} onOpenChange={(o) => !o && setOmissionDetailPersonnelId(null)}>
        <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
          {(() => {
            const group = omissionsSummaryByWorker.find((g) => g.personnelId === omissionDetailPersonnelId);
            if (!group) return null;
            return (
              <>
                <DialogHeader>
                  <DialogTitle>Detalle de Omisiones — {group.workerName} ({group.rut})</DialogTitle>
                  <DialogDescription className="flex items-center gap-2">
                    <span>Ventana móvil de 30 días corridos:</span>
                    <Badge className={group.activeCount >= 2 ? 'bg-amber-500 text-white' : 'bg-slate-600 text-white'}>
                      {group.activeCount} / 3
                    </Badge>
                  </DialogDescription>
                </DialogHeader>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Fecha Op.</TableHead>
                      <TableHead>Omisión</TableHead>
                      <TableHead>Motivo</TableHead>
                      <TableHead>Estado</TableHead>
                      <TableHead>Vencimiento</TableHead>
                      <TableHead>Carta</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {group.items.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell className="text-xs font-mono">{fmtDateCl(item.operational_date)}</TableCell>
                        <TableCell className="text-xs">{item.omission_slot === 'entry' ? 'Entrada' : item.omission_slot === 'exit' ? 'Salida' : item.omission_slot}</TableCell>
                        <TableCell className="text-xs">Omisión confirmada sin justificación</TableCell>
                        <TableCell className="text-xs">
                          <Badge variant={item.displayStatus === 'Vigente' ? 'secondary' : 'outline'}>
                            {item.displayStatus}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs font-mono">{fmtDateCl(item.expiryDate)}</TableCell>
                        <TableCell className="text-xs font-mono">{item.warning_letter_id ? item.warning_letter_id.slice(0, 8) : '—'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setOmissionDetailPersonnelId(null)}>Cerrar</Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Modal Nueva Felicitación */}
      <Dialog open={felicModalOpen} onOpenChange={setFelicModalOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Nueva Carta de Felicitación</DialogTitle>
            <DialogDescription>
              Reconocimiento positivo asociado a la Hoja de Vida del trabajador.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmitFelicitacion} className="space-y-3">
            <div className="space-y-1">
              <Label>Buscar Trabajador (Nombre o RUT)</Label>
              <Input
                placeholder="Buscar por nombre, apellido o RUT..."
                value={felicWorkerSearch}
                onChange={(e) => setFelicWorkerSearch(e.target.value)}
                className="mb-1"
              />
              <select
                className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                value={felicPersonnelId}
                onChange={(e) => setFelicPersonnelId(e.target.value)}
                required
              >
                <option value="">Seleccione un trabajador...</option>
                {data.personnelList
                  .filter((p) => {
                    const q = felicWorkerSearch.trim().toLowerCase();
                    if (!q) return true;
                    return `${p.first_name} ${p.last_name_father} ${p.last_name_mother || ''} ${p.rut}`.toLowerCase().includes(q);
                  })
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.first_name} {p.last_name_father} ({p.rut})
                    </option>
                  ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Fecha</Label>
                <Input type="date" value={felicDate} onChange={(e) => setFelicDate(e.target.value)} required />
              </div>
              <div className="space-y-1">
                <Label>Motivo</Label>
                <select
                  className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                  value={felicMotivo}
                  onChange={(e) => setFelicMotivo(e.target.value)}
                >
                  {FELICITACION_MOTIVOS.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="space-y-1">
              <Label>Descripción del reconocimiento *</Label>
              <Textarea
                rows={3}
                placeholder="Detalle los méritos o hechos destacados..."
                value={felicDesc}
                onChange={(e) => setFelicDesc(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <Label>Evidencia opcional (PDF o imagen)</Label>
              <Input type="file" accept=".pdf,image/*" onChange={(e) => setFelicFiles(e.target.files)} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setFelicModalOpen(false)}>Cancelar</Button>
              <Button type="submit" disabled={isPending}>Registrar Felicitación</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Modal Unificado Registrar Entrega de Amonestación */}
      <Dialog open={Boolean(deliveryTarget)} onOpenChange={(o) => !o && setDeliveryTarget(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Registrar entrega de amonestación</DialogTitle>
            <DialogDescription>
              {deliveryTarget?.personnel
                ? `${deliveryTarget.personnel.first_name} ${deliveryTarget.personnel.last_name_father} (${deliveryTarget.personnel.rut})`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!deliveryTarget) return;
              startTransition(async () => {
                const fd = new FormData();
                fd.set('letter_id', deliveryTarget.id);
                fd.set('outcome', deliveryOutcome);
                fd.set('delivered_at', deliveryDateTime);
                fd.set('observations', deliveryObs);
                if (deliveryFile) fd.set('file', deliveryFile);
                const res = await registerWarningLetterDeliveryAction(fd);
                if (res.success) {
                  toast.success('Entrega de amonestación registrada.');
                  setDeliveryTarget(null);
                  reloadDashboard(period);
                } else {
                  toast.error(res.error || 'No se pudo registrar la entrega.');
                }
              });
            }}
            className="space-y-3"
          >
            <div className="space-y-1">
              <Label>Fecha y hora de entrega</Label>
              <Input
                type="datetime-local"
                value={deliveryDateTime}
                onChange={(e) => setDeliveryDateTime(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <Label>Resultado de entrega</Label>
              <select
                className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                value={deliveryOutcome}
                onChange={(e) =>
                  setDeliveryOutcome(
                    e.target.value as 'delivered_signed' | 'worker_refused' | 'delivered_physical'
                  )
                }
              >
                <option value="delivered_signed">A. Entregada y firmada (adjuntar documento digitalizado)</option>
                <option value="worker_refused">B. Entregada, trabajador se niega a firmar (trámite DT)</option>
                <option value="delivered_physical">C. Entregada y firmada, pendiente de carga documental</option>
              </select>
            </div>
            {deliveryOutcome === 'delivered_signed' && (
              <div className="space-y-1">
                <Label>Documento firmado (PDF o imagen con firmas físicas) *</Label>
                <Input
                  type="file"
                  accept=".pdf,image/*"
                  onChange={(e) => setDeliveryFile(e.target.files?.[0] || null)}
                  required
                />
              </div>
            )}
            <div className="space-y-1">
              <Label>Observaciones</Label>
              <Textarea
                rows={2}
                value={deliveryObs}
                onChange={(e) => setDeliveryObs(e.target.value)}
                placeholder="Testigos, lugar de entrega o antecedentes..."
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDeliveryTarget(null)}>
                Cancelar
              </Button>
              <Button type="submit" disabled={isPending}>
                Guardar Entrega
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Modal Ver Trazabilidad */}
      <Dialog open={Boolean(traceTarget)} onOpenChange={(o) => !o && setTraceTarget(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Trazabilidad del Documento</DialogTitle>
            <DialogDescription>
              {traceTarget?.personnel
                ? `${traceTarget.personnel.first_name} ${traceTarget.personnel.last_name_father} (${traceTarget.personnel.rut})`
                : ''}
            </DialogDescription>
          </DialogHeader>
          {traceTarget && (
            <div className="space-y-2 text-xs">
              <div><strong>Origen:</strong> {traceTarget.sourceOrigin || traceTarget.sourceSystem}</div>
              <div><strong>Estado vigente:</strong> {DISCIPLINARY_STATUS_LABELS[traceTarget.status] || traceTarget.status}</div>
              <div><strong>Causal / Motivo:</strong> {traceTarget.summaryReason}</div>
              {traceTarget.requestedAt && <div><strong>Solicitada:</strong> {new Date(traceTarget.requestedAt).toLocaleString('es-CL', { hour12: false })}</div>}
              {traceTarget.authorizedAt && <div><strong>Aprobada procedencia:</strong> {new Date(traceTarget.authorizedAt).toLocaleString('es-CL', { hour12: false })}</div>}
              {traceTarget.issuedAt && <div><strong>Emitida:</strong> {new Date(traceTarget.issuedAt).toLocaleString('es-CL', { hour12: false })}</div>}
              {traceTarget.deliveredAt && <div><strong>Entregada:</strong> {new Date(traceTarget.deliveredAt).toLocaleString('es-CL', { hour12: false })}</div>}
              {traceTarget.annulledReason && <div className="text-rose-700"><strong>Motivo anulación:</strong> {traceTarget.annulledReason}</div>}
              {traceTarget.workerRefusalNotes && <div className="text-purple-700"><strong>Observaciones entrega / negativa:</strong> {traceTarget.workerRefusalNotes}</div>}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setTraceTarget(null)}>
              Cerrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
