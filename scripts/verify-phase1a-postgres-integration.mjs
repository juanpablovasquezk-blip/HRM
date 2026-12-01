/**
 * HRM — Fase 1A.0: Suite Real de Integración en PostgreSQL / Supabase Local (UP + 19 Escenarios + ROLLBACK + Comparación 1:1)
 *
 * Propósito (Sección 4):
 *   Validar sobre un motor PostgreSQL real o instancia Supabase local (JAMÁS producción):
 *     1. Captura de respaldo real mediante 00_phase1a0_backup_metadata.sql.
 *     2. Aplicación real de migración UP 01_phase1a1_rls_and_security_up.sql y 02_phase1a2_private_documents_bucket_up.sql.
 *     3. Pruebas reales con SET LOCAL ROLE (anon, authenticated, service_role) y JWT claims sintéticos cubriendo:
 *        - Acceso anónimo bloqueado en capa GRANT y capa RLS.
 *        - Aislamiento horizontal entre trabajadores (Worker A vs Worker B).
 *        - Prevención de escalamiento de privilegios en public.users (HR bloqueado, USER bloqueado,
 *          handle_new_user ignorando raw_user_meta_data.role, ADMIN bloqueado ante auto-degradación/auto-borrado).
 *        - Protección efectiva en PostgreSQL/PostgREST de columnas confidenciales de public.personnel
 *          (cuentas bancarias, AFP, ISAPRE, contratos, domicilio) frente a SUPERVISOR, AIRPORT_ASSISTANT y SAFETY_OFFICER,
 *          verificando get_operational_personnel().
 *        - Validación de los 7 roles (ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT, ASSISTANT -> AIRPORT_ASSISTANT, SAFETY_OFFICER, USER).
 *        - Mi Turno (current_personnel_id por UUID, bloqueo de inactivos sin fallback, correo confirmado único sin LIMIT 1).
 *        - Roster v1 y v2 (roster_v2_drafts, roster_v2_snapshots, plantillas y requerimientos).
 *        - Planificación diaria (shift_assignments, shift_requirements, roster_audit_logs).
 *        - Transporte (transport_requests, transport_logs).
 *        - EPP (Catálogo/Proveedores/Inventario = ADMIN,HR; Entregas/Formularios = ADMIN,HR,SUPERVISOR; SAFETY_OFFICER solo lectura).
 *        - Onboarding por token (onboarding_tokens inaccesible a anon/USER, operable por service_role).
 *        - Documentos y URLs firmadas + bucket documents privado en 1A.2 + media restringido solo a Guia_App.mp4.
 *        - WhatsApp (roster_shares protegido) y RIOHS (riohs_records, company_documents).
 *        - Reportes GeoVictoria (Asistencia operacional mantenida; Permisos exclusivo ADMIN/HR).
 *        - Proyección operacional (get_operational_leaves_projection sin columna reason reservada).
 *     4. Ensamblado automático de los scripts de rollback con el respaldo capturado en el paso 1,
 *        ejecución de 02_phase1a2_private_documents_bucket_rollback.sql + 01_phase1a1_rls_and_security_rollback.sql,
 *        y comparación exacta 1:1 de políticas RLS, privilegios GRANT, privilegios por defecto y buckets antes vs. después.
 *
 * Requisitos de ejecución segura (idéntica barrera anti-producción que verify-roster07-isolated-pg.mjs):
 *   TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres" node scripts/verify-phase1a-postgres-integration.mjs
 *
 * Garantía estricta:
 *   - Utiliza EXCLUSIVAMENTE datos sintéticos generados en tiempo de prueba.
 *   - Aborta inmediatamente si TEST_DATABASE_URL no está definida o si coincide con NEXT_PUBLIC_SUPABASE_URL.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';
import { copyVerified, ensureBucket, sha256Hex as sha256HexLocal } from './lib/storage-verified-copy.mjs';
import { probePublicStorageUrl, classifyPrivacyProbe } from './lib/storage-probe.mjs';
import { enforcePrivateBucketsAndPurge } from './lib/storage-cdn.mjs';

const ROOT = process.cwd();
const PHASE1A_DIR = path.join(ROOT, 'docs', 'migrations', 'phase1a');

const testDbUrl = process.env.TEST_DATABASE_URL;
const authorizedRefsRaw = process.env.AUTHORIZED_HRM_TESTING_REFS || process.env.HRM_TESTING_PROJECT_REF || '';
const authorizedRefs = authorizedRefsRaw
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

let prodHost = null;
const envLocalPath = path.join(ROOT, '.env.local');
if (fs.existsSync(envLocalPath)) {
  const envContent = fs.readFileSync(envLocalPath, 'utf8');
  const m = envContent.match(/^NEXT_PUBLIC_SUPABASE_URL=(.*)$/m);
  if (m) {
    try {
      prodHost = new URL(m[1].trim().replace(/^['"]|['"]$/g, '')).hostname.toLowerCase();
    } catch {
      prodHost = 'UNPARSEABLE_PROD_URL';
    }
  }
}

if (!testDbUrl) {
  console.error(
    '[PENDIENTE_HRM_TESTING] Defina TEST_DATABASE_URL y AUTHORIZED_HRM_TESTING_REFS apuntando exclusivamente al proyecto aislado HRM Testing para ejecutar la validación real UP + ROLLBACK.'
  );
  process.exit(2);
}

if (authorizedRefs.length === 0) {
  console.error(
    '[ABORTADO] Falta AUTHORIZED_HRM_TESTING_REFS (o HRM_TESTING_PROJECT_REF). Debe especificarse la lista explícita de referencias autorizadas de HRM Testing.'
  );
  process.exit(3);
}

let parsedTestUrl;
try {
  parsedTestUrl = new URL(testDbUrl);
} catch {
  console.error('[ABORTADO] TEST_DATABASE_URL no es una URL PostgreSQL válida.');
  process.exit(3);
}

const testHost = parsedTestUrl.hostname.toLowerCase();
const testUser = decodeURIComponent(parsedTestUrl.username || '').toLowerCase();
const dbHostMatch = testHost.match(/^db\.([a-z0-9-]+)\.supabase\.co$/i);
const poolerUserMatch = testUser.match(/^postgres\.([a-z0-9-]+)$/i);
const targetTestRef = dbHostMatch?.[1] || poolerUserMatch?.[1] || ((testHost === '127.0.0.1' || testHost === 'localhost') ? 'local' : null);

const prodRef = prodHost?.endsWith('.supabase.co') ? prodHost.split('.')[0] : null;
if (
  prodHost === 'UNPARSEABLE_PROD_URL' ||
  (prodHost && testHost.includes(prodHost)) ||
  (prodRef && (testHost.includes(prodRef) || testUser.includes(prodRef) || authorizedRefs.includes(prodRef)))
) {
  console.error('[ABORTADO] TEST_DATABASE_URL o AUTHORIZED_HRM_TESTING_REFS coincide con el proyecto productivo. Prohibido ejecutar pruebas sobre producción.');
  process.exit(3);
}

if (!targetTestRef || !authorizedRefs.includes(targetTestRef)) {
  console.error(
    `[ABORTADO] El destino (${targetTestRef || testHost}) no está en la lista explícita de proyectos autorizados HRM Testing (${authorizedRefs.join(', ')}).`
  );
  process.exit(3);
}

const isLocalHost = testHost === '127.0.0.1' || testHost === 'localhost' || testHost === '::1';
const sslCertCandidate = process.env.PGSSLROOTCERT || 'C:\\Respaldos\\FleetManager\\prod-ca-2021.crt';
const pgOptions = { max: 2, onnotice: () => {} };
if (!isLocalHost && fs.existsSync(sslCertCandidate)) {
  pgOptions.ssl = {
    ca: fs.readFileSync(sslCertCandidate, 'utf8'),
    rejectUnauthorized: true,
  };
}
const sql = postgres(testDbUrl, pgOptions);

// Modo de fase: --phase=diagnose | bootstrap | verify-bootstrap | full | 1a1 | 1a2 | apply-testing | update-users-policy
const phaseArg = (process.argv.find((a) => a.startsWith('--phase=')) || '--phase=full').split('=')[1];
if (!['diagnose', 'bootstrap', 'verify-bootstrap', 'reset-1a', 'full', '1a1', '1a2', 'apply-testing', 'update-users-policy'].includes(phaseArg)) {
  console.error('[ABORTADO] --phase debe ser diagnose, bootstrap, verify-bootstrap, reset-1a, full, 1a1, 1a2, apply-testing o update-users-policy.');
  process.exit(3);
}
const RUN_1A1 = !['diagnose', 'bootstrap', 'verify-bootstrap', 'reset-1a'].includes(phaseArg);
const RUN_1A2 = phaseArg === 'full' || phaseArg === '1a2' || phaseArg === 'apply-testing';

// Verificación positiva adicional del destino: la base debe declararse como HRM Testing por marcador explícito
async function assertTestingMarker() {
  const rows = await sql`SELECT to_regclass('public.hrm_testing_marker') IS NOT NULL AS has_marker`;
  if (!rows[0].has_marker) {
    // Primera ejecución: exigir que el esquema public esté completamente limpio (sin tablas de Fleet ni datos de HRM)
    const rels = await sql`
      SELECT count(*)::int AS c
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    `;
    if (rels[0].c > 0) {
      console.error(
        `[ABORTADO] El esquema public de destino contiene ${rels[0].c} tablas/vistas sin marcador hrm_testing_marker. Complete primero el respaldo y la limpieza controlada antes de inicializar HRM Testing.`
      );
      await sql.end();
      process.exit(3);
    }
    await sql`CREATE TABLE public.hrm_testing_marker (project_ref text PRIMARY KEY, created_at timestamptz DEFAULT now())`;
    await sql`ALTER TABLE public.hrm_testing_marker ENABLE ROW LEVEL SECURITY`;
    await sql`ALTER TABLE public.hrm_testing_marker FORCE ROW LEVEL SECURITY`;
    await sql`REVOKE ALL ON TABLE public.hrm_testing_marker FROM PUBLIC, anon, authenticated`;
    await sql`GRANT ALL ON TABLE public.hrm_testing_marker TO service_role`;
    await sql`DROP POLICY IF EXISTS hrm_testing_marker_service_only ON public.hrm_testing_marker`;
    await sql`CREATE POLICY hrm_testing_marker_service_only ON public.hrm_testing_marker FOR ALL TO service_role USING (true) WITH CHECK (true)`;
    await sql`INSERT INTO public.hrm_testing_marker (project_ref) VALUES (${targetTestRef})`;
  } else {
    const m = await sql`SELECT project_ref FROM public.hrm_testing_marker`;
    if (m.length !== 1 || m[0].project_ref !== targetTestRef) {
      console.error('[ABORTADO] El marcador hrm_testing_marker no coincide con la referencia autorizada.');
      await sql.end();
      process.exit(3);
    }
  }
}

// UUIDs 100% sintéticos de prueba
const IDS = {
  company: '10000000-0000-4000-8000-000000000001',
  area: '10000000-0000-4000-8000-000000000002',
  posOp: '10000000-0000-4000-8000-000000000003',
  shiftAm: '10000000-0000-4000-8000-000000000004',
  defTica: '10000000-0000-4000-8000-000000000005',
  defMed: '10000000-0000-4000-8000-000000000006',
  uAdmin: '20000000-0000-4000-8000-000000000001',
  uHr: '20000000-0000-4000-8000-000000000002',
  uSup: '20000000-0000-4000-8000-000000000003',
  uAssistLegacy: '20000000-0000-4000-8000-000000000004',
  uSafety: '20000000-0000-4000-8000-000000000005',
  uWorkerA: '20000000-0000-4000-8000-000000000006',
  uWorkerBUnlinked: '20000000-0000-4000-8000-000000000007',
  uWorkerAmbiguous: '20000000-0000-4000-8000-000000000008',
  pWorkerA: '30000000-0000-4000-8000-000000000001',
  pWorkerB: '30000000-0000-4000-8000-000000000002',
  pDup1: '30000000-0000-4000-8000-000000000003',
  pDup2: '30000000-0000-4000-8000-000000000004',
};

async function runAsRole(dbRole, uid, jwtRoleClaim, fn) {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${dbRole}`);
    await tx.unsafe(`SELECT set_config('request.jwt.claim.sub', ${uid ? `'${uid}'` : `''`}, true)`);
    await tx.unsafe(`SELECT set_config('request.jwt.claim.role', '${jwtRoleClaim || dbRole}', true)`);
    await tx.unsafe(
      `SELECT set_config('request.jwt.claims', '${JSON.stringify(uid ? { sub: uid, role: jwtRoleClaim || dbRole } : { role: dbRole })}', true)`
    );
    return await fn(tx);
  });
}

async function expectPgError(promise, label) {
  let failed = false;
  try {
    await promise;
  } catch {
    failed = true;
  }
  assert.equal(failed, true, `Se esperaba bloqueo/error PostgreSQL en: ${label}`);
}

// Bajo RLS un UPDATE/DELETE no autorizado se filtra sin error (0 filas). Se acepta: error PostgreSQL O 0 filas con RETURNING.
async function expectBlockedOrNoRows(promise, label) {
  let rows = null;
  try {
    rows = await promise;
  } catch {
    return;
  }
  assert.equal(rows.length, 0, `Se esperaba bloqueo o 0 filas afectadas en: ${label}`);
}

const isLocalTarget = targetTestRef === 'local';

function getHostedSupabaseAdminClient() {
  const secretKey = process.env.HRM_TESTING_SECRET_KEY || '';
  if (!secretKey) {
    throw new Error('[ABORTADO] Falta HRM_TESTING_SECRET_KEY (sb_secret_...) para operar Auth y Storage mediante las API oficiales de Supabase.');
  }
  if (fs.existsSync(envLocalPath)) {
    const prodEnv = fs.readFileSync(envLocalPath, 'utf8');
    if (prodEnv.includes(secretKey)) {
      throw new Error('[ABORTADO] HRM_TESTING_SECRET_KEY coincide con una llave en .env.local.');
    }
  }
  return createClient(`https://${targetTestRef}.supabase.co`, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function ensureHostedAuthAndStorage(supabase) {
  const syntheticUsersSpec = [
    { key: 'uAdmin', id: IDS.uAdmin, email: 'admin@synthetic.test' },
    { key: 'uHr', id: IDS.uHr, email: 'hr@synthetic.test' },
    { key: 'uSup', id: IDS.uSup, email: 'sup@synthetic.test' },
    { key: 'uAssistLegacy', id: IDS.uAssistLegacy, email: 'assist@synthetic.test' },
    { key: 'uSafety', id: IDS.uSafety, email: 'safety@synthetic.test' },
    { key: 'uWorkerA', id: IDS.uWorkerA, email: 'workera@synthetic.test' },
    { key: 'uWorkerBUnlinked', id: IDS.uWorkerBUnlinked, email: 'workerb@synthetic.test' },
    { key: 'uWorkerAmbiguous', id: IDS.uWorkerAmbiguous, email: 'dup@synthetic.test' },
  ];

  const { data: listed, error: listErr } = await supabase.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (listErr) throw new Error(`Auth Admin listUsers falló: ${listErr.message}`);

  const resolvedIds = { ...IDS };
  const existingByEmail = new Map((listed?.users || []).map((u) => [String(u.email || '').toLowerCase(), u]));

  for (const spec of syntheticUsersSpec) {
    const existing = existingByEmail.get(spec.email);
    if (existing) {
      resolvedIds[spec.key] = existing.id;
      continue;
    }
    const { data: created, error: createErr } = await supabase.auth.admin.createUser({
      id: spec.id,
      email: spec.email,
      password: `Synth_${spec.key}_2026!#99`,
      email_confirm: true,
    });
    if (createErr) throw new Error(`Auth Admin createUser(${spec.email}) falló: ${createErr.message}`);
    resolvedIds[spec.key] = created.user.id;
  }

  for (const bucketId of ['documents', 'media']) {
    const { data: existingBucket, error: getBucketErr } = await supabase.storage.getBucket(bucketId);
    if (getBucketErr && !/not found/i.test(getBucketErr.message)) {
      throw new Error(`Storage getBucket(${bucketId}) falló: ${getBucketErr.message}`);
    }
    if (!existingBucket) {
      const { error: createBucketErr } = await supabase.storage.createBucket(bucketId, { public: true });
      if (createBucketErr) throw new Error(`Storage createBucket(${bucketId}) falló: ${createBucketErr.message}`);
    } else if (!existingBucket.public) {
      const { error: updErr } = await supabase.storage.updateBucket(bucketId, { public: true });
      if (updErr) throw new Error(`Storage updateBucket(${bucketId}) falló: ${updErr.message}`);
    }
  }

  const uploads = [
    { bucket: 'media', path: 'Guia_App.mp4', content: Buffer.alloc(2048, 'GUIA-SINTETICA'), contentType: 'video/mp4' },
    { bucket: 'media', path: 'roster_shares/orphan_20260902.png', content: Buffer.from('synthetic-png-placeholder'), contentType: 'image/png' },
    { bucket: 'documents', path: 'p-a/tica.pdf', content: Buffer.from('%PDF-1.4 synthetic'), contentType: 'application/pdf' },
    { bucket: 'documents', path: 'p-a/med.pdf', content: Buffer.from('%PDF-1.4 synthetic medical'), contentType: 'application/pdf' },
    { bucket: 'documents', path: 'p-b/tica.pdf', content: Buffer.from('%PDF-1.4 synthetic worker B'), contentType: 'application/pdf' },
  ];
  for (const item of uploads) {
    const { error: upErr } = await supabase.storage.from(item.bucket).upload(item.path, item.content, {
      contentType: item.contentType,
      cacheControl: '0',
      upsert: true,
    });
    if (upErr) throw new Error(`Storage upload(${item.bucket}/${item.path}) falló: ${upErr.message}`);
  }

  // Preparación previa al UP 1A.2 (APIs oficiales): bucket institucional (privado hasta el UP) + copia verificada por tamaño y SHA-256
  await ensureBucket(supabase, 'institutional-media', { isPublic: false });
  const copy = await copyVerified(supabase, {
    srcBucket: 'media', srcPath: 'Guia_App.mp4', dstBucket: 'institutional-media', dstPath: 'Guia_App.mp4', contentType: 'video/mp4',
  });
  console.log(`   institutional-media/Guia_App.mp4 copiado y verificado (${copy.bytes} bytes, sha256=${copy.sha256.slice(0, 16)}…)`);

  return resolvedIds;
}

async function bootstrapLocalInfraOnly() {
  await sql.unsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN; END IF;
    END;
    $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS storage;
    GRANT USAGE ON SCHEMA public, auth, storage TO anon, authenticated, service_role;

    -- Emular los default privileges nativos de Supabase en public (solo entorno local)
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON ROUTINES TO postgres, anon, authenticated, service_role;

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      email text,
      email_confirmed_at timestamptz,
      banned_until timestamptz,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb
    );

    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY,
      name text NOT NULL,
      public boolean DEFAULT true,
      file_size_limit bigint,
      allowed_mime_types text[],
      avif_autodetection boolean DEFAULT false,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text REFERENCES storage.buckets(id),
      name text NOT NULL,
      metadata jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  `);
}

async function createPublicTablesAndPermissiveState() {
  await sql.unsafe(`

    CREATE TABLE IF NOT EXISTS public.companies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.areas (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, company_id uuid NOT NULL, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.positions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), area_id uuid, name text NOT NULL, requires_shifts boolean DEFAULT true, whatsapp_group_id text, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.shifts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, start_time time NOT NULL, end_time time NOT NULL, duration_hours numeric DEFAULT 8, requires_transport boolean DEFAULT false, company_id uuid, geov numeric, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.users (id uuid PRIMARY KEY, email text NOT NULL, full_name text NOT NULL DEFAULT '', role text NOT NULL DEFAULT 'USER', company_id uuid, avatar_url text, phone text, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.personnel (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid,
      company_id uuid NOT NULL,
      first_name text NOT NULL,
      last_name_father text NOT NULL,
      last_name_mother text NOT NULL DEFAULT '',
      rut text NOT NULL,
      email text,
      birth_date date NOT NULL DEFAULT '1990-01-01',
      address jsonb,
      phone text DEFAULT '',
      main_position uuid,
      secondary_positions text[],
      driver_licenses text[],
      prefers_night boolean DEFAULT false,
      avoids_night boolean DEFAULT false,
      is_active boolean DEFAULT true,
      fixed_shift_id uuid,
      rotation_pattern text,
      hire_date date,
      termination_date date,
      has_special_contract boolean DEFAULT false,
      requires_transport boolean DEFAULT true,
      emergency_contact_name text,
      emergency_contact_relationship text,
      emergency_contact_phone text,
      clothing_tshirt_size text,
      clothing_polar_size text,
      clothing_pants_size_letter text,
      clothing_pants_size_number text,
      clothing_shoe_size text,
      clothing_parka_size text,
      clothing_overall_size text,
      custom_clothing_sizes jsonb,
      onboarding_status text,
      afp text,
      health_system text,
      isapre text,
      gender text,
      bank_account_type text,
      bank_name text,
      bank_account_number text,
      nationality text,
      marital_status text,
      rejection_reason text,
      inactive_reason text,
      dismissal_status text,
      requires_shifts boolean DEFAULT true,
      contract_type text DEFAULT 'PLAZO_FIJO',
      contract_start_date date,
      contract_duration_days int,
      contract_end_date date,
      indefinite_contract_date date,
      ns22_anchor_date date,
      created_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS public.leaves (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, type text NOT NULL, start_date date NOT NULL, end_date date NOT NULL, status text NOT NULL DEFAULT 'pending', reason text, approved_by uuid, approved_at timestamptz, geov_permisos_downloaded_at timestamptz, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.document_definitions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid, name text NOT NULL, is_mandatory boolean DEFAULT true, is_active boolean DEFAULT true, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, type text NOT NULL, definition_id uuid, file_url text NOT NULL, status text DEFAULT 'APPROVED', created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.company_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, category text NOT NULL, title text NOT NULL, file_url text NOT NULL, file_name text NOT NULL, uploaded_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.shift_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, shift_id uuid NOT NULL, date date NOT NULL, area_id uuid NOT NULL, position_id uuid NOT NULL, status text NOT NULL DEFAULT 'scheduled', is_published boolean DEFAULT false, is_extra boolean DEFAULT false, paid_month text, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.shift_requirements (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), area_id uuid NOT NULL, position_id uuid NOT NULL, shift_id uuid NOT NULL, date date NOT NULL, required_count int NOT NULL DEFAULT 1, is_extra boolean DEFAULT false, priority text DEFAULT 'NORMAL', updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.shift_requirement_priority_quotas (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shift_requirement_id uuid NOT NULL, priority text NOT NULL, required_count int NOT NULL);
    CREATE TABLE IF NOT EXISTS public.requirement_templates (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), area_id uuid NOT NULL, position_id uuid NOT NULL, shift_id uuid NOT NULL, required_count int NOT NULL DEFAULT 1, days_of_week int[] DEFAULT ARRAY[1,2,3,4,5]);
    CREATE TABLE IF NOT EXISTS public.requirement_template_priority_quotas (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), area_id uuid NOT NULL, position_id uuid NOT NULL, shift_id uuid NOT NULL, day_of_week int NOT NULL, priority text NOT NULL, required_count int NOT NULL);
    CREATE TABLE IF NOT EXISTS public.roster_audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), assignment_id uuid, personnel_id uuid, date date, reason text, changed_by uuid, was_published boolean DEFAULT false, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.roster_v2_drafts (id text PRIMARY KEY, start_date date NOT NULL, end_date date NOT NULL, approval_status text NOT NULL DEFAULT 'pending_review', v2_metrics jsonb DEFAULT '{}'::jsonb, updated_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.roster_v2_snapshots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), start_date date NOT NULL, end_date date NOT NULL, engine text DEFAULT 'v2', created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.transport_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), assignment_id uuid, personnel_id uuid NOT NULL, date date NOT NULL, type text NOT NULL, transport_type text NOT NULL, status text DEFAULT 'PENDIENTE', created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.transport_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, date date NOT NULL, used_company_transport boolean DEFAULT true, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.personnel_contract_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, contract_type text NOT NULL, start_date date NOT NULL, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.personnel_letters (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, type text NOT NULL, date date NOT NULL, file_url text, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.dismissal_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, credential_type text NOT NULL, status text DEFAULT 'pending', created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.riohs_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, company_id uuid NOT NULL, status text DEFAULT 'pending', created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS public.bonus_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL, name text NOT NULL, default_amount numeric DEFAULT 0);
    CREATE TABLE IF NOT EXISTS public.bonus_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, bonus_type_id uuid NOT NULL, date date NOT NULL, amount numeric NOT NULL);
    CREATE TABLE IF NOT EXISTS public.special_bonuses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, date date NOT NULL, reason text NOT NULL, amount numeric NOT NULL);
    CREATE TABLE IF NOT EXISTS public.epp_product_catalog (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_type text NOT NULL, name text NOT NULL, is_active boolean DEFAULT true);
    CREATE TABLE IF NOT EXISTS public.epp_position_requirements (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), position_id uuid NOT NULL, product_type text NOT NULL, product_name text NOT NULL, quantity int DEFAULT 1, renewal_days int DEFAULT 365);
    CREATE TABLE IF NOT EXISTS public.epp_inventory (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, type text NOT NULL, name text NOT NULL, size text NOT NULL, price numeric DEFAULT 10000, invoice_number text DEFAULT 'FAC-1', stock_qty int DEFAULT 10);
    CREATE TABLE IF NOT EXISTS public.epp_suppliers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, is_active boolean DEFAULT true);
    CREATE TABLE IF NOT EXISTS public.epp_product_supplier_codes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), supplier_id uuid NOT NULL, product_catalog_id uuid NOT NULL, size text NOT NULL, supplier_code text NOT NULL);
    CREATE TABLE IF NOT EXISTS public.epp_delivery_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, delivery_date date NOT NULL, signed_form_url text, form_number int);
    CREATE TABLE IF NOT EXISTS public.epp_delivery_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), delivery_event_id uuid NOT NULL, product_name text NOT NULL, product_type text NOT NULL, size text NOT NULL, quantity int DEFAULT 1, reason text DEFAULT 'FIRST_TIME', renewal_days int DEFAULT 365, next_delivery_date date DEFAULT '2027-11-27');
    CREATE TABLE IF NOT EXISTS public.epp_size_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token uuid NOT NULL DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, expires_at timestamptz NOT NULL);
    CREATE TABLE IF NOT EXISTS public.onboarding_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, token uuid NOT NULL DEFAULT gen_random_uuid(), expires_at timestamptz NOT NULL);
    CREATE TABLE IF NOT EXISTS public.personnel_update_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token uuid NOT NULL DEFAULT gen_random_uuid(), personnel_id uuid NOT NULL, expires_at timestamptz NOT NULL);
    CREATE TABLE IF NOT EXISTS public.chile_national_holidays (date date PRIMARY KEY, year int NOT NULL, name text NOT NULL, irrenunciable boolean DEFAULT false);
    CREATE TABLE IF NOT EXISTS public.system_settings (key text PRIMARY KEY, value text NOT NULL);

    -- Reproducir estado permisivo productivo previo en public (GRANTs a anon/authenticated + lectura pública personnel + authenticated_all)
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;

    ALTER TABLE public.personnel ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS public_read_personnel ON public.personnel;
    CREATE POLICY public_read_personnel ON public.personnel FOR SELECT TO public USING (true);
    DROP POLICY IF EXISTS authenticated_all ON public.personnel;
    CREATE POLICY authenticated_all ON public.personnel FOR ALL TO authenticated USING (true) WITH CHECK (true);

    ALTER TABLE public.leaves ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS authenticated_all ON public.leaves;
    CREATE POLICY authenticated_all ON public.leaves FOR ALL TO authenticated USING (true) WITH CHECK (true);

    ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS authenticated_all ON public.users;
    CREATE POLICY authenticated_all ON public.users FOR ALL TO authenticated USING (true) WITH CHECK (true);
  `);
  // Completar columnas faltantes respecto al catálogo productivo (idempotente, solo public.*)
  await sql.unsafe(
    fs.readFileSync(path.join(PHASE1A_DIR, 'testing-env', '14_bootstrap_column_completion.sql'), 'utf8')
  );
}

async function seedLocalAuthAndStorageOnly() {
  await sql.unsafe(`
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE storage.buckets, storage.objects TO anon, authenticated, service_role;
    INSERT INTO storage.buckets (id, name, public) VALUES ('documents', 'documents', true), ('media', 'media', true), ('institutional-media', 'institutional-media', false)
      ON CONFLICT (id) DO UPDATE SET public = true;
    DROP POLICY IF EXISTS storage_public_all ON storage.objects;
    CREATE POLICY storage_public_all ON storage.objects FOR SELECT TO public USING (true);
  `);
  await sql`DELETE FROM storage.objects`;
  await sql`DELETE FROM auth.users`;
  await sql`
    INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
      (${IDS.uAdmin}, 'admin@synthetic.test', now()),
      (${IDS.uHr}, 'hr@synthetic.test', now()),
      (${IDS.uSup}, 'sup@synthetic.test', now()),
      (${IDS.uAssistLegacy}, 'assist@synthetic.test', now()),
      (${IDS.uSafety}, 'safety@synthetic.test', now()),
      (${IDS.uWorkerA}, 'workera@synthetic.test', now()),
      (${IDS.uWorkerBUnlinked}, 'workerb@synthetic.test', now()),
      (${IDS.uWorkerAmbiguous}, 'dup@synthetic.test', now())
  `;
  await sql`INSERT INTO storage.objects (bucket_id, name) VALUES ('media', 'Guia_App.mp4'), ('media', 'roster_shares/orphan_20260902.png'), ('documents', 'p-a/tica.pdf'), ('institutional-media', 'Guia_App.mp4')`;
}

async function seedSyntheticPublicData() {
  await sql`DELETE FROM public.epp_delivery_items`;
  await sql`DELETE FROM public.epp_delivery_events`;
  await sql`DELETE FROM public.epp_inventory`;
  await sql`DELETE FROM public.epp_suppliers`;
  await sql`DELETE FROM public.epp_product_catalog`;
  await sql`DELETE FROM public.documents`;
  await sql`DELETE FROM public.document_definitions`;
  await sql`DELETE FROM public.transport_requests`;
  await sql`DELETE FROM public.shift_assignments`;
  await sql`DELETE FROM public.leaves`;
  await sql`DELETE FROM public.onboarding_tokens`;
  await sql`DELETE FROM public.riohs_records`;
  await sql`DELETE FROM public.personnel`;
  await sql`DELETE FROM public.users`;
  await sql`DELETE FROM public.shifts`;
  await sql`DELETE FROM public.positions`;
  await sql`DELETE FROM public.areas`;
  await sql`DELETE FROM public.companies`;

  await sql`INSERT INTO public.companies (id, name) VALUES (${IDS.company}, 'Empresa Sintética Test')`;
  await sql`INSERT INTO public.areas (id, name, company_id) VALUES (${IDS.area}, 'Área Sintética', ${IDS.company})`;
  await sql`INSERT INTO public.positions (id, area_id, name) VALUES (${IDS.posOp}, ${IDS.area}, 'Operador Sintético')`;
  await sql`INSERT INTO public.shifts (id, name, start_time, end_time, company_id) VALUES (${IDS.shiftAm}, 'AM Sintético', '08:00', '17:00', ${IDS.company})`;
  await sql`INSERT INTO public.document_definitions (id, company_id, name) VALUES (${IDS.defTica}, ${IDS.company}, 'Credencial TICA'), (${IDS.defMed}, ${IDS.company}, 'Licencia Médica')`;

  await sql`
    INSERT INTO public.users (id, email, full_name, role, company_id) VALUES
      (${IDS.uAdmin}, 'admin@synthetic.test', 'Admin Sintético', 'ADMIN', ${IDS.company}),
      (${IDS.uHr}, 'hr@synthetic.test', 'HR Sintético', 'HR', ${IDS.company}),
      (${IDS.uSup}, 'sup@synthetic.test', 'Supervisor Sintético', 'SUPERVISOR', ${IDS.company}),
      (${IDS.uAssistLegacy}, 'assist@synthetic.test', 'Asistente Legado', 'ASSISTANT', ${IDS.company}),
      (${IDS.uSafety}, 'safety@synthetic.test', 'Prevencionista Sintético', 'SAFETY_OFFICER', ${IDS.company}),
      (${IDS.uWorkerA}, 'workera@synthetic.test', 'Trabajador A', 'USER', ${IDS.company}),
      (${IDS.uWorkerBUnlinked}, 'workerb@synthetic.test', 'Trabajador B', 'USER', ${IDS.company}),
      (${IDS.uWorkerAmbiguous}, 'dup@synthetic.test', 'Trabajador Ambiguo', 'USER', ${IDS.company})
  `;

  await sql`
    INSERT INTO public.personnel (id, user_id, company_id, first_name, last_name_father, rut, email, main_position, is_active, bank_account_number, afp, isapre)
    VALUES
      (${IDS.pWorkerA}, ${IDS.uWorkerA}, ${IDS.company}, 'Trabajador', 'SinteticoA', '10000001-1', 'workera@synthetic.test', ${IDS.posOp}, true, 'ACC-SECRET-A', 'AFP-A', 'ISAPRE-A'),
      (${IDS.pWorkerB}, NULL, ${IDS.company}, 'Trabajador', 'SinteticoB', '10000002-2', 'workerb@synthetic.test', ${IDS.posOp}, true, 'ACC-SECRET-B', 'AFP-B', 'ISAPRE-B'),
      (${IDS.pDup1}, NULL, ${IDS.company}, 'Dup', 'Uno', '10000003-3', 'dup@synthetic.test', ${IDS.posOp}, true, 'ACC-DUP-1', 'AFP-1', 'ISAPRE-1'),
      (${IDS.pDup2}, NULL, ${IDS.company}, 'Dup', 'Dos', '10000004-4', 'dup@synthetic.test', ${IDS.posOp}, true, 'ACC-DUP-2', 'AFP-2', 'ISAPRE-2')
  `;

  await sql`
    INSERT INTO public.leaves (personnel_id, type, start_date, end_date, status, reason) VALUES
      (${IDS.pWorkerA}, 'sick', '2026-12-01', '2026-12-03', 'approved', 'Observación administrativa reservada A'),
      (${IDS.pWorkerB}, 'vacation', '2026-12-10', '2026-12-15', 'pending', 'Solicitud de vacaciones')
  `;

  await sql`
    INSERT INTO public.documents (personnel_id, type, definition_id, file_url) VALUES
      (${IDS.pWorkerA}, 'TICA', ${IDS.defTica}, 'p-a/tica.pdf'),
      (${IDS.pWorkerA}, 'Licencia Médica', ${IDS.defMed}, 'p-a/med.pdf'),
      (${IDS.pWorkerB}, 'TICA', ${IDS.defTica}, 'p-b/tica.pdf')
  `;

  await sql`INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id) VALUES (${IDS.pWorkerA}, ${IDS.shiftAm}, '2026-12-05', ${IDS.area}, ${IDS.posOp}), (${IDS.pWorkerB}, ${IDS.shiftAm}, '2026-12-05', ${IDS.area}, ${IDS.posOp})`;
  await sql`INSERT INTO public.transport_requests (personnel_id, date, type, transport_type) VALUES (${IDS.pWorkerA}, '2026-12-05', 'ENTRADA', 'EMPRESA'), (${IDS.pWorkerB}, '2026-12-05', 'ENTRADA', 'PROPIO')`;
  await sql`INSERT INTO public.epp_inventory (company_id, type, name, size, price, invoice_number, stock_qty) VALUES (${IDS.company}, 'EPP', 'Zapatos Seguridad', '42', 45000, 'FAC-999', 20)`;
  await sql`INSERT INTO public.epp_suppliers (name) VALUES ('Proveedor Sintético')`;
  await sql`INSERT INTO public.onboarding_tokens (company_id, token, expires_at) VALUES (${IDS.company}, gen_random_uuid(), now() + interval '7 days')`;
  await sql`INSERT INTO public.riohs_records (personnel_id, company_id, status) VALUES (${IDS.pWorkerA}, ${IDS.company}, 'completed')`;
}

async function bootstrapIsolatedSupabaseSchema() {
  if (isLocalTarget) {
    await bootstrapLocalInfraOnly();
    await createPublicTablesAndPermissiveState();
    await seedLocalAuthAndStorageOnly();
    await seedSyntheticPublicData();
    return;
  }

  // Supabase administrado (ej. HRM Testing pxtsmwxeyruabdottqnl):
  // - public.* se administra por SQL directo (sin tocar auth.* ni storage.* en DDL/DML)
  // - Auth y Storage se administran exclusivamente mediante las API oficiales de Supabase
  const supabase = getHostedSupabaseAdminClient();
  await createPublicTablesAndPermissiveState();
  const resolvedIds = await ensureHostedAuthAndStorage(supabase);
  Object.assign(IDS, resolvedIds);
  await seedSyntheticPublicData();
}

async function captureMetadataBackup() {
  const raw = fs.readFileSync(path.join(PHASE1A_DIR, '00_phase1a0_backup_metadata.sql'), 'utf8');
  // Extraer el SELECT central cuando se ejecuta desde driver programático dentro de su propia transacción READ ONLY
  const selectOnly = raw
    .replace(/^\s*BEGIN TRANSACTION READ ONLY;\s*/m, '')
    .replace(/\s*COMMIT;\s*$/m, '');
  return await sql.begin('read only', async (tx) => {
    const rows = await tx.unsafe(selectOnly);
    return rows[0].phase1a0_metadata_backup;
  });
}

