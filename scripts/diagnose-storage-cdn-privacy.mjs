/**
 * Diagnóstico remoto INDEPENDIENTE de Storage CDN, privatización (SQL vs API), purga oficial y URLs firmadas
 * cacheadas tras expirar (exclusivo para HRM Testing pxtsmwxeyruabdottqnl).
 *
 * Variables de entorno requeridas (solo en memoria desde hrm-testing-session.ps1):
 *   HRM_TESTING_REF=pxtsmwxeyruabdottqnl, AUTHORIZED_HRM_TESTING_REFS=pxtsmwxeyruabdottqnl
 *   TEST_DATABASE_URL, SUPABASE_SECRET_KEY
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';
import { extractHttpHeaders } from './lib/storage-probe.mjs';
import { purgeObjectCache, purgeBucketCache } from './lib/storage-cdn.mjs';

const REF = process.env.HRM_TESTING_REF || '';
const DB_URL = process.env.TEST_DATABASE_URL || '';
const SEC = process.env.SUPABASE_SECRET_KEY || '';
const ALLOWED_SYNTH_PREFIXES = ['Guia_App.mp4', 'roster_shares/orphan_', 'p-a/', 'p-b/', 'cdn_diag/'];
export const MEASURE_SCHEDULE_SEC = [0, 15, 30, 60, 90, 120];

export async function hitPublic(url, fetchImpl = fetch) {
  const t0 = Date.now();
  const res = await fetchImpl(url);
  const body = await res.text().catch(() => '');
  return {
    status: res.status,
    ms: Date.now() - t0,
    headers: extractHttpHeaders(res.headers),
    bodyPreview: body.slice(0, 80),
  };
}

export async function tryCdnPurge(baseUrl, secretKey, bucket, objectPath = null, fetchImpl = fetch) {
  return objectPath
    ? purgeObjectCache(baseUrl, secretKey, bucket, objectPath, fetchImpl)
    : purgeBucketCache(baseUrl, secretKey, bucket, fetchImpl);
}

/**
 * Mide repetidamente en los segundos `schedule` (p. ej. [0, 15, 30, 60, 90, 120]) y corta anticipadamente
 * si obtiene 2 bloqueos consecutivos (>= 400) sostenidos.
 */
