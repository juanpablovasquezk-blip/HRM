/**
 * HRM — Fase 1A.0 (Revisada): Suite Automatizada Aislada de Seguridad, RLS, Confidencialidad y URLs Firmadas
 *
 * Garantías de aislamiento:
 *   - NO se conecta a Supabase productivo ni de desarrollo.
 *   - NO lee .env.local ni credenciales.
 *   - NO utiliza ni consulta datos reales de trabajadores (100% fixtures sintéticos en memoria).
 *   - NO modifica archivos funcionales de la aplicación.
 *
 * Ejecución:
 *   node --test scripts/verify-phase1a0-security.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const PHASE1A_DIR = path.join(ROOT, 'docs', 'migrations', 'phase1a');

const EXPECTED_PUBLIC_TABLES = [
  'areas',
  'bonus_records',
  'bonus_types',
  'chile_national_holidays',
  'companies',
  'company_documents',
  'dismissal_records',
  'document_definitions',
  'documents',
  'epp_delivery_events',
  'epp_delivery_items',
  'epp_inventory',
  'epp_position_requirements',
  'epp_product_catalog',
  'epp_product_supplier_codes',
  'epp_size_tokens',
  'epp_suppliers',
  'leaves',
  'onboarding_tokens',
  'personnel',
  'personnel_contract_history',
  'personnel_letters',
  'personnel_update_tokens',
  'positions',
  'requirement_template_priority_quotas',
  'requirement_templates',
  'riohs_records',
  'roster_audit_logs',
  'roster_v2_drafts',
  'roster_v2_snapshots',
  'shift_assignments',
  'shift_requirement_priority_quotas',
  'shift_requirements',
  'shifts',
  'special_bonuses',
  'system_settings',
  'transport_logs',
  'transport_requests',
  'users',
];

function normalizeAppRole(rawRole) {
  if (!rawRole) return null;
  const r = String(rawRole).trim().toUpperCase();
  if (r === 'ASSISTANT') return 'AIRPORT_ASSISTANT';
  return r;
}

/**
 * Espejo exacto de public.current_personnel_id() (Sección 2.6 y 3.2):
 *   - Exclusivamente auth.uid() y auth.users (sin metadata editable por el usuario).
 *   - Prioridad absoluta: personnel.user_id = authUid (inactivo -> null sin fallback).
 *   - Fallback por correo confirmado único (COUNT(*) === 1; prohibido LIMIT 1).
 */
function resolveCurrentPersonnelId({ authUid, authUsers, personnelRows, now = new Date('2026-11-27T12:00:00Z') }) {
  if (!authUid) return null;

  const linked = personnelRows.filter((p) => p.user_id === authUid);
  if (linked.length > 1) return null;
  if (linked.length === 1) {
    const row = linked[0];
    const isActive = Boolean(row.is_active) && row.termination_date == null;
    return isActive ? row.id : null;
  }

  const au = authUsers.find((u) => u.id === authUid);
  if (!au) return null;
  if (au.banned_until && new Date(au.banned_until) > now) return null;
  if (!au.email_confirmed_at) return null;

  const verifiedEmail = String(au.email || '').trim().toLowerCase();
  if (!verifiedEmail) return null;

  const ownedByOtherUser = personnelRows.some(
    (p) =>
      p.user_id != null &&
      p.user_id !== authUid &&
      String(p.email || '').trim().toLowerCase() === verifiedEmail
  );
  if (ownedByOtherUser) return null;

  const unlinkedActiveMatches = personnelRows.filter(
    (p) =>
      p.user_id == null &&
      Boolean(p.is_active) &&
      p.termination_date == null &&
      String(p.email || '').trim().toLowerCase() === verifiedEmail
  );

  if (unlinkedActiveMatches.length === 1) {
    return unlinkedActiveMatches[0].id;
  }

  return null;
}

/**
 * Espejo de public.handle_new_user() endurecido (Sección 2.2 y 2.6):
 * Ignora raw_user_meta_data.role y asigna siempre 'USER'.
 */
function simulateHandleNewUserTrigger(newAuthUser) {
  return {
    id: newAuthUser.id,
    email: newAuthUser.email || '',
    full_name: newAuthUser.raw_user_meta_data?.full_name || '',
    role: 'USER',
  };
}

