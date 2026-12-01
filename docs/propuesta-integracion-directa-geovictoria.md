# Propuesta Técnica: Integración Directa HRM ↔ GeoVictoria API

**Fecha:** 2026-12-01  
**Estado:** Propuesta validada empíricamente en lectura (0 escrituras ejecutadas en GeoVictoria).  
**Independencia:** No modifica ni interfiere con el despliegue pendiente de las correcciones de exportación Excel (`reports/geovictoria` y `reports/geovictoria-permisos`).

---

## 1. Resumen de Validación Empírica (Endpoints de Solo Lectura)

Las pruebas reales ejecutadas mediante `scripts/geovictoria-api-diag.ps1` (credenciales cifradas con Windows DPAPI fuera del repositorio) confirmaron los siguientes contratos operativos:

| Capacidad | Dominio y Auth | Método y Ruta | Payload Validado | Resultado Real |
| :--- | :--- | :--- | :--- | :--- |
| Token Bearer | `customerapi` | `POST /api/v1/Login` | `{ "User": Key, "Password": Secret }` | `HTTP 200` (token válido ~5h) |
| Trabajadores | `apiv3` (OAuth 1.0) | `POST /api/User/List` | `{}` | `HTTP 200` (`113` total: `43` activos, `70` inactivos) |
| Catálogo turnos | `apiv3` (OAuth 1.0) | `POST /api/Shift/List` | `{}` | `HTTP 200` (`50` turnos, `50/50` con `EXTERNAL_SHIFT_ID`) |
| Tipos de permiso | `customerapi` (Bearer) | `POST /api/v1/TimeOff/GetTypes` | `{}` | `HTTP 200` (`15` tipos con `Id` encriptado) |
| Planificación y marcas | `customerapi` (Bearer) | `POST /api/v1/attendancebook` | `{ StartDate, EndDate, UserIds: "r1,r2" }` | `HTTP 200` (`Users[].PlannedInterval[].Shifts` y `Punches`) |
| Marcas históricas (sin checkpoint) | `customerapi` (Bearer) | `POST /api/v1/Punch/ListByUsersDates` | `{ StartDate, EndDate, UserIds: "r1,r2" }` | `HTTP 200` (`42` marcas en muestra de 5 trabajadores / 7 días) |
| Permisos existentes | `customerapi` (Bearer) | `POST /api/v1/TimeOff/Get` | `{ StartDate, EndDate, UserIds: "r1,r2" }` | `HTTP 200` (`6` permisos en ventana de 45 días) |

> **Hallazgo clave:** En `customerapi`, `attendancebook`, `Punch/ListByUsersDates` y `TimeOff/Get` requieren fechas en formato `yyyyMMddHHmmss` y el campo `UserIds` como **string separado por comas sin espacios** (ej. `"111111111,222222222"`). Enviar `UserIds` como arreglo o usar `UserIdentifiers` retorna `HTTP 400 (request body malformed)`.

---

## 2. Vinculación de Entidades HRM ↔ GeoVictoria

### 2.1 Trabajadores (`personnel` ↔ `User/List`)
- En GeoVictoria, `Identifier` se almacena **sin puntos ni guion** (`len=8..9`, con `K` al final cuando corresponde).
- En HRM, `cleanGeoVictoriaRut(rut)` en `src/lib/geovictoria/export-utils.ts` ya elimina puntos y guiones. Para garantizar coincidencia exacta, estandarizar a:
  ```ts
  export function normalizeGeoVictoriaIdentifier(rut: string | null | undefined): string {
    return (rut || "").replace(/[.\-\s]/g, "").trim().toUpperCase();
  }
  ```
- **Regla previa a sincronización:** Antes de enviar planificación o permisos, conciliar el subconjunto de trabajadores a sincronizar contra `User/List` (cacheado por lote) para detectar RUTs inexistentes o inactivos (`Enabled != 1`) en GeoVictoria y marcarlos como `skipped_unlinked` en lugar de fallar el lote completo.