export async function measureWindow(label, url, { schedule = MEASURE_SCHEDULE_SEC, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let prevSec = 0;
  let consecutiveBlocked = 0;
  const samples = [];
  for (const sec of schedule) {
    if (sec > prevSec) await sleep((sec - prevSec) * 1000);
    prevSec = sec;
    const r = await hitPublic(url, fetchImpl);
    samples.push({ sec, ...r });
    console.log(`  [${label} t+${sec}s] status=${r.status} cf=${r.headers.cfCacheStatus} age=${r.headers.age} cc=${r.headers.cacheControl} etag=${r.headers.etag}`);
    consecutiveBlocked = r.status >= 400 ? consecutiveBlocked + 1 : 0;
    if (consecutiveBlocked >= 2) {
      console.log(`  [${label}] Bloqueo efectivo y sostenido confirmado en t+${sec}s (corte anticipado).`);
      break;
    }
  }
  return samples;
}

async function verifyAuthorizedContent(supabase, bucket, objPath, expected) {
  const { data, error } = await supabase.storage.from(bucket).download(objPath);
  assert.ifError(error);
  assert.equal(await data.text(), expected, `Integridad comprometida para ${bucket}/${objPath}`);
}

function assertNotProduction() {
  const authRefs = (process.env.AUTHORIZED_HRM_TESTING_REFS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (REF !== 'pxtsmwxeyruabdottqnl' || !authRefs.includes('pxtsmwxeyruabdottqnl')) {
    throw new Error('[ABORTADO] Destino no autorizado. Solo HRM Testing (pxtsmwxeyruabdottqnl).');
  }
  const envLocal = path.join(process.cwd(), '.env.local');
  if (fs.existsSync(envLocal)) {
    const m = fs.readFileSync(envLocal, 'utf8').match(/^NEXT_PUBLIC_SUPABASE_URL=(.*)$/m);
    if (m) {
      const prodHost = new URL(m[1].trim().replace(/^['"]|['"]$/g, '')).hostname.toLowerCase();
      if (DB_URL.toLowerCase().includes(prodHost) || prodHost.includes(REF)) {
        throw new Error('[ABORTADO] Coincidencia con URL de producción en .env.local.');
      }
    }
  }
}

async function main() {
  assertNotProduction();
  if (!DB_URL || !SEC) { console.error('[ABORTADO] Faltan TEST_DATABASE_URL y/o SUPABASE_SECRET_KEY.'); process.exitCode = 2; return; }

  const baseUrl = `https://${REF}.supabase.co`;
  const sql = postgres(DB_URL, { max: 1, ssl: { rejectUnauthorized: false }, onnotice: () => {} });
  const supabase = createClient(baseUrl, SEC, { auth: { autoRefreshToken: false, persistSession: false } });

  const ts = Date.now();
  const pathSql = `cdn_diag/probe_sql_${ts}.txt`;
  const pathApi = `cdn_diag/probe_api_${ts}.txt`;
  const pathSigned = `cdn_diag/probe_signed_${ts}.txt`;
  const expectedSql = `synthetic-sql-${ts}`;
  const expectedApi = `synthetic-api-${ts}`;
  const expectedSigned = `synthetic-signed-${ts}`;
  const createdPaths = [];
  let initialMediaPublic = null;

  try {
    console.log('=== 1. Verificar marcador HRM Testing, buckets y que TODOS los objetos sean sintéticos ===');
    const marker = await sql`SELECT project_ref FROM public.hrm_testing_marker LIMIT 1`;
    assert.equal(marker[0]?.project_ref, 'pxtsmwxeyruabdottqnl', 'Falta marcador hrm_testing_marker');
    const objs = await sql`SELECT bucket_id, name FROM storage.objects WHERE bucket_id IN ('media','documents') ORDER BY bucket_id, name`;
    const nonSynth = objs.filter((o) => !ALLOWED_SYNTH_PREFIXES.some((p) => o.name.startsWith(p)));
    assert.equal(nonSynth.length, 0, `Objetos no sintéticos detectados en Testing: ${JSON.stringify(nonSynth)}`);
    const bucketsSql = await sql`SELECT id, public FROM storage.buckets WHERE id IN ('documents','media','institutional-media') ORDER BY id`;
    console.log('Buckets iniciales:', JSON.stringify(bucketsSql));
    const mediaRow = bucketsSql.find((b) => b.id === 'media');
    assert.ok(mediaRow, 'Falta bucket media');
    initialMediaPublic = mediaRow.public;

    const ensureMediaPublic = async () => {
      await supabase.storage.updateBucket('media', { public: true });
      await sql`UPDATE storage.buckets SET public = true, updated_at = now() WHERE id = 'media'`;
    };
    const warmup = async (label, p, expected) => {
      await supabase.storage.from('media').upload(p, Buffer.from(expected), { contentType: 'text/plain', cacheControl: '3600', upsert: true });
      createdPaths.push(p);
      await verifyAuthorizedContent(supabase, 'media', p, expected);
      const u = `${baseUrl}/storage/v1/object/public/media/${p}`;
      let last;
      for (let i = 1; i <= 4; i++) {
        last = await hitPublic(u);
        console.log(`  [${label} warmup #${i}] status=${last.status} cf=${last.headers.cfCacheStatus} age=${last.headers.age}`);
        if (String(last.headers.cfCacheStatus || '').toUpperCase() === 'HIT') break;
        await new Promise((r) => setTimeout(r, 800));
      }
      assert.equal(last.status, 200, `${label} debe ser público (200) antes de privatizar`);
      return u;
    };

    console.log('\n=== 2. Experimento A (SQL directo) con archivo independiente ===');
    await ensureMediaPublic();
    const urlSql = await warmup('SQL-probe', pathSql, expectedSql);
    await sql`UPDATE storage.buckets SET public = false, updated_at = now() WHERE id = 'media'`;
    const uncachedSql = await hitPublic(`${baseUrl}/storage/v1/object/public/media/cdn_diag/uncached_sql_${ts}.txt`);
    console.log(`  getBucket(media).public=${(await supabase.storage.getBucket('media')).data?.public} | sonda sin caché=${uncachedSql.status} cf=${uncachedSql.headers.cfCacheStatus}`);
    await measureWindow('SQL-directo', urlSql);
    await verifyAuthorizedContent(supabase, 'media', pathSql, expectedSql);

    console.log('\n=== 3. Experimento B (Storage API updateBucket) con archivo independiente ===');
    await ensureMediaPublic();
    const urlApi = await warmup('API-probe', pathApi, expectedApi);
    const { error: updErr } = await supabase.storage.updateBucket('media', { public: false });
    assert.ifError(updErr);
    const uncachedApi = await hitPublic(`${baseUrl}/storage/v1/object/public/media/cdn_diag/uncached_api_${ts}.txt`);
    console.log(`  getBucket(media).public=${(await supabase.storage.getBucket('media')).data?.public} | sonda sin caché=${uncachedApi.status} cf=${uncachedApi.headers.cfCacheStatus}`);
    await measureWindow('API-updateBucket', urlApi);
    await verifyAuthorizedContent(supabase, 'media', pathApi, expectedApi);

    console.log('\n=== 4. Experimento C (Purga oficial Smart CDN: DELETE /storage/v1/cdn/...) ===');
    const purgeObj = await tryCdnPurge(baseUrl, SEC, 'media', pathApi);
    console.log(`  Purge objeto (${purgeObj.endpoint}): HTTP ${purgeObj.status} ${purgeObj.body}`);
    const purgeBucket = await tryCdnPurge(baseUrl, SEC, 'media', null);
    console.log(`  Purge bucket (${purgeBucket.endpoint}): HTTP ${purgeBucket.status} ${purgeBucket.body}`);
    if (purgeObj.status < 400 || purgeBucket.status < 400) {
      await measureWindow('Post-Purge-API', urlApi);
    }
    await verifyAuthorizedContent(supabase, 'media', pathApi, expectedApi);

    console.log('\n=== 5. Experimento D (URL firmada cacheada después de expirar) ===');
    await supabase.storage.from('media').upload(pathSigned, Buffer.from(expectedSigned), { contentType: 'text/plain', cacheControl: '3600', upsert: true });
    createdPaths.push(pathSigned);
    await verifyAuthorizedContent(supabase, 'media', pathSigned, expectedSigned);
    const { data: signed, error: signErr } = await supabase.storage.from('media').createSignedUrl(pathSigned, 5);
    assert.ifError(signErr);
    const s1 = await hitPublic(signed.signedUrl);
    const s2 = await hitPublic(signed.signedUrl);
    console.log(`  [Signed vigente] #1=${s1.status} cf=${s1.headers.cfCacheStatus} | #2=${s2.status} cf=${s2.headers.cfCacheStatus}`);
    console.log('  Esperando 7 s para expirar token (TTL=5s)...');
    await new Promise((r) => setTimeout(r, 7000));
    const sExpired = await hitPublic(signed.signedUrl);
    console.log(`  [Signed EXPIRADA] status=${sExpired.status} cf=${sExpired.headers.cfCacheStatus} age=${sExpired.headers.age} cc=${sExpired.headers.cacheControl}`);
    await verifyAuthorizedContent(supabase, 'media', pathSigned, expectedSigned);
  } finally {
    console.log('\n=== 6. Limpieza y restauración de estado inicial ===');
    if (createdPaths.length > 0) {
      const { error: rmErr } = await supabase.storage.from('media').remove(createdPaths);
      console.log(`  Objetos sintéticos eliminados (${createdPaths.length}): ${rmErr ? rmErr.message : 'OK'}`);
    }
    if (initialMediaPublic !== null) {
      await supabase.storage.updateBucket('media', { public: initialMediaPublic });
      await sql`UPDATE storage.buckets SET public = ${initialMediaPublic}, updated_at = now() WHERE id = 'media'`;
      console.log(`  Estado inicial media.public restaurado a: ${initialMediaPublic}`);
    }
    await sql.end();
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  main().catch((err) => {
    console.error('[ERROR DIAGNÓSTICO STORAGE CDN]', err?.message || err);
    process.exitCode = 1;
  });
}
