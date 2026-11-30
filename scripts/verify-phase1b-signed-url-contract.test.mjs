/**
 * HRM — Contrato de Autorización para Endpoint de URLs Firmadas (Preparación Fase 1A/1B)
 *
 * Pruebas unitarias autónomas (sin tocar src/ ni producción) que especifican y validan
 * las reglas de autorización exigidas antes de implementar el endpoint en Fase 1B.
 *
 * Ejecutar: node scripts/verify-phase1b-signed-url-contract.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const CONFIDENTIAL_DOC_TYPES = new Set([
  'Licencia Médica',
  'Contrato',
  'Anexo de Contrato',
  'Finiquito',
  'Carta de Amonestación',
  'Liquidación de Sueldo',
]);

function normalizeRole(role) {
  const r = String(role || '').trim().toUpperCase();
  return r === 'ASSISTANT' ? 'AIRPORT_ASSISTANT' : r;
}

/**
 * Regla de autorización esperada para emitir una URL firmada desde servidor (service_role):
 *  - Requiere sesión autenticada (uid) y mustChangePassword === false
 *  - Valida ruta limpia sin path traversal ('..', '//', esquema http)
 *  - ADMIN / HR: acceso total
 *  - SUPERVISOR: solo documentos NO confidenciales (bloquea médicos/RRHH)
 *  - USER / otros: únicamente documentos donde doc.personnelId === caller.personnelId
 */
function authorizeSignedUrlRequest({ caller, doc, storagePath }) {
  if (!caller || !caller.uid) {
    return { allowed: false, status: 401, reason: 'UNAUTHENTICATED' };
  }
  if (caller.mustChangePassword) {
    return { allowed: false, status: 403, reason: 'PASSWORD_CHANGE_REQUIRED' };
  }
  if (
    !storagePath ||
    typeof storagePath !== 'string' ||
    storagePath.includes('..') ||
    storagePath.startsWith('/') ||
    /^https?:\/\//i.test(storagePath)
  ) {
    return { allowed: false, status: 400, reason: 'INVALID_STORAGE_PATH' };
  }
  if (!doc) {
    return { allowed: false, status: 404, reason: 'DOCUMENT_NOT_FOUND' };
  }

  const role = normalizeRole(caller.role);
  if (role === 'ADMIN' || role === 'HR') {
    return { allowed: true, status: 200 };
  }
  if (role === 'SUPERVISOR') {
    if (CONFIDENTIAL_DOC_TYPES.has(doc.type)) {
      return { allowed: false, status: 403, reason: 'CONFIDENTIAL_DOCUMENT_FORBIDDEN' };
    }
    return { allowed: true, status: 200 };
  }
  if (caller.personnelId && doc.personnelId === caller.personnelId) {
    return { allowed: true, status: 200 };
  }
  return { allowed: false, status: 403, reason: 'FORBIDDEN_CROSS_WORKER' };
}

test('1. Anónimo (sin sesión) es rechazado con 401', () => {
  const res = authorizeSignedUrlRequest({
    caller: null,
    doc: { personnelId: 'p-a', type: 'TICA' },
    storagePath: 'p-a/tica.pdf',
  });
  assert.equal(res.allowed, false);
  assert.equal(res.status, 401);
});

test('2. Cuenta con cambio de contraseña obligatorio pendiente queda bloqueada (403)', () => {
  const res = authorizeSignedUrlRequest({
    caller: { uid: 'u-a', role: 'USER', personnelId: 'p-a', mustChangePassword: true },
    doc: { personnelId: 'p-a', type: 'TICA' },
    storagePath: 'p-a/tica.pdf',
  });
  assert.equal(res.allowed, false);
  assert.equal(res.status, 403);
  assert.equal(res.reason, 'PASSWORD_CHANGE_REQUIRED');
});

test('3. Aislamiento entre trabajadores: Worker A accede a lo propio (200) y falla en Worker B (403)', () => {
  const own = authorizeSignedUrlRequest({
    caller: { uid: 'u-a', role: 'USER', personnelId: 'p-a', mustChangePassword: false },
    doc: { personnelId: 'p-a', type: 'Licencia Médica' },
    storagePath: 'p-a/med.pdf',
  });
  assert.equal(own.allowed, true);
  assert.equal(own.status, 200);

  const other = authorizeSignedUrlRequest({
    caller: { uid: 'u-a', role: 'USER', personnelId: 'p-a', mustChangePassword: false },
    doc: { personnelId: 'p-b', type: 'TICA' },
    storagePath: 'p-b/tica.pdf',
  });
  assert.equal(other.allowed, false);
  assert.equal(other.status, 403);
  assert.equal(other.reason, 'FORBIDDEN_CROSS_WORKER');
});

test('4. Confidencialidad médica/RRHH: SUPERVISOR ve TICA (200) pero no Licencia Médica (403)', () => {
  const op = authorizeSignedUrlRequest({
    caller: { uid: 'u-sup', role: 'SUPERVISOR', personnelId: null, mustChangePassword: false },
    doc: { personnelId: 'p-a', type: 'TICA' },
    storagePath: 'p-a/tica.pdf',
  });
  assert.equal(op.allowed, true);

  const med = authorizeSignedUrlRequest({
    caller: { uid: 'u-sup', role: 'SUPERVISOR', personnelId: null, mustChangePassword: false },
    doc: { personnelId: 'p-a', type: 'Licencia Médica' },
    storagePath: 'p-a/med.pdf',
  });
  assert.equal(med.allowed, false);
  assert.equal(med.status, 403);
  assert.equal(med.reason, 'CONFIDENTIAL_DOCUMENT_FORBIDDEN');
});

test('5. Path traversal o ruta absoluta es rechazada con 400', () => {
  const res = authorizeSignedUrlRequest({
    caller: { uid: 'u-admin', role: 'ADMIN', personnelId: null, mustChangePassword: false },
    doc: { personnelId: 'p-a', type: 'TICA' },
    storagePath: '../media/roster_shares/orphan.png',
  });
  assert.equal(res.allowed, false);
  assert.equal(res.status, 400);
});