async function execTransactionalScript(sqlText) {
  const reserved = await sql.reserve();
  try {
    await reserved.unsafe(sqlText);
  } catch (err) {
    try {
      await reserved.unsafe('ROLLBACK');
    } catch {
      // No había transacción activa
    }
    throw err;
  } finally {
    reserved.release();
  }
}

function buildRollbackScripts(preBackup) {
  const publicPoliciesRestoreDdl = preBackup.active_policies
    .filter((p) => p.schemaname === 'public')
    .map((p) => p.recreate_policy_ddl)
    .join('\n');
  const storagePoliciesRestoreDdl = preBackup.active_policies
    .filter((p) => p.schemaname === 'storage' && p.tablename === 'objects')
    .map((p) => p.recreate_policy_ddl)
    .join('\n');
  const publicGrantsRestoreDdl = preBackup.table_grants
    .filter((g) => g.table_schema === 'public')
    .map((g) => `${g.revoke_before_restore_ddl}\n${g.restore_grant_ddl}`)
    .join('\n');
  const allowedDefaultAclRoles = isLocalTarget ? null : new Set([preBackup.executing_db_user || 'postgres']);
  const resetNewDefaultAclsDdl = (preBackup.watched_default_acl_scopes || [])
    .filter((s) => !s.existed_before_migration)
    .filter((s) => isLocalTarget || (allowedDefaultAclRoles.has(s.creator_role) && s.scope_schema !== 'storage'))
    .map((s) => s.reset_to_builtin_default_ddl)
    .filter(Boolean)
    .join('\n');
  const defaultPrivRestoreDdl = preBackup.default_privileges
    .filter((d) => isLocalTarget || (allowedDefaultAclRoles.has(d.target_role) && d.scope_schema !== 'storage'))
    .map((d) => d.restore_default_priv_ddl)
    .filter(Boolean)
    .join('\n');
  const rlsFlagsRestoreDdl = (preBackup.rls_relations || [])
    .filter((r) => r.relkind === 'r' && r.restore_rls_ddl)
    .map((r) => r.restore_rls_ddl)
    .join('\n');

  const rb1a2Raw = fs.readFileSync(path.join(PHASE1A_DIR, '02_phase1a2_private_documents_bucket_rollback.sql'), 'utf8');
  // Rollback SEGURO de producción (no re-expone nada) + restauración SOLO-TESTING para comparar 1:1 contra el respaldo previo al UP
  const rb1a2Safe = rb1a2Raw;
  const bucketRestoreDdl = (preBackup.storage_buckets || [])
    .filter((b) => ['documents', 'media', 'institutional-media'].includes(b.id))
    .map((b) => `UPDATE storage.buckets SET public = ${b.public ? 'true' : 'false'} WHERE id = '${b.id}';`)
    .join('\n');
  const rb1a2TestOnlyRestore = `
    BEGIN;
    ${bucketRestoreDdl || "UPDATE storage.buckets SET public = true WHERE id IN ('documents', 'media');\n    UPDATE storage.buckets SET public = false WHERE id = 'institutional-media';"}
    ${storagePoliciesRestoreDdl}
    COMMIT;
  `;
  const rb1a2Final = `${rb1a2Safe}\n${rb1a2TestOnlyRestore}`;

  const rb1a1Raw = fs.readFileSync(path.join(PHASE1A_DIR, '01_phase1a1_rls_and_security_rollback.sql'), 'utf8');
  const rb1a1Final = rb1a1Raw
    .replace('-- [PLACEHOLDER_2_1_RESET_NEWLY_CREATED_DEFAULT_ACLS]', resetNewDefaultAclsDdl)
    .replace('-- [PLACEHOLDER_2_2_RESTORE_ORIGINAL_DEFAULT_PRIVILEGES]', defaultPrivRestoreDdl)
    .replace('-- [PLACEHOLDER_2_3_RESTORE_ORIGINAL_RLS_FLAGS]', rlsFlagsRestoreDdl)
    .replace('-- [PLACEHOLDER_2_4_RESTORE_TABLE_COLUMN_SEQUENCE_ACLS]', publicGrantsRestoreDdl)
    .replace('-- [PLACEHOLDER_2_8_RESTORE_ORIGINAL_POLICIES]', publicPoliciesRestoreDdl);

  return { rb1a1Final, rb1a2Final, rb1a2Safe, rb1a2TestOnlyRestore };
}

