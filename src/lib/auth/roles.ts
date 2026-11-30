import { type Role } from '@/types/database';

// ---------------------------------------------------------------------------
// Permission definitions
// ---------------------------------------------------------------------------

export const ROLE_HIERARCHY: Record<Role, number> = {
  ADMIN: 5,
  HR: 4,
  SUPERVISOR: 3,
  SAFETY_OFFICER: 2,
  AIRPORT_ASSISTANT: 2,
  USER: 1,
};

export interface Permission {
  managePersonnel: boolean;
  manageDocuments: boolean;
  manageShifts: boolean;
  manageLeaves: boolean;
  approveLeaves: boolean;
  viewReports: boolean;
  viewPersonnel: boolean;
  viewShifts: boolean;
  manageTransport: boolean;
  overrideFreeze: boolean;
  manageUsers: boolean;
  manageAreas: boolean;
  runScheduler: boolean;
}

const ROLE_PERMISSIONS: Record<Role, Permission> = {
  ADMIN: {
    managePersonnel: true,
    manageDocuments: true,
    manageShifts: true,
    manageLeaves: true,
    approveLeaves: true,
    viewReports: true,
    viewPersonnel: true,
    viewShifts: true,
    manageTransport: true,
    overrideFreeze: true,
    manageUsers: true,
    manageAreas: true,
    runScheduler: true,
  },
  HR: {
    managePersonnel: true,
    manageDocuments: true,
    manageShifts: true,
    manageLeaves: true,
    approveLeaves: true,
    viewReports: true,
    viewPersonnel: true,
    viewShifts: true,
    manageTransport: false,
    overrideFreeze: false,
    manageUsers: false,
    manageAreas: true,
    runScheduler: true,
  },
  SUPERVISOR: {
    managePersonnel: false,
    manageDocuments: false,
    manageShifts: true,
    manageLeaves: false,
    approveLeaves: false,
    viewReports: true,
    viewPersonnel: true,
    viewShifts: true,
    manageTransport: true,
    overrideFreeze: true,
    manageUsers: false,
    manageAreas: false,
    runScheduler: false,
  },
  SAFETY_OFFICER: {
    managePersonnel: false,
    manageDocuments: false,
    manageShifts: false,
    manageLeaves: false,
    approveLeaves: false,
    viewReports: false,
    viewPersonnel: true,
    viewShifts: false,
    manageTransport: false,
    overrideFreeze: false,
    manageUsers: false,
    manageAreas: false,
    runScheduler: false,
  },
  AIRPORT_ASSISTANT: {
    managePersonnel: false,
    manageDocuments: false,
    manageShifts: false,
    manageLeaves: false,
    approveLeaves: false,
    viewReports: true,
    viewPersonnel: true,
    viewShifts: true,
    manageTransport: true,
    overrideFreeze: false,
    manageUsers: false,
    manageAreas: false,
    runScheduler: false,
  },
  USER: {
    managePersonnel: false,
    manageDocuments: false,
    manageShifts: false,
    manageLeaves: false,
    approveLeaves: false,
    viewReports: false,
    viewPersonnel: false,
    viewShifts: false,
    manageTransport: false,
    overrideFreeze: false,
    manageUsers: false,
    manageAreas: false,
    runScheduler: false,
  },
};

// ---------------------------------------------------------------------------
// Guard utilities
// ---------------------------------------------------------------------------

export function getPermissions(role: Role): Permission {
  return ROLE_PERMISSIONS[role];
}

export function hasPermission(role: Role, permission: keyof Permission): boolean {
  return ROLE_PERMISSIONS[role]?.[permission] ?? false;
}

export function canAccess(role: Role, minRole: Role): boolean {
  return ROLE_HIERARCHY[role] >= ROLE_HIERARCHY[minRole];
}

export function canOverrideFreeze(role: Role): boolean {
  return role === 'ADMIN' || role === 'SUPERVISOR';
}

export function getRoleLabel(role: Role): string {
  const labels: Record<Role, string> = {
    ADMIN: 'Administrator',
    HR: 'Human Resources',
    SUPERVISOR: 'Supervisor',
    SAFETY_OFFICER: 'Prevención de Riesgos',
    AIRPORT_ASSISTANT: 'Asistente Administrativo',
    USER: 'Employee',
  };
  return labels[role] || role;
}

export function getRoleBadgeColor(role: Role): string {
  const colors: Record<Role, string> = {
    ADMIN: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400',
    HR: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400',
    SUPERVISOR: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400',
    SAFETY_OFFICER: 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-400',
    AIRPORT_ASSISTANT: 'bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-400',
    USER: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400',
  };
  return colors[role] || 'bg-slate-100 text-slate-800';
}
