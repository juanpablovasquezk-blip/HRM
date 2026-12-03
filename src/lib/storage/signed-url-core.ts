/**
 * HRM — Núcleo de autorización y emisión de URLs firmadas de Storage (Fase 1A).
 *
 * Diseño:
 *  - La autorización de CADA archivo se delega en RLS: la fila que referencia el archivo (documents,
 *    personnel_letters, ...) se consulta con el cliente del USUARIO (anon key + cookies). Si RLS no devuelve la fila,
 *    no se emite URL. Así propiedad, rol, reserva médica/RRHH y cambio obligatorio de contraseña viven en un único
 *    lugar (políticas de 01_phase1a1_rls_and_security_up.sql) y no se duplican en TypeScript.
 *  - Solo después se firma con service_role (clave solo de servidor).
 *  - Nunca se confía en user_metadata ni en datos enviados por el cliente (solo kind + id UUID).
 *  - Las URLs firmadas NO se persisten.
 *
 * Este módulo es puro (sin imports) para poder ejecutarse tal cual en pruebas Node.
 */

export const SIGNED_URL_TTL_DOCUMENT_SECONDS = 300;
export const SIGNED_URL_TTL_OPERATIONAL_SECONDS = 600;

/** Buckets desde los que el endpoint puede emitir URLs. 'media' (archivo histórico) NO se sirve a usuarios finales. */
export const ENDPOINT_ALLOWED_BUCKETS: ReadonlySet<string> = new Set(['documents']);

export interface PrivateFileKindConfig {
  table: string;
  column: string;
}

export const PRIVATE_FILE_KINDS = {
  personnel_document: { table: 'documents', column: 'file_url' },
  company_document: { table: 'company_documents', column: 'file_url' },
  personnel_letter: { table: 'personnel_letters', column: 'file_url' },
  dismissal_receipt: { table: 'dismissal_records', column: 'receipt_file_url' },
  dismissal_credential: { table: 'dismissal_records', column: 'credential_image_url' },
  riohs_authorization: { table: 'riohs_records', column: 'auth_signed_file_url' },
  riohs_reception: { table: 'riohs_records', column: 'reception_signed_file_url' },
  epp_signed_form: { table: 'epp_delivery_events', column: 'signed_form_url' },
  absence_justification_file: { table: 'absence_justification_files', column: 'storage_path' },
} as const satisfies Record<string, PrivateFileKindConfig>;

export type PrivateFileKind = keyof typeof PRIVATE_FILE_KINDS;

/** Enlace estable (sin secretos) que la UI usa en lugar de la URL pública histórica. */
export function privateFileHref(kind: PrivateFileKind, id: string): string {
  return `/api/documents/signed-url?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`;
}

export interface StorageRef {
  bucket: string;
  path: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_URL_RE = /^\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/;

function isSafeObjectPath(p: string): boolean {
  if (!p || p.length > 512) return false;
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  const segments = p.split('/');
  return segments.every((s) => s.length > 0 && s !== '.' && s !== '..');
}

/**
 * Convierte una referencia almacenada en BD en {bucket, path}. Soporta:
 *  - ruta relativa ('p-a/tica.pdf') -> bucket por defecto;
 *  - URL pública/firmada histórica de Supabase (.../storage/v1/object/public|sign/<bucket>/<ruta>[?token=...]).
 * Nunca descarga ni sigue la URL (sin riesgo SSRF). Devuelve null si no es una referencia de Storage válida.
 */
export function parseStorageRef(value: string | null | undefined, defaultBucket = 'documents'): StorageRef | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;

  let bucket = defaultBucket;
  let rawPath = raw;

  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    const m = url.pathname.match(OBJECT_URL_RE);
    if (!m) return null;
    bucket = m[1];
    rawPath = m[2];
  }

  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!isSafeObjectPath(path)) return null;
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/i.test(bucket)) return null;
  return { bucket, path };
}

export interface SignedUrlDeps {
  /** Id del usuario autenticado (supabase.auth.getUser()) o null. */
  getSessionUserId(): Promise<string | null>;
  /** true si la cuenta tiene un cambio obligatorio de contraseña pendiente (defensa en profundidad; RLS ya falla cerrado). */
  isPasswordChangePending(userId: string): Promise<boolean>;
  /** Lee la columna de la fila con el cliente del USUARIO (sujeto a RLS). null si RLS/inexistencia la oculta. */
  fetchRowAsUser(table: string, column: string, id: string): Promise<{ value: string | null } | null>;
  /** Firma con service_role. null si falla. */
  createSignedUrl(bucket: string, path: string, ttlSeconds: number): Promise<string | null>;
}

export type SignedUrlResult =
  | { ok: true; status: 200; url: string; expiresIn: number }
  | { ok: false; status: 400 | 401 | 403 | 404 | 422 | 500; error: string };

export async function issueSignedUrl(
  deps: SignedUrlDeps,
  input: { kind: unknown; id: unknown }
): Promise<SignedUrlResult> {
  const kind = typeof input.kind === 'string' && Object.hasOwn(PRIVATE_FILE_KINDS, input.kind)
    ? (input.kind as PrivateFileKind)
    : null;
  if (!kind) return { ok: false, status: 400, error: 'Tipo de archivo no válido.' };

  const id = typeof input.id === 'string' && UUID_RE.test(input.id) ? input.id : null;
  if (!id) return { ok: false, status: 400, error: 'Identificador no válido.' };

  const userId = await deps.getSessionUserId();
  if (!userId) return { ok: false, status: 401, error: 'No autenticado.' };

  if (await deps.isPasswordChangePending(userId)) {
    return { ok: false, status: 403, error: 'Debe cambiar su contraseña antes de continuar.' };
  }

  const cfg = PRIVATE_FILE_KINDS[kind];
  const row = await deps.fetchRowAsUser(cfg.table, cfg.column, id);
  // Misma respuesta para inexistente y no autorizado: evita enumeración de documentos
  if (!row) return { ok: false, status: 404, error: 'Archivo no encontrado o sin permiso.' };

  const ref = parseStorageRef(row.value);
  if (!ref) return { ok: false, status: 422, error: 'La referencia del archivo no es válida.' };
  if (!ENDPOINT_ALLOWED_BUCKETS.has(ref.bucket)) {
    return { ok: false, status: 403, error: 'Bucket no permitido.' };
  }

  const url = await deps.createSignedUrl(ref.bucket, ref.path, SIGNED_URL_TTL_DOCUMENT_SECONDS);
  if (!url) return { ok: false, status: 500, error: 'No se pudo generar el enlace.' };
  return { ok: true, status: 200, url, expiresIn: SIGNED_URL_TTL_DOCUMENT_SECONDS };
}
