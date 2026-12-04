'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { ArrowLeft, Plus, RotateCcw, Shield } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  DEFAULT_STANDARD_POLICY,
  normalizePositionPolicyKey,
  type PositionAttendancePolicy,
} from '@/lib/attendance/position-policies';
import { savePositionPoliciesAction } from '../notifications/actions';

export default function AttendancePoliciesClient({
  initialPolicies,
  positions,
}: {
  initialPolicies: PositionAttendancePolicy[];
  positions: Array<{ id: string; name: string }>;
}) {
  const [policies, setPolicies] = useState<PositionAttendancePolicy[]>(initialPolicies);
  const [selectedPositionId, setSelectedPositionId] = useState('');
  const [isPending, startTransition] = useTransition();

  const handleAddPosition = () => {
    const pos = positions.find((p) => p.id === selectedPositionId);
    if (!pos) return;
    const key = normalizePositionPolicyKey(pos.name);
    if (policies.some((p) => p.positionId === pos.id || normalizePositionPolicyKey(p.positionKey || p.positionName) === key)) {
      toast.info('Ese cargo ya cuenta con una política configurada.');
      return;
    }
    setPolicies((prev) => [
      ...prev,
      {
        positionId: pos.id,
        positionKey: key,
        positionName: pos.name,
        isActive: true,
        ...DEFAULT_STANDARD_POLICY,
        notes: '',
      },
    ]);
    setSelectedPositionId('');
  };

  const handleSave = (nextPolicies = policies) => {
    startTransition(async () => {
      const res = await savePositionPoliciesAction(nextPolicies);
      if (res.success) {
        toast.success('Políticas de asistencia por cargo guardadas.');
      } else {
        toast.error(res.error || 'Error guardando políticas');
      }
    });
  };

  const handleRestoreGeneral = (idx: number) => {
    const next = policies.filter((_, i) => i !== idx);
    setPolicies(next);
    handleSave(next);
  };

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Link href="/settings" className="text-xs text-muted-foreground hover:underline inline-flex items-center gap-1 mb-1">
            <ArrowLeft className="h-3.5 w-3.5" /> Volver a Ajustes
          </Link>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <Shield className="h-6 w-6" />
            Políticas de Asistencia por Cargo
          </h1>
          <p className="text-sm text-muted-foreground">
            Configuración transversal de excepciones por cargo (ej. Cazador y Técnico en Mantención de Equipos). Los cargos sin excepción utilizan las reglas generales.
          </p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Agregar Cargo a Políticas Especiales</CardTitle>
          <CardDescription>
            Seleccione cualquier cargo existente del catálogo para definir reglas diferenciadas sin alterar sus marcaciones reales.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end gap-3">
          <div className="space-y-1 min-w-[260px] flex-1">
            <Label className="text-xs">Cargo existente</Label>
            <select
              className="flex h-9 w-full rounded-md border px-3 text-sm bg-white"
              value={selectedPositionId}
              onChange={(e) => setSelectedPositionId(e.target.value)}
            >
              <option value="">Seleccionar cargo...</option>
              {positions.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
          <Button type="button" variant="outline" onClick={handleAddPosition} disabled={!selectedPositionId}>
            <Plus className="h-4 w-4 mr-1" /> Agregar Política Especial
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Políticas Configuradas ({policies.length})</CardTitle>
          <CardDescription>
            Puede editar reglas, activar/desactivar una excepción o restaurar un cargo a la política general.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cargo</TableHead>
                <TableHead>Excepción</TableHead>
                <TableHead>Marcación</TableHead>
                <TableHead>Atrasos Hab.</TableHead>
                <TableHead>HE Hab.</TableHead>
                <TableHead>Amonest. Auto.</TableHead>
                <TableHead>Observación / Último cambio</TableHead>
                <TableHead>Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {policies.map((pol, idx) => {
                const active = pol.isActive !== false;
                return (
                  <TableRow key={pol.positionId || pol.positionKey} className={!active ? 'opacity-60' : ''}>
                    <TableCell className="text-xs font-semibold">{pol.positionName}</TableCell>
                    <TableCell className="text-xs">
                      <Button
                        type="button"
                        size="sm"
                        variant={active ? 'default' : 'secondary'}
                        onClick={() =>
                          setPolicies((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, isActive: !active } : p))
                          )
                        }
                      >
                        {active ? 'Activa' : 'Inactiva'}
                      </Button>
                    </TableCell>
                    <TableCell className="text-xs">
                      <input
                        type="checkbox"
                        checked={pol.usesPunchControl}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setPolicies((prev) => prev.map((p, i) => (i === idx ? { ...p, usesPunchControl: checked } : p)));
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
                    <TableCell className="text-xs space-y-1">
                      <label className="flex items-center gap-1">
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
                        <span>Omisiones</span>
                      </label>
                      <label className="flex items-center gap-1">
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
                        <span>Atrasos</span>
                      </label>
                    </TableCell>
                    <TableCell className="text-xs space-y-1 min-w-[260px]">
                      <textarea
                        rows={2}
                        value={pol.notes || ''}
                        placeholder="Observación de política..."
                        onChange={(e) => {
                          const val = e.target.value;
                          setPolicies((prev) => prev.map((p, i) => (i === idx ? { ...p, notes: val } : p)));
                        }}
                        className="w-full rounded-md border px-2 py-1 text-xs bg-white"
                      />
                      {pol.updatedAt && (
                        <div className="text-[10px] text-muted-foreground">
                          Actualizado: {new Date(pol.updatedAt).toLocaleString('es-CL', { hour12: false })}
                          {pol.updatedBy ? ` · Por: ${pol.updatedBy}` : ''}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-xs whitespace-nowrap">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isPending}
                        onClick={() => handleRestoreGeneral(idx)}
                        title="Restaurar a política general"
                      >
                        <RotateCcw className="h-3.5 w-3.5 mr-1" /> Restaurar general
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          <div className="flex items-center justify-between pt-2 border-t">
            <Badge variant="outline">
              Cargos sin política especial usan reglas generales de asistencia
            </Badge>
            <Button onClick={() => handleSave()} disabled={isPending}>
              Guardar Políticas de Asistencia
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