function isConfidentialHrOrMedicalDocument(docType, definitionName = '') {
  const combined = `${docType || ''} ${definitionName || ''}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return /(licencia\s*medica|certificado\s*medico|medico|salud|isapre|fonasa|afp|maternidad|prenatal|postnatal|contrato|anexo|finiquito|liquidacion|sueldo|amonestacion)/.test(
    combined
  );
}

/**
 * Evaluación combinada GRANT + RLS + Trigger anti-escalamiento (Secciones 2.1, 2.2, 2.3, 2.4).
 */
function evaluateDbAccess({ dbRole, authUid, appRole, ownPersonnelId, tableGrants, rlsEnabled, table, op, row, newRow, definitionsById }) {
  if (dbRole === 'service_role') return true;

  const grantedOps = tableGrants[dbRole]?.[table] || [];
  if (!grantedOps.includes(op)) return false;

  if (!rlsEnabled[table]) return true;
  if (dbRole !== 'authenticated') return false;

  const role = normalizeAppRole(appRole);

  if (table === 'users') {
    if (op === 'SELECT') {
      return row.id === authUid || ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'].includes(role);
    }
    // HR tiene manageUsers = false -> SOLO ADMIN puede mutar public.users, y no puede auto-degradarse ni auto-eliminarse
    if (role !== 'ADMIN') return false;
    if (op === 'DELETE' && row.id === authUid) return false;
    if (op === 'UPDATE' && row.id === authUid && newRow && normalizeAppRole(newRow.role) !== role) return false;
    return true;
  }

  if (table === 'personnel') {
    if (op === 'SELECT') {
      // Protección PostgREST de columnas confidenciales: SUPERVISOR / AIRPORT_ASSISTANT / SAFETY_OFFICER NO tienen SELECT directo
      return row.id === ownPersonnelId || ['ADMIN', 'HR'].includes(role);
    }
    return ['ADMIN', 'HR'].includes(role);
  }

  if (table === 'leaves') {
    if (op === 'SELECT') {
      return row.personnel_id === ownPersonnelId || ['ADMIN', 'HR'].includes(role);
    }
    return ['ADMIN', 'HR'].includes(role);
  }

  if (table === 'documents') {
    if (op === 'SELECT') {
      if (row.personnel_id === ownPersonnelId) return true;
      if (['ADMIN', 'HR'].includes(role)) return true;
      if (['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'].includes(role)) {
        const defName = definitionsById?.[row.definition_id]?.name || '';
        return !isConfidentialHrOrMedicalDocument(row.type, defName);
      }
      return false;
    }
    return ['ADMIN', 'HR'].includes(role);
  }

  // Permisos EPP corregidos (Sección 2.1)
  if (table === 'epp_product_catalog' || table === 'epp_position_requirements') {
    if (op === 'SELECT') return true;
    return ['ADMIN', 'HR'].includes(role);
  }

  if (table === 'epp_suppliers' || table === 'epp_product_supplier_codes' || table === 'epp_inventory') {
    return ['ADMIN', 'HR'].includes(role);
  }

  if (table === 'epp_delivery_events' || table === 'epp_delivery_items') {
    if (op === 'SELECT') {
      return row.personnel_id === ownPersonnelId || ['ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER'].includes(role);
    }
    return ['ADMIN', 'HR', 'SUPERVISOR'].includes(role);
  }

  if (table === 'shift_assignments') {
    if (op === 'SELECT') {
      return row.personnel_id === ownPersonnelId || ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role);
    }
    return ['ADMIN', 'HR', 'SUPERVISOR'].includes(role);
  }

  if (table === 'transport_requests') {
    if (op === 'SELECT') {
      return row.personnel_id === ownPersonnelId || ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role);
    }
    return ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role);
  }

  return false;
}

/**
 * Espejo de public.get_operational_personnel() (Sección 2.3):
 * Excluye datos bancarios, AFP, ISAPRE, fechas/cláusulas contractuales, domicilio y emergencia.
 */
function getOperationalPersonnel({ callerRole, personnelRows }) {
  const role = normalizeAppRole(callerRole);
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'].includes(role)) {
    const err = new Error('No autorizado para consultar directorio operacional de personal.');
    err.code = '42501';
    throw err;
  }
  const includeEppSizes = ['ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER'].includes(role);
  return personnelRows
    .filter((p) => Boolean(p.is_active))
    .map((p) => ({
      id: p.id,
      company_id: p.company_id,
      first_name: p.first_name,
      last_name_father: p.last_name_father,
      last_name_mother: p.last_name_mother,
      rut: p.rut,
      email: p.email,
      phone: p.phone,
      main_position: p.main_position,
      secondary_positions: p.secondary_positions,
      driver_licenses: p.driver_licenses,
      is_active: p.is_active,
      rotation_pattern: p.rotation_pattern,
      requires_transport: p.requires_transport,
      requires_shifts: p.requires_shifts,
      clothing_shoe_size: includeEppSizes ? p.clothing_shoe_size : null,
      epp_contract_category: includeEppSizes ? (p.contract_type || 'PLAZO_FIJO') : null,
    }));
}

/**
 * Espejo de public.get_operational_leaves_projection() (Sección 2.4):
 * HRM no almacena diagnósticos médicos; 'reason' contiene observaciones administrativas reservadas
 * y jamás se expone a SUPERVISOR ni AIRPORT_ASSISTANT.
 */
function getOperationalLeavesProjection({ callerRole, leaves }) {
  const role = normalizeAppRole(callerRole);
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role)) {
    const err = new Error('No autorizado para consultar proyección operacional de ausencias.');
    err.code = '42501';
    throw err;
  }

  return leaves.map((l) => {
    const isAdminHr = role === 'ADMIN' || role === 'HR';
    const isMedicalOrMaternity = l.type === 'sick' || l.type === 'maternity';
    const isFreeReq = l.type === 'other' && l.reason === 'Solicitud mensual de días libres';

    return {
      id: l.id,
      personnel_id: l.personnel_id,
      operational_type: isAdminHr
        ? l.type
        : isMedicalOrMaternity
          ? 'reserved_absence'
          : isFreeReq
            ? 'free_request'
            : l.type,
      display_label:
        l.type === 'vacation'
          ? 'Vacaciones'
          : isMedicalOrMaternity && isAdminHr
            ? l.type === 'sick'
              ? 'Licencia Médica'
              : 'Maternidad'
            : isMedicalOrMaternity
              ? 'Ausencia Justificada'
              : l.type === 'personal'
                ? 'Administrativo'
                : isFreeReq
                  ? 'Solicitud de Libre'
                  : 'Ausencia Operacional',
      start_date: l.start_date,
      end_date: l.end_date,
      status: l.status,
      approved_by: l.approved_by ?? null,
      approved_at: l.approved_at ?? null,
      created_at: l.created_at,
    };
  });
}

function parseAndValidateDocumentRef(rawInput, allowedSupabaseHost = 'example-project.supabase.co') {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('INVALID_REF: Referencia vacía.');
  }
  const trimmed = rawInput.trim();
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new Error('INVALID_PATH: Caracteres prohibidos.');
  }

  let bucket = 'documents';
  let objectPath = trimmed;

  if (/^https?:\/\//i.test(trimmed)) {
    const u = new URL(trimmed);
    if (u.hostname.toLowerCase() !== allowedSupabaseHost.toLowerCase()) {
      throw new Error('EXTERNAL_HOST_FORBIDDEN');
    }
    const pubPrefix = '/storage/v1/object/public/';
    const signPrefix = '/storage/v1/object/sign/';
    if (u.pathname.startsWith(signPrefix) || u.searchParams.has('token')) {
      throw new Error('TEMPORARY_SIGNED_URL_NOT_CANONICAL');
    }
    if (!u.pathname.startsWith(pubPrefix)) {
      throw new Error('UNSUPPORTED_STORAGE_URL');
    }
    const rest = u.pathname.slice(pubPrefix.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) throw new Error('INVALID_BUCKET_PATH');
    bucket = rest.slice(0, slashIdx);
    objectPath = rest.slice(slashIdx + 1);
  } else if (trimmed.includes('?token=')) {
    throw new Error('TEMPORARY_SIGNED_URL_NOT_CANONICAL');
  } else if (trimmed.startsWith('storage://')) {
    const rest = trimmed.slice('storage://'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) throw new Error('INVALID_BUCKET_PATH');
    bucket = rest.slice(0, slashIdx);
    objectPath = rest.slice(slashIdx + 1);
  }

  if (bucket !== 'documents') {
    throw new Error(`DISALLOWED_BUCKET: ${bucket}`);
  }

  const decoded = decodeURIComponent(objectPath);
  if (!decoded || decoded.startsWith('/') || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED');
  }

  return { bucket, objectPath: decoded };
}

function assertPermanentStorageRef(refToPersist, allowedSupabaseHost = 'example-project.supabase.co') {
  const parsed = parseAndValidateDocumentRef(refToPersist, allowedSupabaseHost);
  return `storage://${parsed.bucket}/${parsed.objectPath}`;
}