async function runDiagnose() {
  const markerExists = await sql`SELECT to_regclass('public.hrm_testing_marker') IS NOT NULL AS exists`;
  const markerRows = markerExists[0].exists ? await sql`SELECT project_ref, created_at FROM public.hrm_testing_marker` : [];
  const publicTables = await sql`
    SELECT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    ORDER BY c.relname
  `;
  let authSyntheticCount = null;
  let storageBuckets = null;
  if (!isLocalTarget) {
    const supabase = getHostedSupabaseAdminClient();
    const { data: listed, error: listErr } = await supabase.auth.admin.listUsers({ page: 1, perPage: 200 });
    if (listErr) throw new Error(`Diagnóstico Auth falló: ${listErr.message}`);
    authSyntheticCount = (listed?.users || []).filter((u) => String(u.email || '').endsWith('@synthetic.test')).length;
    const { data: buckets, error: bErr } = await supabase.storage.listBuckets();
    if (bErr) throw new Error(`Diagnóstico Storage falló: ${bErr.message}`);
    storageBuckets = (buckets || []).map((b) => `${b.id}(public=${b.public})`);
  }
  console.log(JSON.stringify({
    target: targetTestRef,
    is_local: isLocalTarget,
    marker: markerRows,
    public_table_count: publicTables.length,
    phase1a1_artifacts: (await detectPhase1a1Artifacts()).detail,
    auth_synthetic_users: authSyntheticCount,
    storage_buckets: storageBuckets,
  }, null, 2));
}

