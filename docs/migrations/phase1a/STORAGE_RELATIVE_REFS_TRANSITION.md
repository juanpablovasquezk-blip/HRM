# Transición a referencias de Storage relativas (diseño, sin migración masiva ni borrado)

## Situación
La BD guarda **URL públicas completas** (`https://<ref>.supabase.co/storage/v1/object/public/documents/<ruta>`). Con `documents`/`media` privados esas URL ya no sirven, pero siguen siendo *parseables*: `parseStorageRef()` (`src/lib/storage/signed-url-core.ts`) acepta ruta relativa, URL pública e URL firmada históricas y devuelve `{bucket, path}`. Toda lectura pasa por `/api/documents/signed-url` (RLS decide, TTL 300 s) → **los datos históricos siguen funcionando sin migrarlos**.

## Regla para cargas nuevas
Guardar **solo la ruta relativa** (`<ruta>` dentro del bucket `documents`; para otros buckets `bucket:ruta`, formato ya aceptado por `parseStorageRef`). Ventajas: independiente del host/proyecto (pruebas↔producción), sin URL públicas almacenadas, un único formato para borrado/descarga.

## Sitios que generan URL (reemplazar `getPublicUrl` por la ruta relativa)
| Archivo | Línea | Observación |
|---|---|---|
| `(dashboard)/documents/actions.ts` | 78 | documentos de personal |
| `(dashboard)/epp/actions.ts` | 693 | evidencias EPP |
| `(dashboard)/personnel/[id]/riohs/actions.ts` | 202 | RIOHS |
| `(dashboard)/personnel/dismissal-actions.ts` | 88 | finiquitos |
| `(dashboard)/personnel/letters-actions.ts` | 56 | cartas |
| `(dashboard)/settings/companies/actions.ts` | 131 | documentos de empresa |
| `(supervisor)/actions.ts` | 612 | cargas desde terreno |
| `(worker)/actions.ts` | 515 | cargas del trabajador |
| `api/company-documents/upload/route.ts` | 49 | |
| `api/onboarding/route.ts` | 283 | onboarding público (ver nota) |

## Sitios de borrado que asumen la URL pública (`marker = '/documents/'`)
`documents/actions.ts` (171, 267), `personnel/actions.ts` (964), `personnel/letters-actions.ts` (77, 121), `(worker)/actions.ts` (547). Reemplazar el `lastIndexOf(marker)` por `parseStorageRef(value)` → `{bucket, path}`: funciona para ambos formatos (histórico y relativo) y evita el bug de borrar rutas erróneas si el nombre contiene `/documents/`. Borrados por nombre directo (`publish-actions.ts`, `individual-roster/actions.ts`) ya usan ruta relativa.

## Helper común propuesto (`src/lib/storage/refs.ts`, nuevo, lo crea el coordinador)
- `toStoredRef(bucket, path)` → ruta relativa (o `bucket:ruta` si bucket ≠ documents).
- `removeStoredFile(admin, value)` → `parseStorageRef` + `storage.from(bucket).remove([path])` (ignora valores no parseables y registra, no lanza).
- Prueba unitaria: histórico público, histórico firmado, relativo, `bucket:ruta`, valores inválidos, rutas con `..`.

## Orden de implementación (sin tocar datos existentes)
1. Helper + pruebas unitarias.
2. Cambiar borrados a `parseStorageRef` (comportamiento idéntico para históricos).
3. Cambiar escrituras nuevas a ruta relativa módulo por módulo (la lectura ya soporta ambos).
4. Más adelante (fase separada, con aprobación): script de normalización **opcional** que reescriba columnas a relativas, con respaldo y verificación; no se borra ningún archivo.

## Nota onboarding
`api/onboarding` es público/token: al guardar ruta relativa deben mantenerse las URL firmadas efímeras solo en la respuesta, nunca persistidas.

> Estado: **solo diseño**. Varios archivos listados pertenecen a los módulos en migración (S1–S4); se aplicarán tras integrarlos para no generar conflictos.