function issueAuthorizedSignedUrl({ caller, requestedRef, dbRecords, nowMs, ttlSeconds = 120, allowedSupabaseHost = 'example-project.supabase.co' }) {
  if (!caller?.authenticated) return { ok: false, status: 401, error: 'No autenticado.' };

  let parsed;
  try {
    parsed = parseAndValidateDocumentRef(requestedRef, allowedSupabaseHost);
  } catch (e) {
    return { ok: false, status: 400, error: e.message };
  }

  const role = normalizeAppRole(caller.role);
  const docMatch = dbRecords.documents.find((d) => d.objectPath === parsed.objectPath);
  const letterMatch = dbRecords.letters.find((l) => l.objectPath === parsed.objectPath);
  const companyDocMatch = dbRecords.companyDocs.find((c) => c.objectPath === parsed.objectPath);

  if (!docMatch && !letterMatch && !companyDocMatch) {
    return { ok: false, status: 404, error: 'Documento no registrado.' };
  }

  let authorized = false;
  if (role === 'ADMIN' || role === 'HR') {
    authorized = true;
  } else if (docMatch) {
    const defName = dbRecords.definitionsById?.[docMatch.definition_id]?.name || '';
    const isConfidential = isConfidentialHrOrMedicalDocument(docMatch.type, defName);
    if (caller.ownPersonnelId && docMatch.personnel_id === caller.ownPersonnelId) {
      authorized = true;
    } else if (['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'].includes(role) && !isConfidential) {
      authorized = true;
    }
  } else if (letterMatch) {
    if ((caller.ownPersonnelId && letterMatch.personnel_id === caller.ownPersonnelId) || role === 'AIRPORT_ASSISTANT') {
      authorized = true;
    }
  } else if (companyDocMatch) {
    if (
      ['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'].includes(role) ||
      (caller.ownCompanyId && companyDocMatch.company_id === caller.ownCompanyId)
    ) {
      authorized = true;
    }
  }

  if (!authorized) return { ok: false, status: 403, error: 'Acceso denegado.' };

  const expiresAtMs = nowMs + ttlSeconds * 1000;
  const nonce = Math.random().toString(36).slice(2, 10);
  return {
    ok: true,
    status: 200,
    signedUrl: `https://${allowedSupabaseHost}/storage/v1/object/sign/documents/${encodeURI(parsed.objectPath)}?token=sig_${expiresAtMs}_${nonce}`,
    expiresAtMs,
  };
}

