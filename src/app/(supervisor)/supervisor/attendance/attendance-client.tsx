'use client';

import React, { useState, useTransition, useMemo, useCallback } from 'react';
import { updateAttendance, updateAssignmentShift } from '../../actions';
import {
  validateTardinessAction,
  authorizeEarlyExitAction,
  classifyIncidentAction,
  uploadAbsenceJustificationByStaffAction,
} from '@/app/(dashboard)/attendance/actions';
import { Badge } from '@/components/ui/badge';
import {
  CheckCircle2,
  XCircle,
  CalendarDays,
  Search,
  ChevronRight,
  ChevronDown,
  X,
  Briefcase,
  Clock
} from 'lucide-react';
import { toast } from 'sonner';
import { format, addDays, subDays } from 'date-fns';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { es } from 'date-fns/locale';

function fmtTime24h(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

type MobileSummaryFilter =
  | 'all'
  | 'present_op'
  | 'absent'
  | 'complete_punch'
  | 'missing_entry'
  | 'missing_exit'
  | 'late_pending';

interface SupervisorShift {
  id: string;
  name: string;
  start_time?: string | null;
  end_time?: string | null;
}

interface SupervisorAssignment {
  id: string;
  personnel_id: string;
  is_extra?: boolean | null;
  attendance_status?: string | null;
  attendance_comment?: string | null;
  attendance_updated_by?: string | null;
  personnel?: { first_name?: string | null; last_name_father?: string | null; last_name_mother?: string | null } | null;
  area?: { name?: string | null } | null;
  position?: { name?: string | null } | null;
  shift?: SupervisorShift | null;
}

interface SupervisorPlanningData {
  date: string;
  assignments: SupervisorAssignment[];
  shifts?: SupervisorShift[];
}

interface SupervisorControlRecord {
  id: string;
  personnel_id?: string | null;
  shift_assignment_id?: string | null;
  status?: string | null;
  effective_status?: string | null;
  actual_entry_at?: string | null;
  actual_exit_at?: string | null;
  interpreted_entry_at?: string | null;
  interpreted_exit_at?: string | null;
  rectified_entry_at?: string | null;
  rectified_exit_at?: string | null;
  entry_interpretation_status?: string | null;
  exit_interpretation_status?: string | null;
  scheduled_end_at?: string | null;
  tardiness_minutes?: number | null;
  raw_tardiness_minutes?: number | null;
  authorized_tardiness_minutes?: number | null;
  pending_tardiness_minutes?: number | null;
  early_exit_minutes?: number | null;
  early_exit_authorized?: boolean | null;
  is_transport_justified?: boolean | null;
  has_entry_omission?: boolean | null;
  has_exit_omission?: boolean | null;
  is_operational_presence?: boolean | null;
  incident_type?: string | null;
  incident_status?: string | null;
}

export default function AttendanceClient({
  initialData,
  controlRecords = [],
  actorPersonnelId = null,
  actorLabel = 'Supervisor',
  userRole = 'SUPERVISOR',
}: {
  initialData: SupervisorPlanningData;
  controlRecords?: SupervisorControlRecord[];
  actorPersonnelId?: string | null;
  actorLabel?: string;
  userRole?: string;
}) {
  const router = useRouter();
  const [data, setData] = useState<SupervisorPlanningData>(initialData);
  const [mountNowMs] = useState(() => Date.now());
  const [isPending, startTransition] = useTransition();
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedArea, setSelectedArea] = useState<string | null>(null);
  const [shiftMode, setShiftMode] = useState<'extras' | 'all'>('all');
  const [summaryFilter, setSummaryFilter] = useState<MobileSummaryFilter>('all');
  const [detailAsg, setDetailAsg] = useState<SupervisorAssignment | null>(null);
  const [detailMode, setDetailMode] = useState<'menu' | 'tardiness' | 'omission' | 'early_exit' | 'classify' | 'doc'>('menu');
  const [detailLateAll, setDetailLateAll] = useState(true);
  const [detailLateMins, setDetailLateMins] = useState(0);
  const [detailObs, setDetailObs] = useState('');
  const [detailOmissionReason, setDetailOmissionReason] = useState<'forgot_punch' | 'phone_issue' | 'geovictoria_failure' | 'clock_classification_error' | 'other_justified' | 'unexcused_omission'>('forgot_punch');
  const [detailEntryTime, setDetailEntryTime] = useState('');
  const [detailExitTime, setDetailExitTime] = useState('');
  const [detailDocFile, setDetailDocFile] = useState<File | null>(null);
  const [detailDocType, setDetailDocType] = useState<'medical_attention_certificate' | 'other_justified_support'>('medical_attention_certificate');
  const [isDatePickerOpen, setIsDatePickerOpen] = useState(false);
  const [selectedDateInput, setSelectedDateInput] = useState(data.date);
  const [absentTargetId, setAbsentTargetId] = useState<string | null>(null);
  const [absentReason, setAbsentReason] = useState<'called_sick' | 'other_notice' | 'unexcused_no_notice' | 'pending_confirmation'>('called_sick');
  const [absentComment, setAbsentComment] = useState('');

  const isFutureDate = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const target = new Date(data.date + 'T12:00:00');
    target.setHours(0, 0, 0, 0);
    return target > today;
  }, [data.date]);

  // Get unique areas for filter
  const areas = useMemo(() => {
    const unique = new Set(data.assignments.map((a) => a.area?.name).filter(Boolean));
    return Array.from(unique).sort() as string[];
  }, [data.assignments]);

  // Statistics (focused on active mode: Turnos Extras by default)
  const modeAssignments = useMemo(() => {
    if (shiftMode === 'extras') {
      return data.assignments.filter((a) => Boolean(a.is_extra));
    }
    return data.assignments;
  }, [data.assignments, shiftMode]);

  const controlByAsgId = useMemo(() => {
    const map = new Map<string, SupervisorControlRecord>();
    for (const r of controlRecords) {
      if (r.shift_assignment_id) map.set(r.shift_assignment_id, r);
      if (r.personnel_id && !map.has(`p:${r.personnel_id}`)) map.set(`p:${r.personnel_id}`, r);
    }
    return map;
  }, [controlRecords]);

  const getControlForAsg = useCallback(
    (asg: SupervisorAssignment) =>
      controlByAsgId.get(asg.id) || controlByAsgId.get(`p:${asg.personnel_id}`) || null,
    [controlByAsgId]
  );

  const isShiftInProgress = useCallback(
    (rec: SupervisorControlRecord | null, asg: SupervisorAssignment) => {
      if (!rec?.scheduled_end_at && !asg?.shift?.end_time) return false;
      const endMs = rec?.scheduled_end_at ? Date.parse(rec.scheduled_end_at) : NaN;
      return Number.isFinite(endMs) && endMs > mountNowMs;
    },
    [mountNowMs]
  );

  const stats = useMemo(() => {
    const total = modeAssignments.length;
    if (isFutureDate) {
      return {
        total,
        presentCount: 0,
        absentCount: 0,
        completePunch: 0,
        missingEntry: 0,
        missingExit: 0,
        latePending: 0,
        percent: 0,
      };
    }
    let absentCount = 0;
    let completePunch = 0;
    let missingEntry = 0;
    let missingExit = 0;
    let latePending = 0;

    for (const a of modeAssignments) {
      const rec = getControlForAsg(a);
      const eff = rec?.effective_status || rec?.status;
      if (a.attendance_status === 'absent' || eff === 'absent' || eff === 'leave') {
        absentCount += 1;
        continue;
      }
      const hasEntry = Boolean(rec?.rectified_entry_at || rec?.interpreted_entry_at || rec?.actual_entry_at);
      const hasExit = Boolean(rec?.rectified_exit_at || rec?.interpreted_exit_at || rec?.actual_exit_at);
      const hasEntryOm = Boolean(rec?.has_entry_omission) || (!hasEntry && (eff === 'missing_entry' || eff === 'missing_both'));
      const hasExitOm = Boolean(rec?.has_exit_omission) || (!hasExit && !isShiftInProgress(rec, a) && (eff === 'missing_exit' || eff === 'missing_both' || hasEntry));
      if (hasEntry && hasExit) completePunch += 1;
      else if (!hasEntry && hasEntryOm) missingEntry += 1;
      if (hasExitOm) {
        missingExit += 1;
      }
      const pendLate = Number(rec?.pending_tardiness_minutes ?? rec?.tardiness_minutes ?? 0);
      if (pendLate > 0 && rec?.incident_status !== 'admin_resolved' && rec?.incident_status !== 'dismissed') {
        latePending += 1;
      }
    }

    const presentCount = Math.max(0, total - absentCount);
    return {
      total,
      presentCount,
      absentCount,
      completePunch,
      missingEntry,
      missingExit,
      latePending,
      percent: 100,
    };
  }, [modeAssignments, isFutureDate, getControlForAsg, isShiftInProgress]);

  // Grouped and Filtered data: Area -> Shift -> Position
  const groupedData = useMemo(() => {
    const filtered = modeAssignments.filter((asg) => {
      const fullName = `${asg.personnel?.first_name} ${asg.personnel?.last_name_father} ${asg.personnel?.last_name_mother || ''}`.toLowerCase();
      const matchesSearch = fullName.includes(searchTerm.toLowerCase());
      const matchesArea = !selectedArea || asg.area?.name === selectedArea;
      if (!matchesSearch || !matchesArea) return false;
      if (summaryFilter === 'all' || isFutureDate) return true;

      const rec = getControlForAsg(asg);
      const eff = rec?.effective_status || rec?.status;
      const isAbs = asg.attendance_status === 'absent' || eff === 'absent' || eff === 'leave';
      if (summaryFilter === 'absent') return isAbs;
      if (summaryFilter === 'present_op') return !isAbs;
      const hasEntry = Boolean(rec?.rectified_entry_at || rec?.interpreted_entry_at || rec?.actual_entry_at);
      const hasExit = Boolean(rec?.rectified_exit_at || rec?.interpreted_exit_at || rec?.actual_exit_at);
      if (summaryFilter === 'complete_punch') return !isAbs && hasEntry && hasExit;
      if (summaryFilter === 'missing_entry') return !isAbs && !hasEntry && (Boolean(rec?.has_entry_omission) || eff === 'missing_entry' || eff === 'missing_both');
      if (summaryFilter === 'missing_exit') return !isAbs && !hasExit && !isShiftInProgress(rec, asg) && (Boolean(rec?.has_exit_omission) || eff === 'missing_exit' || eff === 'missing_both' || hasEntry);
      if (summaryFilter === 'late_pending') {
        const pendLate = Number(rec?.pending_tardiness_minutes ?? rec?.tardiness_minutes ?? 0);
        return !isAbs && pendLate > 0 && rec?.incident_status !== 'admin_resolved' && rec?.incident_status !== 'dismissed';
      }
      return true;
    });

    // 1. Sort filtered data by name first
    filtered.sort((a, b) => {
      const nameA = `${a.personnel?.first_name} ${a.personnel?.last_name_father}`.toLowerCase();
      const nameB = `${b.personnel?.first_name} ${b.personnel?.last_name_father}`.toLowerCase();
      return nameA.localeCompare(nameB);
    });

    // 2. Hierarchical Grouping
    const groups: Record<string, Record<string, Record<string, SupervisorAssignment[]>>> = {};
    
    const sortedAreas = Array.from(new Set(filtered.map((a) => (a.area?.name as string) || 'SIN ÁREA'))).sort() as string[];

    sortedAreas.forEach((areaName: string) => {
      groups[areaName] = {};
      const areaAssignments = filtered.filter((a) => (a.area?.name || 'SIN ÁREA') === areaName);
      
      const uniqueShifts = Array.from(new Set(areaAssignments.map((a) => (a.shift?.name as string) || 'SIN TURNO')));
      const sortedShifts = (uniqueShifts as string[]).sort((a: string, b: string) => {
        const shiftA = areaAssignments.find((asg) => (asg.shift?.name || 'SIN TURNO') === a)?.shift;
        const shiftB = areaAssignments.find((asg) => (asg.shift?.name || 'SIN TURNO') === b)?.shift;
        return (shiftA?.start_time || '').localeCompare(shiftB?.start_time || '');
      });

      sortedShifts.forEach((shiftName: string) => {
        groups[areaName][shiftName] = {};
        const shiftAssignments = areaAssignments.filter((a) => (a.shift?.name || 'SIN TURNO') === shiftName);
        
        // Group by Position
        const sortedPositions = Array.from(new Set(shiftAssignments.map((a) => (a.position?.name as string) || 'SIN CARGO'))).sort() as string[];
        
        sortedPositions.forEach((posName: string) => {
          groups[areaName][shiftName][posName] = shiftAssignments.filter((a) => (a.position?.name || 'SIN CARGO') === posName);
        });
      });
    });

    return groups;
  }, [modeAssignments, searchTerm, selectedArea, summaryFilter, isFutureDate, getControlForAsg, isShiftInProgress]);

  const submitAttendanceUpdate = (
    id: string,
    status: 'present' | 'absent',
    comment?: string,
    absenceReason?: 'called_sick' | 'other_notice' | 'unexcused_no_notice' | 'pending_confirmation'
  ) => {
    startTransition(async () => {
      const res = await updateAttendance(id, status, comment, undefined, { absenceReason });
      if (res.success) {
        toast.success(`${status === 'present' ? 'Presente' : 'Ausente'}`);
        const warnBonus = (res as { bonusWarning?: string }).bonusWarning;
        if (warnBonus) {
          toast.warning(warnBonus, { duration: 8000 });
        }
        if ((res as { syncWarning?: string }).syncWarning) {
          toast.warning((res as { syncWarning?: string }).syncWarning, { duration: 8000 });
        }
        setData((prev) => ({
          ...prev,
          assignments: prev.assignments.map((a) =>
            a.id === id
              ? {
                  ...a,
                  attendance_status: status,
                  attendance_comment: status === 'absent' ? (comment || null) : null,
                  attendance_updated_by: 'Tú',
                }
              : a
          ),
        }));
      } else {
        toast.error(res.error || 'Error al actualizar');
      }
    });
  };

  const handleStatusChange = (id: string, status: 'present' | 'absent') => {
    if (status === 'absent') {
      setAbsentTargetId(id);
      setAbsentReason('called_sick');
      setAbsentComment('');
      return;
    }
    submitAttendanceUpdate(id, 'present');
  };

  const handleDateChange = (newDate: string) => {
    router.push(`/supervisor/attendance?date=${newDate}`);
  };

  const handleShiftChange = (assignmentId: string, newShiftId: string) => {
    startTransition(async () => {
      const res = await updateAssignmentShift(assignmentId, newShiftId);
      if (res.success) {
        toast.success("Horario actualizado");
        setData((prev) => ({
          ...prev,
          assignments: prev.assignments.map((a) =>
            a.id === assignmentId ? { ...a, shift: initialData.shifts?.find((s) => s.id === newShiftId) || null } : a
          )
        }));
      } else {
        toast.error(res.error || "Error al cambiar horario");
      }
    });
  };

  return (
    <div className="min-h-screen bg-slate-50 pb-24">
      {/* Sticky Header */}
      <div className="sticky top-0 z-20 bg-white border-b border-slate-200 shadow-sm">
        <div className="p-4 space-y-4 max-w-lg mx-auto">
          {/* Top Bar */}
          <div className="flex items-center justify-between">
            <h1 className="text-xl font-black text-slate-900 tracking-tight">Asistencia</h1>
            <div className="flex items-center gap-2">
              <button 
                onClick={() => handleDateChange(format(subDays(new Date(data.date + 'T12:00:00'), 1), 'yyyy-MM-dd'))}
                className="h-8 w-8 bg-slate-100 rounded-xl flex items-center justify-center text-slate-400"
              >
                <ChevronRight className="h-4 w-4 rotate-180" />
              </button>
              <button 
                type="button"
                onClick={() => {
                  setSelectedDateInput(data.date);
                  setIsDatePickerOpen(true);
                }}
                className="flex items-center gap-1.5 text-slate-900 text-[10px] font-black uppercase tracking-widest bg-orange-100 hover:bg-orange-200 active:scale-95 transition-all px-3 py-1.5 rounded-full cursor-pointer shadow-xs select-none"
                title="Toca para seleccionar fecha"
              >
                <CalendarDays className="h-3.5 w-3.5 text-orange-600 shrink-0" />
                <span>
                  {format(new Date(data.date + 'T12:00:00'), "eee d MMMM", { locale: es }).replace(/\./g, '')}
                </span>
                <ChevronDown className="h-3 w-3 text-orange-500 shrink-0 -ml-0.5" />
              </button>
              <button 
                onClick={() => handleDateChange(format(addDays(new Date(data.date + 'T12:00:00'), 1), 'yyyy-MM-dd'))}
                className="h-8 w-8 bg-slate-100 rounded-xl flex items-center justify-center text-slate-400"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-1.5 max-w-full">
            <Link
              href={`/supervisor/attendance/control?tab=extensions&date=${data.date}`}
              className="text-center rounded-xl bg-slate-50 border border-slate-200 px-1.5 py-2 text-[10px] font-bold text-slate-700 hover:border-orange-300 truncate"
            >
              Extensiones
            </Link>
            <Link
              href={`/supervisor/attendance/control?tab=early_exit&date=${data.date}`}
              className="text-center rounded-xl bg-slate-50 border border-slate-200 px-1.5 py-2 text-[10px] font-bold text-slate-700 hover:border-orange-300 truncate"
            >
              Salidas
            </Link>
            <Link
              href={`/supervisor/attendance/control?tab=justifications&date=${data.date}`}
              className="text-center rounded-xl bg-slate-50 border border-slate-200 px-1.5 py-2 text-[10px] font-bold text-slate-700 hover:border-orange-300 truncate"
            >
              Respaldos
            </Link>
            <Link
              href="/supervisor/disciplinary"
              className="text-center rounded-xl bg-indigo-50 border border-indigo-200 px-1.5 py-2 text-[10px] font-bold text-indigo-700 hover:border-indigo-400 truncate"
            >
              Disciplina
            </Link>
          </div>

          {/* Date Picker Modal */}
          {isDatePickerOpen && (
            <div 
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
              onClick={() => setIsDatePickerOpen(false)}
            >
              <div 
                className="bg-white rounded-2xl w-full max-w-sm shadow-2xl border border-slate-100 overflow-hidden flex flex-col"
                onClick={(e) => e.stopPropagation()}
              >
                {/* Modal Header */}
                <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
                  <div className="flex items-center gap-2">
                    <CalendarDays className="h-5 w-5 text-orange-600" />
                    <h3 className="font-black text-slate-900 text-sm tracking-tight uppercase">
                      Seleccionar Fecha
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsDatePickerOpen(false)}
                    className="h-8 w-8 rounded-full bg-slate-100 hover:bg-slate-200 active:scale-90 flex items-center justify-center text-slate-400 hover:text-slate-700 transition-colors"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="p-5 space-y-4">
                  {/* Quick Shortcuts */}
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                      Accesos Rápidos
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const todayIso = format(new Date(), 'yyyy-MM-dd');
                          handleDateChange(todayIso);
                          setIsDatePickerOpen(false);
                        }}
                        className="py-2.5 px-1 text-xs font-bold rounded-xl bg-orange-50 hover:bg-orange-100 text-orange-700 active:scale-95 transition-all border border-orange-200/60 flex flex-col items-center"
                      >
                        <span className="font-black">Hoy</span>
                        <span className="text-[9px] font-medium text-orange-600/80">
                          {format(new Date(), 'd MMM', { locale: es })}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const yesterdayIso = format(subDays(new Date(), 1), 'yyyy-MM-dd');
                          handleDateChange(yesterdayIso);
                          setIsDatePickerOpen(false);
                        }}
                        className="py-2.5 px-1 text-xs font-bold rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 active:scale-95 transition-all flex flex-col items-center"
                      >
                        <span className="font-black">Ayer</span>
                        <span className="text-[9px] font-medium text-slate-500">
                          {format(subDays(new Date(), 1), 'd MMM', { locale: es })}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const tomorrowIso = format(addDays(new Date(), 1), 'yyyy-MM-dd');
                          handleDateChange(tomorrowIso);
                          setIsDatePickerOpen(false);
                        }}
                        className="py-2.5 px-1 text-xs font-bold rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 active:scale-95 transition-all flex flex-col items-center"
                      >
                        <span className="font-black">Mañana</span>
                        <span className="text-[9px] font-medium text-slate-500">
                          {format(addDays(new Date(), 1), 'd MMM', { locale: es })}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* Custom Date Input */}
                  <div className="space-y-1.5 pt-2 border-t border-slate-100">
                    <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">
                      Elegir Fecha Específica
                    </label>
                    <input
                      type="date"
                      value={selectedDateInput}
                      onChange={(e) => setSelectedDateInput(e.target.value)}
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-base font-bold text-slate-900 outline-none focus:ring-2 focus:ring-orange-500 focus:border-transparent cursor-pointer"
                    />
                  </div>

                  {/* Action Button */}
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedDateInput) {
                        handleDateChange(selectedDateInput);
                        setIsDatePickerOpen(false);
                      }
                    }}
                    className="w-full py-3 bg-orange-600 hover:bg-orange-700 active:scale-98 text-white text-xs font-black uppercase tracking-wider rounded-xl shadow-md shadow-orange-500/20 transition-all flex items-center justify-center gap-2"
                  >
                    <CalendarDays className="h-4 w-4" />
                    <span>Ver Asistencia</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Mode Selector: Turnos Extras (default) vs Todos */}
          <div className="flex flex-col gap-1.5">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setShiftMode('extras')}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition-all ${
                  shiftMode === 'extras'
                    ? 'bg-orange-600 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                Turnos Extras ({data.assignments.filter((a) => Boolean(a.is_extra)).length})
              </button>
              <button
                type="button"
                onClick={() => setShiftMode('all')}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition-all ${
                  shiftMode === 'all'
                    ? 'bg-slate-800 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                Todos los Turnos ({data.assignments.length})
              </button>
            </div>
            <p className="text-[11px] text-slate-500 leading-tight">
              {shiftMode === 'extras'
                ? 'Control operacional de turnos extras: presentes por defecto salvo inasistencia informada. Conserva marcaciones GeoVictoria.'
                : 'Los turnos ordinarios utilizan marcaciones importadas desde GeoVictoria y se regularizan en Control de Asistencia.'}
            </p>
          </div>

          {/* Interactive 6-indicator summary filter */}
          <div className="space-y-1.5">
            <div className="flex justify-between items-center">
              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Resumen Interactivo</p>
              {summaryFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSummaryFilter('all')}
                  className="text-[10px] font-bold text-orange-600 underline"
                >
                  Ver todos
                </button>
              )}
            </div>
            {isFutureDate ? (
              <div className="rounded-xl bg-slate-100 px-3 py-2 text-[10px] font-bold uppercase tracking-widest text-slate-500">
                Programación Futura ({stats.total} turnos)
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { key: 'present_op' as const, label: 'Presentes op.', val: stats.presentCount, cls: 'bg-emerald-50 border-emerald-200 text-emerald-700' },
                  { key: 'absent' as const, label: 'Ausentes', val: stats.absentCount, cls: 'bg-red-50 border-red-200 text-red-700' },
                  { key: 'complete_punch' as const, label: 'Marca completa', val: stats.completePunch, cls: 'bg-sky-50 border-sky-200 text-sky-700' },
                  { key: 'missing_entry' as const, label: 'Sin entrada', val: stats.missingEntry, cls: 'bg-amber-50 border-amber-200 text-amber-800' },
                  { key: 'missing_exit' as const, label: 'Sin salida', val: stats.missingExit, cls: 'bg-amber-50 border-amber-200 text-amber-800' },
                  { key: 'late_pending' as const, label: 'Atrasos pend.', val: stats.latePending, cls: 'bg-rose-50 border-rose-200 text-rose-700' },
                ].map((kpi) => {
                  const active = summaryFilter === kpi.key;
                  return (
                    <button
                      key={kpi.key}
                      type="button"
                      onClick={() => setSummaryFilter((prev) => (prev === kpi.key ? 'all' : kpi.key))}
                      className={`rounded-xl border px-2 py-1.5 text-left transition-all ${kpi.cls} ${active ? 'ring-2 ring-slate-900' : ''}`}
                    >
                      <div className="text-[9px] font-bold uppercase leading-tight truncate">{kpi.label}</div>
                      <div className="text-sm font-black leading-tight">{kpi.val}</div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Search */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
            <input 
              type="text"
              placeholder="Buscar por nombre o apellido..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-3 rounded-xl bg-slate-50 border-none text-sm font-medium focus:ring-2 focus:ring-slate-900 outline-none"
            />
          </div>

          {/* Area Filters - Improved Wrap Layout */}
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              onClick={() => setSelectedArea(null)}
              className={`px-3 py-2 rounded-xl text-[9px] font-black uppercase tracking-widest transition-all
                ${!selectedArea ? 'bg-slate-900 text-white shadow-lg shadow-slate-200' : 'bg-white text-slate-400 border border-slate-100'}
              `}
            >
              Todos
            </button>
            {areas.map((area) => (
              <button
                key={area}
                onClick={() => setSelectedArea(area)}
                className={`px-3 py-2 rounded-xl text-[9px] font-black uppercase tracking-widest transition-all
                  ${selectedArea === area ? 'bg-slate-900 text-white shadow-lg shadow-slate-200' : 'bg-white text-slate-400 border border-slate-100'}
                `}
              >
                {area}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Hierarchical Grouped List */}
      <div className="p-4 space-y-10 max-w-lg mx-auto">
        {Object.entries(groupedData).map(([areaName, shifts]) => (
          <div key={areaName} className="space-y-6">
            {/* Area Title */}
            <div className="flex items-center justify-between gap-4">
              <div className="h-px bg-slate-200 flex-1"></div>
              <h2 className="text-[12px] font-black text-slate-900 uppercase tracking-[0.25em]">{areaName}</h2>
              <div className="h-px bg-slate-200 flex-1"></div>
            </div>

            {Object.entries(shifts).map(([shiftName, positions]) => (
              <div key={shiftName} className="space-y-4 bg-white/50 p-4 rounded-[2rem] border border-slate-100/50">
                {/* Shift Subtitle */}
                <div className="flex items-center gap-2 px-1">
                  <Badge className="bg-slate-900 text-white text-[9px] font-black rounded-lg px-2">
                    {shiftName}
                  </Badge>
                  <div className="h-px bg-slate-100 flex-1"></div>
                </div>

                {Object.entries(positions).map(([posName, assignments]) => (
                  <div key={posName} className="space-y-2">
                    {/* Position Label */}
                    <p className="text-[9px] font-black text-slate-400 uppercase tracking-widest flex items-center gap-2 px-2">
                      <Briefcase className="h-3 w-3 text-slate-300" />
                      {posName}
                      <span className="ml-auto text-[8px] opacity-50">({assignments.length})</span>
                    </p>

                    {/* Person Item */}
                    <div className="space-y-1.5">
                      {assignments.map((asg) => {
                        const rec = getControlForAsg(asg);
                        const effStatus = rec?.effective_status || rec?.status;
                        const isAbs = !isFutureDate && (asg.attendance_status === 'absent' || effStatus === 'absent' || effStatus === 'leave');
                        const hasEntry = Boolean(rec?.rectified_entry_at || rec?.interpreted_entry_at || rec?.actual_entry_at);
                        const hasExit = Boolean(rec?.rectified_exit_at || rec?.interpreted_exit_at || rec?.actual_exit_at);
                        const hasInterpreted = rec?.entry_interpretation_status === 'interpreted' || rec?.exit_interpretation_status === 'interpreted';
                        const hasAmbiguous = rec?.entry_interpretation_status === 'ambiguous' || rec?.exit_interpretation_status === 'ambiguous';
                        const inProgress = isShiftInProgress(rec, asg);
                        const rawLate = Math.max(0, Number(rec?.raw_tardiness_minutes ?? rec?.tardiness_minutes ?? 0));
                        const authLate = Math.max(0, Number(rec?.authorized_tardiness_minutes ?? 0));
                        const isTransportJust = Boolean(rec?.is_transport_justified || rec?.incident_type === 'transport_delay');
                        const unauthLate = isTransportJust
                          ? 0
                          : Math.max(0, Number(rec?.tardiness_minutes ?? Math.max(0, rawLate - authLate)));
                        const isVisuallyPresent = !isFutureDate && !isAbs;
                        const isVisuallyAbsent = !isFutureDate && isAbs;
                        const schedStart = asg.shift?.start_time ? String(asg.shift.start_time).slice(0, 5) : '—';
                        const punchLabel = isAbs
                          ? effStatus === 'leave'
                            ? 'Ausencia aprobada'
                            : 'Ausencia informada'
                          : hasEntry && hasExit
                          ? 'Marcación completa'
                          : hasEntry && inProgress
                          ? 'Jornada en curso'
                          : !hasEntry && rec
                          ? 'Sin entrada (omisión)'
                          : !hasExit && hasEntry
                          ? 'Sin salida (omisión)'
                          : 'Presencia operacional';

                        return (
                        <div 
                          key={asg.id} 
                          className={`flex items-center justify-between p-3 rounded-2xl transition-all duration-300 border
                            ${isFutureDate ? 'bg-white border-slate-100 opacity-80' : 
                               isAbs ? 'bg-red-50 border-red-100' : 'bg-emerald-50 border-emerald-100'}
                          `}
                        >
                          <div
                            className="flex-1 min-w-0 pr-3 cursor-pointer"
                            onClick={() => {
                              if (isFutureDate) return;
                              setDetailAsg(asg);
                              setDetailMode('menu');
                              setDetailLateAll(true);
                              setDetailLateMins(unauthLate || rawLate);
                              setDetailObs('');
                              setDetailEntryTime(schedStart !== '—' ? schedStart : '');
                              setDetailExitTime(asg.shift?.end_time ? String(asg.shift.end_time).slice(0, 5) : '');
                            }}
                          >
                            <p className={`text-xs font-black uppercase tracking-tight truncate
                              ${isFutureDate ? 'text-slate-400' : 
                                isAbs ? 'text-red-700' : 'text-emerald-700'}
                            `}>
                              {asg.personnel?.first_name} {asg.personnel?.last_name_father}
                            </p>

                            {!isFutureDate && (
                              <div className="mt-1 space-y-0.5 text-[10px] text-slate-600">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono">
                                  <span>Prog: {schedStart}</span>
                                  <span>Ent: {fmtTime24h(rec?.rectified_entry_at || rec?.interpreted_entry_at || rec?.actual_entry_at)}</span>
                                  <span>Sal: {fmtTime24h(rec?.rectified_exit_at || rec?.interpreted_exit_at || rec?.actual_exit_at)}</span>
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className={`px-1.5 py-0.5 rounded font-bold text-[9px] ${isAbs ? 'bg-red-100 text-red-700' : hasAmbiguous ? 'bg-amber-100 text-amber-800' : hasEntry && hasExit ? 'bg-emerald-100 text-emerald-800' : inProgress ? 'bg-slate-100 text-slate-600' : 'bg-red-100 text-red-700'}`}>
                                    {punchLabel}
                                  </span>
                                  {hasInterpreted && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 font-bold text-[9px]">
                                      Interpretada HRM
                                    </span>
                                  )}
                                  {hasAmbiguous && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold text-[9px]">
                                      Ambigua
                                    </span>
                                  )}
                                  {rawLate > 0 && (
                                    <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-bold text-[9px]">
                                      Atraso orig: {rawLate}m
                                    </span>
                                  )}
                                  {authLate > 0 && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-bold text-[9px]">
                                      Aut: {authLate}m
                                    </span>
                                  )}
                                  {isTransportJust && rawLate > 0 && (
                                    <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 font-bold text-[9px]">
                                      Just. transp.
                                    </span>
                                  )}
                                  {!isTransportJust && unauthLate > 0 && (
                                    <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-bold text-[9px]">
                                      No aut: {unauthLate}m
                                    </span>
                                  )}
                                </div>
                              </div>
                            )}

                            {!isFutureDate && asg.attendance_status === 'absent' && (
                              <p className="text-[9px] italic font-bold text-red-600 mt-0.5 uppercase tracking-wide">
                                Motivo: {asg.attendance_comment || 'sin motivo'}
                              </p>
                            )}
                            
                            {/* Shift Selector for Warehouse Personnel */}
                            <div className="mt-1 flex items-center gap-1.5 opacity-60 hover:opacity-100 transition-opacity" onClick={(e) => e.stopPropagation()}>
                              <Clock className="h-2.5 w-2.5 text-slate-400" />
                              <select 
                                value={asg.shift?.id}
                                onChange={(e) => handleShiftChange(asg.id, e.target.value)}
                                disabled={isPending}
                                className="bg-transparent text-[9px] font-black uppercase tracking-widest text-slate-500 border-none p-0 outline-none focus:ring-0 appearance-none cursor-pointer hover:text-slate-900"
                              >
                                {initialData.shifts?.map((s) => (
                                  <option key={s.id} value={s.id} className="text-xs font-sans normal-case">
                                    {s.name} ({s.start_time?.substring(0,5)})
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>

                          {/* Compact Buttons */}
                          <div className={`flex gap-1 ${isFutureDate ? 'grayscale opacity-30 pointer-events-none' : ''}`}>
                            <button
                              onClick={() => handleStatusChange(asg.id, 'present')}
                              disabled={isPending || isFutureDate || isVisuallyPresent}
                              className={`h-9 w-12 rounded-xl flex items-center justify-center transition-all
                                ${isVisuallyPresent ? 'bg-emerald-500 text-white shadow-lg shadow-emerald-200' : 'bg-slate-100 text-slate-300 hover:bg-emerald-100 hover:text-emerald-500'}
                              `}
                            >
                              <CheckCircle2 className="h-5 w-5" />
                            </button>
                            <button
                              onClick={() => handleStatusChange(asg.id, 'absent')}
                              disabled={isPending || isFutureDate || isVisuallyAbsent}
                              className={`h-9 w-12 rounded-xl flex items-center justify-center transition-all
                                ${isVisuallyAbsent ? 'bg-red-500 text-white shadow-lg shadow-red-200' : 'bg-slate-100 text-slate-300 hover:bg-red-100 hover:text-red-500'}
                              `}
                            >
                              <XCircle className="h-5 w-5" />
                            </button>
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        ))}

        {Object.keys(groupedData).length === 0 && (
          <div className="text-center py-20 space-y-4">
            <div className="h-20 w-20 bg-white rounded-full flex items-center justify-center mx-auto shadow-sm">
              <Search className="h-8 w-8 text-slate-200" />
            </div>
            <p className="text-slate-500 font-bold uppercase text-[10px] tracking-widest px-8">
              {modeAssignments.length === 0
                ? 'No hay programación sincronizada para este día'
                : summaryFilter === 'present_op'
                ? 'No hay trabajadores presentes operacionales en esta fecha'
                : summaryFilter === 'absent'
                ? 'No hay trabajadores ausentes registrados en esta fecha'
                : summaryFilter === 'complete_punch'
                ? 'No hay trabajadores con marca completa en esta fecha'
                : summaryFilter === 'missing_entry'
                ? 'No hay trabajadores sin marcación de entrada en esta fecha'
                : summaryFilter === 'missing_exit'
                ? 'No hay trabajadores sin marcación de salida en esta fecha'
                : summaryFilter === 'late_pending'
                ? 'No hay atrasos pendientes de gestión en esta fecha'
                : 'No hay trabajadores que coincidan con el filtro aplicado'}
            </p>
            {(summaryFilter !== 'all' || searchTerm || selectedArea) && (
              <button
                type="button"
                onClick={() => {
                  setSummaryFilter('all');
                  setSearchTerm('');
                  setSelectedArea(null);
                }}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white text-[10px] font-black uppercase tracking-widest"
              >
                Ver todos
              </button>
            )}
          </div>
        )}
      </div>

      {absentTargetId && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-sm shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black uppercase tracking-wide text-slate-900">Informar Inasistencia</h3>
              <button
                type="button"
                onClick={() => setAbsentTargetId(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-1.5">
              <label className="text-[11px] font-bold uppercase text-slate-600 block">Causal estructurada</label>
              <select
                value={absentReason}
                onChange={(e) => setAbsentReason(e.target.value as typeof absentReason)}
                className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm font-medium bg-slate-50"
              >
                <option value="called_sick">Avisó estar enfermo</option>
                <option value="other_notice">Avisó por otro motivo</option>
                <option value="unexcused_no_notice">No asistió ni avisó</option>
                <option value="pending_confirmation">Motivo pendiente de confirmar</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="text-[11px] font-bold uppercase text-slate-600 block">Observaciones adicionales (opcional)</label>
              <textarea
                rows={2}
                value={absentComment}
                onChange={(e) => setAbsentComment(e.target.value)}
                placeholder="Ej: avisó por WhatsApp a las 02:30..."
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm bg-slate-50"
              />
            </div>
            <p className="text-[11px] text-slate-500 leading-snug">
              El respaldo documental es opcional para informar la ausencia; si cuenta con documento, puede adjuntarlo luego en Control de Asistencia / Respaldo Documental. La validación definitiva corresponde a RRHH / ADMIN.
            </p>
            <div className="flex gap-2 justify-end pt-1">
              <button
                type="button"
                onClick={() => setAbsentTargetId(null)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 bg-slate-100 hover:bg-slate-200"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isPending}
                onClick={() => {
                  const id = absentTargetId;
                  setAbsentTargetId(null);
                  submitAttendanceUpdate(id, 'absent', absentComment.trim() || undefined, absentReason);
                }}
                className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-red-600 hover:bg-red-700"
              >
                Confirmar Inasistencia
              </button>
            </div>
          </div>
        </div>
      )}

      {detailAsg && (() => {
        const rec = getControlForAsg(detailAsg);
        const effStatus = rec?.effective_status || rec?.status;
        const isAbsModal = detailAsg.attendance_status === 'absent' || effStatus === 'absent' || effStatus === 'leave';
        const isCoveredByLeave = effStatus === 'leave';
        const isSelf = Boolean(actorPersonnelId && detailAsg.personnel_id === actorPersonnelId);
        const fullName = `${detailAsg.personnel?.first_name || ''} ${detailAsg.personnel?.last_name_father || ''}`.trim();
        const detectedLate = Math.max(0, Number(rec?.raw_tardiness_minutes ?? rec?.tardiness_minutes ?? 0));
        const authLateModal = Math.max(0, Number(rec?.authorized_tardiness_minutes ?? 0));
        const isTransportJustModal = Boolean(rec?.is_transport_justified || rec?.incident_type === 'transport_delay');
        const unauthLateModal = isTransportJustModal
          ? 0
          : Math.max(0, Number(rec?.tardiness_minutes ?? Math.max(0, detectedLate - authLateModal)));
        const hasEntryModal = Boolean(rec?.rectified_entry_at || rec?.interpreted_entry_at || rec?.actual_entry_at);
        const hasExitModal = Boolean(rec?.rectified_exit_at || rec?.interpreted_exit_at || rec?.actual_exit_at);
        const inProgressModal = isShiftInProgress(rec, detailAsg);
        const hasOmissionModal = Boolean(rec) && !isAbsModal && (!hasEntryModal || (!hasExitModal && !inProgressModal));
        const hasPendingEarlyExitModal = Boolean(rec) && !isAbsModal && Number(rec?.early_exit_minutes || 0) > 0 && !rec?.early_exit_authorized;
        const canAuthorizeLateModal = Boolean(rec) && !isAbsModal && !isTransportJustModal && (unauthLateModal > 0 || (detectedLate > 0 && authLateModal < detectedLate));
        const canReportAbsenceModal = !isAbsModal && !isFutureDate;
        const canUploadDocModal = !isCoveredByLeave && (isAbsModal || hasOmissionModal || unauthLateModal > 0 || Boolean(rec));
        const hasAnyAction = canReportAbsenceModal || canAuthorizeLateModal || hasOmissionModal || hasPendingEarlyExitModal || canUploadDocModal;

        return (
          <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-3">
            <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl p-4 space-y-3 max-h-[85vh] overflow-y-auto">
              <div className="flex items-center justify-between border-b pb-2">
                <div>
                  <h3 className="text-sm font-black uppercase text-slate-900">{fullName}</h3>
                  <p className="text-[11px] text-slate-500">
                    {detailAsg.position?.name || 'Cargo'} · {detailAsg.shift?.name || 'Turno'} ({detailAsg.shift?.start_time?.slice(0, 5)}–{detailAsg.shift?.end_time?.slice(0, 5)})
                  </p>
                  {detectedLate > 0 && (
                    <p className="text-[10px] font-semibold text-slate-600 mt-0.5">
                      Atraso orig: {detectedLate}m · Aut: {authLateModal}m · {isTransportJustModal ? 'Justificado transporte' : `No aut: ${unauthLateModal}m`}
                    </p>
                  )}
                </div>
                <button type="button" onClick={() => setDetailAsg(null)} className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100">
                  <X className="h-4 w-4" />
                </button>
              </div>

              {isSelf && (
                <div className="rounded-xl bg-amber-50 border border-amber-200 p-2.5 text-[11px] text-amber-800 font-medium">
                  Segregación de funciones: un supervisor no puede autorizar, validar ni rectificar su propia asistencia.
                </div>
              )}

              {detailMode === 'menu' && (
                <div className="grid grid-cols-1 gap-2">
                  {canReportAbsenceModal && (
                    <button
                      type="button"
                      disabled={isSelf}
                      onClick={() => { setDetailAsg(null); setAbsentTargetId(detailAsg.id); }}
                      className="w-full text-left px-3 py-2.5 rounded-xl border text-xs font-bold hover:bg-slate-50 disabled:opacity-40"
                    >
                      Informar ausencia
                    </button>
                  )}
                  {canAuthorizeLateModal && (
                    <button
                      type="button"
                      disabled={isSelf}
                      onClick={() => setDetailMode('tardiness')}
                      className="w-full text-left px-3 py-2.5 rounded-xl border text-xs font-bold hover:bg-slate-50 disabled:opacity-40"
                    >
                      Autorizar atraso total o parcial (orig: {detectedLate}m · no aut: {unauthLateModal}m)
                    </button>
                  )}
                  {hasOmissionModal && (
                    <button
                      type="button"
                      disabled={isSelf}
                      onClick={() => setDetailMode('omission')}
                      className="w-full text-left px-3 py-2.5 rounded-xl border text-xs font-bold hover:bg-slate-50 disabled:opacity-40"
                    >
                      Regularizar omisión de marcación
                    </button>
                  )}
                  {hasPendingEarlyExitModal && (
                    <button
                      type="button"
                      disabled={isSelf}
                      onClick={() => setDetailMode('early_exit')}
                      className="w-full text-left px-3 py-2.5 rounded-xl border text-xs font-bold hover:bg-slate-50 disabled:opacity-40"
                    >
                      Autorizar salida anticipada ({rec?.early_exit_minutes}m)
                    </button>
                  )}
                  {canUploadDocModal && (
                    <button
                      type="button"
                      disabled={isSelf}
                      onClick={() => setDetailMode('doc')}
                      className="w-full text-left px-3 py-2.5 rounded-xl border text-xs font-bold hover:bg-slate-50 disabled:opacity-40"
                    >
                      Adjuntar respaldo documental
                    </button>
                  )}
                  {!hasAnyAction && (
                    <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-[11px] text-slate-600 font-medium">
                      {isCoveredByLeave
                        ? 'Jornada cubierta por licencia o ausencia aprobada. Sin acciones pendientes.'
                        : 'Sin incidencias pendientes para gestionar en esta jornada.'}
                    </div>
                  )}
                </div>
              )}

              {detailMode === 'tardiness' && rec && (
                <div className="space-y-3 text-xs">
                  <label className="flex items-center gap-2 font-medium">
                    <input type="checkbox" checked={detailLateAll} onChange={(e) => setDetailLateAll(e.target.checked)} />
                    <span>Autorizar todos los minutos ({detectedLate}m)</span>
                  </label>
                  {!detailLateAll && (
                    <input
                      type="number"
                      min={0}
                      max={detectedLate}
                      value={detailLateMins}
                      onChange={(e) => setDetailLateMins(Number(e.target.value))}
                      className="w-full rounded-xl border px-3 py-2"
                    />
                  )}
                  <textarea
                    rows={2}
                    placeholder="Motivo obligatorio..."
                    value={detailObs}
                    onChange={(e) => setDetailObs(e.target.value)}
                    className="w-full rounded-xl border px-3 py-2"
                  />
                  <div className="flex gap-2 justify-end">
                    <button type="button" onClick={() => setDetailMode('menu')} className="px-3 py-2 rounded-xl bg-slate-100 font-bold">Volver</button>
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => startTransition(async () => {
                        const res = await validateTardinessAction({
                          recordId: rec.id,
                          decision: 'authorized',
                          authorizedMinutes: detailLateAll ? detectedLate : detailLateMins,
                          notes: detailObs.trim() || `Autorizado por ${actorLabel}`,
                        });
                        if (res.success) {
                          toast.success('Atraso autorizado.');
                          setDetailAsg(null);
                          router.refresh();
                        } else toast.error(res.error);
                      })}
                      className="px-3 py-2 rounded-xl bg-orange-600 text-white font-bold"
                    >
                      Guardar
                    </button>
                  </div>
                </div>
              )}

              {detailMode === 'omission' && rec && (
                <div className="space-y-3 text-xs">
                  <select
                    value={detailOmissionReason}
                    onChange={(e) => setDetailOmissionReason(e.target.value as typeof detailOmissionReason)}
                    className="w-full rounded-xl border px-3 py-2 bg-white"
                  >
                    <option value="forgot_punch">Olvidó marcar (justificada)</option>
                    <option value="phone_issue">Problemas con el celular (justificada)</option>
                    <option value="geovictoria_failure">Falla de GeoVictoria (justificada)</option>
                    <option value="clock_classification_error">Error de clasificación del reloj (sin omisión)</option>
                    <option value="other_justified">Otro motivo justificado</option>
                    <option value="unexcused_omission">Sin justificación (suma al contador)</option>
                  </select>
                  <div className="grid grid-cols-2 gap-2">
                    <input type="time" value={detailEntryTime} onChange={(e) => setDetailEntryTime(e.target.value)} className="rounded-xl border px-2 py-2" />
                    <input type="time" value={detailExitTime} onChange={(e) => setDetailExitTime(e.target.value)} className="rounded-xl border px-2 py-2" />
                  </div>
                  <textarea rows={2} placeholder="Observaciones..." value={detailObs} onChange={(e) => setDetailObs(e.target.value)} className="w-full rounded-xl border px-3 py-2" />
                  <div className="flex gap-2 justify-end">
                    <button type="button" onClick={() => setDetailMode('menu')} className="px-3 py-2 rounded-xl bg-slate-100 font-bold">Volver</button>
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => startTransition(async () => {
                        const mappedIncident =
                          detailOmissionReason === 'unexcused_omission' ? 'unexcused_no_notice' : 'attended_no_punch';
                        const res = await classifyIncidentAction({
                          recordId: rec.id,
                          incidentType: mappedIncident,
                          notes: `[${detailOmissionReason}${detailEntryTime ? ` · Ent: ${detailEntryTime}` : ''}${detailExitTime ? ` · Sal: ${detailExitTime}` : ''}] ${detailObs.trim() || `Regularizado por ${actorLabel}`}`,
                        });
                        if (res.success) {
                          toast.success('Omisión regularizada.');
                          setDetailAsg(null);
                          router.refresh();
                        } else toast.error(res.error);
                      })}
                      className="px-3 py-2 rounded-xl bg-orange-600 text-white font-bold"
                    >
                      Guardar
                    </button>
                  </div>
                </div>
              )}

              {detailMode === 'early_exit' && rec && (
                <div className="space-y-3 text-xs">
                  <textarea rows={2} placeholder="Motivo de salida anticipada..." value={detailObs} onChange={(e) => setDetailObs(e.target.value)} className="w-full rounded-xl border px-3 py-2" />
                  <div className="flex gap-2 justify-end">
                    <button type="button" onClick={() => setDetailMode('menu')} className="px-3 py-2 rounded-xl bg-slate-100 font-bold">Volver</button>
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => startTransition(async () => {
                        const res = await authorizeEarlyExitAction({
                          recordId: rec.id,
                          authorized: true,
                          reason: detailObs.trim() || `Autorizado por ${actorLabel}`,
                        });
                        if (res.success) {
                          toast.success('Salida anticipada autorizada.');
                          setDetailAsg(null);
                          router.refresh();
                        } else toast.error(res.error);
                      })}
                      className="px-3 py-2 rounded-xl bg-orange-600 text-white font-bold"
                    >
                      Autorizar Salida
                    </button>
                  </div>
                </div>
              )}

              {detailMode === 'doc' && (
                <div className="space-y-3 text-xs">
                  <select
                    value={detailDocType}
                    onChange={(e) => setDetailDocType(e.target.value as typeof detailDocType)}
                    className="w-full rounded-xl border px-3 py-2 bg-white"
                  >
                    <option value="medical_attention_certificate">Certificado de atención médica</option>
                    <option value="other_justified_support">Otro respaldo justificado</option>
                  </select>
                  <input type="file" accept=".pdf,image/*" onChange={(e) => setDetailDocFile(e.target.files?.[0] || null)} className="w-full text-xs" />
                  <textarea rows={2} placeholder="Observaciones..." value={detailObs} onChange={(e) => setDetailObs(e.target.value)} className="w-full rounded-xl border px-3 py-2" />
                  <div className="flex gap-2 justify-end">
                    <button type="button" onClick={() => setDetailMode('menu')} className="px-3 py-2 rounded-xl bg-slate-100 font-bold">Volver</button>
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => startTransition(async () => {
                        const fd = new FormData();
                        fd.set('personnel_id', detailAsg.personnel_id);
                        fd.set('covered_dates', data.date);
                        fd.set('absence_reason_type', detailDocType === 'medical_attention_certificate' ? 'medical_attention' : 'other');
                        fd.set('document_type', detailDocType);
                        fd.set('reception_channel', 'supervisor_whatsapp');
                        fd.set('observations', detailObs.trim() || `Adjuntado desde móvil por ${actorLabel}`);
                        if (detailDocFile) fd.append('files', detailDocFile);
                        const res = await uploadAbsenceJustificationByStaffAction(fd);
                        if (res.success) {
                          toast.success('Respaldo documental registrado.');
                          setDetailAsg(null);
                          router.refresh();
                        } else toast.error(res.error);
                      })}
                      className="px-3 py-2 rounded-xl bg-orange-600 text-white font-bold"
                    >
                      Subir Respaldo
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}
