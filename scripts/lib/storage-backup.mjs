/**
 * Respaldo independiente de solo lectura de objetos físicos de Supabase Storage (sin modificar ni borrar nada).
 * Lista todos los objetos de cada bucket, descarga con Secret Key, calcula SHA-256 y tamaño, y genera inventory.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

export async function listAllObjects(supabase, bucket, prefix = '') {
  const out = [];
  let offset = 0;
  const limit = 100;
  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw new Error(`storage.list(${bucket}/${prefix}) falló: ${error.message}`);
    if (!data || data.length === 0) break;
    for (const item of data) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id == null) {
        out.push(...await listAllObjects(supabase, bucket, fullPath));
      } else {
        out.push({ bucket, path: fullPath, size: item.metadata?.size ?? null, mimetype: item.metadata?.mimetype ?? null, updated_at: item.updated_at ?? null });
      }
    }
    if (data.length < limit) break;
    offset += limit;
  }
  return out;
}

export async function backupStorageBuckets({ supabase, buckets = ['documents', 'media'], outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  const inventory = [];
  let totalBytes = 0;
  for (const bucket of buckets) {
    const items = await listAllObjects(supabase, bucket);
    for (const item of items) {
      const { data, error } = await supabase.storage.from(bucket).download(item.path);
      if (error || !data) throw new Error(`Descarga falló (${bucket}/${item.path}): ${error?.message || 'sin datos'}`);
      const buf = Buffer.from(await data.arrayBuffer());
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const target = path.join(outDir, bucket, item.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      totalBytes += buf.length;
      inventory.push({ bucket, path: item.path, bytes: buf.length, sha256, mimetype: item.mimetype, updated_at: item.updated_at });
    }
  }
  fs.writeFileSync(path.join(outDir, 'storage_inventory.json'), JSON.stringify({ generated_at: new Date().toISOString(), count: inventory.length, total_bytes: totalBytes, items: inventory }, null, 2));
  return { count: inventory.length, totalBytes };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  const outDir = process.env.STORAGE_BACKUP_DIR;
  if (!url || !key || !outDir) { console.error('Requiere SUPABASE_URL, SUPABASE_SECRET_KEY y STORAGE_BACKUP_DIR.'); process.exitCode = 2; }
  else {
    const sb = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    backupStorageBuckets({ supabase: sb, buckets: ['documents', 'media'], outDir })
      .then((r) => console.log(`[OK] Storage respaldado (solo lectura): ${r.count} objetos, ${r.totalBytes} bytes en ${outDir}`))
      .catch((e) => { console.error('[ERROR STORAGE BACKUP]', e?.message || e); process.exitCode = 1; });
  }
}
