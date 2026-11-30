/**
 * Copia verificada entre buckets mediante las APIs OFICIALES de Supabase Storage (sin SQL sobre storage.*).
 * Verifica tamaño (bytes) y SHA-256 del origen y del destino releídos. NO elimina el original.
 */
import crypto from 'node:crypto';

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function downloadBuffer(supabase, bucket, objectPath) {
  const { data, error } = await supabase.storage.from(bucket).download(objectPath);
  if (error || !data) throw new Error(`Storage download(${bucket}/${objectPath}) falló: ${error?.message || 'sin datos'}`);
  return Buffer.from(await data.arrayBuffer());
}

export async function ensureBucket(supabase, id, { isPublic }) {
  const { data: existing, error } = await supabase.storage.getBucket(id);
  if (error && !/not found/i.test(error.message)) throw new Error(`Storage getBucket(${id}) falló: ${error.message}`);
  if (!existing) {
    const { error: createErr } = await supabase.storage.createBucket(id, { public: isPublic });
    if (createErr) throw new Error(`Storage createBucket(${id}) falló: ${createErr.message}`);
    return { created: true };
  }
  return { created: false, public: existing.public };
}

export async function copyVerified(supabase, { srcBucket, srcPath, dstBucket, dstPath, contentType }) {
  const src = await downloadBuffer(supabase, srcBucket, srcPath);
  const srcHash = sha256Hex(src);
  const { error: upErr } = await supabase.storage.from(dstBucket).upload(dstPath, src, { contentType, upsert: true });
  if (upErr) throw new Error(`Storage upload(${dstBucket}/${dstPath}) falló: ${upErr.message}`);
  const dst = await downloadBuffer(supabase, dstBucket, dstPath);
  const dstHash = sha256Hex(dst);
  if (src.length !== dst.length || srcHash !== dstHash) {
    throw new Error(
      `Copia NO verificada ${srcBucket}/${srcPath} -> ${dstBucket}/${dstPath}: bytes ${src.length}/${dst.length}, sha256 ${srcHash.slice(0, 12)}/${dstHash.slice(0, 12)}`
    );
  }
  return { bytes: src.length, sha256: srcHash };
}
