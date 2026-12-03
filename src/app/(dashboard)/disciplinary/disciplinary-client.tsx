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

interface OmissionLedgerRow {
  id: string;
  incident_date: string;
  omission_type: string;
  status: string;
  operational_period: string;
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
  const [activeTab, setActiveTab] = useState('workflow');
  const [isPending, startTransition] = useTransition();

  // Management Sign Modal State
  const [signModalRecord, setSignModalRecord] = useState<UnifiedDisciplinaryRecord | null>(null);
  const [signMode, setSignMode] = useState<DisciplinarySignatureMode>('physical');
  const [electronicRef, setElectronicRef] = useState('');
  const [signFile, setSignFile] = useState<File | null>(null);

  // Signer Permissions Modal State (ADMIN)
  const [signersModalOpen, setSignersModalOpen] = useState(false);

  // Manual Request Form State
  const [reqPersonnelId, setReqPersonnelId] = useState('');
  const [reqKind, setReqKind] = useState<'AMONESTACION' | 'FELICITACION'>('AMONESTACION');
  const [reqTrigger, setReqTrigger] = useState('manual_operational');
  const [reqDate, setReqDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [reqReason, setReqReason] = useState('');
  const [reqFiles, setReqFiles] = useState<FileList | null>(null);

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
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      const fullName = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.rut || ''}`.toLowerCase();
      return fullName.includes(q) || r.summaryReason.toLowerCase().includes(q);
    });
  }, [data.records, search, statusFilter]);

  const unifiedWarnings = useMemo(() => {
    const q = search.trim().toLowerCase();
    return data.records.filter((r) => {
      if (r.letterKind !== 'AMONESTACION') return false;
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (!q) return true;
      const fullName = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.rut || ''}`.toLowerCase();
      return fullName.includes(q) || r.summaryReason.toLowerCase().includes(q);
    });
  }, [data.records, search, statusFilter]);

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

    const fd = new FormData();
    fd.append('personnel_id', reqPersonnelId);
    fd.append('letter_kind', reqKind);
    fd.append('trigger_type', reqTrigger);
    fd.append('event_date', reqDate);
    fd.append('summary_reason', reqReason.trim());
    if (reqFiles) {
      Array.from(reqFiles).forEach((f) => fd.append('attachments', f));
    }

    startTransition(async () => {
      const res = await createManualDisciplinaryRequestAction(fd);
      if (res.success) {
        toast.success(
          res.kind === 'FELICITACION'
            ? 'Felicitación registrada en Hoja de Vida.'
            : 'Solicitud enviada a revisión de Gerencia.'
        );
        setReqPersonnelId('');
        setReqReason('');
        setReqFiles(null);
        setActiveTab(res.kind === 'FELICITACION' ? 'felicitaciones' : 'workflow');
        reloadDashboard(period);
      } else {
        toast.error(res.error || 'Error creando solicitud');
      }
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <Scale className="h-6 w-6 text-slate-800" />
            Gestión Disciplinaria
          </h1>
          <p className="text-sm text-muted-foreground">
            Módulo unificado de amonestaciones, solicitudes operacionales, firma de Gerencia, entrega al trabajador y archivo histórico.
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
          {isAdminOrHr && (
            <Button size="sm" onClick={handleSyncEvaluations} disabled={isPending}>
              Evaluar Omisiones (x3)
            </Button>
          )}
          {isAdmin && (
            <Button variant="outline" size="sm" onClick={() => setSignersModalOpen(true)}>
              <ShieldCheck className="h-4 w-4 mr-1" /> Facultad de Firma
            </Button>
          )}
          <Link href="/reports/warnings">
            <Button variant="ghost" size="sm">Reporte Histórico</Button>
          </Link>
        </div>
      </div>

      {/* 8 KPIs Ejecutivos (Etapa E.9) */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Total Amonestaciones</CardDescription>
            <CardTitle className="text-2xl">{data.kpis.total}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Históricas + flujo nuevo</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Pendientes Revisión Gerencia</CardDescription>
            <CardTitle className="text-2xl text-amber-700">{data.kpis.pendingManagementReview}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Solicitudes recibidas</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Pendientes Firma Gerencia</CardDescription>
            <CardTitle className="text-2xl text-orange-700">{data.kpis.pendingManagementSignature}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Propuestas aprobadas</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Firmadas Gerencia / Listas</CardDescription>
            <CardTitle className="text-2xl text-blue-700">{data.kpis.managementSignedReadyForDelivery}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Listas para entrega</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Pendientes Firma Trabajador</CardDescription>
            <CardTitle className="text-2xl text-indigo-700">{data.kpis.pendingWorkerSignature}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Entregadas en terreno</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Firmadas por Trabajador</CardDescription>
            <CardTitle className="text-2xl text-emerald-700">{data.kpis.workerSigned}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Archivadas en Hoja de Vida</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Negativa Firma / Trámite DT</CardDescription>
            <CardTitle className="text-2xl text-purple-700">{data.kpis.refusedOrDt}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Constancia o ingreso DT</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1 pt-3 px-4">
            <CardDescription className="text-xs">Dejadas sin Efecto (Anuladas)</CardDescription>
            <CardTitle className="text-2xl text-rose-700">{data.kpis.annulled}</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 text-[11px] text-muted-foreground">Con trazabilidad obligatoria</CardContent>
        </Card>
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
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="workflow">
            <FileSignature className="h-4 w-4 mr-1.5" />
            Bandeja de Gestión ({filteredWorkflowRecords.length})
          </TabsTrigger>
          <TabsTrigger value="omissions">
            <ClipboardList className="h-4 w-4 mr-1.5" />
            Omisiones Acumuladas ({data.omissions.length})
          </TabsTrigger>
          <TabsTrigger value="unified">
            <History className="h-4 w-4 mr-1.5" />
            Historial Unificado ({unifiedWarnings.length})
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
            <AlertTriangle className="h-4 w-4 mr-1.5 text-amber-600" />
            Alertas Laborales Críticas ({(data.laborAlerts || []).filter((a) => a.status === 'open').length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="workflow" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Flujo Formal de Amonestaciones</CardTitle>
              <CardDescription>
                Toda carta requiere revisión y firma de Gerencia antes de ser emitida o entregada al trabajador.
                {!canSignNow && isAdmin && ' (Tu usuario ADMIN no tiene facultad de firma activa; puedes habilitarla en Facultad de Firma).'}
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
                      const canDeliver = r.status === 'management_signed' || r.status === 'printed_pending_signature';
                      const canWorkerAct = canDeliver || r.status === 'delivered';
                      const canDtAct = canWorkerAct || r.status === 'signed_uploaded' || r.status === 'worker_refused_signature';
                      const canMgmtReview = r.status === 'requested' || r.status === 'pending_management_review';
                      const canMgmtSign = r.status === 'requested' || r.status === 'pending_management_review' || r.status === 'draft_pdf';

                      return (
                        <TableRow key={r.id}>
                          <TableCell className="text-xs">
                            <div className="font-semibold">
                              {r.personnel?.first_name} {r.personnel?.last_name_father}
                            </div>
                            <div className="text-muted-foreground">{r.personnel?.rut}</div>
                            <div className="text-[11px] text-muted-foreground mt-0.5">
                              {r.createdAt.slice(0, 10)}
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
                              <a href={`/api/attendance/warning-letters/${r.id}/pdf`} target="_blank" rel="noreferrer">
                                <Button size="sm" variant="outline">
                                  <FileDown className="h-3.5 w-3.5 mr-1" /> Borrador/PDF
                                </Button>
                              </a>

                              {r.fileUrl && r.personnelLetterId && (
                                <a href={privateFileHref('personnel_letter', r.personnelLetterId)} target="_blank" rel="noreferrer">
                                  <Button size="sm" variant="outline">Ver Firmada</Button>
                                </a>
                              )}

                              {canSignNow && canMgmtReview && (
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
                                        toast.success('Propuesta aprobada para firma de Gerencia.');
                                        reloadDashboard(period);
                                      } else {
                                        toast.error(res.error);
                                      }
                                    })
                                  }
                                >
                                  <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Aprobar Propuesta
                                </Button>
                              )}

                              {canSignNow && canMgmtSign && (
                                <Button
                                  size="sm"
                                  onClick={() => {
                                    setSignModalRecord(r);
                                    setSignMode('physical');
                                    setSignFile(null);
                                    setElectronicRef('');
                                  }}
                                >
                                  <FileSignature className="h-3.5 w-3.5 mr-1" /> Firmar Gerencia
                                </Button>
                              )}

                              {canDeliver && (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={isPending}
                                  onClick={() =>
                                    startTransition(async () => {
                                      const res = await deliverDisciplinaryLetterAction({ letterId: r.id });
                                      if (res.success) {
                                        toast.success('Entrega registrada.');
                                        reloadDashboard(period);
                                      } else {
                                        toast.error(res.error);
                                      }
                                    })
                                  }
                                >
                                  <Send className="h-3.5 w-3.5 mr-1" /> Entregar
                                </Button>
                              )}

                              {canWorkerAct && (
                                <>
                                  <label className="inline-flex items-center gap-1 cursor-pointer border rounded px-2 py-1 text-xs hover:bg-slate-50">
                                    <Upload className="h-3.5 w-3.5" /> Subir Firma Trabajador
                                    <input
                                      type="file"
                                      className="hidden"
                                      accept=".pdf,image/*"
                                      onChange={(e) => handleUploadWorkerSigned(r.id, e.target.files?.[0] || null)}
                                    />
                                  </label>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() =>
                                      startTransition(async () => {
                                        const notes = window.prompt('Constancia de negativa de firma (testigos y fecha):');
                                        if (notes === null) return;
                                        const res = await recordWorkerRefusalOrDtAction({
                                          letterId: r.id,
                                          action: 'refuse_signature',
                                          notes,
                                        });
                                        if (res.success) {
                                          toast.success('Negativa de firma registrada.');
                                          reloadDashboard(period);
                                        } else {
                                          toast.error(res.error);
                                        }
                                      })
                                    }
                                  >
                                    Negativa Firma
                                  </Button>
                                </>
                              )}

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

                              {canSignNow && r.status !== 'annulled' && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="text-red-600"
                                  onClick={() =>
                                    startTransition(async () => {
                                      const reason = window.prompt('Justificación obligatoria para dejar la carta sin efecto:');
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
                                  <Ban className="h-3.5 w-3.5 mr-1" /> Anular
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
              <CardTitle className="text-base">Registro de Omisiones de Marcación ({period})</CardTitle>
              <CardDescription>
                Las omisiones confirmadas se acumulan hasta completar 3 y nunca se reutilizan ni se regeneran si la carta fue anulada.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Fecha</TableHead>
                    <TableHead>Tipo</TableHead>
                    <TableHead>Período</TableHead>
                    <TableHead>Estado</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.omissions.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                        Sin omisiones registradas para {period}.
                      </TableCell>
                    </TableRow>
                  ) : (
                    data.omissions.map((o) => (
                      <TableRow key={o.id}>
                        <TableCell className="text-xs">
                          <div className="font-medium">
                            {o.personnel?.first_name} {o.personnel?.last_name_father}
                          </div>
                          <div className="text-muted-foreground">{o.personnel?.rut}</div>
                        </TableCell>
                        <TableCell className="text-xs">{o.incident_date}</TableCell>
                        <TableCell className="text-xs font-mono">{o.omission_type}</TableCell>
                        <TableCell className="text-xs">{o.operational_period}</TableCell>
                        <TableCell>
                          <Badge variant={o.status === 'annulled_exempt' ? 'destructive' : 'secondary'}>
                            {o.status}
                          </Badge>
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
            <CardHeader>
              <CardTitle className="text-base">Historial Unificado de Amonestaciones</CardTitle>
              <CardDescription>
                Consolida las 12 amonestaciones históricas de Hoja de Vida y las emitidas en el nuevo flujo, sin duplicidades ni fechas inventadas.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Fecha</TableHead>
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
                        <TableCell className="text-xs">{r.eventDates[0] || r.createdAt.slice(0, 10)}</TableCell>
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
                            <span className="text-muted-foreground">Sin archivo</span>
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
            <CardHeader>
              <CardTitle className="text-base">Cartas de Felicitación y Reconocimiento</CardTitle>
              <CardDescription>
                Registros positivos preservados en Hoja de Vida del trabajador.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Fecha</TableHead>
                    <TableHead>Trabajador</TableHead>
                    <TableHead>Motivo</TableHead>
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
                        <TableCell className="text-xs">{r.eventDates[0] || r.createdAt.slice(0, 10)}</TableCell>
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
              <CardTitle className="text-base">Solicitar Carta de Amonestación o Registrar Felicitación</CardTitle>
              <CardDescription>
                Las solicitudes de amonestación ingresan a revisión obligatoria de Gerencia antes de su firma y emisión.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmitManualRequest} className="space-y-4 max-w-2xl">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label>Trabajador</Label>
                    <select
                      className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                      value={reqPersonnelId}
                      onChange={(e) => setReqPersonnelId(e.target.value)}
                      required
                    >
                      <option value="">Seleccione un trabajador...</option>
                      {data.personnelList.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.first_name} {p.last_name_father} ({p.rut})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>Tipo de Carta</Label>
                    <select
                      className="w-full border rounded-md px-3 py-2 text-sm bg-white"
                      value={reqKind}
                      onChange={(e) => setReqKind(e.target.value as 'AMONESTACION' | 'FELICITACION')}
                    >
                      <option value="AMONESTACION">Solicitud de Amonestación</option>
                      <option value="FELICITACION">Carta de Felicitación</option>
                    </select>
                  </div>
                  {reqKind === 'AMONESTACION' && (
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
                  )}
                  <div className="space-y-1.5">
                    <Label>Fecha del Hecho</Label>
                    <Input type="date" value={reqDate} onChange={(e) => setReqDate(e.target.value)} required />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label>Descripción objetiva de los hechos / respaldo</Label>
                  <Textarea
                    rows={4}
                    placeholder="Detalle fecha, lugar, conducta observada o incumplimiento..."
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
                  {reqKind === 'FELICITACION' ? 'Registrar Felicitación' : 'Enviar Solicitud a Gerencia'}
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="labor-alerts" className="space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-6 gap-2.5">
            <Card><CardHeader className="p-3"><CardDescription className="text-[11px]">Enfermedad sin respaldo</CardDescription><CardTitle className="text-xl">{data.laborAlertsKpis?.sickNoticesUnbacked ?? 0}</CardTitle></CardHeader></Card>
            <Card><CardHeader className="p-3"><CardDescription className="text-[11px]">Inasistencias consec.</CardDescription><CardTitle className="text-xl">{data.laborAlertsKpis?.consecutiveAbsences ?? 0}</CardTitle></CardHeader></Card>
            <Card><CardHeader className="p-3"><CardDescription className="text-[11px]">Posibles causales 160 N°3</CardDescription><CardTitle className="text-xl text-amber-700">{data.laborAlertsKpis?.possibleLaborCauses ?? 0}</CardTitle></CardHeader></Card>
            <Card><CardHeader className="p-3"><CardDescription className="text-[11px]">Casos críticos</CardDescription><CardTitle className="text-xl text-rose-700">{data.laborAlertsKpis?.criticalCases ?? 0}</CardTitle></CardHeader></Card>
            <Card><CardHeader className="p-3"><CardDescription className="text-[11px]">Reincorp. pendientes</CardDescription><CardTitle className="text-xl text-purple-700">{data.laborAlertsKpis?.reincorporationsPending ?? 0}</CardTitle></CardHeader></Card>
            <Card><CardHeader className="p-3"><CardDescription className="text-[11px]">Cartas por entregar</CardDescription><CardTitle className="text-xl text-blue-700">{data.laborAlertsKpis?.signedLettersPendingDelivery ?? 0}</CardTitle></CardHeader></Card>
          </div>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">Bandeja de Alertas Laborales Críticas (Art. 160 N.º 3 CT y Reincorporación)</CardTitle>
                <CardDescription>
                  Requiere evaluación humana. Nunca declara despido automático ni bloquea cuentas o marcaciones en GeoVictoria.
                </CardDescription>
              </div>
              {isAdminOrHr && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isPending}
                  onClick={() =>
                    startTransition(async () => {
                      const res = await syncLaborAlertsAction(period);
                      if (res.success && 'synced' in res) {
                        toast.success(`Alertas laborales evaluadas (${res.synced} actualizadas).`);
                        reloadDashboard(period);
                      } else {
                        toast.error(res.error || 'Error evaluando alertas laborales');
                      }
                    })
                  }
                >
                  Evaluar Alertas ({period})
                </Button>
              )}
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
                  {(data.laborAlerts || []).length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                        Sin alertas laborales críticas registradas.
                      </TableCell>
                    </TableRow>
                  ) : (
                    (data.laborAlerts || []).map((a) => (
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
    </div>
  );
}
