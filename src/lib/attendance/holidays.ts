import { addDays, format, parseISO } from 'date-fns';
import { chileLocalToUtcDate } from './operational-period';

export type HolidayType = 'national' | 'regional' | 'special';

export interface HolidayCalendarEntry {
  date: string; // YYYY-MM-DD
  year?: number;
  name: string;
  irrenunciable?: boolean;
  holiday_type?: HolidayType;
  region_scope?: string | null;
  is_active?: boolean;
  source?: string;
}

export interface HolidayBreakdownResult {
  holidayWorkedMinutes: number;
  grossHolidayMinutes: number;
  ordinaryOvertimeMinutes: number;
  holidayNames: string[];
  holidayBreakReviewRequired: boolean;
  holidayIncompletePunch: boolean;
  holidayBenefitConcept: 'HORAS_FERIADO_POLITICA_MINERQUIM' | null;
}

function getChileDateFromUtc(dt: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

export function doesHolidayApplyToRegion(
  holiday: Pick<HolidayCalendarEntry, 'holiday_type' | 'region_scope' | 'is_active'>,
  workerRegion?: string | null
): boolean {
  if (holiday.is_active === false) return false;
  const hType = holiday.holiday_type || 'national';
  const scope = (holiday.region_scope || 'NACIONAL').trim().toUpperCase();
  if (hType === 'national' || scope === 'NACIONAL' || scope === 'ALL' || scope === '') {
    return true;
  }
  const wReg = (workerRegion || '').trim().toUpperCase();
  if (!wReg) return false;
  return wReg === scope || wReg.includes(scope) || scope.includes(wReg);
}

/**
 * Calcula minutos efectivamente trabajados durante feriados por día calendario real en America/Santiago.
 * - Divide turnos nocturnos en el límite exacto 00:00 -> 00:00 hora Chile.
 * - Descuenta colación solo cuando es inequívoco (todo el turno en feriado); si hay cruce parcial con colación > 0,
 *   marca `holidayBreakReviewRequired = true` sin inventar horarios de colación.
 * - Evita doble contabilización descontando de las HE ordinarias los minutos post-salida que ya caen dentro del feriado.
 */
export function calculateHolidayWorkedBreakdown(params: {
  actualEntryAt: string | null | undefined;
  actualExitAt: string | null | undefined;
  scheduledEndAt?: string | null | undefined;
  breakMinutes?: number | null;
  status: string;
  holidays: HolidayCalendarEntry[];
  workerRegion?: string | null;
  ordinaryDetectedOvertimeMinutes?: number | null;
}): HolidayBreakdownResult {
  const rawOvertime = Math.max(0, Number(params.ordinaryDetectedOvertimeMinutes || 0));

  if (params.status === 'leave' || params.status === 'day_off') {
    return {
      holidayWorkedMinutes: 0,
      grossHolidayMinutes: 0,
      ordinaryOvertimeMinutes: rawOvertime,
      holidayNames: [],
      holidayBreakReviewRequired: false,
      holidayIncompletePunch: false,
      holidayBenefitConcept: null,
    };
  }

  if (!params.actualEntryAt || !params.actualExitAt) {
    return {
      holidayWorkedMinutes: 0,
      grossHolidayMinutes: 0,
      ordinaryOvertimeMinutes: rawOvertime,
      holidayNames: [],
      holidayBreakReviewRequired: false,
      holidayIncompletePunch: Boolean(params.actualEntryAt || params.actualExitAt),
      holidayBenefitConcept: null,
    };
  }

  const entryDt = new Date(params.actualEntryAt);
  const exitDt = new Date(params.actualExitAt);
  if (Number.isNaN(entryDt.getTime()) || Number.isNaN(exitDt.getTime()) || exitDt.getTime() <= entryDt.getTime()) {
    return {
      holidayWorkedMinutes: 0,
      grossHolidayMinutes: 0,
      ordinaryOvertimeMinutes: rawOvertime,
      holidayNames: [],
      holidayBreakReviewRequired: false,
      holidayIncompletePunch: false,
      holidayBenefitConcept: null,
    };
  }

  const applicableByDate = new Map<string, HolidayCalendarEntry>();
  for (const h of params.holidays || []) {
    if (doesHolidayApplyToRegion(h, params.workerRegion)) {
      applicableByDate.set(h.date, h);
    }
  }

  const startDateCl = getChileDateFromUtc(entryDt);
  const endDateCl = getChileDateFromUtc(exitDt);
  const entryMs = entryDt.getTime();
  const exitMs = exitDt.getTime();
  const grossTotalMinutes = Math.floor((exitMs - entryMs) / 60_000);

  let grossHolidayMinutes = 0;
  const matchedNames: string[] = [];

  let cursor = startDateCl;
  for (let guard = 0; guard < 10; guard++) {
    const nextDay = format(addDays(parseISO(cursor), 1), 'yyyy-MM-dd');
    const dayStartMs = chileLocalToUtcDate(cursor, '00:00:00').getTime();
    const dayEndMs = chileLocalToUtcDate(nextDay, '00:00:00').getTime();

    const segStart = Math.max(entryMs, dayStartMs);
    const segEnd = Math.min(exitMs, dayEndMs);
    if (segEnd > segStart) {
      const holiday = applicableByDate.get(cursor);
      if (holiday) {
        grossHolidayMinutes += Math.floor((segEnd - segStart) / 60_000);
        if (!matchedNames.includes(holiday.name)) matchedNames.push(holiday.name);
      }
    }

    if (cursor >= endDateCl) break;
    cursor = nextDay;
  }

  if (grossHolidayMinutes <= 0) {
    return {
      holidayWorkedMinutes: 0,
      grossHolidayMinutes: 0,
      ordinaryOvertimeMinutes: rawOvertime,
      holidayNames: [],
      holidayBreakReviewRequired: false,
      holidayIncompletePunch: false,
      holidayBenefitConcept: null,
    };
  }

  const rawBreak = Math.max(0, Number(params.breakMinutes || 0));
  const appliedBreakMinutes = rawBreak > 0 && grossTotalMinutes > 240 ? rawBreak : 0;

  let holidayWorkedMinutes = grossHolidayMinutes;
  let holidayBreakReviewRequired = false;

  if (appliedBreakMinutes > 0) {
    if (grossHolidayMinutes >= grossTotalMinutes) {
      holidayWorkedMinutes = Math.max(0, grossHolidayMinutes - appliedBreakMinutes);
    } else {
      // Turno cruza medianoche entre día hábil y feriado con colación > 0: no inventar horario de colación
      holidayBreakReviewRequired = true;
    }
  }

  // Evitar doble contabilización: minutos post-salida que caen en feriado no se duplican en HE ordinarias
  let ordinaryOvertimeMinutes = rawOvertime;
  if (rawOvertime > 0 && params.scheduledEndAt) {
    const schedEndMs = Date.parse(params.scheduledEndAt);
    if (Number.isFinite(schedEndMs) && exitMs > schedEndMs) {
      let postExitHolidayOverlap = 0;
      let otCursor = getChileDateFromUtc(new Date(schedEndMs));
      for (let guard = 0; guard < 10; guard++) {
        const nextDay = format(addDays(parseISO(otCursor), 1), 'yyyy-MM-dd');
        const dayStartMs = chileLocalToUtcDate(otCursor, '00:00:00').getTime();
        const dayEndMs = chileLocalToUtcDate(nextDay, '00:00:00').getTime();
        const segStart = Math.max(schedEndMs, dayStartMs);
        const segEnd = Math.min(exitMs, dayEndMs);
        if (segEnd > segStart && applicableByDate.has(otCursor)) {
          postExitHolidayOverlap += Math.floor((segEnd - segStart) / 60_000);
        }
        if (otCursor >= endDateCl) break;
        otCursor = nextDay;
      }
      ordinaryOvertimeMinutes = Math.max(0, rawOvertime - postExitHolidayOverlap);
    }
  }

  return {
    holidayWorkedMinutes,
    grossHolidayMinutes,
    ordinaryOvertimeMinutes,
    holidayNames: matchedNames,
    holidayBreakReviewRequired,
    holidayIncompletePunch: false,
    holidayBenefitConcept: 'HORAS_FERIADO_POLITICA_MINERQUIM',
  };
}
