import test from 'node:test';
import assert from 'node:assert/strict';
import { parseISO } from 'date-fns';
import {
  GEOVICTORIA_LEAVE_CATALOG,
  getGeoVictoriaLeaveCode,
  getGeoVictoriaLeaveLabel,
} from './catalog';
import {
  buildPermisosExportRows,
  clampLeaveRangeToPeriod,
  computeRosterExportHash,
  resolveRosterDayExport,
  selectPrimaryOrdinaryAssignment,
  type RosterAssignmentInput,
} from './export-utils';

test('Catálogo GeoVictoria: cubre -1 a -13 y expone código -12 para permiso operacional pagado', () => {
  assert.equal(GEOVICTORIA_LEAVE_CATALOG.length, 13);
  assert.equal(getGeoVictoriaLeaveCode('vacation'), -1);
  assert.equal(getGeoVictoriaLeaveCode('sick'), -2);
  assert.equal(getGeoVictoriaLeaveCode('operational_leave_paid'), -12);
  assert.equal(getGeoVictoriaLeaveLabel(-12), 'Permiso con Goce');
  assert.equal(getGeoVictoriaLeaveLabel(-13), 'Permiso sin Goce');
});

test('Roster export: permiso operacional pagado conserva el ID Turno original y no degrada a -1', () => {
  const assignment: RosterAssignmentInput = {
    id: 'a1',
    date: '2026-12-01',
    personnel_id: 'p1',
    shift_id: 's1',
    status: 'scheduled',
    is_published: true,
    is_extra: false,
    operational_leave_paid: true,
    operational_leave_reason: 'Cliente canceló servicio',
    shift: { geov: 15 },
  };

  const res = resolveRosterDayExport({
    personRut: '12.345.678-9',
    dateStr: '2026-12-01',
    day: parseISO('2026-12-01'),
    assignment,
    leaves: [],
    personnelId: 'p1',
    costCenterId: 'CC01',
  });

  assert.equal(res.record.DNI, '123456789');
  assert.equal(res.record['ID Turno'], 15);
  assert.equal(res.isChangedSinceLastExport, true);
});

test('Roster export: detecta modificaciones posteriores a una exportación mediante hash', () => {
  const exportedHash = computeRosterExportHash({
    geoVId: 15,
    status: 'scheduled',
    operationalLeavePaid: false,
    shiftId: 's1',
  });

  const unchanged = resolveRosterDayExport({
    personRut: '12.345.678-9',
    dateStr: '2026-12-01',
    day: parseISO('2026-12-01'),
    assignment: {
      id: 'a1',
      date: '2026-12-01',
      personnel_id: 'p1',
      shift_id: 's1',
      status: 'scheduled',
      operational_leave_paid: false,
      geov_roster_downloaded_at: '2026-12-01T10:00:00Z',
      geov_roster_exported_hash: exportedHash,
      shift: { geov: 15 },
    },
    leaves: [],
    personnelId: 'p1',
  });
  assert.equal(unchanged.isChangedSinceLastExport, false);

  const modifiedToPaidLeave = resolveRosterDayExport({
    personRut: '12.345.678-9',
    dateStr: '2026-12-01',
    day: parseISO('2026-12-01'),
    assignment: {
      id: 'a1',
      date: '2026-12-01',
      personnel_id: 'p1',
      shift_id: 's1',
      status: 'scheduled',
      operational_leave_paid: true,
      geov_roster_downloaded_at: '2026-12-01T10:00:00Z',
      geov_roster_exported_hash: exportedHash,
      shift: { geov: 15 },
    },
    leaves: [],
    personnelId: 'p1',
  });
  assert.equal(modifiedToPaidLeave.isChangedSinceLastExport, true);
  assert.equal(modifiedToPaidLeave.record['ID Turno'], 15);
});

test('Permisos export: exporta -12 SOLO para permiso operacional pagado y recorta licencias fuera de rango', () => {
  const clamped = clampLeaveRangeToPeriod('2026-11-28', '2026-12-05', '2026-12-01', '2026-12-03');
  assert.deepEqual(clamped, {
    effectiveStart: '2026-12-01',
    effectiveEnd: '2026-12-03',
    extensionDays: 3,
  });

  const personnelMap = new Map<string, string>([
    ['p1', '12.345.678-9'],
    ['p2', '98.765.432-1'],
  ]);

  const result = buildPermisosExportRows({
    personnelMap,
    leavesRaw: [
      {
        id: 'l1',
        personnel_id: 'p1',
        type: 'vacation',
        start_date: '2026-11-28',
        end_date: '2026-12-05',
        reason: 'Vacaciones anuales',
      },
    ],
    operationalPaidAssignments: [
      {
        id: 'a-paid',
        date: '2026-12-02',
        personnel_id: 'p2',
        shift_id: 's1',
        status: 'scheduled',
        is_extra: false,
        operational_leave_paid: true,
        operational_leave_reason: 'Cancelación cliente Blue Express',
      },
      {
        id: 'a-cancelled-normal',
        date: '2026-12-02',
        personnel_id: 'p1',
        shift_id: 's1',
        status: 'cancelled',
        is_extra: false,
        operational_leave_paid: false,
      },
    ],
    startDate: '2026-12-01',
    endDate: '2026-12-03',
  });

  assert.equal(result.data.length, 2);
  assert.equal(result.data[0]['ID Tipo Permiso'], -1);
  assert.equal(result.data[0].Dia, 1);
  assert.equal(result.data[0].Extension, 3);

  assert.equal(result.data[1].RUT, '987654321');
  assert.equal(result.data[1]['ID Tipo Permiso'], -12);
  assert.equal(result.data[1].Comentario, 'Cancelación cliente Blue Express');
  assert.deepEqual(result.assignmentIds, ['a-paid']);
});

test('Selección determinista evita duplicidades cuando hay dos asignaciones ordinarias en la misma fecha', () => {
  const { primary, hasDuplicate } = selectPrimaryOrdinaryAssignment([
    {
      id: 'a1',
      date: '2026-12-01',
      personnel_id: 'p1',
      shift_id: 's1',
      status: 'cancelled',
      operational_leave_paid: false,
    },
    {
      id: 'a2',
      date: '2026-12-01',
      personnel_id: 'p1',
      shift_id: 's2',
      status: 'scheduled',
      operational_leave_paid: true,
    },
  ]);

  assert.equal(hasDuplicate, true);
  assert.equal(primary?.id, 'a2');
});
