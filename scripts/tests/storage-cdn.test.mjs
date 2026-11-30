/**
 * [LOCAL CONTROLADA] Pruebas de enforcePrivateBucketsAndPurge, purgeObjectCache y purgeBucketCache
 * sobre servidor HTTP mockeado. Verifica que un HTTP 200 de purga NO basta si la URL histórica sigue devolviendo 200.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { enforcePrivateBucketsAndPurge } from '../lib/storage-cdn.mjs';

function makeMockSupabase({ existing = new Set(['documents/p-a/tica.pdf', 'media/Guia_App.mp4', 'media/roster_shares/orphan_20260902.png']), publicAfterUpdate = false } = {}) {
  const state = { documents: true, media: true };
  return {
    storage: {
      async updateBucket(id, { public: p }) { state[id] = publicAfterUpdate ? true : p; return { error: null }; },
      async getBucket(id) { return { data: { id, public: state[id] }, error: null }; },
      from(bucket) {
        return {
          async download(objPath) {
            if (!existing.has(`${bucket}/${objPath}`)) return { data: null, error: { message: 'Object not found' } };
            return { data: new Blob(['synthetic-content']), error: null };
          },
        };
      },
    },
  };
}

test('enforcePrivateBucketsAndPurge: éxito con corte anticipado (t=0 y t=15) y verificación de existencia previa', async () => {
  const purges = [];
  const srv = http.createServer((req, res) => {
    if (req.method === 'DELETE' && req.url.startsWith('/storage/v1/cdn/')) {
      purges.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'success' }));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json', 'CF-Cache-Status': 'DYNAMIC' });
    res.end(JSON.stringify({ statusCode: '404', error: 'Bucket not public' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const res = await enforcePrivateBucketsAndPurge({
      supabase: makeMockSupabase(),
      baseUrl: base,
      secretKey: 'sb_secret_test',
      buckets: ['documents', 'media'],
      pathsToVerify: [
        { bucket: 'documents', path: 'p-a/tica.pdf' },
        { bucket: 'media', path: 'roster_shares/orphan_20260902.png' },
      ],
      sleep: async () => {},
      log: () => {},
    });
    assert.equal(res.length, 2);
    assert.ok(purges.includes('/storage/v1/cdn/documents'));
    assert.ok(purges.includes('/storage/v1/cdn/media'));
    assert.ok(purges.includes('/storage/v1/cdn/media/roster_shares/orphan_20260902.png'));
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('rechaza falso positivo si el objeto no existe por acceso autorizado', async () => {
  await assert.rejects(
    enforcePrivateBucketsAndPurge({
      supabase: makeMockSupabase({ existing: new Set(['documents/p-a/tica.pdf']) }),
      baseUrl: 'http://127.0.0.1:1',
      secretKey: 'sb_secret_test',
      pathsToVerify: [{ bucket: 'media', path: 'roster_shares/orphan_20260902.png' }],
      sleep: async () => {},
      log: () => {},
    }),
    /Objeto requerido no accesible por vía autorizada/
  );
});

test('rechaza cuando DELETE /cdn devuelve 200 pero la URL histórica sigue devolviendo 200 HIT', async () => {
  const srv = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'success' }));
      return;
    }
    if (req.url.includes('uncached_probe_')) {
      res.writeHead(400, { 'CF-Cache-Status': 'DYNAMIC' });
      res.end('blocked');
      return;
    }
    res.writeHead(200, { 'CF-Cache-Status': 'HIT', 'Cache-Control': 'public, max-age=3600' });
    res.end('cached-leak');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      enforcePrivateBucketsAndPurge({
        supabase: makeMockSupabase(),
        baseUrl: `http://127.0.0.1:${srv.address().port}`,
        secretKey: 'sb_secret_test',
        buckets: ['media'],
        pathsToVerify: [{ bucket: 'media', path: 'roster_shares/orphan_20260902.png' }],
        sleep: async () => {},
        log: () => {},
      }),
      /CDN_CACHE_HIT_RESIDUAL/
    );
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('aprueba propagación tardía si bloquea de forma sostenida dentro de 120 s (t+15 y t+30)', async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    if (req.method === 'DELETE') { res.writeHead(200); res.end('{"message":"success"}'); return; }
    if (req.url.includes('uncached_probe_')) { res.writeHead(400); res.end('blocked'); return; }
    hits++;
    if (hits === 1) { res.writeHead(200, { 'CF-Cache-Status': 'HIT' }); res.end('stale'); return; }
    res.writeHead(400, { 'CF-Cache-Status': 'DYNAMIC' }); res.end('blocked');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await enforcePrivateBucketsAndPurge({
      supabase: makeMockSupabase(),
      baseUrl: `http://127.0.0.1:${srv.address().port}`,
      secretKey: 'sb_secret_test',
      buckets: ['media'],
      pathsToVerify: [{ bucket: 'media', path: 'roster_shares/orphan_20260902.png' }],
      sleep: async () => {},
      log: () => {},
    });
    assert.equal(r[0].sustained, true);
    assert.equal(hits, 3); // t+0 (200), t+15 (400), t+30 (400 -> sostenido)
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
