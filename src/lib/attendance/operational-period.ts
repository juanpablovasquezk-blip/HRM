import {
  addDays,
  differenceInCalendarDays,
  endOfMonth,
  endOfWeek,
  format,
  parseISO,
  startOfMonth,
  startOfWeek,
} from 'date-fns';

export const CHILE_TIMEZONE = 'America/Santiago';

export interface OperationalPeriod {
  operationalPeriod: string; // YYYY-MM
  periodStart: string; // YYYY-MM-DD (lunes)
  periodEnd: string; // YYYY-MM-DD (domingo)
  weeksCount: 4 | 5;
}

/**
 * Calcula el período operacional vigente en HRM (4 o 5 semanas completas lunes-domingo
 * que cubren el mes calendario).
 */
export function resolveOperationalPeriod(monthKey: string): OperationalPeriod {
  const clean = monthKey.trim().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(clean)) {
    throw new Error(`Período operacional inválido: ${monthKey}`);
  }

  const base = parseISO(`${clean}-01`);
  const start = startOfWeek(startOfMonth(base), { weekStartsOn: 1 });
  const end = endOfWeek(endOfMonth(base), { weekStartsOn: 1 });
  const totalDays = differenceInCalendarDays(end, start) + 1;
  const rawWeeks = Math.round(totalDays / 7);
  const weeksCount: 4 | 5 = rawWeeks <= 4 ? 4 : 5;

  return {
    operationalPeriod: clean,
    periodStart: format(start, 'yyyy-MM-dd'),
    periodEnd: format(end, 'yyyy-MM-dd'),
    weeksCount,
  };
}

export function getCurrentChileDateStr(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CHILE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Convierte una fecha/hora local de Chile (America/Santiago) a instante UTC Date
 * respetando automáticamente horario de verano/invierno (UTC-3 / UTC-4).
 */
export function chileLocalToUtcDate(dateStr: string, timeStr: string): Date {
  const cleanTime = timeStr.trim().length === 5 ? `${timeStr.trim()}:00` : timeStr.trim();
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm, ss] = cleanTime.split(':').map(Number);

  const approxUtc = new Date(Date.UTC(y, m - 1, d, hh, mm, ss || 0));
  const tzParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CHILE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(approxUtc);

  const get = (type: string) => Number(tzParts.find((p) => p.type === type)?.value || '0');
  const renderedHour = get('hour') === 24 ? 0 : get('hour');
  const renderedUtcMillis = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    renderedHour,
    get('minute'),
    get('second')
  );
  const offsetMillis = renderedUtcMillis - approxUtc.getTime();
  return new Date(approxUtc.getTime() - offsetMillis);
}

/**
 * Parsea timestamps de GeoVictoria (`yyyyMMddHHmmss` o ISO) asumiendo America/Santiago
 * cuando no trae offset explícito.
 */
export function parseGeoVictoriaDateTime(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d{14}$/.test(s)) {
    const dateStr = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    const timeStr = `${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
    return chileLocalToUtcDate(dateStr, timeStr);
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) {
    const [dateStr, timePart] = s.split(/[T ]/);
    return chileLocalToUtcDate(dateStr, timePart);
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatChileTime(date: Date | string | null | undefined): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: CHILE_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

export function computeShiftWindowUtc(
  operationalDate: string,
  startTime: string,
  endTime: string
): { startAt: Date; endAt: Date; crossesMidnight: boolean } {
  const startAt = chileLocalToUtcDate(operationalDate, startTime);
  const cleanStart = startTime.trim().slice(0, 8);
  const cleanEnd = endTime.trim().slice(0, 8);
  const crossesMidnight = cleanEnd <= cleanStart;
  const endDateStr = crossesMidnight
    ? format(addDays(parseISO(operationalDate), 1), 'yyyy-MM-dd')
    : operationalDate;
  const endAt = chileLocalToUtcDate(endDateStr, endTime);

  return { startAt, endAt, crossesMidnight };
}