const PHASE1A1_ARTIFACTS_SQL = `
  SELECT
    to_regclass('public.account_security_state') IS NOT NULL AS account_security_state,
    to_regclass('public.security_audit_logs') IS NOT NULL AS security_audit_logs,
    to_regprocedure('public.current_app_role()') IS NOT NULL AS current_app_role,
    to_regprocedure('public.current_personnel_id()') IS NOT NULL AS current_personnel_id,
    to_regprocedure('public.handle_new_user()') IS NOT NULL AS handle_new_user,
    to_regprocedure('public.enforce_users_role_security()') IS NOT NULL AS enforce_users_role_security,
    to_regprocedure('public.get_operational_personnel(boolean)') IS NOT NULL AS get_operational_personnel,
    to_regprocedure('public.get_operational_leaves_projection(date,date,text)') IS NOT NULL AS get_operational_leaves_projection,
    to_regprocedure('public.get_dashboard_leave_stats(date,date)') IS NOT NULL AS proj_dashboard,
    to_regprocedure('public.get_operational_dismissal_records(uuid[])') IS NOT NULL AS proj_personnel,
    to_regprocedure('public.get_report_bonus_records(date,date)') IS NOT NULL AS proj_reports,
    to_regprocedure('public.get_supervisor_session_person()') IS NOT NULL AS proj_supervisor,
    (SELECT count(*)::int FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'users' AND t.tgname = 'trg_enforce_users_role_security' AND NOT t.tgisinternal) AS users_trigger,
    (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND c.relname NOT IN ('leaves','personnel','users')) AS extra_rls_tables,
    (SELECT count(*)::int FROM pg_catalog.pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'institutional_media_public_read') AS phase1a2_storage_policies`;

async function detectPhase1a1Artifacts() {
  const r = (await sql.unsafe(PHASE1A1_ARTIFACTS_SQL))[0];
  return { present: Object.values(r).some((v) => v === true || (typeof v === 'number' && v > 0)), detail: r };
}

// Restablece HRM Testing al estado previo a 1A.1 revirtiendo TODOS los efectos del UP (transaccional):
//  políticas, flags RLS, ACL de tablas/secuencias, funciones (incl. handle_new_user), trigger, tablas nuevas y
//  default privileges (re-otorga anon SOLO donde el catálogo muestra entradas nativas de Supabase para
//  authenticated/service_role y anon fue removido; no se inventan entradas).
async function resetPhase1a1Artifacts() {
  await execTransactionalScript(`
    BEGIN;
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT policyname, tablename FROM pg_catalog.pg_policies WHERE schemaname = 'public' LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, r.tablename);
      END LOOP;
      FOR r IN SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'hrm_testing_marker' LOOP
        IF r.relname IN ('personnel', 'leaves', 'users') THEN
          EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.relname);
        ELSE
          EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', r.relname);
        END IF;
      END LOOP;
    END $$;
    -- Eliminar políticas de 1A.2 en storage.objects ANTES de eliminar current_app_role() (dependencia 2BP01)
    DROP POLICY IF EXISTS institutional_media_public_read ON storage.objects;
    DROP POLICY IF EXISTS institutional_media_admin_hr_manage ON storage.objects;
    DROP POLICY IF EXISTS media_admin_hr_manage ON storage.objects;
    UPDATE storage.buckets SET public = true  WHERE id IN ('documents', 'media');
    UPDATE storage.buckets SET public = false WHERE id = 'institutional-media';

    DROP TRIGGER IF EXISTS trg_enforce_users_role_security ON public.users;
    DROP FUNCTION IF EXISTS public.get_transport_pickup_addresses(uuid[]);
    DROP FUNCTION IF EXISTS public.get_supervisor_session_person();
    DROP FUNCTION IF EXISTS public.get_report_leaves_export(date, date, text[], boolean);
    DROP FUNCTION IF EXISTS public.get_report_special_bonuses(date, date);
    DROP FUNCTION IF EXISTS public.get_report_bonus_records(date, date);
    DROP FUNCTION IF EXISTS public.get_operational_dismissal_records(uuid[]);
    DROP FUNCTION IF EXISTS public.get_dashboard_compliance(uuid);
    DROP FUNCTION IF EXISTS public.get_dashboard_birthdays(integer);
    DROP FUNCTION IF EXISTS public.get_dashboard_leave_stats(date, date);
    DROP FUNCTION IF EXISTS public.delete_epp_delivery_event_tx(uuid, uuid);
    DROP FUNCTION IF EXISTS public.return_epp_delivery_item_tx(uuid, uuid, integer, text);
    DROP FUNCTION IF EXISTS public.register_epp_delivery_tx(uuid, uuid, date, jsonb, text, text);
    DROP FUNCTION IF EXISTS public.get_operational_leaves_projection(date, date, text);
    DROP FUNCTION IF EXISTS public.is_confidential_hr_or_medical_document(text, uuid);
    DROP FUNCTION IF EXISTS public.get_operational_personnel(boolean);
    DROP FUNCTION IF EXISTS public.current_personnel_id();
    DROP FUNCTION IF EXISTS public.enforce_users_role_security();
    DROP FUNCTION IF EXISTS public.current_app_role();
    DROP FUNCTION IF EXISTS public.handle_new_user();
    DROP TABLE IF EXISTS public.account_security_state;
    DROP TABLE IF EXISTS public.security_audit_logs;

    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated, service_role;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, service_role;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;

    DO $$
    DECLARE d record;
    BEGIN
      FOR d IN
        SELECT pg_catalog.pg_get_userbyid(a.defaclrole) AS rolname, a.defaclobjtype::text AS objtype
        FROM pg_catalog.pg_default_acl a
        JOIN pg_catalog.pg_namespace n ON n.oid = a.defaclnamespace
        WHERE n.nspname = 'public' AND a.defaclobjtype IN ('r', 'S', 'f')
          AND EXISTS (SELECT 1 FROM pg_catalog.aclexplode(a.defaclacl) x
                      WHERE x.grantee <> 0 AND pg_catalog.pg_get_userbyid(x.grantee) IN ('authenticated', 'service_role'))
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(a.defaclacl) x
                          WHERE x.grantee <> 0 AND pg_catalog.pg_get_userbyid(x.grantee) = 'anon')
      LOOP
        IF pg_catalog.pg_has_role(current_user, d.rolname, 'USAGE') THEN
          EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT ALL ON %s TO anon',
            d.rolname, CASE d.objtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' ELSE 'ROUTINES' END);
        ELSE
          RAISE EXCEPTION 'RESET_1A_NO_PRIVILEGE: no se pueden restaurar default privileges de % (rol ejecutor %)', d.rolname, current_user;
        END IF;
      END LOOP;
    END $$;
    COMMIT;
  `);
}

