import { computeShiftWindowUtc } from '../attendance/operational-period';

export interface SmartPollConfig {
  now: Date;
  maxFrequentRetries: number;
  entryLeadMinutes: number;
  exitLeadMinutes: number;
  missingEntryAlertMinutes: number;
  missingExitAlertMinutes: number;
  frequentIntervalMinutes: number;
}

export interface SmartPollInput {
  assignmentId: string;
  personnelId: string;
  operationalDate: string;
  startTime: string;
  endTime: string;
  isDayOff: boolean;
  hasApprovedLeave: boolean;
  hasClosedMonth: boolean;
  hasEntryPunch: boolean;
  hasExitPunch: boolean;
  prevScheduledStartAtIso?: string | null;
  prevScheduledEndAtIso?: string | null;
  prevFrequentRetriesUsed?: number;
  prevLastSuccessfulPollAtIso?: string | null;
  config: SmartPollConfig;
}

export type PollPhase =
  | 'skipped_non_working'
  | 'completed_both'
  | 'before_entry_window'
  | 'entry_window'
  | 'entry_missing_retry'
  | 'mid_shift_paused'
  | 'exit_window'
  | 'exit_missing_retry'
  | 'retries_exhausted_general_only';

export interface SmartPollDecision {
  shouldPollNow: boolean;
  phase: PollPhase;
  scheduledStartAt: Date;
  scheduledEndAt: Date;
  scheduleChanged: boolean;
  effectiveRetriesUsed: number;
  incrementRetryOnMiss: boolean;
  nextPollAt: Date | null;
}

export function evaluateAssignmentPollNeed(input: SmartPollInput): SmartPollDecision {
  const { startAt: scheduledStartAt, endAt: scheduledEndAt } = computeShiftWindowUtc(
    input.operationalDate,
    input.startTime,
    input.endTime
  );

  const scheduleChanged = Boolean(
    (input.prevScheduledStartAtIso &&
      new Date(input.prevScheduledStartAtIso).getTime() !== scheduledStartAt.getTime()) ||
      (input.prevScheduledEndAtIso &&
        new Date(input.prevScheduledEndAtIso).getTime() !== scheduledEndAt.getTime())
  );

  const effectiveRetriesUsed = scheduleChanged ? 0 : Math.max(0, input.prevFrequentRetriesUsed ?? 0);

  if (input.isDayOff || input.hasApprovedLeave || input.hasClosedMonth) {
    return {
      shouldPollNow: false,
      phase: 'skipped_non_working',
      scheduledStartAt,
      scheduledEndAt,
      scheduleChanged,
      effectiveRetriesUsed,
      incrementRetryOnMiss: false,
      nextPollAt: null,
    };
  }

  if (input.hasEntryPunch && input.hasExitPunch) {
    return {
      shouldPollNow: false,
      phase: 'completed_both',
      scheduledStartAt,
      scheduledEndAt,
      scheduleChanged,
      effectiveRetriesUsed,
      incrementRetryOnMiss: false,
      nextPollAt: null,
    };
  }

  const nowMs = input.config.now.getTime();
  const startMs = scheduledStartAt.getTime();
  const endMs = scheduledEndAt.getTime();
  const entryLeadMs = input.config.entryLeadMinutes * 60_000;
  const exitLeadMs = input.config.exitLeadMinutes * 60_000;
  const entryGraceMs = startMs + input.config.missingEntryAlertMinutes * 60_000;
  const exitGraceMs = endMs + input.config.missingExitAlertMinutes * 60_000;
  const stepMs = Math.max(1, input.config.frequentIntervalMinutes) * 60_000;

  const entryPollStartMs = startMs - entryLeadMs;
  const exitPollStartMs = endMs - exitLeadMs;

  if (!input.hasEntryPunch) {
    if (nowMs < entryPollStartMs) {
      return {
        shouldPollNow: false,
        phase: 'before_entry_window',
        scheduledStartAt,
        scheduledEndAt,
        scheduleChanged,
        effectiveRetriesUsed,
        incrementRetryOnMiss: false,
        nextPollAt: new Date(entryPollStartMs),
      };
    }

    if (nowMs <= entryGraceMs) {
      return {
        shouldPollNow: true,
        phase: 'entry_window',
        scheduledStartAt,
        scheduledEndAt,
        scheduleChanged,
        effectiveRetriesUsed,
        incrementRetryOnMiss: false,
        nextPollAt: new Date(nowMs + stepMs),
      };
    }

    if (effectiveRetriesUsed < input.config.maxFrequentRetries) {
      return {
        shouldPollNow: true,
        phase: 'entry_missing_retry',
        scheduledStartAt,
        scheduledEndAt,
        scheduleChanged,
        effectiveRetriesUsed,
        incrementRetryOnMiss: true,
        nextPollAt: new Date(nowMs + stepMs),
      };
    }

    // Si agotó reintentos de entrada pero se acerca la salida, reanudar para salida
    if (nowMs >= exitPollStartMs && nowMs <= exitGraceMs) {
      return {
        shouldPollNow: true,
        phase: 'exit_window',
        scheduledStartAt,
        scheduledEndAt,
        scheduleChanged,
        effectiveRetriesUsed,
        incrementRetryOnMiss: false,
        nextPollAt: new Date(nowMs + stepMs),
      };
    }

    return {
      shouldPollNow: false,
      phase: 'retries_exhausted_general_only',
      scheduledStartAt,
      scheduledEndAt,
      scheduleChanged,
      effectiveRetriesUsed,
      incrementRetryOnMiss: false,
      nextPollAt: nowMs < exitPollStartMs ? new Date(exitPollStartMs) : null,
    };
  }

  // Ya tiene entrada, falta salida
  if (nowMs < exitPollStartMs) {
    return {
      shouldPollNow: false,
      phase: 'mid_shift_paused',
      scheduledStartAt,
      scheduledEndAt,
      scheduleChanged,
      effectiveRetriesUsed,
      incrementRetryOnMiss: false,
      nextPollAt: new Date(exitPollStartMs),
    };
  }

  if (nowMs <= exitGraceMs) {
    return {
      shouldPollNow: true,
      phase: 'exit_window',
      scheduledStartAt,
      scheduledEndAt,
      scheduleChanged,
      effectiveRetriesUsed,
      incrementRetryOnMiss: false,
      nextPollAt: new Date(nowMs + stepMs),
    };
  }

  if (effectiveRetriesUsed < input.config.maxFrequentRetries) {
    return {
      shouldPollNow: true,
      phase: 'exit_missing_retry',
      scheduledStartAt,
      scheduledEndAt,
      scheduleChanged,
      effectiveRetriesUsed,
      incrementRetryOnMiss: true,
      nextPollAt: new Date(nowMs + stepMs),
    };
  }

  return {
    shouldPollNow: false,
    phase: 'retries_exhausted_general_only',
    scheduledStartAt,
    scheduledEndAt,
    scheduleChanged,
    effectiveRetriesUsed,
    incrementRetryOnMiss: false,
    nextPollAt: null,
  };
}