### 2.2 Turnos (`shift_types.geov` ↔ `Shift/List`)
- Los `50` turnos de GeoVictoria tienen `EXTERNAL_SHIFT_ID` poblado (incluyendo códigos negativos como `-1` *No Work* y positivos `1..N`).
- En HRM, `shift_types.geov` almacena el código numérico externo (`1`, `2`, `3`, `4`, etc.), y `GEOVICTORIA_ROSTER_CODES.DAY_OFF = -1`.
- **Resolución:** Construir un diccionario `Map<string, string>` (`String(EXTERNAL_SHIFT_ID) -> ID_SHIFT`) a partir de `POST /api/Shift/List` antes de enviar planificación, ya que los endpoints de escritura requieren el `ID_SHIFT` encriptado de GeoVictoria.

### 2.3 Permisos (`GEOVICTORIA_LEAVE_CATALOG` ↔ `TimeOff/GetTypes`)
- `TimeOff/GetTypes` retorna identificadores encriptados (`TimeOffTypeId`, ej. `WBlTS2dvAOwN4Kk7XZliiA` para *Vacaciones*, `B9ql7vwZDMfADi-8XBScwg` para *Permiso con Goce*).
- **Resolución:** Mantener una tabla de mapeo configurable `geovictoria_timeoff_type_map` (`hrm_leave_key` / `geov_code` ↔ `gv_timeoff_type_id`, `gv_description`), sincronizable desde `TimeOff/GetTypes`, evitando hardcodear IDs encriptados en el código fuente.

---

## 3. Métodos de Escritura Documentados (Sin Ejecución Aún)

1. **Planificación diaria de turnos:**
   - **Endpoint vigente:** `POST https://customerapi.geovictoria.com/api/v1/Planning` (Bearer) — reemplaza a `apiv3 /api/Planning/SetSchedule` (en deprecación).
   - **Payload:** Arreglo por colaborador y día (la planificación no se repite automáticamente):
     ```json
     [
       {
         "user": "135281131",
         "shift": [
           { "SHIFT_ID": "<ID_SHIFT_ENCRIPTADO>", "DATE": "20261201000000" }
         ]
       }
     ]
     ```
2. **Creación / Actualización de permisos:**
   - **Endpoint:** `POST https://customerapi.geovictoria.com/api/v1/TimeOff/Upsert` (Bearer).
   - **Payload:**
     ```json
     {
       "UserIdentifier": "135281131",
       "TimeOffTypeId": "<ID_TIPO_ENCRIPTADO>",
       "StartDate": "20261201000000",
       "EndDate": "20261201235959",
       "CreatedByIdentifier": "<RUT_ADMIN_EJECUTOR>"
     }
     ```
     *(Con `StartTime`/`EndTime` solo si es permiso parcial por horas.)*
3. **Eliminación de permisos:**
   - **Endpoint:** `POST https://customerapi.geovictoria.com/api/v1/TimeOff/Delete` (Bearer).
   - **Restricción crítica de GeoVictoria:** No admite rangos de múltiples días; debe invocarse **un día por petición**.

---

## 4. Diseño de Sincronización Directa desde HRM

### 4.1 Modelo de Persistencia (Outbox + Auditoría)
- **`geovictoria_sync_batches`**: `id`, `batch_type` (`planning` | `timeoff` | `mixed`), `date_from`, `date_to`, `triggered_by`, `status` (`queued` | `processing` | `completed` | `partial_error` | `failed`), `total_items`, `confirmed_items`, `failed_items`, `created_at`, `finished_at`.
- **`geovictoria_sync_items`**:
  - `id`, `batch_id`, `entity_type` (`planning` | `timeoff_upsert` | `timeoff_delete`)
  - `personnel_id`, `user_identifier` (RUT normalizado), `target_date` (`YYYY-MM-DD`)
  - `idempotency_key` (**UNIQUE**): `sha256(entity_type | source_id | user_identifier | target_date | target_code)`
  - `payload_hash`: hash del estado efectivo a enviar (turno o permiso)
  - `status`: `pending` | `sent` | `confirmed` | `failed` | `skipped_unchanged` | `skipped_unlinked`
  - `attempts`, `next_retry_at`, `http_status`, `gv_message`, `confirmed_at`, `created_at`, `updated_at`.