// Verificación explícita de línea base limpia (sin efectos de 1A.1) tras reset/bootstrap
async function assertCleanBaseline() {
  const art = await detectPhase1a1Artifacts();
  assert.equal(art.present, false, `Quedan artefactos de 1A.1: ${JSON.stringify(art.detail)}`);
  const hn = await sql`SELECT to_regprocedure('public.handle_new_user()') IS NOT NULL AS exists`;
  assert.equal(hn[0].exists, false, 'handle_new_user() no debería existir en la línea base');
  const pols = await sql`SELECT tablename || '.' || policyname AS k FROM pg_catalog.pg_policies WHERE schemaname = 'public' ORDER BY 1`;
  assert.deepEqual(pols.map((p) => p.k), ['leaves.authenticated_all', 'personnel.authenticated_all', 'personnel.public_read_personnel', 'users.authenticated_all'],
    'Las políticas de public deben ser exactamente las 4 permisivas de la línea base');
  const rls = await sql`
    SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity ORDER BY 1`;
  assert.deepEqual(rls.map((r) => r.relname), ['leaves', 'personnel', 'users'], 'RLS solo en leaves/personnel/users en la línea base');
  const anonPriv = await sql`SELECT has_table_privilege('anon', 'public.personnel', 'SELECT') AS anon_select, has_table_privilege('authenticated', 'public.documents', 'DELETE') AS auth_delete`;
  assert.equal(anonPriv[0].anon_select, true, 'anon debe conservar SELECT sobre personnel en la línea base');
  assert.equal(anonPriv[0].auth_delete, true, 'authenticated debe conservar ACL completa en la línea base');
  const dp = await sql`
    SELECT pg_catalog.pg_get_userbyid(a.defaclrole) AS rolname, a.defaclobjtype::text AS objtype,
           EXISTS (SELECT 1 FROM pg_catalog.aclexplode(a.defaclacl) x WHERE x.grantee <> 0 AND pg_catalog.pg_get_userbyid(x.grantee) = 'anon') AS anon,
           EXISTS (SELECT 1 FROM pg_catalog.aclexplode(a.defaclacl) x WHERE x.grantee <> 0 AND pg_catalog.pg_get_userbyid(x.grantee) IN ('authenticated','service_role')) AS other
    FROM pg_catalog.pg_default_acl a JOIN pg_catalog.pg_namespace n ON n.oid = a.defaclnamespace
    WHERE n.nspname = 'public' AND a.defaclobjtype IN ('r','S','f')`;
  const bad = dp.filter((d) => d.other && !d.anon);
  assert.equal(bad.length, 0, `Default privileges sin anon pese a existir authenticated/service_role: ${JSON.stringify(bad)}`);
  const cols = await sql`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'epp_delivery_events' AND column_name IN ('created_by','created_at')`;
  assert.equal(cols[0].c, 2, 'Columnas completadas (epp_delivery_events.created_by/created_at) ausentes');
  const summary = {
    policies: pols.length, rls_tables: rls.length, default_acl_scopes: dp.length,
    anon_default_restored: dp.filter((d) => d.anon).length,
  };
  console.log('[OK] Línea base verificada:', JSON.stringify(summary));
}

