/**
 * Helper reutilizable para purga Smart CDN de Supabase Storage y verificación sostenida de privacidad.
 * Endpoints oficiales validados en HRM Testing (Pro):
 *   - Objeto único: DELETE /storage/v1/cdn/{bucket}/{path}
 *   - Bucket completo: DELETE /storage/v1/cdn/{bucket}
 * Requiere Secret / service_role key. Un HTTP 200 del endpoint de purga NO se considera evidencia suficiente:
 * debe confirmarse existencia previa por acceso autorizado y bloqueo sostenido (>= 400) en consultas públicas.
 */
import { probePublicStorageUrl, classifyPrivacyProbe } from './storage-probe.mjs';

export const SUSTAINED_MEASURE_SCHEDULE_SEC = [0, 15, 30, 60, 90, 120];

export async function purgeObjectCache(baseUrl, secretKey, bucket, objectPath, fetchImpl = fetch) {
  const endpoint = `${baseUrl.replace(/\/$/, '')}/storage/v1/cdn/${bucket}/${objectPath}`;
  const res = await fetchImpl(endpoint, {
    method: 'DELETE',
    headers: { apikey: secretKey, Authorization: `Bearer ${secretKey}` },
  });
  const body = await res.text().catch(() => '');
  return { endpoint, status: res.status, ok: res.status >= 200 && res.status < 300, body: body.slice(0, 200) };
}

export async function purgeBucketCache(baseUrl, secretKey, bucket, fetchImpl = fetch) {
  const endpoint = `${baseUrl.replace(/\/$/, '')}/storage/v1/cdn/${bucket}`;
  const res = await fetchImpl(endpoint, {
    method: 'DELETE',
    headers: { apikey: secretKey, Authorization: `Bearer ${secretKey}` },
  });
  const body = await res.text().catch(() => '');
  return { endpoint, status: res.status, ok: res.status >= 200 && res.status < 300, body: body.slice(0, 200) };
}

/**
 * Confirma privacidad vía Storage API (updateBucket + getBucket), verifica existencia por descarga autorizada,
 * purga caché CDN por bucket y por rutas críticas, y exige bloqueo sostenido (2 lecturas consecutivas >= 400)
 * dentro de una ventana de hasta 120 s (corte anticipado cuando el bloqueo es sostenido).
 */
export async function enforcePrivateBucketsAndPurge({
  supabase,
  baseUrl,
  secretKey,
  buckets = ['documents', 'media'],
  pathsToVerify = [],
  schedule = SUSTAINED_MEASURE_SCHEDULE_SEC,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.log,
}) {
  const cleanBase = baseUrl.replace(/\/$/, '');

  // 1. Confirmar existencia e integridad mínima de los objetos críticos por acceso autorizado ANTES de probar HTTP público
  for (const { bucket, path } of pathsToVerify) {
    const { data, error } = await supabase.storage.from(bucket).download(path);
    if (error || !data) {
      throw new Error(`Objeto requerido no accesible por vía autorizada (${bucket}/${path}): ${error?.message || 'sin datos'}`);
    }
    const buf = Buffer.from(await data.arrayBuffer());
    if (buf.length === 0) {
      throw new Error(`Objeto vacío en acceso autorizado (${bucket}/${path})`);
    }
  }

  // 2. Confirmar privacidad vía Storage API y purgar caché CDN de cada bucket
  for (const b of buckets) {
    const { error: updErr } = await supabase.storage.updateBucket(b, { public: false });
    if (updErr) throw new Error(`updateBucket(${b}, { public: false }) falló: ${updErr.message}`);
    const { data: info, error: getErr } = await supabase.storage.getBucket(b);
    if (getErr || !info || info.public !== false) {
      throw new Error(`Confirmación de privacidad falló para ${b}: public=${info?.public} (${getErr?.message || 'ok'})`);
    }
    const purgeRes = await purgeBucketCache(cleanBase, secretKey, b, fetchImpl);
    log(`   [CDN PURGE bucket=${b}] HTTP ${purgeRes.status} ${purgeRes.body}`);
    if (!purgeRes.ok) {
      throw new Error(`Purga CDN del bucket ${b} falló (HTTP ${purgeRes.status}): ${purgeRes.body}`);
    }
  }

  // 3. Purga explícita por objeto para rutas históricas críticas
  for (const { bucket, path } of pathsToVerify) {
    const objPurge = await purgeObjectCache(cleanBase, secretKey, bucket, path, fetchImpl);
    log(`   [CDN PURGE obj=${bucket}/${path}] HTTP ${objPurge.status}`);
    if (!objPurge.ok) {
      throw new Error(`Purga CDN del objeto ${bucket}/${path} falló (HTTP ${objPurge.status}): ${objPurge.body}`);
    }
  }

  // 4. Sonda sin caché + verificación sostenida en ventana [0, 15, 30, 60, 90, 120] s
  const uncachedMap = {};
  for (const b of buckets) {
    const u = await probePublicStorageUrl(`${cleanBase}/storage/v1/object/public/${b}/uncached_probe_${Date.now()}.txt`, fetchImpl);
    uncachedMap[b] = u.status;
    if (u.status < 400) {
      throw new Error(`Origen aún público para ${b} (sonda sin caché devolvió HTTP ${u.status})`);
    }
  }

  const results = [];
  for (const { bucket, path } of pathsToVerify) {
    const url = `${cleanBase}/storage/v1/object/public/${bucket}/${path}`;
    let prevSec = 0;
    let consecutiveBlocked = 0;
    let lastProbe = null;
    for (const sec of schedule) {
      if (sec > prevSec) await sleep((sec - prevSec) * 1000);
      prevSec = sec;
      lastProbe = await probePublicStorageUrl(url, fetchImpl);
      consecutiveBlocked = lastProbe.status >= 400 ? consecutiveBlocked + 1 : 0;
      if (consecutiveBlocked >= 2) {
        log(`   [CDN VERIFY ${bucket}/${path}] Bloqueo sostenido (${lastProbe.status}) confirmado en t+${sec}s.`);
        break;
      }
      log(`   [CDN VERIFY ${bucket}/${path} t+${sec}s] status=${lastProbe.status} cf=${lastProbe.headers.cfCacheStatus} age=${lastProbe.headers.age}`);
    }
    if (consecutiveBlocked < 2) {
      const verdict = classifyPrivacyProbe({
        historicalStatus: lastProbe.status,
        historicalHeaders: lastProbe.headers,
        uncachedOriginStatus: uncachedMap[bucket],
      });
      throw new Error(`Privacidad NO sostenida para ${bucket}/${path} (${verdict.verdict}): ${verdict.detail}`);
    }
    results.push({ bucket, path, status: lastProbe.status, sustained: true });
  }
  return results;
}
