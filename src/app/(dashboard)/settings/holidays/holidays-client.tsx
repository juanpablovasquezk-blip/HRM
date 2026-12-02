'use client';

import React, { useState, useTransition } from 'react';
import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from 'sonner';
import { ArrowLeft, CalendarDays, Download } from 'lucide-react';
import {
  listHolidaysByYearAction,
  loadOfficialHolidaysForYearAction,
  toggleHolidayActiveAction,
  upsertHolidayAction,
} from './actions';

interface HolidayRow {
  date: string;
  year: number;
  name: string;
  irrenunciable: boolean;
  source: string;
  reviewed_at: string;
  holiday_type?: 'national' | 'regional' | 'special';
  region_scope?: string;
  is_active?: boolean;
  notes?: string | null;
}

export default function HolidaysClient({
  initialYear,
  initialHolidays,
}: {
  initialYear: number;
  initialHolidays: HolidayRow[];
}) {
  const [year, setYear] = useState(initialYear);
  const [holidays, setHolidays] = useState<HolidayRow[]>(initialHolidays);
  const [isPending, startTransition] = useTransition();

  const [form, setForm] = useState({
    date: `${initialYear}-12-08`,
    name: '',
    irrenunciable: false,
    holidayType: 'national' as 'national' | 'regional' | 'special',
    regionScope: 'NACIONAL',
    source: 'Gob.cl / LeyChile BCN',
    notes: '',
  });

  const refreshYear = (targetYear: number) => {
    startTransition(async () => {
      const res = await listHolidaysByYearAction(targetYear);
      if (res.success && 'holidays' in res) {
        setHolidays(res.holidays as HolidayRow[]);
      } else {
        toast.error(res.error || 'Error cargando feriados');
      }
    });
  };

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link href="/settings">
            <Button variant="ghost" size="sm">
              <ArrowLeft className="h-4 w-4 mr-1" /> Ajustes
            </Button>
          </Link>
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
              <CalendarDays className="h-6 w-6 text-orange-600" /> Calendario Centralizado de Feriados
            </h1>
            <p className="text-sm text-muted-foreground">
              Administración exclusiva ADMIN · Feriados nacionales, regionales y especiales (America/Santiago).
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Input
            type="number"
            className="w-24"
            value={year}
            onChange={(e) => {
              const nextY = Number(e.target.value) || initialYear;
              setYear(nextY);
              refreshYear(nextY);
            }}
          />
          <Button
            variant="outline"
            disabled={isPending}
            onClick={() =>
              startTransition(async () => {
                const res = await loadOfficialHolidaysForYearAction(year);
                if (res.success) {
                  toast.success(`Feriados oficiales ${year} sincronizados sin duplicados`);
                  refreshYear(year);
                } else {
                  toast.error(res.error);
                }
              })
            }
          >
            <Download className="h-4 w-4 mr-2" /> Cargar Oficiales {year}
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Alta / Edición de Feriado</CardTitle>
          <CardDescription>
            Fuente oficial verificable y ámbito territorial de aplicación (`NACIONAL` o región específica).
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="space-y-1">
            <Label className="text-xs">Fecha *</Label>
            <Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Nombre del feriado *</Label>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ej: Feriado Regional Arica" />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Tipo</Label>
            <select
              className="flex h-9 w-full rounded-md border px-2 text-sm"
              value={form.holidayType}
              onChange={(e) => setForm({ ...form, holidayType: e.target.value as 'national' | 'regional' | 'special' })}
            >
              <option value="national">Nacional</option>
              <option value="regional">Regional</option>
              <option value="special">Especial</option>
            </select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Ámbito Territorial</Label>
            <Input value={form.regionScope} onChange={(e) => setForm({ ...form, regionScope: e.target.value })} placeholder="NACIONAL o Región" />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Fuente Legal / Oficial</Label>
            <Input value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} />
          </div>
          <div className="flex items-center justify-between pt-5">
            <div className="flex items-center gap-2">
              <Switch checked={form.irrenunciable} onCheckedChange={(v) => setForm({ ...form, irrenunciable: v })} />
              <Label className="text-xs">Irrenunciable</Label>
            </div>
            <Button
              disabled={isPending}
              onClick={() =>
                startTransition(async () => {
                  const res = await upsertHolidayAction(form);
                  if (res.success) {
                    toast.success('Feriado guardado');
                    setForm((f) => ({ ...f, name: '', notes: '' }));
                    refreshYear(Number(form.date.slice(0, 4)));
                  } else {
                    toast.error(res.error);
                  }
                })
              }
            >
              Guardar Feriado
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Feriados Registrados ({year})</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fecha</TableHead>
                <TableHead>Nombre</TableHead>
                <TableHead>Tipo / Ámbito</TableHead>
                <TableHead>Irrenunciable</TableHead>
                <TableHead>Fuente</TableHead>
                <TableHead>Vigencia</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {holidays.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="text-center py-6 text-muted-foreground">
                    Sin feriados registrados para {year}.
                  </TableCell>
                </TableRow>
              ) : (
                holidays.map((h) => (
                  <TableRow key={h.date}>
                    <TableCell className="text-xs font-mono">{h.date}</TableCell>
                    <TableCell className="text-xs font-medium">{h.name}</TableCell>
                    <TableCell className="text-xs">
                      <Badge variant="outline">{h.holiday_type || 'national'}</Badge>{' '}
                      <span className="text-muted-foreground">{h.region_scope || 'NACIONAL'}</span>
                    </TableCell>
                    <TableCell className="text-xs">{h.irrenunciable ? 'Sí' : 'No'}</TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-[240px] truncate">{h.source}</TableCell>
                    <TableCell className="text-xs">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isPending}
                        onClick={() =>
                          startTransition(async () => {
                            const res = await toggleHolidayActiveAction({
                              date: h.date,
                              isActive: h.is_active === false,
                            });
                            if (res.success) {
                              toast.success('Vigencia actualizada');
                              refreshYear(year);
                            } else {
                              toast.error(res.error);
                            }
                          })
                        }
                      >
                        {h.is_active === false ? 'Inactivo (Activar)' : 'Vigente (Desactivar)'}
                      </Button>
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