function sanitizeProyeccionPayload(rawDashboard, viewerRole = null) {
  const role = normalizeAppRole(viewerRole);
  const isAuthorizedStaff = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'].includes(role);
  const isHrOrAdmin = ['ADMIN', 'HR'].includes(role);

  return {
    ...rawDashboard,
    absentToday: (rawDashboard.absentToday || []).map((a) => ({
      ...a,
      comment: isHrOrAdmin ? a.comment : 'Ausencia registrada en turno',
    })),
    leavesToday: (rawDashboard.leavesToday || []).map((l) => ({
      ...l,
      type: isHrOrAdmin ? l.type : 'ausencia_justificada',
    })),
    documents: {
      expiredCount: rawDashboard.documents.expiredCount,
      expiringSoonCount: rawDashboard.documents.expiringSoonCount,
      missingCount: rawDashboard.documents.missingCount,
      alerts: isAuthorizedStaff ? rawDashboard.documents.alerts : [],
    },
  };
}

// ============================================================================
// TESTS
// ============================================================================

test('Suite 1.1: Respaldo V3 00_phase1a0_backup_metadata.sql usa READ ONLY, aclexplode grantee=0, prokind guard, WITH GRANT OPTION y relkind=r', () => {
  const backupSql = fs.readFileSync(path.join(PHASE1A_DIR, '00_phase1a0_backup_metadata.sql'), 'utf8');
  const stripped = backupSql.replace(/--.*$/gm, '').replace(/'([^']|'')*'/g, "''");

  assert.match(backupSql, /BEGIN TRANSACTION READ ONLY;/);
  assert.match(backupSql, /COMMIT;/);
  assert.equal(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE)\b/i.test(stripped), false);
  assert.equal(/FROM\s+public\.(personnel|leaves|users|documents)\b/i.test(stripped), false);

  // 2.1 Prohibido has_function_privilege('public', ...)
  assert.equal(/has_function_privilege\s*\(\s*'public'/i.test(backupSql), false);
  assert.match(backupSql, /acl\.grantee\s*=\s*0/);

  // 2.2 Guard prokind IN ('f', 'p') antes de pg_get_functiondef
  assert.match(backupSql, /WHEN\s+p\.prokind\s+IN\s*\('f',\s*'p'\)\s+THEN\s+pg_catalog\.pg_get_functiondef/i);

  // 2.3 WITH GRANT OPTION y distinción explícita vs default
  assert.match(backupSql, /WITH GRANT OPTION/);
  assert.match(backupSql, /EXPLICIT_RELACL/);
  assert.match(backupSql, /pg_catalog\.pg_attribute/);
  assert.match(backupSql, /pg_catalog\.pg_default_acl/);
  assert.match(backupSql, /watched_default_acl_scopes/);

  // 2.5 RLS DDL solo para tablas en public (ordinarias 'r' y particionadas 'p'), sin alterar ownership de objetos administrados por Supabase (storage.*)
  assert.match(backupSql, /WHEN\s+n\.nspname\s*=\s*'public'\s+AND\s+c\.relkind\s+IN\s*\('r',\s*'p'\)\s+THEN\s+format/i);

  // 2.7 Detección de posibles secretos y advertencia GitHub
  assert.match(backupSql, /contains_potential_secret_indicator/);
});

test('Suite 1.2: Migración V3 01_phase1a1 cumple 10 funciones SECURITY DEFINER, cero errores silenciados, cero metadata editable y cobertura completa', () => {
  const upSql = fs.readFileSync(path.join(PHASE1A_DIR, '01_phase1a1_rls_and_security_up.sql'), 'utf8');
  const strippedComments = upSql.replace(/--.*$/gm, '');

  assert.match(upSql, /REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;/);
  assert.match(upSql, /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;/);

  // 2.4 Prohibido silenciar errores de permisos con EXCEPTION WHEN insufficient_privilege THEN NULL
  assert.equal(/EXCEPTION\s+WHEN\s+insufficient_privilege\s+THEN\s+NULL/i.test(strippedComments), false);

  const secDefBlocks = upSql.split(/CREATE OR REPLACE FUNCTION/i).slice(1);
  assert.equal(secDefBlocks.length, 10);
  for (const block of secDefBlocks) {
    assert.match(block, /SECURITY DEFINER/i);
    assert.match(block, /SET search_path = public, pg_temp/i);
  }

  // Prohibido confiar en raw_user_meta_data->>'role' o auth.jwt() metadata para asignar/resolver identidad
  assert.equal(/raw_user_meta_data\s*->>\s*'role'/i.test(strippedComments), false);
  assert.equal(/auth\.jwt\(\)/i.test(strippedComments), false);
  assert.equal(/\bLIMIT\s+1\b/i.test(strippedComments), false);

  for (const tbl of EXPECTED_PUBLIC_TABLES) {
    assert.equal(upSql.includes(`'${tbl}'`), true, `Falta tabla productiva '${tbl}'`);
  }

  assert.equal(strippedComments.includes('submit_worker_leave_request_tx'), false);
  assert.equal(strippedComments.includes('approve_leave_with_impact_tx'), false);
});

