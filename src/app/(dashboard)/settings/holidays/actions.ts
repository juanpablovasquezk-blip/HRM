'use server';

import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireActionAuth } from '@/lib/auth/action-guard';

const OFFICIAL_CHILE_HOLIDAYS: Record<
  number,
  Array<{ date: string; name: string; irrenunciable: boolean; source: string }>
> = {
  2026: [
    { date: '2026-01-01', name: 'Año Nuevo', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 2.977, Ley 19.973)' },
    { date: '2026-04-03', name: 'Viernes Santo', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2026-04-04', name: 'Sábado Santo', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2026-05-01', name: 'Día Nacional del Trabajo', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
    { date: '2026-05-21', name: 'Día de las Glorias Navales', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2026-06-21', name: 'Día Nacional de los Pueblos Indígenas', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 21.357)' },
    { date: '2026-06-29', name: 'San Pedro y San Pablo', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 19.668)' },
    { date: '2026-07-16', name: 'Día de la Virgen del Carmen', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 20.148)' },
    { date: '2026-08-15', name: 'Asunción de la Virgen', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2026-09-18', name: 'Independencia Nacional', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
    { date: '2026-09-19', name: 'Día de las Glorias del Ejército', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
    { date: '2026-10-12', name: 'Encuentro de Dos Mundos', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 19.668)' },
    { date: '2026-10-31', name: 'Día de las Iglesias Evangélicas y Protestantes', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 20.299)' },
    { date: '2026-11-01', name: 'Día de Todos los Santos', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2026-12-08', name: 'Inmaculada Concepción', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2026-12-25', name: 'Navidad', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
  ],
  2027: [
    { date: '2027-01-01', name: 'Año Nuevo', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 2.977, Ley 19.973)' },
    { date: '2027-03-26', name: 'Viernes Santo', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2027-03-27', name: 'Sábado Santo', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2027-05-01', name: 'Día Nacional del Trabajo', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
    { date: '2027-05-21', name: 'Día de las Glorias Navales', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2027-06-21', name: 'Día Nacional de los Pueblos Indígenas', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 21.357)' },
    { date: '2027-06-28', name: 'San Pedro y San Pablo', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 19.668)' },
    { date: '2027-07-16', name: 'Día de la Virgen del Carmen', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 20.148)' },
    { date: '2027-08-15', name: 'Asunción de la Virgen', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2027-09-17', name: 'Feriado adicional de Fiestas Patrias', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 20.983)' },
    { date: '2027-09-18', name: 'Independencia Nacional', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
    { date: '2027-09-19', name: 'Día de las Glorias del Ejército', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
    { date: '2027-10-11', name: 'Encuentro de Dos Mundos', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 19.668)' },
    { date: '2027-10-31', name: 'Día Nacional de las Iglesias Evangélicas y Protestantes', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 20.299)' },
    { date: '2027-11-01', name: 'Día de Todos los Santos', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2027-12-08', name: 'Inmaculada Concepción', irrenunciable: false, source: 'Gob.cl / LeyChile BCN (Ley 2.977)' },
    { date: '2027-12-25', name: 'Navidad', irrenunciable: true, source: 'Gob.cl / LeyChile BCN (Ley 19.973)' },
  ],
};

export async function listHolidaysByYearAction(year: number) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('chile_national_holidays')
    .select('*')
    .eq('year', year)
    .order('date', { ascending: true });
  if (error) return { success: false as const, error: error.message };
  return { success: true as const, holidays: data || [] };
}

export async function upsertHolidayAction(params: {
  date: string;
  name: string;
  irrenunciable: boolean;
  holidayType: 'national' | 'regional' | 'special';
  regionScope: string;
  source: string;
  notes?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const cleanDate = (params.date || '').trim();
  const cleanName = (params.name || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate) || !cleanName) {
    return { success: false as const, error: 'Fecha (YYYY-MM-DD) y nombre son obligatorios.' };
  }

  const year = Number(cleanDate.slice(0, 4));
  const todayStr = new Date().toISOString().slice(0, 10);
  const admin = createAdminClient();
  const payload = {
    date: cleanDate,
    year,
    name: cleanName,
    irrenunciable: Boolean(params.irrenunciable),
    source: (params.source || 'Gob.cl / LeyChile BCN').trim(),
    reviewed_at: todayStr,
    holiday_type: params.holidayType || 'national',
    region_scope: (params.regionScope || 'NACIONAL').trim() || 'NACIONAL',
    is_active: true,
    notes: params.notes?.trim() || null,
    updated_by: auth.userId,
    updated_at: new Date().toISOString(),
  };

  const { error } = await admin.from('chile_national_holidays').upsert(payload, { onConflict: 'date' });
  if (error) return { success: false as const, error: error.message };
  revalidatePath('/settings/holidays');
  revalidatePath('/attendance');
  return { success: true as const };
}

export async function toggleHolidayActiveAction(params: { date: string; isActive: boolean }) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const { error } = await admin
    .from('chile_national_holidays')
    .update({
      is_active: params.isActive,
      updated_by: auth.userId,
      updated_at: new Date().toISOString(),
    })
    .eq('date', params.date);
  if (error) return { success: false as const, error: error.message };
  revalidatePath('/settings/holidays');
  revalidatePath('/attendance');
  return { success: true as const };
}

export async function loadOfficialHolidaysForYearAction(year: number) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const list = OFFICIAL_CHILE_HOLIDAYS[year];
  if (!list) {
    return { success: false as const, error: `No hay catálogo oficial precargado para el año ${year}.` };
  }
  const todayStr = new Date().toISOString().slice(0, 10);
  const admin = createAdminClient();
  const rows = list.map((h) => ({
    date: h.date,
    year,
    name: h.name,
    irrenunciable: h.irrenunciable,
    source: h.source,
    reviewed_at: todayStr,
    holiday_type: 'national',
    region_scope: 'NACIONAL',
    is_active: true,
  }));
  const { error } = await admin
    .from('chile_national_holidays')
    .upsert(rows, { onConflict: 'date', ignoreDuplicates: true });
  if (error) return { success: false as const, error: error.message };
  revalidatePath('/settings/holidays');
  revalidatePath('/attendance');
  return { success: true as const, count: rows.length };
}
