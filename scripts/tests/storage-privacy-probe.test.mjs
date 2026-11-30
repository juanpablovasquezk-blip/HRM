/**
 * [LOCAL CONTROLADA] Pruebas de diagnóstico de privacidad HTTP de Storage (origen cerrado vs caché CDN residual vs origen público).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { classifyPrivacyProbe, probePublicStorageUrl } from '../lib/storage-probe.mjs';

test('clasifica PRIVATE_ENFORCED cuando la URL histórica devuelve 400/404', () => {
  const r = classifyPrivacyProbe({
    historicalStatus: 400,
    historicalHeaders: { cfCacheStatus: 'DYNAMIC', age: null, cacheControl: 'no-store' },
    uncachedOriginStatus: 400,
  });
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'PRIVATE_ENFORCED');
});

test('clasifica CDN_CACHE_HIT_RESIDUAL cuando histórica devuelve 200 HIT pero origen sin caché bloquea (400)', () => {
  const r = classifyPrivacyProbe({
    historicalStatus: 200,
    historicalHeaders: { cfCacheStatus: 'HIT', age: '120', cacheControl: 'public, max-age=3600', etag: '"abc"' },
    uncachedOriginStatus: 400,
  });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'CDN_CACHE_HIT_RESIDUAL');
  assert.match(r.detail, /cf-cache-status=HIT/);
});

test('clasifica ORIGIN_STILL_PUBLIC cuando la sonda sin caché también devuelve 200', () => {
  const r = classifyPrivacyProbe({
    historicalStatus: 200,
    historicalHeaders: { cfCacheStatus: 'MISS', age: null, cacheControl: 'max-age=3600' },
    uncachedOriginStatus: 200,
  });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'ORIGIN_STILL_PUBLIC');
});

test('probePublicStorageUrl sobre servidor HTTP local captura encabezados y drena el cuerpo', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/cached-hit') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'CF-Cache-Status': 'HIT', Age: '45', 'Cache-Control': 'max-age=3600', ETag: '"e1"' });
      res.end(Buffer.alloc(25, 'x'));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ statusCode: '404', error: 'Bucket not public' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const hit = await probePublicStorageUrl(`${base}/cached-hit`);
    const uncached = await probePublicStorageUrl(`${base}/uncached-probe`);
    const verdict = classifyPrivacyProbe({
      historicalStatus: hit.status,
      historicalHeaders: hit.headers,
      uncachedOriginStatus: uncached.status,
    });
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.cfCacheStatus, 'HIT');
    assert.equal(hit.headers.age, '45');
    assert.equal(uncached.status, 400);
    assert.equal(verdict.verdict, 'CDN_CACHE_HIT_RESIDUAL');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
