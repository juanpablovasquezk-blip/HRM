# Excepción "MARCELA" — registro histórico y eliminación local

> **Estado (2026-11-30):** Por autorización expresa del usuario (Marcela ya no forma parte de la operación), se **eliminaron completamente las 4 excepciones** en `src/` (`middleware.ts`, `role-actions.ts`, `use-user.ts`, `settings/historical-records/page.tsx`) sin asignar roles ni crear permisos especiales. Se conservan los registros históricos de auditoría y git. En producción deberá verificarse (solo lectura, con autorización) si la cuenta sigue activa para evaluar su desactivación.

## Origen
| Commit | Fecha | Cambio |
|---|---|---|
| `d6b85c7` | 2026-05-14 | Introduce en `role-actions.ts`, `role-selection/page.tsx`, `worker/page.tsx`, `middleware.ts` un *override* por correo (y un script de diagnóstico `scratch/check_marcela_db.mjs`). |
| `8c16996` | 2026-05-14 | "emergency identity bypass for Marcela management access" (`(worker)/layout.tsx`). |
| `7b35817` | 2026-05-14 | "emergency middleware bypass for Marcela administrative access" (`middleware.ts`). |
| `98ac51f` | 2026-05-14 | "remove emergency name bypass and rely on robust UUID role detection" (retira el de `(worker)/layout.tsx`). |
| `9e69b06` | 2026-05-19 | Añade `isMarcela` a `settings/historical-records/page.tsx`. |

Propósito deducido de los mensajes: acceso **de emergencia** de una usuaria de gestión (asistente de aeropuerto) cuyo rol en BD no resolvía correctamente. Nunca se formalizó como rol/permiso.

## Dónde sigue activa (búsqueda exhaustiva en `src/`)
| Archivo | Efecto |
|---|---|
| `src/lib/supabase/middleware.ts` L171-191 | Si el correo **contiene** `MARCELA` (subcadena, sin distinguir mayúsculas) omite: validación de rol en `/role-selection` y rutas de gestión, restricción de `/settings` (solo ADMIN/HR) y de `/supervisor`. |
| `src/app/role-actions.ts` L39-42 | `getUserRole()` devuelve `AIRPORT_ASSISTANT` si el correo contiene MARCELA y el rol de BD no es ADMIN/HR (incluso si en BD es `USER`). |
| `src/hooks/use-user.ts` L41-59 | En el navegador fuerza `role = AIRPORT_ASSISTANT` (aun sin fila en `public.users`). |
| `src/app/(dashboard)/settings/historical-records/page.tsx` L16-18 | Permite el ingreso histórico sin ser ADMIN/HR. |

## Funcionalidades habilitadas y permisos efectivos (tras Fase 1A.1)
- **Capa de navegación (UI/proxy):** acceso a páginas de gestión, `/supervisor`, `/role-selection`, `/settings/*` (¡incluye Configuración, reservada a ADMIN/HR!) y ingreso histórico.
- **Capa de datos:** NO se amplía. RLS usa `public.current_app_role()` (rol en `public.users`, nunca el correo). Si en BD la usuaria es `USER`, ve solo sus propias filas, las proyecciones operacionales (`get_operational_*`) le niegan acceso y las Server Actions (`requireActionAuth`) la tratan según su rol real. Si en BD es `AIRPORT_ASSISTANT`/`ASSISTANT`, el override es redundante, salvo por el acceso a `/settings`.
- Consecuencia: la excepción hoy produce **pantallas visibles pero vacías o con errores** si el rol de BD es inferior; y abre páginas de `/settings` sin respaldo de datos (las acciones están protegidas).

## Riesgos
1. **Coincidencia por subcadena**: cualquier cuenta con "marcela" en su correo (otra trabajadora, `marcelaXX@...`, dirección creada por un administrador distinto) hereda navegación de gestión y de `/settings`. Un correo es un identificador débil para autorización.
2. **Contradice el principio aprobado** (rol solo de `public.users`): el rol efectivo en UI ≠ rol efectivo en BD → incoherencias y falsa sensación de permisos.
3. No hay auditoría ni vigencia: es permanente e invisible para ADMIN/HR.
4. `use-user.ts` fabrica un usuario sin perfil: oculta fallas de provisión (Auth sin `public.users`; ver consulta 17).
5. Defensa en profundidad: el `proxy` no es el límite de seguridad (RLS/acciones sí), por lo que el riesgo de exfiltración de datos es bajo, pero el de confusión operacional y escalada de navegación es real.

## Propuesta de reemplazo formal (pendiente de decisión del usuario)
1. **Asignar el rol real** `AIRPORT_ASSISTANT` a la usuaria en `public.users` (UPDATE explícito, auditado, con su UUID — no por correo). Con ello RLS, proyecciones, middleware y menús funcionan sin excepción.
2. Si requiere acceso a *Configuración* o *ingreso histórico* sin ser ADMIN/HR: definir un **permiso explícito** en `src/lib/auth/roles.ts` (p. ej. `manageHistoricalRecords`) asignado al rol, o una tabla `user_permission_overrides(user_id, permission, granted_by, expires_at)` con auditoría y vencimiento — nunca por subcadena de correo.
3. Retirar las 4 ocurrencias (middleware, role-actions, use-user, historical-records) **después** de verificar con la consulta 17 y la matriz de roles que su perfil existe con el rol correcto. Prueba de regresión: la usuaria (rol AIRPORT_ASSISTANT) accede a dashboard operativo/supervisor; `/settings` denegado salvo permiso explícito.
4. Mientras tanto no se tocó nada (alcance acordado): la excepción permanece activa y documentada.

> Verificación previa recomendada en HRM Testing/Producción (solo lectura): `SELECT id, role FROM public.users WHERE email ILIKE '%marcela%'` (identificar cuántas cuentas coinciden) y cruzar con la consulta 17.