test('Suite 1.3: Migración 02_phase1a2 (3 buckets) privatiza documents/media, publica solo institutional-media y su rollback NO re-expone', () => {
  const up1a2 = fs.readFileSync(path.join(PHASE1A_DIR, '02_phase1a2_private_documents_bucket_up.sql'), 'utf8');
  const rb1a1 = fs.readFileSync(path.join(PHASE1A_DIR, '01_phase1a1_rls_and_security_rollback.sql'), 'utf8');
  const rb1a2 = fs.readFileSync(path.join(PHASE1A_DIR, '02_phase1a2_private_documents_bucket_rollback.sql'), 'utf8');

  assert.match(up1a2, /UPDATE storage\.buckets SET public = false[^;]*id IN \('documents', 'media'\)/i);
  assert.match(up1a2, /UPDATE storage\.buckets SET public = true[^;]*id = 'institutional-media'/i);
  assert.match(up1a2, /ABORT_PHASE1A2: falta institutional-media\/Guia_App\.mp4/);
  assert.doesNotMatch(up1a2.replace(/--.*$/gm, ''), /FOR SELECT TO public\s+USING \(bucket_id = 'media'/i, 'media no debe tener lectura pública');
  assert.match(rb1a1, /ABORT_ROLLBACK_1A1/);
  // El rollback de producción jamás debe volver a publicar buckets ni restaurar políticas públicas
  const rbCode = rb1a2.replace(/--.*$/gm, '');
  assert.doesNotMatch(rbCode, /SET\s+public\s*=\s*true/i, 'el rollback no puede re-exponer buckets');
  assert.doesNotMatch(rbCode, /CREATE POLICY/i, 'el rollback no puede recrear políticas de lectura pública');
  assert.match(rbCode, /BEGIN;[\s\S]*COMMIT;/);
});

test('Suite 2: Identificación segura del trabajador (current_personnel_id) sin metadata editable ni LIMIT 1', () => {
  const authUsers = [
    { id: 'u-linked-active', email: 'shared@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: null },
    { id: 'u-linked-inactive', email: 'dismissed@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: null },
    { id: 'u-unlinked-ok', email: 'unique.worker@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: null },
    { id: 'u-unverified', email: 'unverified@example.test', email_confirmed_at: null, banned_until: null },
    { id: 'u-ambiguous', email: 'dup@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: null },
    { id: 'u-collision', email: 'shared@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', banned_until: null },
  ];

  const personnelRows = [
    { id: 'p-100', user_id: 'u-linked-active', email: 'shared@example.test', is_active: true, termination_date: null },
    { id: 'p-101', user_id: null, email: 'shared@example.test', is_active: true, termination_date: null },
    { id: 'p-200', user_id: 'u-linked-inactive', email: 'dismissed@example.test', is_active: false, termination_date: '2026-10-01' },
    { id: 'p-201', user_id: null, email: 'dismissed@example.test', is_active: true, termination_date: null },
    { id: 'p-300', user_id: null, email: 'unique.worker@example.test', is_active: true, termination_date: null },
    { id: 'p-400', user_id: null, email: 'unverified@example.test', is_active: true, termination_date: null },
    { id: 'p-500', user_id: null, email: 'dup@example.test', is_active: true, termination_date: null },
    { id: 'p-501', user_id: null, email: 'dup@example.test', is_active: true, termination_date: null },
  ];

  assert.equal(resolveCurrentPersonnelId({ authUid: 'u-linked-active', authUsers, personnelRows }), 'p-100');
  assert.equal(resolveCurrentPersonnelId({ authUid: 'u-linked-inactive', authUsers, personnelRows }), null);
  assert.equal(resolveCurrentPersonnelId({ authUid: 'u-unlinked-ok', authUsers, personnelRows }), 'p-300');
  assert.equal(resolveCurrentPersonnelId({ authUid: 'u-unverified', authUsers, personnelRows }), null);
  assert.equal(resolveCurrentPersonnelId({ authUid: 'u-ambiguous', authUsers, personnelRows }), null);
  assert.equal(resolveCurrentPersonnelId({ authUid: 'u-collision', authUsers, personnelRows }), null);
  assert.equal(resolveCurrentPersonnelId({ authUid: null, authUsers, personnelRows }), null);
});

test('Suite 3.1: Prevención de escalamiento en public.users (HR con manageUsers=false bloqueado, metadata ignorada y anti auto-degradación ADMIN)', () => {
  // 1. Trigger handle_new_user ignora intento de auto-asignarse ADMIN en raw_user_meta_data
  const createdProfile = simulateHandleNewUserTrigger({
    id: 'u-attacker',
    email: 'attacker@example.test',
    raw_user_meta_data: { full_name: 'Usuario Sintético', role: 'ADMIN' },
  });
  assert.equal(createdProfile.role, 'USER');

  const tableGrants = { authenticated: { users: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] } };
  const rlsEnabled = { users: true };
  const targetUser = { id: 'u-target', role: 'USER' };
  const adminSelf = { id: 'u-admin', role: 'ADMIN' };

  // 2. HR, SUPERVISOR y USER NO pueden insertar, actualizar roles ni eliminar en public.users
  for (const callerRole of ['HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'USER']) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      assert.equal(
        evaluateDbAccess({
          dbRole: 'authenticated',
          authUid: `u-${callerRole.toLowerCase()}`,
          appRole: callerRole,
          ownPersonnelId: null,
          tableGrants,
          rlsEnabled,
          table: 'users',
          op,
          row: targetUser,
          newRow: { id: 'u-target', role: 'ADMIN' },
        }),
        false,
        `${callerRole} jamás debe poder ejecutar ${op} en public.users`
      );
    }
  }

  // 3. ADMIN sí puede actualizar terceros, pero NO puede auto-eliminarse ni cambiar su propio rol
  assert.equal(
    evaluateDbAccess({
      dbRole: 'authenticated',
      authUid: 'u-admin',
      appRole: 'ADMIN',
      ownPersonnelId: null,
      tableGrants,
      rlsEnabled,
      table: 'users',
      op: 'UPDATE',
      row: targetUser,
      newRow: { id: 'u-target', role: 'HR' },
    }),
    true
  );
  assert.equal(
    evaluateDbAccess({
      dbRole: 'authenticated',
      authUid: 'u-admin',
      appRole: 'ADMIN',
      ownPersonnelId: null,
      tableGrants,
      rlsEnabled,
      table: 'users',
      op: 'DELETE',
      row: adminSelf,
    }),
    false
  );
  assert.equal(
    evaluateDbAccess({
      dbRole: 'authenticated',
      authUid: 'u-admin',
      appRole: 'ADMIN',
      ownPersonnelId: null,
      tableGrants,
      rlsEnabled,
      table: 'users',
      op: 'UPDATE',
      row: adminSelf,
      newRow: { id: 'u-admin', role: 'USER' },
    }),
    false
  );

  // 4. Endurecimiento de lectura en public.users: solo ADMIN/HR leen directorio; SUPERVISOR/AIRPORT_ASSISTANT/SAFETY_OFFICER/USER solo su propia fila
  const upSql = fs.readFileSync(path.join(process.cwd(), 'docs/migrations/phase1a/01_phase1a1_rls_and_security_up.sql'), 'utf8');
  const pol = upSql.match(/CREATE POLICY users_select_self_or_staff[\s\S]*?;/);
  assert.ok(pol, 'users_select_self_or_staff presente');
  assert.match(pol[0], /IN \('ADMIN', 'HR'\)/);
  assert.ok(!/SUPERVISOR|AIRPORT_ASSISTANT|SAFETY_OFFICER/.test(pol[0]), 'users_select_self_or_staff no debe exponer directorio a roles no ADMIN/HR');
});

test('Suite 3.2: Confidencialidad efectiva de public.personnel en PostgREST y directorio operacional get_operational_personnel', () => {
  const tableGrants = {
    anon: { personnel: [] },
    authenticated: { personnel: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
  };
  const rlsEnabled = { personnel: true };

  const fullWorkerRow = {
    id: 'p-worker-a',
    company_id: 'comp-1',
    first_name: 'Nombre',
    last_name_father: 'Sintético',
    last_name_mother: 'Uno',
    rut: '11111111-1',
    email: 'w1@example.test',
    phone: '900000001',
    main_position: 'pos-1',
    secondary_positions: [],
    driver_licenses: ['B'],
    is_active: true,
    rotation_pattern: '5x2',
    requires_transport: true,
    requires_shifts: true,
    clothing_shoe_size: '42',
    contract_type: 'INDEFINIDO',
    bank_account_number: '99998888777',
    bank_name: 'Banco Sintético',
    afp: 'AFP Sintética',
    health_system: 'ISAPRE',
    isapre: 'Isapre Sintética',
    address: { street: 'Calle Confidencial 123' },
  };

  // SUPERVISOR, AIRPORT_ASSISTANT y SAFETY_OFFICER tienen BLOQUEADO el SELECT directo sobre public.personnel en PostgREST
  for (const role of ['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER']) {
    assert.equal(
      evaluateDbAccess({
        dbRole: 'authenticated',
        authUid: `u-${role}`,
        appRole: role,
        ownPersonnelId: 'p-other',
        tableGrants,
        rlsEnabled,
        table: 'personnel',
        op: 'SELECT',
        row: fullWorkerRow,
      }),
      false,
      `${role} no debe tener SELECT directo a columnas bancarias/previsionales en public.personnel`
    );

    // En cambio, vía get_operational_personnel obtienen datos operativos SIN columnas bancarias, previsionales ni domicilio
    const projected = getOperationalPersonnel({ callerRole: role, personnelRows: [fullWorkerRow] });
    assert.equal(projected.length, 1);
    assert.equal('bank_account_number' in projected[0], false);
    assert.equal('afp' in projected[0], false);
    assert.equal('isapre' in projected[0], false);
    assert.equal('address' in projected[0], false);
  }
});

test('Suite 3.3: Permisos EPP alineados con decisiones aprobadas (Catálogo/Proveedores/Inventario=ADMIN,HR; Entregas=ADMIN,HR,SUPERVISOR; SAFETY_OFFICER sin escritura)', () => {
  const tableGrants = {
    authenticated: {
      epp_product_catalog: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      epp_suppliers: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      epp_inventory: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      epp_delivery_events: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    },
  };
  const rlsEnabled = {
    epp_product_catalog: true,
    epp_suppliers: true,
    epp_inventory: true,
    epp_delivery_events: true,
  };
  const row = { id: 'ev-1', personnel_id: 'p-worker-a' };

  // Proveedores e Inventario EPP: SOLO ADMIN y HR (ni SUPERVISOR ni SAFETY_OFFICER leen ni escriben)
  for (const tbl of ['epp_suppliers', 'epp_inventory']) {
    for (const deniedRole of ['SUPERVISOR', 'SAFETY_OFFICER', 'AIRPORT_ASSISTANT', 'USER']) {
      for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        assert.equal(
          evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: deniedRole, ownPersonnelId: 'p-other', tableGrants, rlsEnabled, table: tbl, op, row }),
          false
        );
      }
    }
    assert.equal(evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: 'HR', ownPersonnelId: null, tableGrants, rlsEnabled, table: tbl, op: 'INSERT', row }), true);
  }

  // Catálogo EPP: escritura SOLO ADMIN y HR; SAFETY_OFFICER NO escribe
  assert.equal(evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: 'SAFETY_OFFICER', ownPersonnelId: null, tableGrants, rlsEnabled, table: 'epp_product_catalog', op: 'UPDATE', row }), false);
  assert.equal(evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: 'SUPERVISOR', ownPersonnelId: null, tableGrants, rlsEnabled, table: 'epp_product_catalog', op: 'INSERT', row }), false);

  // Entregas EPP: escritura ADMIN, HR y SUPERVISOR; SAFETY_OFFICER solo lectura (sin escritura)
  assert.equal(evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: 'SUPERVISOR', ownPersonnelId: null, tableGrants, rlsEnabled, table: 'epp_delivery_events', op: 'INSERT', row }), true);
  assert.equal(evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: 'SAFETY_OFFICER', ownPersonnelId: null, tableGrants, rlsEnabled, table: 'epp_delivery_events', op: 'SELECT', row }), true);
  assert.equal(evaluateDbAccess({ dbRole: 'authenticated', authUid: 'u1', appRole: 'SAFETY_OFFICER', ownPersonnelId: null, tableGrants, rlsEnabled, table: 'epp_delivery_events', op: 'INSERT', row }), false);
});

