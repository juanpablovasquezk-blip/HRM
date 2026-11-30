/**
 * [LOCAL CONTROLADA] Prueba de backupStorageBuckets (storage-backup.mjs) sin conexión remota.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { backupStorageBuckets } from '../lib/storage-backup.mjs';

test('backupStorageBuckets lista recursivamente, descarga, verifica SHA-256 y genera storage_inventory.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrm_sb_test_'));
  const files = {
    'documents/p-a/tica.pdf': Buffer.from('%PDF-1.4-test'),
    'media/Guia_App.mp4': Buffer.from('synthetic-video'),
  };
  const mockSb = {
    storage: {
      from(bucket) {
        return {
          async list(prefix) {
            if (bucket === 'documents' && prefix === '') return { data: [{ name: 'p-a', id: null }], error: null };
            if (bucket === 'documents' && prefix === 'p-a') return { data: [{ name: 'tica.pdf', id: '1', metadata: { size: 13, mimetype: 'application/pdf' } }], error: null };
            if (bucket === 'media' && prefix === '') return { data: [{ name: 'Guia_App.mp4', id: '2', metadata: { size: 15, mimetype: 'video/mp4' } }], error: null };
            return { data: [], error: null };
          },
          async download(p) {
            const buf = files[`${bucket}/${p}`];
            return buf ? { data: new Blob([buf]), error: null } : { data: null, error: { message: 'missing' } };
          },
        };
      },
    },
  };
  try {
    const res = await backupStorageBuckets({ supabase: mockSb, buckets: ['documents', 'media'], outDir: dir });
    assert.equal(res.count, 2);
    assert.equal(res.totalBytes, 28);
    const inv = JSON.parse(fs.readFileSync(path.join(dir, 'storage_inventory.json'), 'utf8'));
    assert.equal(inv.items.length, 2);
    const expHash = crypto.createHash('sha256').update(files['documents/p-a/tica.pdf']).digest('hex');
    assert.equal(inv.items[0].sha256, expHash);
    assert.equal(fs.readFileSync(path.join(dir, 'documents/p-a/tica.pdf')).toString(), '%PDF-1.4-test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
