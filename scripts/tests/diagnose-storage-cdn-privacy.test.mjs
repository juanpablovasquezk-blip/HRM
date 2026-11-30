/**
 * [LOCAL CONTROLADA] Prueba de hitPublic y tryCdnPurge (diagnose-storage-cdn-privacy.mjs) sobre servidor HTTP mockeado.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hitPublic, tryCdnPurge, measureWindow, MEASURE_SCHEDULE_SEC } from '../diagnose-storage-cdn-privacy.mjs';

test('hitPublic y tryCdnPurge registran encabezados CDN y envían DELETE /storage/v1/cdn correctamente', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, apikey: req.headers.apikey });
    if (req.method === 'DELETE' && req.url.startsWith('/storage/v1/cdn/media')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ purged: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'CF-Cache-Status': 'HIT', 'Cache-Control': 'public, max-age=0', ETag: '"t1"' });
    res.end('synthetic-body');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const h = await hitPublic(`${base}/storage/v1/object/public/media/cdn_diag/probe.txt`);
    assert.equal(h.status, 200);
    assert.equal(h.headers.cfCacheStatus, 'HIT');
    assert.equal(h.headers.cacheControl, 'public, max-age=0');

    const pObj = await tryCdnPurge(base, 'sb_secret_test', 'media', 'cdn_diag/probe.txt');
    assert.equal(pObj.status, 200);
    assert.equal(seen[1].method, 'DELETE');
    assert.equal(seen[1].url, '/storage/v1/cdn/media/cdn_diag/probe.txt');
    assert.equal(seen[1].auth, 'Bearer sb_secret_test');

    const pBucket = await tryCdnPurge(base, 'sb_secret_test', 'media', null);
    assert.equal(pBucket.status, 200);
    assert.equal(seen[2].url, '/storage/v1/cdn/media');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('measureWindow cubre [0,15,30,60,90,120] y corta anticipadamente tras 2 bloqueos sostenidos', async () => {
  assert.deepEqual(MEASURE_SCHEDULE_SEC, [0, 15, 30, 60, 90, 120]);
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    const status = calls <= 2 ? 200 : 400;
    return new Response(status === 200 ? 'ok' : 'err', { status, headers: { 'cf-cache-status': status === 200 ? 'HIT' : 'DYNAMIC' } });
  };
  const samples = await measureWindow('test-cut', 'http://127.0.0.1/x', { fetchImpl: mockFetch, sleep: async () => {} });
  assert.equal(samples.length, 4); // t+0 (200), t+15 (200), t+30 (400), t+60 (400 -> corte anticipado)
  assert.equal(samples[3].sec, 60);
  assert.equal(samples[3].status, 400);
});