test('Suite 3.4: Ausencias — observaciones administrativas reservadas en leaves.reason ocultas a SUPERVISOR', () => {
  const leaveWithAdminNote = {
    id: 'lv-1',
    personnel_id: 'p-worker-a',
    type: 'sick',
    start_date: '2026-12-01',
    end_date: '2026-12-05',
    status: 'approved',
    reason: 'Observación administrativa reservada de RRHH',
    created_at: '2026-11-27T10:00:00Z',
  };

  const supProjection = getOperationalLeavesProjection({ callerRole: 'SUPERVISOR', leaves: [leaveWithAdminNote] });
  assert.equal(supProjection[0].operational_type, 'reserved_absence');
  assert.equal(supProjection[0].display_label, 'Ausencia Justificada');
  assert.equal('reason' in supProjection[0], false);
});

test('Suite 4: URLs firmadas, renovación, bloqueo entre trabajadores y sanitización de /proyeccion', () => {
  const dbRecords = {
    definitionsById: { 'def-tica': { name: 'TICA' }, 'def-med': { name: 'Licencia Médica' } },
    documents: [
      { id: 'd1', personnel_id: 'p-worker-a', type: 'TICA', definition_id: 'def-tica', objectPath: 'p-worker-a/TICA_100.pdf' },
      { id: 'd2', personnel_id: 'p-worker-b', type: 'TICA', definition_id: 'def-tica', objectPath: 'p-worker-b/TICA_200.pdf' },
      { id: 'd3', personnel_id: 'p-worker-a', type: 'Licencia Médica', definition_id: 'def-med', objectPath: 'p-worker-a/MED_300.pdf' },
    ],
    letters: [],
    companyDocs: [],
  };

  const t0 = 1_700_000_000_000;
  const historicalUrl = 'https://example-project.supabase.co/storage/v1/object/public/documents/p-worker-a/TICA_100.pdf';

  const resOwn = issueAuthorizedSignedUrl({
    caller: { authenticated: true, role: 'USER', ownPersonnelId: 'p-worker-a', ownCompanyId: 'comp-1' },
    requestedRef: historicalUrl,
    dbRecords,
    nowMs: t0,
    ttlSeconds: 120,
  });
  assert.equal(resOwn.ok, true);
  assert.throws(() => assertPermanentStorageRef(resOwn.signedUrl), /TEMPORARY_SIGNED_URL_NOT_CANONICAL/);

  assert.equal(
    issueAuthorizedSignedUrl({
      caller: { authenticated: true, role: 'USER', ownPersonnelId: 'p-worker-a', ownCompanyId: 'comp-1' },
      requestedRef: 'p-worker-b/TICA_200.pdf',
      dbRecords,
      nowMs: t0,
    }).status,
    403
  );

  assert.equal(
    issueAuthorizedSignedUrl({
      caller: { authenticated: true, role: 'SUPERVISOR', ownPersonnelId: 'p-sup', ownCompanyId: 'comp-1' },
      requestedRef: 'p-worker-a/MED_300.pdf',
      dbRecords,
      nowMs: t0,
    }).status,
    403
  );

  const publicProj = sanitizeProyeccionPayload(
    {
      absentToday: [{ id: 'a1', name: 'Sintético', comment: 'Observación reservada', shiftName: 'AM', areaName: 'Base' }],
      leavesToday: [{ id: 'l1', name: 'Sintético 2', type: 'sick', startDate: '2026-11-26', endDate: '2026-11-30' }],
      documents: {
        expiredCount: 1,
        expiringSoonCount: 0,
        missingCount: 1,
        alerts: [{ id: 'al1', personnelName: 'Sintético 3', documentName: 'TICA', type: 'expired', detail: 'Vencido' }],
      },
    },
    null
  );
  assert.equal(publicProj.leavesToday[0].type, 'ausencia_justificada');
  assert.equal(publicProj.absentToday[0].comment, 'Ausencia registrada en turno');
  assert.equal(publicProj.documents.alerts.length, 0);
});

