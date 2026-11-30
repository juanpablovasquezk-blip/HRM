# Patrones de migración de consultas bajo RLS (Fase 1A)

Decisión aprobada: **migración módulo por módulo**. No se flexibiliza RLS de forma indiscriminada ni se sustituyen masivamente clientes de usuario por `service_role`.

## Principios
1. Cliente de usuario + RLS siempre que la política ya permita la fila/columna.
2. Datos operacionales de `personnel` / `leaves` → helpers `src/lib/operational/personnel.ts` y `leaves.ts` (RPC `get_operational_personnel`, `get_operational_leaves_projection`). **No** leer `personnel` / `leaves` directo con cliente de usuario para roles no ADMIN/HR.
3. Uniones embebidas (`personnel:personnel!inner(...)`, `leaves(...)`) quedan vacías bajo RLS → reemplazar por consulta separada + merge en JS (`operationalPersonnelById`).
4. Si falta una columna/fila operacional: crear **nueva proyección SQL** (SECURITY DEFINER, `SET search_path`, gate `public.current_app_role()`, REVOKE PUBLIC/anon, GRANT authenticated) en `docs/migrations/phase1a/projections/<modulo>.sql`, idempotente (`CREATE OR REPLACE`). Nunca incluir columnas de `CONFIDENTIAL_PERSONNEL_COLUMNS` (birth_date, banca, AFP, ISAPRE, dirección, motivos de licencia, etc.).
5. Escrituras que RLS no permite legítimamente (p. ej. SUPERVISOR operando sobre tablas de gestión): solo con `privilegedClient(auth, motivo)` de `src/lib/auth/privileged.ts`, **después** de validar en servidor identidad, rol, alcance (fila) y columnas permitidas. Acotar filas y columnas; jamás `select('*')` privilegiado devuelto al cliente.
6. Mantener permisos: EPP Catálogo/Proveedores/Inventario=ADMIN,HR; Entregas=ADMIN,HR,SUPERVISOR; SAFETY_OFFICER solo lectura. Confidencialidad médica: tipo de licencia médica enmascarado (`reserved_absence`) salvo ADMIN/HR.
7. Compatibilidad hacia atrás: los helpers hacen fallback a lectura directa si la función no existe (BD pre-1A.1).
8. No tocar `src/lib/scheduler/**` ni reglas del motor de roster.
9. Marcar cada consulta migrada con `// rls-migrated` en la misma línea o la anterior (lo reconoce `scripts/audit-rls-inventory.mjs`).

## Prueba de regresión por módulo
- Archivo `scripts/tests/rls-<modulo>.test.mjs` usando `scripts/lib/rls-test-kit.mjs` (`userClient`, `ROLE_USERS`, `IDS`).
- Ejecutar: `powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-<modulo>.test.mjs -Port <puerto único>`.
- La prueba debe verificar **datos operacionales esperados** (no solo ausencia de error), permitido y denegado por rol (ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT, SAFETY_OFFICER, USER) y ausencia de columnas confidenciales.
- El kit no soporta relaciones embebidas, `.or()` ni `.not()`: en las consultas migradas se evitan (sirve además como detector).

## Reparto y puertos
| Subagente | Alcance | Puerto PG |
|---|---|---|
| S1 | Dashboard, Ausencias (`leaves/*`), Documentos (páginas), role-selection, personnel-print | 54351 |
| S2 | Turnos/Roster (`shifts/*`, `shifts/actions.ts`, páginas roster/assignments/daily) | 54352 |
| S3 | App Supervisor (`(supervisor)/actions.ts`), Transporte, Mi Turno (`(worker)/actions.ts`) | 54353 |
| S4 | EPP, Reportes, Personal (`personnel/*`) | 54354 |

Archivos compartidos (helpers `src/lib/operational/*`, `src/lib/auth/*`, `scripts/lib/*`, SQL de 1A.1/1A.2, políticas RLS) los modifica **solo el coordinador**; los subagentes solicitan cambios y entregan sus proyecciones solo en `projections/<modulo>.sql`.