async function main() {
  try {
    if (phaseArg === 'reset-1a') {
      console.log('Restableciendo HRM Testing a la línea base previa a 1A.1 (revierte políticas, RLS, ACL, default privileges, funciones y trigger)...');
      await assertTestingMarker();
      const before = await detectPhase1a1Artifacts();
      console.log('Estado previo:', JSON.stringify(before.detail));
      await resetPhase1a1Artifacts();
      await createPublicTablesAndPermissiveState();
      await assertCleanBaseline();
      console.log('[OK] HRM Testing restablecido y línea base verificada. Ejecute --phase=bootstrap para reponer datos sintéticos y luego 1a1.');
      return;
    }
    if (phaseArg === 'diagnose') {
      console.log('Ejecutando diagnóstico de solo lectura en HRM Testing...');
      await runDiagnose();
      return;
    }
    if (phaseArg === 'update-users-policy') {
      console.log('Actualizando política users_select_self_or_staff en HRM Testing (validación incremental)...');
      await assertTestingMarker();
      await execTransactionalScript(`
        BEGIN;
        DROP POLICY IF EXISTS users_select_self_or_staff ON public.users;
        CREATE POLICY users_select_self_or_staff ON public.users
          FOR SELECT TO authenticated
          USING (id = auth.uid() OR public.current_app_role() IN ('ADMIN', 'HR'));
        COMMIT;
      `);
      console.log('[OK] Política users_select_self_or_staff restringida a id=auth.uid() o ADMIN/HR.');
      return;
    }

    if (phaseArg === 'verify-bootstrap') {
      console.log('Verificando estructura y datos sintéticos de HRM Testing (solo lectura)...');
      await assertTestingMarker();
      const publicTables = await sql`
        SELECT count(*)::int AS c
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'hrm_testing_marker'
      `;
      assert.equal(publicTables[0].c, 39, `Se esperaban 39 tablas productivas equivalentes y hay ${publicTables[0].c}`);
      const persCount = await sql`SELECT count(*)::int AS c FROM public.personnel`;
      const usersCount = await sql`SELECT count(*)::int AS c FROM public.users`;
      assert.equal(persCount[0].c, 4);
      assert.equal(usersCount[0].c, 8);
      if (!isLocalTarget) {
        const supabase = getHostedSupabaseAdminClient();
        const { data: listed, error: listErr } = await supabase.auth.admin.listUsers({ page: 1, perPage: 200 });
        if (listErr) throw new Error(`Verify Auth falló: ${listErr.message}`);
        const synthUsers = (listed?.users || []).filter((u) => String(u.email || '').endsWith('@synthetic.test'));
        assert.equal(synthUsers.length, 8, `Se esperaban 8 usuarios sintéticos en Auth y hay ${synthUsers.length}`);
        for (const bId of ['documents', 'media']) {
          const { data: b, error: bErr } = await supabase.storage.getBucket(bId);
          if (bErr || !b) throw new Error(`Falta bucket ${bId} en Storage`);
        }
      }
      const backupCheck = await captureMetadataBackup();
      assert.ok(Array.isArray(backupCheck.active_policies), 'active_policies debe ser arreglo');
      assert.ok(Array.isArray(backupCheck.default_privileges), 'default_privileges debe ser arreglo');
      console.log(`[OK] Verificación de bootstrap + respaldo de metadatos exitosa: ${publicTables[0].c} tablas, ${usersCount[0].c} usuarios sintéticos, ${persCount[0].c} fichas sintéticas, buckets documents/media listos, ${backupCheck.table_grants.length} ACLs respaldadas.`);
      return;
    }

    console.log('1. Verificando marcador HRM Testing e inicializando esquema aislado sintético...');
    await assertTestingMarker();
    {
      // Guardia: un estado parcial de 1A.1 contaminaría la línea base del respaldo (preBackup).
      const art = await detectPhase1a1Artifacts();
      if (art.present) {
        if (phaseArg === 'bootstrap') {
          // El bootstrap es el punto de recuperación: restablece la línea base antes de reinicializar (ya autorizado por el usuario)
          console.log(`[RECUPERACIÓN] Artefactos de 1A.1 detectados (${JSON.stringify(art.detail)}). Restableciendo línea base...`);
          await resetPhase1a1Artifacts();
        } else {
          throw new Error(
            `[ABORTADO] Existen artefactos de Fase 1A.1 previos (${JSON.stringify(art.detail)}). ` +
            'Ejecute primero --phase=bootstrap (recupera la línea base) o --phase=reset-1a.'
          );
        }
      }
    }
    await bootstrapIsolatedSupabaseSchema();

    if (phaseArg === 'bootstrap') {
      await assertCleanBaseline();
      const publicTables = await sql`
        SELECT count(*)::int AS c
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'hrm_testing_marker'
      `;
      console.log(`[OK] Bootstrap de HRM Testing completado (--phase=bootstrap): ${publicTables[0].c} tablas productivas equivalentes + datos 100% sintéticos listos. No se aplicaron migraciones 1A.1 ni 1A.2.`);
      return;
    }

    console.log('2. Ejecutando respaldo real 00_phase1a0_backup_metadata.sql antes de migrar...');
    const preBackup = await captureMetadataBackup();
    assert.ok(Array.isArray(preBackup.active_policies));
    if (!isLocalTarget) {
      // Persistir el respaldo previo al UP (solo definiciones de HRM Testing; sin credenciales ni datos) para restauraciones futuras
      const backupDir = process.env.HRM_TESTING_BACKUP_DIR || 'C:\\Respaldos\\FleetManager';
      if (fs.existsSync(backupDir)) {
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const backupFile = path.join(backupDir, `hrm_testing_pre_up_metadata_${phaseArg}_${stamp}.json`);
        if (!fs.existsSync(backupFile)) fs.writeFileSync(backupFile, JSON.stringify(preBackup, null, 2), { flag: 'wx' });
        console.log(`   Respaldo previo al UP guardado en: ${backupFile}`);
      }
    }

    // Confirmar que antes de migrar anon podía leer public.personnel
    const anonBefore = await runAsRole('anon', null, 'anon', (tx) => tx`SELECT count(*)::int AS c FROM public.personnel`);
    assert.equal(anonBefore[0].c, 4);

    const { rb1a1Final, rb1a2Final, rb1a2Safe, rb1a2TestOnlyRestore } = buildRollbackScripts(preBackup);
    let applied1A1 = false;
    let applied1A2 = false;
    let preProjFuncs = new Set();
    let appliedProjections = false;
    const rollbackProjections = async () => {
      if (!appliedProjections) return;
      const nowFuncs = await sql`
        SELECT p.oid::regprocedure::text AS sig
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      `;
      const added = nowFuncs.map((r) => r.sig).filter((s) => !preProjFuncs.has(s));
      if (added.length > 0) {
        await execTransactionalScript(
          `BEGIN;\n${added.map((s) => `DROP FUNCTION IF EXISTS ${s} CASCADE;`).join('\n')}\nCOMMIT;`
        );
      }
      appliedProjections = false;
    };

    try {
      console.log(`3. Aplicando migraciones UP (modo ${phaseArg})...`);
      await execTransactionalScript(fs.readFileSync(path.join(PHASE1A_DIR, '01_phase1a1_rls_and_security_up.sql'), 'utf8'));
      applied1A1 = true;
      const projDir = path.join(PHASE1A_DIR, 'projections');
      if (fs.existsSync(projDir)) {
        const projFiles = fs.readdirSync(projDir).filter((f) => f.endsWith('.sql')).sort();
        if (projFiles.length > 0) {
          const existingFuncs = await sql`
            SELECT p.oid::regprocedure::text AS sig
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
          `;
          preProjFuncs = new Set(existingFuncs.map((r) => r.sig));
          appliedProjections = true;
          for (const pf of projFiles) {
            await execTransactionalScript(fs.readFileSync(path.join(projDir, pf), 'utf8'));
          }
          console.log(`   Proyecciones operacionales aplicadas (${projFiles.length}): ${projFiles.join(', ')}`);
        }
      }
      if (!isLocalTarget) {
        await sql`NOTIFY pgrst, 'reload schema'`.catch(() => {});
      }
      if (RUN_1A2) {
        await execTransactionalScript(fs.readFileSync(path.join(PHASE1A_DIR, '02_phase1a2_private_documents_bucket_up.sql'), 'utf8'));
        applied1A2 = true;
        if (!isLocalTarget) {
          console.log('   Confirmando privacidad vía Storage API, purgando CDN y verificando bloqueo sostenido (hasta 120 s)...');
          const hostedSb = getHostedSupabaseAdminClient();
          const hostedKey = process.env.HRM_TESTING_SECRET_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
          await enforcePrivateBucketsAndPurge({
            supabase: hostedSb,
            baseUrl: `https://${targetTestRef}.supabase.co`,
            secretKey: hostedKey,
            buckets: ['documents', 'media'],
            pathsToVerify: [
              { bucket: 'documents', path: 'p-a/tica.pdf' },
              { bucket: 'media', path: 'Guia_App.mp4' },
              { bucket: 'media', path: 'roster_shares/orphan_20260902.png' },
            ],
          });
        }
      }

      if (phaseArg === 'apply-testing') {
        console.log('✔ [APPLY-TESTING] 1A.1 + proyecciones + 1A.2 aplicados en HRM Testing para pruebas de aplicación ([A]).');
        return;
      }

    console.log('4. Verificando bloqueo total de anon (GRANT + RLS) y resguardo de media/roster_shares...');
    await expectPgError(runAsRole('anon', null, 'anon', (tx) => tx`SELECT * FROM public.personnel`), 'anon SELECT personnel');
    await expectPgError(runAsRole('anon', null, 'anon', (tx) => tx`SELECT * FROM public.onboarding_tokens`), 'anon SELECT onboarding_tokens');
    if (RUN_1A2) {
      console.log('4A. [CAPA POSTGRESQL / RLS] Verificando bucket documents=false, storage.objects y aislamiento en public.documents...');
      const anonObjs = await runAsRole('anon', null, 'anon', (tx) => tx`SELECT bucket_id, name FROM storage.objects ORDER BY bucket_id, name`);
      assert.deepEqual(anonObjs.map((r) => r.bucket_id + '/' + r.name), ['institutional-media/Guia_App.mp4'], `anon solo puede leer material institucional; obtuvo ${JSON.stringify(anonObjs)}`);
      const bucketFlags = Object.fromEntries((await sql`SELECT id, public FROM storage.buckets WHERE id IN ('documents','media','institutional-media')`).map((b) => [b.id, b.public]));
      assert.deepEqual(bucketFlags, { documents: false, media: false, 'institutional-media': true }, 'Arquitectura de 3 buckets');

      await expectBlockedOrNoRows(
        runAsRole('authenticated', IDS.uWorkerA, 'authenticated', (tx) =>
          tx`INSERT INTO storage.objects (bucket_id, name) VALUES ('media', 'unauthorized.mp4') RETURNING id`
        ),
        'USER intentando escribir en bucket media'
      );

      const workerADocs = await runAsRole('authenticated', IDS.uWorkerA, 'authenticated', (tx) => tx`SELECT file_url FROM public.documents ORDER BY file_url`);
      assert.deepEqual(workerADocs.map((d) => d.file_url), ['p-a/med.pdf', 'p-a/tica.pdf']);
      const workerBDocs = await runAsRole('authenticated', IDS.uWorkerBUnlinked, 'authenticated', (tx) => tx`SELECT file_url FROM public.documents ORDER BY file_url`);
      assert.deepEqual(workerBDocs.map((d) => d.file_url), ['p-b/tica.pdf']);
      const supDocs1a2 = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT type FROM public.documents`);
      assert.equal(supDocs1a2.some((d) => d.type === 'Licencia Médica'), false, 'SUPERVISOR no debe ver documentos médicos reservados');

      if (!isLocalTarget) {
        console.log('4B. [CAPA SUPABASE STORAGE API] Verificando URLs públicas, rechazo anónimo, URLs firmadas (Secret Key) y expiración...');
        const supabase = getHostedSupabaseAdminClient();

        const anonSignRes = await fetch(`https://${targetTestRef}.supabase.co/storage/v1/object/sign/documents/p-a/tica.pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expiresIn: 60 }),
        });
        assert.ok(anonSignRes.status >= 400, `Usuario anónimo sin Secret Key no puede generar URL firmada (devolvió ${anonSignRes.status})`);

        const pubDoc = await probePublicStorageUrl(`https://${targetTestRef}.supabase.co/storage/v1/object/public/documents/p-a/tica.pdf`);
        assert.ok(pubDoc.status >= 400, `URL pública de bucket privado documents debe fallar, devolvió ${pubDoc.status} (${JSON.stringify(pubDoc.headers)})`);

        // Sonda sin caché previa en media (distingue origen público vs caché CDN residual)
        const uncachedProbe = await probePublicStorageUrl(`https://${targetTestRef}.supabase.co/storage/v1/object/public/media/uncached_probe_${Date.now()}.txt`);
        const { data: apiMediaBucket } = await supabase.storage.getBucket('media');
        console.log(`   [DIAGNÓSTICO STORAGE] getBucket(media).public=${apiMediaBucket?.public}, sonda sin caché=${uncachedProbe.status} (${JSON.stringify(uncachedProbe.headers)})`);

        const oldGuide = await probePublicStorageUrl(`https://${targetTestRef}.supabase.co/storage/v1/object/public/media/Guia_App.mp4`);
        const guideVerdict = classifyPrivacyProbe({
          historicalStatus: oldGuide.status,
          historicalHeaders: oldGuide.headers,
          uncachedOriginStatus: uncachedProbe.status,
        });
        assert.ok(guideVerdict.ok, `media está privatizado (${guideVerdict.verdict}): ${guideVerdict.detail}`);
        const instRes = await fetch(`https://${targetTestRef}.supabase.co/storage/v1/object/public/institutional-media/Guia_App.mp4`);
        assert.equal(instRes.status, 200, `institutional-media/Guia_App.mp4 debe ser público (HTTP 200), devolvió ${instRes.status}`);
        const instBytes = Buffer.from(await instRes.arrayBuffer());
        const { data: origBlob, error: origErr } = await supabase.storage.from('media').download('Guia_App.mp4');
        assert.ifError(origErr);
        const origBytes = Buffer.from(await origBlob.arrayBuffer());
        assert.equal(sha256HexLocal(instBytes), sha256HexLocal(origBytes), 'SHA-256 de la copia pública = original archivado en media');
        assert.equal(instBytes.length, origBytes.length, 'Tamaño de la copia pública = original');

        const pubOrphan = await probePublicStorageUrl(`https://${targetTestRef}.supabase.co/storage/v1/object/public/media/roster_shares/orphan_20260902.png`);
        const orphanVerdict = classifyPrivacyProbe({
          historicalStatus: pubOrphan.status,
          historicalHeaders: pubOrphan.headers,
          uncachedOriginStatus: uncachedProbe.status,
        });
        // BLOQUEANTE de seguridad: roster_shares no puede ser accesible por URL pública directa
        assert.ok(orphanVerdict.ok, `[BLOQUEANTE] media/roster_shares/* (${orphanVerdict.verdict}): ${orphanVerdict.detail}`);
        console.log(`[OK] media/roster_shares/orphan_20260902.png bloqueado en URL pública (HTTP ${pubOrphan.status}).`);

        const { data: signedOk, error: signErr } = await supabase.storage.from('documents').createSignedUrl('p-a/tica.pdf', 300);
        assert.ifError(signErr);
        const signedTok = new URL(signedOk.signedUrl).searchParams.get('token');
        const signedClaims = signedTok ? JSON.parse(Buffer.from(signedTok.split('.')[1], 'base64url').toString()) : null;
        assert.equal(signedClaims.exp - signedClaims.iat, 300, 'TTL real de HRM debe ser exactamente 300 s');
        const signedGet1 = await fetch(signedOk.signedUrl);
        assert.equal(signedGet1.status, 200, `URL firmada TTL 300 s (#1) debe devolver HTTP 200, devolvió ${signedGet1.status}`);
        assert.ok((await signedGet1.text()).includes('%PDF-1.4 synthetic'), 'Contenido descargado con URL firmada debe coincidir');
        const signedGet2 = await fetch(signedOk.signedUrl);
        assert.equal(signedGet2.status, 200, `URL firmada TTL 300 s (#2) debe devolver HTTP 200`);
        await signedGet2.arrayBuffer();
        const signedCc = String(signedGet2.headers.get('cache-control') || '').toLowerCase();
        assert.ok(!signedCc.includes('public'), `URL firmada no debe responder Cache-Control public (${signedCc})`);

        const tamperedUrl = signedOk.signedUrl.replace(/token=[^&]+/, 'token=invalid_tampered_token');
        const tamperedGet = await fetch(tamperedUrl);
        assert.ok(tamperedGet.status >= 400, `URL firmada manipulada debe rechazarse, devolvió ${tamperedGet.status}`);

        const { data: signedShort, error: shortErr } = await supabase.storage.from('documents').createSignedUrl('p-a/tica.pdf', 1);
        assert.ifError(shortErr);
        const preExpire = await fetch(signedShort.signedUrl);
        assert.equal(preExpire.status, 200, 'URL firmada vigente (1s) debe servir antes de expirar');
        await preExpire.arrayBuffer();
        await new Promise((r) => setTimeout(r, 2500));
        const expiredGet = await fetch(signedShort.signedUrl);
        assert.ok(expiredGet.status >= 400, `URL firmada previamente consultada debe rechazarse tras expirar, devolvió ${expiredGet.status}`);
        console.log('[OK] [CAPA SUPABASE STORAGE API] Pruebas de Storage privado, rechazo anónimo, URLs firmadas y expiración completadas.');
      }
    }

    console.log('5. Verificando Mi Turno, current_personnel_id (UUID, email único y rechazo de ambiguos) y aislamiento horizontal...');
    const workerAPers = await runAsRole('authenticated', IDS.uWorkerA, 'authenticated', (tx) => tx`SELECT id FROM public.personnel`);
    assert.deepEqual(workerAPers.map((r) => r.id), [IDS.pWorkerA]);

    const workerBPers = await runAsRole('authenticated', IDS.uWorkerBUnlinked, 'authenticated', (tx) => tx`SELECT id FROM public.personnel`);
    assert.deepEqual(workerBPers.map((r) => r.id), [IDS.pWorkerB]);

    const dupPers = await runAsRole('authenticated', IDS.uWorkerAmbiguous, 'authenticated', (tx) => tx`SELECT id FROM public.personnel`);
    assert.equal(dupPers.length, 0, 'Correo duplicado no vinculado debe devolver 0 filas');

    await expectBlockedOrNoRows(
      runAsRole('authenticated', IDS.uWorkerA, 'authenticated', (tx) => tx`DELETE FROM public.leaves WHERE personnel_id = ${IDS.pWorkerA} RETURNING id`),
      'Worker DELETE directo en leaves'
    );
    const leavesStillThere = await sql`SELECT count(*)::int AS c FROM public.leaves WHERE personnel_id = ${IDS.pWorkerA}`;
    assert.equal(leavesStillThere[0].c, 1, 'La ausencia del Worker A debe seguir existiendo tras el DELETE bloqueado');

    console.log('6. Verificando prevención de escalamiento de privilegios en public.users (HR y USER bloqueados)...');
    await expectBlockedOrNoRows(
      runAsRole('authenticated', IDS.uHr, 'authenticated', (tx) => tx`UPDATE public.users SET role = 'ADMIN' WHERE id = ${IDS.uHr} RETURNING id`),
      'HR intentando elevarse a ADMIN'
    );
    await expectBlockedOrNoRows(
      runAsRole('authenticated', IDS.uAdmin, 'authenticated', (tx) => tx`UPDATE public.users SET role = 'USER' WHERE id = ${IDS.uAdmin} RETURNING id`),
      'ADMIN intentando auto-degradarse'
    );
    const rolesAfter = await sql`SELECT id, role FROM public.users WHERE id IN (${IDS.uHr}, ${IDS.uAdmin}) ORDER BY role`;
    assert.deepEqual(rolesAfter.map((r) => r.role).sort(), ['ADMIN', 'HR'], 'Los roles de HR y ADMIN no deben haber cambiado');

    console.log('7. Verificando confidencialidad de columnas de public.personnel y observaciones reservadas de leaves frente a SUPERVISOR...');
    const supDirectPers = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT id, bank_account_number FROM public.personnel`);
    assert.equal(supDirectPers.length, 0, 'SUPERVISOR no debe tener SELECT directo sobre public.personnel');

    const supOpPers = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT * FROM public.get_operational_personnel(true)`);
    assert.equal(supOpPers.length, 4);
    assert.equal('bank_account_number' in supOpPers[0], false);
    assert.equal('afp' in supOpPers[0], false);

    const supDirectLeaves = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT * FROM public.leaves`);
    assert.equal(supDirectLeaves.length, 0);

    const supProjLeaves = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT * FROM public.get_operational_leaves_projection(NULL, NULL, NULL)`);
    assert.equal(supProjLeaves.length, 2);
    assert.equal('reason' in supProjLeaves[0], false);

    const supDocs = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT type FROM public.documents`);
    assert.equal(supDocs.some((d) => d.type === 'Licencia Médica'), false);

    console.log('7B. [NÚCLEO REAL DEL ENDPOINT /api/documents/signed-url + RLS POSTGRESQL] URLs firmadas por rol (Storage simulado; la autorización la decide RLS real)...');
    {
      const coreMod = await import(pathToFileURL(path.join(ROOT, 'src', 'lib', 'storage', 'signed-url-core.ts')).href);
      const { issueSignedUrl: issue, PRIVATE_FILE_KINDS: KINDS } = coreMod;
      const docRows = await sql`SELECT id, file_url FROM public.documents`;
      const idOf = (u) => docRows.find((d) => d.file_url === u)?.id;
      const histRow = (await sql`INSERT INTO public.documents (personnel_id, type, definition_id, file_url)
        VALUES (${IDS.pWorkerA}, 'TICA', ${IDS.defTica}, 'https://synthetic.supabase.co/storage/v1/object/public/documents/p-a/hist.pdf') RETURNING id`)[0];
      const mediaRow = (await sql`INSERT INTO public.documents (personnel_id, type, definition_id, file_url)
        VALUES (${IDS.pWorkerA}, 'TICA', ${IDS.defTica}, 'https://synthetic.supabase.co/storage/v1/object/public/media/roster_shares/orphan_20260902.png') RETURNING id`)[0];
      const D = { ticaA: idOf('p-a/tica.pdf'), medA: idOf('p-a/med.pdf'), ticaB: idOf('p-b/tica.pdf'), hist: histRow.id, media: mediaRow.id };
      assert.ok(D.ticaA && D.medA && D.ticaB, 'documentos sintéticos presentes');

      const signLog = [];
      const depsFor = (uid) => ({
        getSessionUserId: async () => uid,
        isPasswordChangePending: async (u) => {
          const r = await sql`SELECT must_change_password FROM public.account_security_state WHERE user_id = ${u}`;
          return r[0]?.must_change_password === true;
        },
        fetchRowAsUser: async (table, column, id) => {
          const known = Object.values(KINDS).some((k) => k.table === table && k.column === column);
          assert.ok(known, `tabla/columna fuera de la lista blanca: ${table}.${column}`);
          const rows = await runAsRole('authenticated', uid, 'authenticated', (tx) =>
            tx.unsafe(`SELECT ${column} AS v FROM public.${table} WHERE id = $1`, [id]));
          return rows.length ? { value: rows[0].v } : null;
        },
        createSignedUrl: async (bucket, p, ttl) => { signLog.push({ bucket, p, ttl }); return `https://stub.invalid/${bucket}/${p}`; },
      });
      const ask = async (uid, docId) => (await issue(depsFor(uid), { kind: 'personnel_document', id: docId })).status;

      const users = [
        ['ADMIN', IDS.uAdmin], ['HR', IDS.uHr], ['SUPERVISOR', IDS.uSup], ['ASSISTANT→AIRPORT_ASSISTANT', IDS.uAssistLegacy],
        ['SAFETY_OFFICER', IDS.uSafety], ['USER (Worker A)', IDS.uWorkerA], ['USER (Worker B)', IDS.uWorkerBUnlinked], ['USER (correo ambiguo)', IDS.uWorkerAmbiguous],
      ];
      const matrix = {};
      for (const [label, uid] of users) {
        matrix[label] = {
          ticaA: await ask(uid, D.ticaA), medA: await ask(uid, D.medA), ticaB: await ask(uid, D.ticaB), histA: await ask(uid, D.hist), mediaBucket: await ask(uid, D.media),
        };
      }
      console.table(matrix);

      for (const label of ['ADMIN', 'HR']) {
        assert.deepEqual([matrix[label].ticaA, matrix[label].medA, matrix[label].ticaB, matrix[label].histA], [200, 200, 200, 200], `${label}: acceso total a documents`);
        assert.equal(matrix[label].mediaBucket, 403, `${label}: referencia al bucket media NO se firma (bucket no permitido)`);
      }
      assert.deepEqual([matrix['SUPERVISOR'].ticaA, matrix['SUPERVISOR'].ticaB], [200, 200], 'SUPERVISOR accede a documentos operacionales');
      assert.equal(matrix['SUPERVISOR'].medA, 404, 'SUPERVISOR NO obtiene URL de documento médico reservado');
      for (const label of ['ASSISTANT→AIRPORT_ASSISTANT', 'SAFETY_OFFICER']) {
        assert.equal(matrix[label].medA, 404, `${label}: sin acceso a documento médico reservado`);
      }
      const wa = matrix['USER (Worker A)'];
      assert.deepEqual([wa.ticaA, wa.medA, wa.histA], [200, 200, 200], 'Worker A accede a sus propios documentos (incluida URL histórica)');
      assert.equal(wa.ticaB, 404, 'Worker A NO puede firmar documentos de Worker B (aislamiento horizontal)');
      const wb = matrix['USER (Worker B)'];
      assert.equal(wb.ticaB, 200, 'Worker B accede al propio');
      assert.deepEqual([wb.ticaA, wb.medA, wb.histA], [404, 404, 404], 'Worker B NO accede a documentos de Worker A');
      assert.deepEqual(Object.values(matrix['USER (correo ambiguo)']).filter((s) => s === 200), [], 'Correo ambiguo no vinculado: ningún acceso');

      // Anónimo: sin sesión => 401 (nunca consulta ni firma) y, además, el rol anon de PostgreSQL no ve filas
      const before = signLog.length;
      assert.equal((await issue(depsFor(null), { kind: 'personnel_document', id: D.ticaA })).status, 401, 'anónimo -> 401');
      assert.equal(signLog.length, before, 'anónimo no firma');
      await expectPgError(runAsRole('anon', null, 'anon', (tx) => tx`SELECT id FROM public.documents`), 'anon leyendo documents');

      // Cambio obligatorio de contraseña pendiente: 403 aunque el dueño sea el trabajador
      await sql`INSERT INTO public.account_security_state (user_id, must_change_password, temp_password_issued_at, temp_password_expires_at, issued_by, issued_by_role)
                VALUES (${IDS.uWorkerA}, true, now(), now() + interval '24 hours', ${IDS.uHr}, 'HR')`;
      assert.equal(await ask(IDS.uWorkerA, D.ticaA), 403, 'cuenta con cambio obligatorio pendiente: 403');
      await sql`DELETE FROM public.account_security_state WHERE user_id = ${IDS.uWorkerA}`;
      assert.equal(await ask(IDS.uWorkerA, D.ticaA), 200, 'tras levantar el cambio obligatorio recupera el acceso (sin bloqueo circular)');

      // Todas las firmas emitidas usaron TTL de 300 s y bucket documents
      assert.ok(signLog.length > 0 && signLog.every((s) => s.ttl === 300 && s.bucket === 'documents'), 'TTL 300 s y bucket documents');
      await sql`DELETE FROM public.documents WHERE id IN (${histRow.id}, ${mediaRow.id})`;
      console.log(`[OK] 7B núcleo del endpoint + RLS real: ${signLog.length} URLs firmadas simuladas, todas con TTL 300 s.`);
    }

    console.log('7C. [REGRESIÓN POR ROL — INFORMATIVA] Filas visibles por rol con el CLIENTE DE USUARIO (RLS real) en las tablas que consume la aplicación...');
    {
      const tables = ['personnel', 'leaves', 'documents', 'users', 'shift_assignments', 'transport_requests', 'epp_inventory', 'epp_suppliers',
        'riohs_records', 'onboarding_tokens', 'companies', 'areas', 'positions', 'shifts', 'document_definitions'];
      const roles = [
        ['ADMIN', IDS.uAdmin], ['HR', IDS.uHr], ['SUPERVISOR', IDS.uSup], ['AIRPORT_ASSISTANT', IDS.uAssistLegacy],
        ['SAFETY_OFFICER', IDS.uSafety], ['USER', IDS.uWorkerA],
      ];
      const totals = {};
      for (const t of tables) totals[t] = (await sql.unsafe(`SELECT count(*)::int AS c FROM public.${t}`))[0].c;
      const matrix = {};
      for (const t of tables) {
        matrix[t] = { total: totals[t] };
        for (const [label, uid] of roles) {
          try {
            const rows = await runAsRole('authenticated', uid, 'authenticated', (tx) => tx.unsafe(`SELECT count(*)::int AS c FROM public.${t}`));
            matrix[t][label] = rows[0].c;
          } catch (e) {
            matrix[t][label] = e.code === '42501' ? 'DENEGADO' : `ERR:${e.code}`;
          }
        }
      }
      console.table(matrix);
      if (process.env.HRM_ROLE_MATRIX_OUT) {
        fs.writeFileSync(process.env.HRM_ROLE_MATRIX_OUT, JSON.stringify(matrix, null, 2));
      }
    }

    if (process.env.HRM_POLICY_MATRIX_OUT) {
      // 7D. Matriz rol × tabla × operación derivada de las políticas RLS reales (insumo del inventario de consultas)
      const pols = await sql`SELECT tablename, policyname, cmd, roles::text[] AS roles, qual, with_check FROM pg_catalog.pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname`;
      const ROLE_NAMES = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'USER'];
      const parse = (expr) => {
        const e = expr || '';
        const found = new Set((e.match(/'(ADMIN|HR|SUPERVISOR|AIRPORT_ASSISTANT|SAFETY_OFFICER)'/g) || []).map((s) => s.replace(/'/g, '')));
        return { roles: [...found], own: /current_personnel_id\(\)|auth\.uid\(\)/.test(e), open: e.trim() === 'true' };
      };
      const policyMatrix = {};
      for (const p of pols) {
        const q = parse(p.qual || p.with_check);
        const cmds = p.cmd === 'ALL' ? ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] : [p.cmd];
        policyMatrix[p.tablename] ??= {};
        for (const cmd of cmds) {
          const slot = (policyMatrix[p.tablename][cmd] ??= { roles: [], own: false, open: false, policies: [] });
          slot.roles = [...new Set([...slot.roles, ...q.roles])];
          slot.own ||= q.own; slot.open ||= q.open; slot.policies.push(p.policyname);
        }
      }
      const tables = (await sql`SELECT c.relname, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'hrm_testing_marker' ORDER BY 1`);
      const out = { generated_at: new Date().toISOString(), roles: ROLE_NAMES, tables: {} };
      for (const t of tables) out.tables[t.relname] = { rls: t.rls, ...(policyMatrix[t.relname] || {}) };
      fs.writeFileSync(process.env.HRM_POLICY_MATRIX_OUT, JSON.stringify(out, null, 2));
      console.log(`[OK] 7D matriz de políticas escrita (${Object.keys(out.tables).length} tablas).`);
    }

    console.log('8. Verificando EPP (Catálogo/Proveedores/Inventario=ADMIN,HR; Entregas=ADMIN,HR,SUPERVISOR; SAFETY_OFFICER sin escritura), Transporte, Turnos, RIOHS y alias ASSISTANT...');
    const supInv = await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) => tx`SELECT * FROM public.epp_inventory`);
    assert.equal(supInv.length, 0);
    const hrInv = await runAsRole('authenticated', IDS.uHr, 'authenticated', (tx) => tx`SELECT * FROM public.epp_inventory`);
    assert.equal(hrInv.length, 1);

    await runAsRole('authenticated', IDS.uSup, 'authenticated', (tx) =>
      tx`INSERT INTO public.epp_delivery_events (personnel_id, delivery_date, form_number) VALUES (${IDS.pWorkerA}, '2026-11-27', 301)`
    );
    await expectPgError(
      runAsRole('authenticated', IDS.uSafety, 'authenticated', (tx) =>
        tx`INSERT INTO public.epp_delivery_events (personnel_id, delivery_date, form_number) VALUES (${IDS.pWorkerA}, '2026-11-27', 302)`
      ),
      'SAFETY_OFFICER insertando entrega EPP'
    );

    // Probar transacción atómica EPP vía service_role en nombre de SUPERVISOR (descuento FIFO, idempotencia y auditoría)
    const eppTxRes = await runAsRole('service_role', IDS.uSup, 'service_role', (tx) =>
      tx`SELECT public.register_epp_delivery_tx(
        ${IDS.uSup}::uuid,
        ${IDS.pWorkerA}::uuid,
        '2026-11-28'::date,
        '[{"productName":"Zapatos Seguridad","productType":"EPP","size":"42","quantity":2,"reason":"FIRST_TIME","renewalDays":365}]'::jsonb,
        NULL,
        'idem-key-epp-001'
      ) AS res`
    );
    assert.equal(eppTxRes[0].res.ok, true);
    const invAfterTx = await sql`SELECT stock_qty FROM public.epp_inventory WHERE name = 'Zapatos Seguridad'`;
    assert.equal(invAfterTx[0].stock_qty, 18);

    await expectPgError(
      runAsRole('service_role', IDS.uSup, 'service_role', (tx) =>
        tx`SELECT public.register_epp_delivery_tx(
          ${IDS.uSup}::uuid,
          ${IDS.pWorkerA}::uuid,
          '2026-11-28'::date,
          '[{"productName":"Zapatos Seguridad","productType":"EPP","size":"42","quantity":2,"reason":"FIRST_TIME","renewalDays":365}]'::jsonb,
          NULL,
          'idem-key-epp-001'
        )`
      ),
      'Prevención de movimiento EPP duplicado por idempotency_key'
    );
    // Limpiar evento y bitácora de prueba antes de validar rollback limpio
    await sql`DELETE FROM public.epp_delivery_items`;
    await sql`DELETE FROM public.epp_delivery_events`;
    await sql`DELETE FROM public.security_audit_logs`;

    // Contraseña temporal: cambio obligatorio bloquea TODO acceso a datos (también por API directa) y la transición no afecta cuentas sin fila
    await sql`INSERT INTO public.account_security_state (user_id, must_change_password, temp_password_issued_at, temp_password_expires_at, issued_by, issued_by_role)
              VALUES (${IDS.uWorkerA}, true, now(), now() + interval '24 hours', ${IDS.uHr}, 'HR')`;
    const blockedA = await runAsRole('authenticated', IDS.uWorkerA, 'authenticated', (tx) => tx`SELECT id FROM public.personnel`);
    assert.equal(blockedA.length, 0, 'Cuenta con cambio obligatorio pendiente no debe leer datos');
    const unaffectedB = await runAsRole('authenticated', IDS.uWorkerBUnlinked, 'authenticated', (tx) => tx`SELECT id FROM public.personnel`);
    assert.equal(unaffectedB.length, 1, 'Cuentas existentes sin fila no deben bloquearse (transición controlada)');
    await expectPgError(
      sql`INSERT INTO public.account_security_state (user_id, must_change_password, temp_password_issued_at, temp_password_expires_at)
          VALUES (${IDS.uWorkerBUnlinked}, true, now(), now() + interval '48 hours')`,
      'Vigencia de clave temporal > 24 h rechazada por CHECK'
    );
    // Sin GRANT ni política para authenticated: debe fallar con permission denied (GRANT) o afectar 0 filas (RLS); el bloqueo debe permanecer
    let hrUpdBlocked = true;
    try {
      const hrUpd = await runAsRole('authenticated', IDS.uHr, 'authenticated', (tx) =>
        tx`UPDATE public.account_security_state SET must_change_password = false WHERE user_id = ${IDS.uWorkerA} RETURNING user_id`
      );
      hrUpdBlocked = hrUpd.length === 0;
    } catch (e) {
      hrUpdBlocked = e.code === '42501';
    }
    assert.equal(hrUpdBlocked, true, 'HR no puede levantar el bloqueo directamente (solo servidor service_role)');
    const stillBlocked = await sql`SELECT must_change_password FROM public.account_security_state WHERE user_id = ${IDS.uWorkerA}`;
    assert.equal(stillBlocked[0].must_change_password, true);
    await sql`DELETE FROM public.account_security_state`;

    // Alias legado ASSISTANT normalizado a AIRPORT_ASSISTANT gestiona transporte
    const assistTr = await runAsRole('authenticated', IDS.uAssistLegacy, 'authenticated', (tx) => tx`SELECT count(*)::int AS c FROM public.transport_requests`);
    assert.equal(assistTr[0].c, 2);

      console.log('9. Ensamblando y ejecutando scripts de rollback independientes desde el respaldo real...');
      if (applied1A2) {
        console.log('9A. [ROLLBACK SEGURO DE PRODUCCIÓN 1A.2] Ejecutando 02_phase1a2_..._rollback.sql y verificando que NO re-expone documentos...');
        await execTransactionalScript(rb1a2Safe);
        const afterSafe = await sql`SELECT id, public FROM storage.buckets WHERE id IN ('documents','media','institutional-media') ORDER BY id`;
        const flags = Object.fromEntries(afterSafe.map((b) => [b.id, b.public]));
        assert.equal(flags['documents'], false, 'Rollback seguro: documents debe seguir privado');
        assert.equal(flags['media'], false, 'Rollback seguro: media debe seguir privado');
        assert.equal(flags['institutional-media'], true, 'Rollback seguro: institutional-media conserva su estado público');
        const anonAfterSafe = await runAsRole('anon', null, 'anon', (tx) => tx`SELECT bucket_id, name FROM storage.objects ORDER BY bucket_id, name`);
        assert.equal(anonAfterSafe.some((o) => o.bucket_id === 'documents' || o.bucket_id === 'media'), false, 'Rollback seguro: anon no debe leer documents/media vía RLS');
        if (!isLocalTarget) {
          const sup = getHostedSupabaseAdminClient();
          const r1 = await fetch(`https://${targetTestRef}.supabase.co/storage/v1/object/public/documents/p-a/tica.pdf`);
          const r2 = await fetch(`https://${targetTestRef}.supabase.co/storage/v1/object/public/media/roster_shares/orphan_20260902.png`);
          assert.ok(r1.status >= 400 && r2.status >= 400, `[STORAGE API] Tras el rollback seguro documents/media siguen sin acceso público (documents=${r1.status}, roster_shares=${r2.status})`);
          void sup;
        }
        console.log('[OK] Rollback seguro verificado: no re-expone documentos confidenciales.');
        console.log('9B. [SOLO TESTING] Restaurando estado previo (buckets públicos + política histórica) para comparar 1:1 con el respaldo previo al UP...');
        await execTransactionalScript(rb1a2TestOnlyRestore);
        applied1A2 = false;
      }
      if (appliedProjections) {
        await rollbackProjections();
      }
      if (applied1A1 && phaseArg !== '1a2') {
        await execTransactionalScript(rb1a1Final);
        applied1A1 = false;
        // En testing, si handle_new_user() no existía antes del UP, retirarla tras rb1a1Final para dejar la línea base 100% limpia
        if (!preBackup.public_routines?.some((f) => f.routine_name === 'handle_new_user')) {
          await sql`DROP FUNCTION IF EXISTS public.handle_new_user()`;
        }
      }
    } catch (testErr) {
      console.error('[ERROR ORIGINAL EN PRUEBAS] (se conserva y se relanza al final):');
      console.error(testErr);
      const rollbackErrors = [];
      // 1) Limpiar SOLO datos sintéticos generados por las pruebas que bloquean el rollback por diseño
      for (const tbl of ['account_security_state', 'epp_delivery_items', 'epp_delivery_events', 'security_audit_logs']) {
        try {
          const exists = await sql`SELECT to_regclass(${'public.' + tbl}) IS NOT NULL AS ok`;
          if (exists[0].ok) await sql.unsafe(`DELETE FROM public.${tbl}`);
        } catch (cleanErr) {
          rollbackErrors.push({ step: `limpieza ${tbl}`, error: cleanErr });
        }
      }
      // 2) Rollback de emergencia (errores se registran por separado)
      if (appliedProjections) {
        try {
          await rollbackProjections();
        } catch (projErr) {
          rollbackErrors.push({ step: 'rollback proyecciones', error: projErr });
        }
      }
      for (const [flag, script, label] of [
        [applied1A2, rb1a2Final, 'rollback 1A.2'],
        [applied1A1 && phaseArg !== '1a2', rb1a1Final, 'rollback 1A.1'],
      ]) {
        if (!flag) continue;
        try {
          await execTransactionalScript(script);
        } catch (rbErr) {
          rollbackErrors.push({ step: label, error: rbErr });
        }
      }
      // En testing, si handle_new_user() no existía en el respaldo previo al UP, retirarla tras rb1a1Final
      // (el script 01_phase1a1_rollback.sql no la elimina por seguridad de producción).
      const hadHandleNewUser = preBackup.public_routines?.some((f) => f.routine_name === 'handle_new_user');
      if (applied1A1 && !hadHandleNewUser) {
        try {
          await sql`DROP FUNCTION IF EXISTS public.handle_new_user()`;
        } catch (hnErr) {
          rollbackErrors.push({ step: 'limpieza handle_new_user (testing)', error: hnErr });
        }
      }
      // 3) Verificar estado final
      try {
        const leftovers = await sql.unsafe(PHASE1A1_ARTIFACTS_SQL);
        console.error('[ESTADO TRAS REVERSIÓN DE EMERGENCIA]', JSON.stringify(leftovers[0]));
      } catch (stateErr) {
        rollbackErrors.push({ step: 'verificación de estado', error: stateErr });
      }
      for (const re of rollbackErrors) {
        console.error(`[ERROR DE ROLLBACK DE EMERGENCIA - ${re.step}]`, re.error?.message || re.error);
      }
      throw testErr;
    }

    console.log('10. Comparando esquema, políticas RLS, privilegios (grantor/grantee/is_grantable), default privileges, RLS y buckets antes vs. después del rollback...');
    const postBackup = await captureMetadataBackup();

    const keyOf = (arr, fn) => arr.map(fn).sort();
    // En modo 1a2 solo se revirtió 1A.2: se compara únicamente storage y buckets
    const schemasToCompare = phaseArg === '1a2' ? ['storage'] : ['public', 'storage'];

    const polKey = (p) => `${p.schemaname}.${p.tablename}.${p.policyname}:${p.cmd}:${p.permissive}:${[...p.roles].sort().join(',')}:${p.using_expr}:${p.with_check_expr}`;
    const polPost = keyOf(postBackup.active_policies.filter((p) => schemasToCompare.includes(p.schemaname)), polKey);
    const polPre = keyOf(preBackup.active_policies.filter((p) => schemasToCompare.includes(p.schemaname)), polKey);
    if (JSON.stringify(polPost) !== JSON.stringify(polPre)) {
      console.error('[DIFF políticas] solo después del rollback:', polPost.filter((k) => !polPre.includes(k)));
      console.error('[DIFF políticas] solo antes de la migración:', polPre.filter((k) => !polPost.includes(k)));
    }
    assert.deepEqual(
      polPost,
      polPre,
      'Políticas RLS (incluyendo expresiones y roles) deben coincidir tras el rollback'
    );
    assert.deepEqual(
      keyOf(postBackup.storage_buckets, (b) => `${b.id}:${b.public}:${b.file_size_limit}:${JSON.stringify(b.allowed_mime_types)}`),
      keyOf(preBackup.storage_buckets, (b) => `${b.id}:${b.public}:${b.file_size_limit}:${JSON.stringify(b.allowed_mime_types)}`),
      'Configuración de buckets debe coincidir tras el rollback'
    );

    if (phaseArg !== '1a2') {
      const aclKey = (g) => `${g.table_schema}.${g.table_name}|${g.grantor}|${g.grantee}|${g.is_grantable}|${[...g.privileges].sort().join(',')}`;
      // Se ignoran las tablas creadas por la migración (security_audit_logs, account_security_state), eliminadas por el rollback
      const ignoreNew = (g) => !['security_audit_logs', 'account_security_state'].includes(g.table_name);
      assert.deepEqual(
        keyOf(postBackup.table_grants.filter(ignoreNew), aclKey),
        keyOf(preBackup.table_grants.filter(ignoreNew), aclKey),
        'ACL de tablas (grantor, grantee, WITH GRANT OPTION, privilegios) deben restaurarse exactamente, sin agregar permisos inexistentes'
      );
      assert.deepEqual(
        keyOf(postBackup.column_grants, (g) => `${g.table_schema}.${g.table_name}|${g.grantor}|${g.grantee}|${g.privilege_type}|${g.is_grantable}|${g.columns.join(',')}`),
        keyOf(preBackup.column_grants, (g) => `${g.table_schema}.${g.table_name}|${g.grantor}|${g.grantee}|${g.privilege_type}|${g.is_grantable}|${g.columns.join(',')}`),
        'ACL por columna deben restaurarse exactamente'
      );
      assert.deepEqual(
        keyOf(postBackup.sequence_grants, (g) => `${g.sequence_schema}.${g.sequence_name}|${g.grantor}|${g.grantee}|${g.is_grantable}|${[...g.privileges].sort().join(',')}`),
        keyOf(preBackup.sequence_grants, (g) => `${g.sequence_schema}.${g.sequence_name}|${g.grantor}|${g.grantee}|${g.is_grantable}|${[...g.privileges].sort().join(',')}`),
        'ACL de secuencias deben restaurarse exactamente'
      );
      const dpKey = (d) => `${d.target_role}|${d.scope_schema}|${d.objtype_code}|${d.grantor}|${d.grantee}|${d.is_grantable}|${[...d.privileges].sort().join(',')}`;
      const dpPost = keyOf(postBackup.default_privileges.filter((d) => d.privileges.length > 0), dpKey);
      const dpPre = keyOf(preBackup.default_privileges.filter((d) => d.privileges.length > 0), dpKey);
      if (JSON.stringify(dpPost) !== JSON.stringify(dpPre)) {
        console.error('[DIFF default_privileges] solo después del rollback:', dpPost.filter((k) => !dpPre.includes(k)));
        console.error('[DIFF default_privileges] solo antes de la migración:', dpPre.filter((k) => !dpPost.includes(k)));
      }
      assert.deepEqual(
        dpPost,
        dpPre,
        'Privilegios por defecto globales y por esquema deben restaurarse sin agregar entradas inexistentes originalmente'
      );
      assert.deepEqual(
        keyOf(postBackup.rls_relations, (r) => `${r.schema_name}.${r.relation_name}|${r.relkind}|${r.owner_name}|${r.rls_enabled}|${r.rls_forced}`),
        keyOf(preBackup.rls_relations.filter((r) => true), (r) => `${r.schema_name}.${r.relation_name}|${r.relkind}|${r.owner_name}|${r.rls_enabled}|${r.rls_forced}`)
          .filter((k) => !/security_audit_logs|account_security_state/.test(k)),
        'Estado RLS, FORCE RLS y propietarios deben restaurarse (incluyendo tablas particionadas si existen)'
      );
      const preRoutines = preBackup.public_routines.filter((f) => f.routine_name === 'handle_new_user' || !/^(current_app_role|current_personnel_id|get_operational_|is_confidential_|enforce_users_|register_epp_|return_epp_|delete_epp_)/.test(f.routine_name));
      const postRoutines = postBackup.public_routines.filter((f) => preRoutines.some((p) => p.routine_name === f.routine_name && p.identity_args === f.identity_args));
      const fnKey = (f) => `${f.routine_name}(${f.identity_args})|${f.owner_name}|${f.is_security_definer}|${JSON.stringify(f.proconfig)}|${JSON.stringify(f.explicit_or_default_acl_entries)}`;
      assert.deepEqual(keyOf(postRoutines, fnKey), keyOf(preRoutines, fnKey), 'Propietarios, configuración y ACL de funciones preexistentes deben restaurarse');
    }

    console.log('✔ TODAS LAS PRUEBAS DE INTEGRACIÓN POSTGRESQL (UP + 19 ESCENARIOS + ROLLBACK 1:1) APROBADAS.');
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error('[FALLO INTEGRACIÓN PG]', err);
  process.exitCode = 1;
});
