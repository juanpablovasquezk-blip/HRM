'use client';

import { useEffect, useState, useTransition } from 'react';
import Link from 'next/link';
import { FileCheck2, RefreshCw, ShieldAlert, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { privateFileHref } from '@/lib/storage/signed-url-core';
import {
  ABSENCE_REASON_LABELS,
  DOCUMENT_TYPE_LABELS,
  JUSTIFICATION_STATUS_LABELS,
  RECEPTION_CHANNEL_LABELS,
  type AbsenceReasonType,
  type JustificationDocumentType,
  type JustificationStatus,
  type ReceptionChannel,
} from '@/lib/attendance/absence-justifications';
import {
  getAbsenceJustificationsDashboardAction,
  uploadAbsenceJustificationByStaffAction,
  validateAbsenceJustificationAction,
} from './actions';

interface JustificationRequestRow {
  id: string;
  personnel_id: string;
  covered_dates: string[];
  validated_dates: string[];
  rejected_dates: string[];
  absence_reason_type: AbsenceReasonType;
  document_type: JustificationDocumentType;
  is_medical_document: boolean;
  reception_channel: ReceptionChannel;
  effective_received_at: string;
  uploaded_at: string;
  observations: string | null;
  status: JustificationStatus;
  validation_notes: string | null;
  medicalFilesRestricted?: boolean;
  personnel?: { id: string; first_name: string; last_name_father: string; rut: string } | null;
  files?: Array<{ id: string; file_name: string; is_complementary: boolean }>;
}

interface PersonnelOpt {
  id: string;
  first_name: string;
  last_name_father: string;
  last_name_mother?: string | null;
  rut: string;
}

export default function JustificationsTabClient({
  isAdminOrHr,
  userRole = 'ADMIN',
  actorPersonnelId = null,
  actorLabel = 'Sesión autenticada',
  prefillTarget = null,
}: {
  isAdminOrHr: boolean;
  userRole?: string;
  actorPersonnelId?: string | null;
  actorLabel?: string;
  prefillTarget?: { personnelId: string; date: string } | null;
}) {
  const [requests, setRequests] = useState<JustificationRequestRow[]>([]);
  const [personnelList, setPersonnelList] = useState<PersonnelOpt[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [workerSearch, setWorkerSearch] = useState('');

  const [selPerson, setSelPerson] = useState(prefillTarget?.personnelId || '');
  const [startDate, setStartDate] = useState(() => prefillTarget?.date || new Date().toISOString().slice(0, 10));
  const [endDate, setEndDate] = useState(() => prefillTarget?.date || new Date().toISOString().slice(0, 10));
  const [reasonType, setReasonType] = useState<AbsenceReasonType>('illness');
  const [docType, setDocType] = useState<JustificationDocumentType>('medical_attention_certificate');
  const [channel, setChannel] = useState<ReceptionChannel>('supervisor_whatsapp');
  const [receivedAt, setReceivedAt] = useState(() => new Date().toISOString().slice(0, 16));
  const [observations, setObservations] = useState('');
  const [files, setFiles] = useState<FileList | null>(null);
  const [isPending, startTransition] = useTransition();

  const loadData = () => {
    setLoadError(null);
    startTransition(async () => {
      const res = await getAbsenceJustificationsDashboardAction();
      if (res.success) {
        setRequests((res.requests || []) as unknown as JustificationRequestRow[]);
        setPersonnelList((res.personnelList || []) as PersonnelOpt[]);
        setLoaded(true);
      } else {
        const msg = res.error || 'Error cargando respaldos documentales';
        setLoadError(msg);
        toast.error(msg);
      }
    });
  };

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    if (prefillTarget?.personnelId) setSelPerson(prefillTarget.personnelId);
    if (prefillTarget?.date) {
      setStartDate(prefillTarget.date);
      setEndDate(prefillTarget.date);
    }
  }, [prefillTarget]);

  const filteredPersonnel = personnelList.filter((p) => {
    const q = workerSearch.trim().toLowerCase();
    if (!q) return true;
    const full = `${p.first_name} ${p.last_name_father} ${p.last_name_mother || ''} ${p.rut}`.toLowerCase();
    return full.includes(q);
  });

  const expandRange = (s: string, e: string) => {
    const safeEnd = e >= s ? e : s;
    const out: string[] = [];
    const cur = new Date(`${s}T12:00:00Z`);
    const last = new Date(`${safeEnd}T12:00:00Z`);
    while (cur <= last && out.length < 31) {
      out.push(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
  };

  const handleUpload = (e: React.FormEvent) => {
    e.preventDefault();
    if (!files || files.length === 0) {
      toast.error('Debe adjuntar al menos un documento válido (PDF, JPG o PNG).');
      return;
    }

    const fd = new FormData();
    fd.append('personnel_id', selPerson);
    fd.append('covered_dates', expandRange(startDate, endDate).join(','));
    fd.append('absence_reason_type', reasonType);
    fd.append('document_type', docType);
    fd.append('reception_channel', channel);
    fd.append('effective_received_at', receivedAt ? new Date(receivedAt).toISOString() : '');
    fd.append('observations', observations);
    Array.from(files).forEach((f) => fd.append('files', f));

    startTransition(async () => {
      const res = await uploadAbsenceJustificationByStaffAction(fd);
      if (res.success) {
        toast.success('Respaldo documental registrado en el repositorio centralizado.');
        setObservations('');
        setFiles(null);
        loadData();
      } else {
        toast.error(res.error || 'Error registrando respaldo');
      }
    });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              <FileCheck2 className="h-4 w-4" />
              Registro Documental Centralizado de Inasistencias
            </CardTitle>
            <CardDescription>
              Supervisores pueden cargar documentos y aceptar certificados de atención médica de su ámbito dentro de 48h (excepto propios); RRHH/ADMIN gestionan licencias médicas formales y documentos médicos privados. Responsable actual: <strong>{actorLabel}</strong> ({userRole}).
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={loadData} disabled={isPending}>
            <RefreshCw className={`h-3.5 w-3.5 mr-1 ${isPending ? 'animate-spin' : ''}`} /> Actualizar
          </Button>
        </CardHeader>

        <CardContent className="space-y-6">
          {loadError && (
            <div className="rounded-md border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
              Error al consultar respaldos documentales: {loadError}
            </div>
          )}
          <form onSubmit={handleUpload} className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-slate-50 p-4 rounded-lg border text-xs">
            <div className="space-y-1">
              <Label className="text-xs">Trabajador * (búsqueda directa en maestro vigente)</Label>
              <Input
                placeholder="Buscar por nombre, apellido o RUT..."
                value={workerSearch}
                onChange={(e) => setWorkerSearch(e.target.value)}
                className="bg-white mb-1"
              />
              <select
                className="w-full border rounded-md px-2.5 py-2 bg-white"
                value={selPerson}
                onChange={(e) => setSelPerson(e.target.value)}
                required
              >
                <option value="">
                  {!loaded
                    ? 'Cargando trabajadores vigentes...'
                    : filteredPersonnel.length === 0
                    ? 'Sin coincidencias en maestro vigente'
                    : `Seleccione trabajador (${filteredPersonnel.length})...`}
                </option>
                {filteredPersonnel.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.first_name} {p.last_name_father} {p.last_name_mother || ''} ({p.rut})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Desde / Hasta fecha</Label>
              <div className="grid grid-cols-2 gap-1.5">
                <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
                <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} required />
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Canal y fecha efectiva recepción</Label>
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  className="border rounded-md px-2 py-2 bg-white"
                  value={channel}
                  onChange={(e) => setChannel(e.target.value as ReceptionChannel)}
                >
                  <option value="supervisor_whatsapp">WhatsApp recibido</option>
                  <option value="supervisor_email">Correo recibido</option>
                  <option value="supervisor_in_person">Presencial</option>
                  {isAdminOrHr && <option value="hr_direct">Directo RRHH</option>}
                  {isAdminOrHr && <option value="admin_direct">Directo ADMIN</option>}
                </select>
                <Input type="datetime-local" value={receivedAt} onChange={(e) => setReceivedAt(e.target.value)} />
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Motivo de inasistencia</Label>
              <select
                className="w-full border rounded-md px-2.5 py-2 bg-white"
                value={reasonType}
                onChange={(e) => setReasonType(e.target.value as AbsenceReasonType)}
              >
                {Object.entries(ABSENCE_REASON_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>{lbl}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Tipo de documento obligatorio</Label>
              <select
                className="w-full border rounded-md px-2.5 py-2 bg-white"
                value={docType}
                onChange={(e) => setDocType(e.target.value as JustificationDocumentType)}
              >
                {Object.entries(DOCUMENT_TYPE_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>{lbl}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Adjunto obligatorio (PDF, JPG, PNG)</Label>
              <Input
                type="file"
                multiple
                accept="application/pdf,image/jpeg,image/png"
                onChange={(e) => setFiles(e.target.files)}
                required
              />
            </div>

            <div className="md:col-span-2 space-y-1">
              <Label className="text-xs">Observaciones (sin diagnósticos médicos)</Label>
              <Textarea
                rows={1}
                placeholder="Detalle de recepción o motivo excepcional..."
                value={observations}
                onChange={(e) => setObservations(e.target.value)}
              />
            </div>

            <div className="flex items-end">
              <Button type="submit" disabled={isPending || !files || files.length === 0} className="w-full">
                <Upload className="h-3.5 w-3.5 mr-1" /> Registrar Respaldo
              </Button>
            </div>
          </form>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Trabajador</TableHead>
                <TableHead>Fechas / Canal</TableHead>
                <TableHead>Motivo / Documento</TableHead>
                <TableHead>Estado y Trazabilidad</TableHead>
                <TableHead>Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {requests.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center py-8 text-xs text-muted-foreground">
                    {!loaded
                      ? 'Cargando respaldos documentales...'
                      : 'Sin respaldos documentales registrados.'}
                  </TableCell>
                </TableRow>
              ) : (
                requests.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs">
                      <div className="font-medium">{r.personnel?.first_name} {r.personnel?.last_name_father}</div>
                      <div className="text-muted-foreground">{r.personnel?.rut}</div>
                    </TableCell>
                    <TableCell className="text-xs">
                      <div className="font-medium">{r.covered_dates.join(', ')}</div>
                      <div className="text-muted-foreground">{RECEPTION_CHANNEL_LABELS[r.reception_channel] || r.reception_channel}</div>
                    </TableCell>
                    <TableCell className="text-xs">
                      <div>{ABSENCE_REASON_LABELS[r.absence_reason_type] || r.absence_reason_type}</div>
                      <div className="text-muted-foreground">{DOCUMENT_TYPE_LABELS[r.document_type] || r.document_type}</div>
                      {r.medicalFilesRestricted ? (
                        <div className="text-[11px] text-amber-700 flex items-center gap-1 mt-1">
                          <ShieldAlert className="h-3 w-3" /> Documento médico reservado (RRHH/ADMIN)
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1 mt-1">
                          {(r.files || []).map((f) => (
                            <a
                              key={f.id}
                              href={privateFileHref('absence_justification_file', f.id)}
                              target="_blank"
                              rel="noreferrer"
                              className="text-blue-600 underline text-[11px]"
                            >
                              {f.file_name}
                            </a>
                          ))}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-xs space-y-1">
                      <Badge
                        className={
                          r.status === 'validated'
                            ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                            : r.status === 'rejected'
                            ? 'bg-rose-600 text-white hover:bg-rose-700'
                            : 'bg-amber-500 text-white hover:bg-amber-600'
                        }
                      >
                        {JUSTIFICATION_STATUS_LABELS[r.status] || r.status}
                      </Badge>
                      {r.validated_dates?.length > 0 && (
                        <div className="text-[11px] text-emerald-700">
                          Validadas: {r.validated_dates.map((d) => d.split('-').reverse().join('/')).join(', ')}
                        </div>
                      )}
                      {r.validation_notes && (
                        <div className="text-[11px] text-slate-600">{r.validation_notes}</div>
                      )}
                      {r.document_type === 'medical_leave' && r.status === 'validated' && (
                        <Link href="/leaves" className="text-[11px] text-blue-600 underline block">
                          Derivar / verificar en Módulo Licencias
                        </Link>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">
                      {!isAdminOrHr &&
                        userRole === 'SUPERVISOR' &&
                        r.status !== 'validated' &&
                        r.status !== 'rejected' &&
                        (r.document_type === 'medical_attention_certificate' || r.document_type === 'emergency_attention_receipt') &&
                        (!actorPersonnelId || r.personnel_id !== actorPersonnelId) && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isPending}
                            onClick={() =>
                              startTransition(async () => {
                                const res = await validateAbsenceJustificationAction({
                                  requestId: r.id,
                                  decision: 'validated',
                                  validatedDates: r.covered_dates,
                                  validationNotes: `Certificado aceptado por supervisor (${actorLabel})`,
                                });
                                if (res.success) {
                                  toast.success('Certificado de atención médica aceptado.');
                                  loadData();
                                } else {
                                  toast.error(res.error);
                                }
                              })
                            }
                          >
                            Aceptar Certificado
                          </Button>
                        )}
                      {isAdminOrHr && (r.status === 'validated' || r.status === 'rejected') && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isPending}
                          onClick={() =>
                            startTransition(async () => {
                              const notes = window.prompt('Motivo obligatorio de rectificación administrativa:');
                              if (!notes || !notes.trim()) return;
                              const subset = window.prompt(
                                `Fechas validadas (separadas por coma; todas: ${r.covered_dates.join(',')}):`,
                                (r.validated_dates?.length ? r.validated_dates : r.covered_dates).join(',')
                              );
                              if (subset === null) return;
                              const dates = subset.split(',').map((s) => s.trim()).filter(Boolean);
                              const res = await validateAbsenceJustificationAction({
                                requestId: r.id,
                                decision: 'validated',
                                validatedDates: dates,
                                validationNotes: `[Rectificación ${actorLabel}] ${notes.trim()}`,
                              });
                              if (res.success) {
                                toast.success('Respaldo rectificado con auditoría.');
                                loadData();
                              } else {
                                toast.error(res.error);
                              }
                            })
                          }
                        >
                          Rectificar
                        </Button>
                      )}
                      {isAdminOrHr && r.status !== 'validated' && r.status !== 'rejected' && (
                        <div className="flex flex-wrap gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isPending}
                            onClick={() =>
                              startTransition(async () => {
                                const subset = window.prompt(
                                  `Fechas a validar (separadas por coma; todas: ${r.covered_dates.join(',')}):`,
                                  r.covered_dates.join(',')
                                );
                                if (subset === null) return;
                                const notes = window.prompt('Observación de validación:') || 'Respaldo validado';
                                const dates = subset.split(',').map((s) => s.trim()).filter(Boolean);
                                const res = await validateAbsenceJustificationAction({
                                  requestId: r.id,
                                  decision: 'validated',
                                  validatedDates: dates,
                                  validationNotes: notes,
                                });
                                if (res.success) {
                                  toast.success(
                                    res.requiresLeaveModuleDerivation
                                      ? 'Validado. Recuerde registrar/vincular la licencia oficial en el módulo Licencias.'
                                      : 'Respaldo validado y regularizado.'
                                  );
                                  loadData();
                                } else {
                                  toast.error(res.error);
                                }
                              })
                            }
                          >
                            Validar
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            onClick={() =>
                              startTransition(async () => {
                                const notes = window.prompt('Indique qué antecedentes adicionales se requieren:');
                                if (!notes) return;
                                const res = await validateAbsenceJustificationAction({
                                  requestId: r.id,
                                  decision: 'requires_additional_info',
                                  validationNotes: notes,
                                });
                                if (res.success) { toast.success('Solicitud devuelta para antecedentes adicionales.'); loadData(); }
                                else toast.error(res.error);
                              })
                            }
                          >
                            Pedir Antec.
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-red-600"
                            disabled={isPending}
                            onClick={() =>
                              startTransition(async () => {
                                const notes = window.prompt('Motivo obligatorio de rechazo:');
                                if (!notes) return;
                                const res = await validateAbsenceJustificationAction({
                                  requestId: r.id,
                                  decision: 'rejected',
                                  validationNotes: notes,
                                });
                                if (res.success) { toast.success('Solicitud rechazada.'); loadData(); }
                                else toast.error(res.error);
                              })
                            }
                          >
                            Rechazar
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
