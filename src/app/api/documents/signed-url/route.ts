import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { isPasswordChangePending } from '@/lib/auth/account-security';
import { issueSignedUrl, type SignedUrlDeps, type SignedUrlResult } from '@/lib/storage/signed-url-core';

/**
 * Endpoint centralizado de acceso a archivos privados mediante URLs firmadas de corta duración (300 s).
 *
 *   GET  /api/documents/signed-url?kind=<tipo>&id=<uuid>   -> 302 hacia la URL firmada (para enlaces <a href>)
 *   POST /api/documents/signed-url  {kind, id}              -> 200 {url, expiresIn}
 *
 * La autorización se delega en RLS (la fila se lee con el cliente del usuario). Nada se persiste.
 * El proxy/middleware excluye /api/, por lo que este endpoint se autentica por sí mismo.
 */
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' } as const;

async function buildDeps(): Promise<SignedUrlDeps> {
  const userClient = await createClient();
  const admin = createAdminClient();

  return {
    async getSessionUserId() {
      const {
        data: { user },
        error,
      } = await userClient.auth.getUser();
      if (error || !user) return null;
      return user.id;
    },
    isPasswordChangePending,
    async fetchRowAsUser(table, column, id) {
      // Cliente del usuario => RLS decide si puede ver la fila
      const { data, error } = await userClient.from(table).select(column).eq('id', id).maybeSingle();
      if (error || !data) return null;
      const value = (data as unknown as Record<string, unknown>)[column];
      return { value: typeof value === 'string' ? value : null };
    },
    async createSignedUrl(bucket, path, ttlSeconds) {
      const { data, error } = await admin.storage.from(bucket).createSignedUrl(path, ttlSeconds);
      if (error || !data?.signedUrl) {
        console.error('[SIGNED-URL] createSignedUrl falló:', error?.message);
        return null;
      }
      return data.signedUrl;
    },
  };
}

function toJson(result: SignedUrlResult) {
  if (result.ok) {
    return NextResponse.json({ success: true, url: result.url, expiresIn: result.expiresIn }, { status: 200, headers: NO_STORE });
  }
  return NextResponse.json({ success: false, error: result.error }, { status: result.status, headers: NO_STORE });
}

export async function GET(request: NextRequest) {
  const kind = request.nextUrl.searchParams.get('kind');
  const id = request.nextUrl.searchParams.get('id');
  const result = await issueSignedUrl(await buildDeps(), { kind, id });
  if (!result.ok) return toJson(result);
  return NextResponse.redirect(result.url, { status: 302, headers: NO_STORE });
}

export async function POST(request: NextRequest) {
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Cuerpo JSON no válido.' }, { status: 400, headers: NO_STORE });
  }
  const { kind, id } = (body && typeof body === 'object' ? body : {}) as { kind?: unknown; id?: unknown };
  return toJson(await issueSignedUrl(await buildDeps(), { kind, id }));
}