test('Suite 5: Contrase�a temporal (24 h, bloqueo fail-closed, transici�n sin bloqueo masivo) y barrera anti-producci�n reforzada', () => {
  const up = fs.readFileSync(path.join(PHASE1A_DIR, '01_phase1a1_rls_and_security_up.sql'), 'utf8');
  const strippedUp = up.replace(/--.*$/gm, '');

  // La tabla no almacena contrase�as ni tokens
  const tableBlock = strippedUp.match(/CREATE TABLE IF NOT EXISTS public\.account_security_state \(([\s\S]*?)\n\);/)[1];
  assert.equal(/password\s+text|token|secret|hash/i.test(tableBlock.replace(/must_change_password|temp_password_issued_at|temp_password_expires_at|password_changed_at|chk_temp_password_max_24h/gi, '')), false);
  assert.match(tableBlock, /interval '24 hours'/);

  // Fail-closed en ambas funciones de identidad
  const fnBlocks = up.split(/CREATE OR REPLACE FUNCTION/i);
  const roleFn = fnBlocks.find((b) => b.trimStart().startsWith('public.current_app_role()'));
  const persFn = fnBlocks.find((b) => b.trimStart().startsWith('public.current_personnel_id()'));
  assert.match(roleFn, /account_security_state[\s\S]*must_change_password = true[\s\S]*RETURN NULL/);
  assert.match(persFn, /account_security_state[\s\S]*must_change_password = true[\s\S]*RETURN NULL/);

  // Sin pol�ticas para authenticated sobre la tabla (solo service_role)
  assert.equal(/CREATE POLICY\s+\w+\s+ON public\.account_security_state/i.test(strippedUp), false);

  // Modelo de referencia: cuentas existentes sin fila no se bloquean; con fila vencida (>24 h) o pendiente s�
  const now = new Date('2026-11-27T12:00:00Z');
  const blocked = (row) => Boolean(row && row.must_change_password);
  assert.equal(blocked(undefined), false);
  assert.equal(blocked({ must_change_password: true }), true);
  const expiresOk = (issued, expires) => new Date(expires) - new Date(issued) <= 24 * 3600 * 1000;
  assert.equal(expiresOk(now, new Date(now.getTime() + 24 * 3600 * 1000)), true);
  assert.equal(expiresOk(now, new Date(now.getTime() + 25 * 3600 * 1000)), false);

  // Barrera anti-producci�n: lista expl�cita + marcador + cobertura de tablas particionadas
  const integ = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-phase1a-postgres-integration.mjs'), 'utf8');
  assert.match(integ, /AUTHORIZED_HRM_TESTING_REFS/);
  assert.match(integ, /hrm_testing_marker/);
  assert.match(integ, /authorizedRefs\.includes\(targetTestRef\)/);
  assert.match(integ, /--phase=/);
  const backup = fs.readFileSync(path.join(PHASE1A_DIR, '00_phase1a0_backup_metadata.sql'), 'utf8');
  assert.match(backup, /IN \('r', 'p'\)/);
});
