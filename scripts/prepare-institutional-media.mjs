/**
 * Prepara el bucket 'institutional-media' y copia Guia_App.mp4 desde 'media' con verificación de tamaño y SHA-256
 * (APIs oficiales de Storage; NO elimina ni mueve el original).
 *
 * Uso (dry-run por defecto):
 *   $env:SUPABASE_URL="https://<ref>.supabase.co"; $env:SUPABASE_SECRET_KEY="sb_secret_..."   # nunca en archivos
 *   node scripts/prepare-institutional-media.mjs --project-ref <ref> [--apply] [--public] [--i-understand-production]
 *
 * --public crea el bucket ya público (contenido institucional exclusivo). En HRM Testing se crea privado hasta el UP 1A.2
 * (que lo publica); en producción se recomienda --public para que la aplicación nueva pueda desplegarse ANTES del UP.
 * Producción: requiere --i-understand-production y NO se ejecuta sin autorización expresa.
 * HRM Testing autorizado: pxtsmwxeyruabdottqnl.
 */
import { createClient } from '@supabase/supabase-js';
import { copyVerified, ensureBucket } from './lib/storage-verified-copy.mjs';

const TESTING_REFS = new Set(['pxtsmwxeyruabdottqnl']);

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes(n);
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

  const ref = val('--project-ref');
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!ref || !url || !key) {
    console.error('[ABORTADO] Requiere --project-ref, SUPABASE_URL y SUPABASE_SECRET_KEY (variables de entorno).');
    process.exitCode = 2;
    return;
  }
  if (new URL(url).hostname !== `${ref}.supabase.co`) {
    console.error('[ABORTADO] SUPABASE_URL no coincide con --project-ref.');
    process.exitCode = 3;
    return;
  }
  if (!TESTING_REFS.has(ref) && !flag('--i-understand-production')) {
    console.error('[ABORTADO] El destino no es HRM Testing; para producción use --i-understand-production con autorización expresa.');
    process.exitCode = 3;
    return;
  }

  const supabase = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  const apply = flag('--apply');
  console.log(`Destino: ${ref} | modo: ${apply ? 'APLICAR' : 'DRY-RUN (solo lectura)'}`);

  const { data: src, error: srcErr } = await supabase.storage.from('media').download('Guia_App.mp4');
  if (srcErr || !src) {
    console.error('[ABORTADO] No se pudo leer media/Guia_App.mp4:', srcErr?.message);
    process.exitCode = 4;
    return;
  }
  console.log(`Origen media/Guia_App.mp4: ${(await src.arrayBuffer()).byteLength} bytes`);

  if (!apply) {
    console.log('[DRY-RUN] Nada modificado. Use --apply para crear el bucket (privado hasta el UP 1A.2) y copiar.');
    return;
  }

  const wantPublic = flag('--public');
  const b = await ensureBucket(supabase, 'institutional-media', { isPublic: wantPublic });
  console.log(`Bucket institutional-media: ${b.created ? `creado (public=${wantPublic})` : `ya existía (public=${b.public})`}`);
  const r = await copyVerified(supabase, {
    srcBucket: 'media',
    srcPath: 'Guia_App.mp4',
    dstBucket: 'institutional-media',
    dstPath: 'Guia_App.mp4',
    contentType: 'video/mp4',
  });
  console.log(`[OK] Copia verificada: ${r.bytes} bytes, sha256=${r.sha256}. El original en media NO fue eliminado.`);
}

main().catch((err) => {
  console.error('[ERROR prepare-institutional-media]', err?.message || err);
  process.exitCode = 1;
});
