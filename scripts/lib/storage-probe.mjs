/**
 * Diagnóstico de privacidad efectiva de URLs públicas de Supabase Storage.
 * Distingue entre:
 *   - PRIVATE_ENFORCED: el origen responde >= 400 (acceso público bloqueado).
 *   - CDN_CACHE_HIT_RESIDUAL: el origen ya bloquea (sonda sin caché >= 400), pero la URL histórica aún devuelve 200 desde CDN (CF-Cache-Status: HIT / Age).
 *   - ORIGIN_STILL_PUBLIC: devuelve 200 sin HIT o la sonda sin caché también devuelve 200 (el origen sigue sirviendo el bucket como público).
 */
export function extractHttpHeaders(headers) {
  const pick = (name) => headers?.get?.(name) ?? null;
  return {
    cfCacheStatus: pick('cf-cache-status'),
    age: pick('age'),
    cacheControl: pick('cache-control'),
    etag: pick('etag'),
    contentType: pick('content-type'),
    xCache: pick('x-cache'),
  };
}

export function classifyPrivacyProbe({ historicalStatus, historicalHeaders, uncachedOriginStatus }) {
  if (historicalStatus >= 400) {
    return { ok: true, verdict: 'PRIVATE_ENFORCED', headers: historicalHeaders };
  }
  const cf = String(historicalHeaders?.cfCacheStatus || '').toUpperCase();
  if (typeof uncachedOriginStatus === 'number' && uncachedOriginStatus >= 400 && (cf === 'HIT' || cf === 'REVALIDATED')) {
    return {
      ok: false,
      verdict: 'CDN_CACHE_HIT_RESIDUAL',
      headers: historicalHeaders,
      detail: `URL histórica devolvió ${historicalStatus} desde caché CDN (cf-cache-status=${historicalHeaders.cfCacheStatus}, age=${historicalHeaders.age}, cache-control=${historicalHeaders.cacheControl}), aunque el origen sin caché bloqueó (${uncachedOriginStatus}).`,
    };
  }
  return {
    ok: false,
    verdict: 'ORIGIN_STILL_PUBLIC',
    headers: historicalHeaders,
    detail: `URL devolvió ${historicalStatus} (uncached=${uncachedOriginStatus ?? 'n/a'}, cf-cache-status=${historicalHeaders?.cfCacheStatus ?? 'none'}, cache-control=${historicalHeaders?.cacheControl ?? 'none'}).`,
  };
}

export async function probePublicStorageUrl(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { 'Cache-Control': 'no-cache' } });
  const headers = extractHttpHeaders(res.headers);
  // Consumir/cerrar el cuerpo para evitar handles abiertos en Node/undici
  await res.arrayBuffer().catch(() => {});
  return { status: res.status, headers };
}
