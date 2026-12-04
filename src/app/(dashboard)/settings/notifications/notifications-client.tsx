'use client';

import { useState, useTransition } from 'react';
import { Clock, Eye, Mail, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  addDailyReportRecipientAction,
  deleteDailyReportRecipientAction,
  previewDailyReportFromSettingsAction,
  saveDailyReportScheduleAction,
  savePositionPoliciesAction,
  toggleDailyReportRecipientAction,
} from './actions';
import type { PositionAttendancePolicy } from '@/lib/attendance/position-policies';

interface RecipientRow {
  id: string;
  email: string;
  full_name: string;
  role_group: string;
  is_active: boolean;
  notes: string | null;
}

const ROLE_GROUP_LABELS: Record<string, string> = {
  gerente_operaciones: 'Gerente de Operaciones',
  supervisor_autorizado: 'Supervisor Autorizado',
  gerencia_general: 'Gerencia General (sujeto a autorización)',
  otro: 'Otro autorizado',
};

export default function NotificationsSettingsClient({
  initialRecipients,
  initialSchedule,
  initialPolicies = [],
}: {
  initialRecipients: RecipientRow[];
  initialSchedule: {
    sendTime: string;
    timezone: string;
    enabled: boolean;
    extensionToleranceMinutes?: number;
    legacyAdminRecipients: string;
  };
  initialPolicies?: PositionAttendancePolicy[];
}) {
  const [recipients, setRecipients] = useState<RecipientRow[]>(initialRecipients);
  const [policies, setPolicies] = useState<PositionAttendancePolicy[]>(initialPolicies);
  const [sendTime, setSendTime] = useState(initialSchedule.sendTime);
  const [timezone, setTimezone] = useState(initialSchedule.timezone);
  const [enabled, setEnabled] = useState(initialSchedule.enabled);
  const [toleranceMinutes, setToleranceMinutes] = useState(initialSchedule.extensionToleranceMinutes ?? 30);

  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newRoleGroup, setNewRoleGroup] = useState<'gerente_operaciones' | 'supervisor_autorizado' | 'gerencia_general' | 'otro'>('supervisor_autorizado');
  const [newNotes, setNewNotes] = useState('');

  const [previewDate, setPreviewDate] = useState(() => new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  const [previewHtml, setPreviewHtml] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);

  const [isPending, startTransition] = useTransition();

  const handleAddRecipient = (e: React.FormEvent) => {
    e.preventDefault();
    startTransition(async () => {
      const res = await addDailyReportRecipientAction({
        fullName: newName,
        email: newEmail,
        roleGroup: newRoleGroup,
        notes: newNotes,
      });
      if (res.success && 'recipient' in res && res.recipient) {
        setRecipients((prev) => [...prev, res.recipient as RecipientRow]);
        setNewName('');
        setNewEmail('');
        setNewNotes('');
        toast.success('Destinatario agregado.');
      } else {
        toast.error(res.error || 'Error agregando destinatario');
      }
    });
  };

  const handleToggle = (row: RecipientRow) => {
    startTransition(async () => {
      const res = await toggleDailyReportRecipientAction({ id: row.id, isActive: !row.is_active });
      if (res.success) {
        setRecipients((prev) =>
          prev.map((r) => (r.id === row.id ? { ...r, is_active: !row.is_active } : r))
        );
        toast.success(!row.is_active ? 'Destinatario activado.' : 'Destinatario desactivado.');
      } else {
        toast.error(res.error);
      }
    });
  };

  const handleDelete = (id: string) => {
    startTransition(async () => {
      const res = await deleteDailyReportRecipientAction({ id });
      if (res.success) {
        setRecipients((prev) => prev.filter((r) => r.id !== id));
        toast.success('Destinatario eliminado.');
      } else {
        toast.error(res.error);
      }
    });
  };

  const handleSaveSchedule = () => {
    startTransition(async () => {
      const res = await saveDailyReportScheduleAction({
        sendTime,
        timezone,
        enabled,
        extensionToleranceMinutes: toleranceMinutes,
      });
      if (res.success) {
        toast.success('Horario del Informe Diario guardado.');
      } else {
        toast.error(res.error);
      }
    });
  };

  const handlePreview = () => {
    startTransition(async () => {
      const res = await previewDailyReportFromSettingsAction(previewDate);
      if (res.success && 'html' in res && res.html) {
        setPreviewHtml(res.html);
        setPreviewOpen(true);
      } else {
        toast.error(res.error || 'Error generando vista previa');
      }
    });
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
          <Mail className="h-6 w-6" />
          Notificaciones e Informes
        </h1>
        <p className="text-sm text-muted-foreground">
          Configuración administrable por ADMIN para destinatarios y horario del Informe Diario de Gestión Operacional (marcha blanca inicial: Gerente de Operaciones y Supervisores autorizados).
        </p>
      </div>

      {/* Horario y Vista Previa */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Clock className="h-4 w-4" />
            Horario de Envío Automático
          </CardTitle>
          <CardDescription>
            Zona horaria America/Santiago con adaptación automática a horario de verano e invierno, y prevención de envíos duplicados por fecha.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
            <div className="space-y-1.5">
              <Label>Hora de envío (CL)</Label>
              <Input type="time" value={sendTime} onChange={(e) => setSendTime(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>Zona horaria</Label>
              <Input value={timezone} onChange={(e) => setTimezone(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>Tolerancia HE / extensión (min)</Label>
              <Input
                type="number"
                min={0}
                max={240}
                value={toleranceMinutes}
                onChange={(e) => setToleranceMinutes(Number(e.target.value) || 0)}
              />
            </div>
            <div className="flex items-center gap-2 pb-2">
              <input
                id="daily-report-enabled"
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-4 w-4"
              />
              <Label htmlFor="daily-report-enabled">Envío automático habilitado</Label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t">
            <Button onClick={handleSaveSchedule} disabled={isPending}>
              Guardar Horario
            </Button>

            <div className="flex items-center gap-2">
              <Input type="date" value={previewDate} onChange={(e) => setPreviewDate(e.target.value)} className="w-40" />
              <Button variant="outline" onClick={handlePreview} disabled={isPending}>
                <Eye className="h-4 w-4 mr-1" /> Vista Previa (Sin Envío Real)
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Destinatarios */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Destinatarios del Informe Diario Operacional</CardTitle>
          <CardDescription>
            Distribución inicial: Gerente de Operaciones y Supervisores autorizados. Administración y RRHH mantienen sus notificaciones administrativas existentes ({initialSchedule.legacyAdminRecipients || 'sin correos configurados'}) sin recibir el informe operacional completo hasta autorización.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={handleAddRecipient} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end bg-slate-50 p-3 rounded-lg border">
            <div className="space-y-1">
              <Label className="text-xs">Nombre completo</Label>
              <Input placeholder="Ej. Juan Pérez" value={newName} onChange={(e) => setNewName(e.target.value)} required />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Correo electrónico</Label>
              <Input type="email" placeholder="nombre@minerquim.cl" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} required />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Grupo / Rol</Label>
              <select
                className="w-full border rounded-md px-2.5 py-2 text-sm bg-white"
                value={newRoleGroup}
                onChange={(e) => setNewRoleGroup(e.target.value as 'gerente_operaciones' | 'supervisor_autorizado' | 'gerencia_general' | 'otro')}
              >
                <option value="gerente_operaciones">Gerente de Operaciones</option>
                <option value="supervisor_autorizado">Supervisor Autorizado</option>
                <option value="gerencia_general">Gerencia General (previa autorización)</option>
                <option value="otro">Otro</option>
              </select>
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={isPending} className="w-full">
                <Plus className="h-4 w-4 mr-1" /> Agregar
              </Button>
            </div>
          </form>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Nombre</TableHead>
                <TableHead>Correo</TableHead>
                <TableHead>Grupo</TableHead>
                <TableHead>Estado</TableHead>
                <TableHead>Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {recipients.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center py-6 text-muted-foreground text-xs">
                    Sin destinatarios configurados para el Informe Diario.
                  </TableCell>
                </TableRow>
              ) : (
                recipients.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs font-medium">{r.full_name}</TableCell>
                    <TableCell className="text-xs">{r.email}</TableCell>
                    <TableCell className="text-xs">{ROLE_GROUP_LABELS[r.role_group] || r.role_group}</TableCell>
                    <TableCell>
                      <Badge variant={r.is_active ? 'default' : 'secondary'}>
                        {r.is_active ? 'Activo' : 'Inactivo'}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs">
                      <div className="flex items-center gap-1.5">
                        <Button size="sm" variant="outline" onClick={() => handleToggle(r)} disabled={isPending}>
                          {r.is_active ? 'Desactivar' : 'Activar'}
                        </Button>
                        <Button size="sm" variant="ghost" className="text-red-600" onClick={() => handleDelete(r.id)} disabled={isPending}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Políticas y Excepciones de Asistencia por Cargo (ADMIN)</CardTitle>
          <CardDescription>
            Configura cargos con tratamiento especial (ej. Cazador y Técnico en Mantención de Equipos) sin alterar marcaciones reales.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cargo</TableHead>
                <TableHead>Control de Marcación</TableHead>
                <TableHead>Atrasos Habituales</TableHead>
                <TableHead>HE Habituales</TableHead>
                <TableHead>Amonest. Automáticas</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {policies.map((pol, idx) => (
                <TableRow key={pol.positionKey}>
                  <TableCell className="text-xs font-medium">{pol.positionName}</TableCell>
                  <TableCell className="text-xs">
                    <input
                      type="checkbox"
                      checked={pol.usesPunchControl}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setPolicies((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, usesPunchControl: checked } : p))
                        );
                      }}
                    />
                  </TableCell>
                  <TableCell className="text-xs">
                    <input
                      type="checkbox"
                      checked={pol.standardTardinessTreatment}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setPolicies((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, standardTardinessTreatment: checked } : p))
                        );
                      }}
                    />
                  </TableCell>
                  <TableCell className="text-xs">
                    <input
                      type="checkbox"
                      checked={pol.standardOvertimeTreatment}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setPolicies((prev) =>
                          prev.map((p, i) => (i === idx ? { ...p, standardOvertimeTreatment: checked } : p))
                        );
                      }}
                    />
                  </TableCell>
                  <TableCell className="text-xs">
                    <label className="inline-flex items-center gap-1 mr-3">
                      <input
                        type="checkbox"
                        checked={pol.autoDisciplinaryOmissions}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setPolicies((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, autoDisciplinaryOmissions: checked } : p))
                          );
                        }}
                      />
                      Omisiones
                    </label>
                    <label className="inline-flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={pol.autoDisciplinaryTardiness}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setPolicies((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, autoDisciplinaryTardiness: checked } : p))
                          );
                        }}
                      />
                      Atrasos
                    </label>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Button
            size="sm"
            disabled={isPending}
            onClick={() => {
              startTransition(async () => {
                const res = await savePositionPoliciesAction(policies);
                if (res.success) toast.success('Políticas de asistencia por cargo guardadas');
                else toast.error(res.error || 'Error guardando políticas');
              });
            }}
          >
            Guardar Políticas por Cargo
          </Button>
        </CardContent>
      </Card>

      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Vista Previa — Informe Diario Operacional ({previewDate})</DialogTitle>
          </DialogHeader>
          <div className="border rounded-lg overflow-hidden">
            <iframe title="Vista previa informe diario" srcDoc={previewHtml} className="w-full h-[65vh] bg-white" />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
