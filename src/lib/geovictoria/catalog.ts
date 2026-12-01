/**
 * Catálogo centralizado y configurable de códigos de permisos de GeoVictoria.
 * Evita códigos dispersos en la aplicación y prepara futuras integraciones
 * sin activar automáticamente tipos no implementados en esta fase.
 */

export type GeoVictoriaLeaveKey =
  | 'vacation'
  | 'sick'
  | 'other'
  | 'administrative'
  | 'bereavement'
  | 'training'
  | 'union'
  | 'meeting'
  | 'accident'
  | 'compensation'
  | 'nursing'
  | 'operational_leave_paid'
  | 'unpaid_leave';

export interface GeoVictoriaLeaveCatalogEntry {
  key: GeoVictoriaLeaveKey;
  code: number;
  label: string;
  activeInHrm: boolean;
}

export const GEOVICTORIA_LEAVE_CATALOG: readonly GeoVictoriaLeaveCatalogEntry[] = [
  { key: 'vacation', code: -1, label: 'Vacaciones', activeInHrm: true },
  { key: 'sick', code: -2, label: 'Licencia', activeInHrm: true },
  { key: 'other', code: -3, label: 'Otro', activeInHrm: false },
  { key: 'administrative', code: -4, label: 'P. Administrativo', activeInHrm: false },
  { key: 'bereavement', code: -5, label: 'P. Fallecimiento', activeInHrm: false },
  { key: 'training', code: -6, label: 'Capacitación', activeInHrm: false },
  { key: 'union', code: -7, label: 'P. Sindical', activeInHrm: false },
  { key: 'meeting', code: -8, label: 'Reunión', activeInHrm: false },
  { key: 'accident', code: -9, label: 'Accidentes', activeInHrm: false },
  { key: 'compensation', code: -10, label: 'Compensación', activeInHrm: false },
  { key: 'nursing', code: -11, label: 'Amamantamiento (Fuero)', activeInHrm: false },
  { key: 'operational_leave_paid', code: -12, label: 'Permiso con Goce', activeInHrm: true },
  { key: 'unpaid_leave', code: -13, label: 'Permiso sin Goce', activeInHrm: false },
] as const;

const BY_KEY = new Map<GeoVictoriaLeaveKey, GeoVictoriaLeaveCatalogEntry>(
  GEOVICTORIA_LEAVE_CATALOG.map((entry) => [entry.key, entry])
);

const BY_CODE = new Map<number, GeoVictoriaLeaveCatalogEntry>(
  GEOVICTORIA_LEAVE_CATALOG.map((entry) => [entry.code, entry])
);

export function getGeoVictoriaLeaveCode(key: GeoVictoriaLeaveKey): number {
  const entry = BY_KEY.get(key);
  if (!entry) {
    throw new Error(`Código GeoVictoria no configurado para: ${key}`);
  }
  return entry.code;
}

export function getGeoVictoriaLeaveEntry(key: GeoVictoriaLeaveKey): GeoVictoriaLeaveCatalogEntry {
  const entry = BY_KEY.get(key);
  if (!entry) {
    throw new Error(`Entrada GeoVictoria no configurada para: ${key}`);
  }
  return entry;
}

export function getGeoVictoriaLeaveLabel(code: number): string {
  return BY_CODE.get(code)?.label ?? `Código ${code}`;
}

export const GEOVICTORIA_ROSTER_CODES = {
  DAY_OFF: -1,
  LEGACY_LEAVE_WEEKDAY: 24,
} as const;