- **`geovictoria_catalog_maps`** (o tablas separadas para turnos y tipos de permiso): caché persistente de `EXTERNAL_SHIFT_ID -> ID_SHIFT` y `hrm_leave_key -> TimeOffTypeId`.

### 4.2 Prevención de Duplicidades e Idempotencia
1. **Regla única de día en HRM:** Reutilizar `selectPrimaryOrdinaryAssignment()` y `resolveRosterDayExport()` para garantizar un único estado efectivo por `(personnel_id, date)`.
2. **Diff-Before-Write (lectura previa):** Antes de encolar/enviar, consultar el último `payload_hash` confirmado en `geovictoria_sync_items` y opcionalmente contrastar contra `POST /api/v1/attendancebook` / `POST /api/v1/TimeOff/Get`. Si GeoVictoria ya refleja exactamente el mismo turno o permiso, marcar `skipped_unchanged` sin emitir `POST` de escritura.
3. **Clave de idempotencia:** El índice único sobre `idempotency_key` impide encolar dos veces la misma operación ante doble clic o reejecución de lote.
4. **Eliminación granular:** Para revocación de permisos (ej. `revokeOperationalPaidLeave`), generar 1 ítem `timeoff_delete` por cada día afectado, respetando la restricción de `TimeOff/Delete`.

### 4.3 Reintentos, Manejo de Errores y Credenciales
- **Credenciales:** Almacenadas exclusivamente en variables de entorno del servidor (`GEOVICTORIA_CONSUMER_KEY`, `GEOVICTORIA_CONSUMER_SECRET`) — nunca en `NEXT_PUBLIC_*`, base de datos en texto plano ni Git.
- **Token Bearer en memoria:** Cachear el token de `/api/v1/Login` en memoria del servidor por ~4h30m (el TTL oficial es 5h) y renovar automáticamente ante `HTTP 401`.
- **Reintentos:** Backoff exponencial (`30s`, `2m`, `10m`, `30m`, máx. `5` intentos) solo para errores transitorios (`HTTP 429`, `5xx`, timeout de red). Errores `HTTP 400/404` de contrato o entidad se marcan `failed` inmediatamente para revisión operativa.

### 4.4 Confirmación de Recepción (Read-After-Write)
1. **Confirmación inmediata:** Validar `HTTP 200` y `_statusCode` / respuesta de la API al ejecutar `Planning`, `TimeOff/Upsert` o `TimeOff/Delete` -> pasa a `sent`.
2. **Verificación efectiva en GeoVictoria:** Al finalizar el lote (o en un job de verificación posterior), consultar `POST /api/v1/attendancebook` (para los `UserIds` y fechas del lote) y `POST /api/v1/TimeOff/Get` para confirmar que `PlannedInterval[].Shifts` o los permisos activos en GeoVictoria coinciden con lo enviado -> recién entonces pasa a `confirmed` con `confirmed_at = now()` y actualiza `geov_roster_exported_hash`.

---

## 5. Plan de Implementación por Fases

1. **Fase 0 (Prerequisito independiente):** Completar el despliegue pendiente de las correcciones de exportación Excel.
2. **Fase 1 — Infraestructura y Cliente Server-Side:** Migración aditiva de tablas `geovictoria_sync_*` y cliente TypeScript server-side (`src/lib/geovictoria/api-client.ts`) con soporte dual (`customerapi` Bearer + `apiv3` OAuth 1.0).
3. **Fase 2 — Conciliación de Catálogos (Solo Lectura en UI):** Sincronización de `User/List`, `Shift/List` y `TimeOff/GetTypes` con pantalla de verificación de RUTs y mapeo de turnos/permisos.
4. **Fase 3 — Piloto Controlado de Escritura:** Pruebas acotadas de `Planning`, `TimeOff/Upsert` y `TimeOff/Delete` sobre 1–2 colaboradores de prueba con verificación *read-after-write*.
5. **Fase 4 — Operación Productiva:** Botón "Sincronizar con GeoVictoria" en Planificación Diaria / Reportes y cola automática ante publicación o permiso operacional pagado (`-12`), manteniendo la exportación Excel como respaldo operativo.
