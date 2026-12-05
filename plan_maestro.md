# 🧩 Workforce & HR Management System - Full Architecture (Final Version)

---

## 1. Overview

This system is a **Workforce & HR Management Platform** designed for logistics and airport operations, supporting multiple companies with shared personnel.

### Core Capabilities:

* Personnel management
* Compliance document tracking
* Advanced shift scheduling (optimization-based)
* Partial recalculation engine
* Operational dashboards
* WhatsApp notifications (UltraMsg)
* PWA for workers

---

## 2. Key Design Decisions

* Single database (shared multi-company model)
* Personnel can work across companies
* Role-based access (simple RBAC)
* Optimization-first scheduling engine
* Partial recalculation enabled
* Freeze window (3-day rule)

---

## 3. Tech Stack

### Frontend

* Next.js (App Router)
* Tailwind CSS
* Shadcn/UI
* React Hook Form + Zod

### Backend

* Supabase (PostgreSQL + Auth + Storage)
* Supabase Edge Functions

### Integrations

* UltraMsg (WhatsApp API)

### Deployment

* Docker
* VPS via Dokploy
* GitHub (version control)

---

## 4. Roles

* ADMIN
* HR
* SUPERVISOR
* USER

---

## 5. Core Modules

1. Personnel Information
2. Documents & Compliance
3. Shift Scheduling
4. Leave Management
5. Dashboard & Reporting
6. Notifications
7. Transport Control

---

## 6. Database Schema (SQL)

```sql
-- COMPANIES
create table companies (
  id uuid primary key default gen_random_uuid(),
  name text not null
);

-- USERS
create table users (
  id uuid primary key references auth.users(id),
  email text,
  role text check (role in ('ADMIN','HR','SUPERVISOR','USER')),
  company_id uuid references companies(id),
  created_at timestamp default now()
);

-- PERSONNEL
create table personnel (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references users(id),
  company_id uuid references companies(id),

  first_name text,
  last_name_father text,
  last_name_mother text,
  rut text unique,
  birth_date date,

  address jsonb,
  phone text,

  main_position text,
  secondary_positions text[],
  driver_licenses text[],

  prefers_night boolean default false,
  avoids_night boolean default false,

  created_at timestamp default now()
);

-- DOCUMENTS
create table documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references users(id),

  type text,
  number text,

  file_url text,
  issue_date date,
  expiration_date date,

  uploaded_by uuid references users(id),
  uploaded_at timestamp default now(),

  created_at timestamp default now()
);

-- AREAS
create table areas (
  id uuid primary key default gen_random_uuid(),
  name text
);

-- POSITIONS
create table positions (
  id uuid primary key default gen_random_uuid(),
  area_id uuid references areas(id),
  name text
);

-- SHIFTS
create table shifts (
  id uuid primary key default gen_random_uuid(),
  name text,
  start_time time,
  end_time time,
  requires_transport boolean
);

-- REQUIREMENTS
create table shift_requirements (
  id uuid primary key default gen_random_uuid(),
  date date,
  area_id uuid,
  position_id uuid,
  required_count int
);

-- ASSIGNMENTS
create table shift_assignments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  shift_id uuid,
  date date,
  area_id uuid,
  position_id uuid,

  status text,
  is_locked boolean default false,
  is_manual boolean default false,
  frozen_by_rule boolean default false,

  created_at timestamp default now()
);

create index idx_assignments_date on shift_assignments(date);

-- LEAVES
create table leaves (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  type text,
  start_date date,
  end_date date,
  status text
);

-- TRANSPORT LOG
create table transport_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  date date,
  used_company_transport boolean,
  reservation_number text,
  issues text
);
```

---

## 7. Scheduling Engine (Level 3)

### Phases

1. Data preparation
2. Greedy assignment
3. Constraint validation
4. Optimization (swap logic)

---

### Constraints

* Max 40 hours/week
* Minimum 2 days off
* Minimum 10 hours rest
* Birthday = day off
* Respect preferences

---

## 8. Partial Recalculation Engine

### Objective

Recalculate only affected parts without breaking stable assignments.

### Input

```ts
type RecalculationInput = {
  date_range: [Date, Date]
  area_id?: string
  position_id?: string
  affected_user_id?: string
  reason: "sick_leave" | "manual" | "optimization"
  override_freeze?: boolean
}
```

---

### Algorithm

1. Identify impacted assignments
2. Exclude locked/manual/frozen
3. Remove affected
4. Build candidate pool
5. Rank candidates
6. Assign
7. Validate
8. Save & notify

---

## 9. Freeze Window Rule (3 Days)

### Rule

No changes allowed if:

date < today + 3 days

---

### Override

Allowed for:

* ADMIN
* SUPERVISOR

---

### Priority

1. Freeze rule
2. Locked
3. Manual
4. Optimization

---

## 10. Document Logic Engine

### Rules

If TICA exists:

* expiration = TICA - 25 days
* previous cycles = -180 days

If no TICA:

* expiration = upload + 180 days

---

## 11. Notifications

### Events

* Shift published
* Shift changed
* Missing documents
* Expiring documents

---

## 12. Frontend Structure

```
/app
  /dashboard
  /personnel
  /documents
  /shifts
  /leaves
  /reports

/components
  /ui
  /forms
  /tables
  /calendar
  /charts

/lib
  /supabase
  /scheduler
  /notifications
```

---

## 13. PWA (Workers)

Features:

* View shifts
* Notifications
* Upload documents
* Request leave

---

## 14. Deployment

* Docker container
* Dokploy VPS
* Environment variables:

```
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE=
```

---

## 15. Critical Flows

### Shift Generation

1. Load requirements
2. Load availability
3. Run scheduler
4. Save
5. Notify

---

### Sick Leave

1. Register leave
2. Detect impact
3. Recalculate
4. Notify

---

### Document Expiration

1. Daily cron
2. Validate
3. Notify

---

## 16. UX Rules

* Frozen shifts → disabled
* Locked shifts → protected
* Override → warning
* Calendar visual clarity required

---

## 17. MVP Roadmap

### Phase 1

* Personnel
* Documents
* Manual shifts

### Phase 2

* Auto scheduling
* Partial recalculation

### Phase 3

* WhatsApp
* Optimization

---

## 18. Risks

* Scheduling complexity
* Constraint conflicts
* Edge cases
* WhatsApp dependency

---

## 19. Future

* AI scheduling
* Payroll integration
* SaaS model
* Native mobile app

---

## 20. Estado Actual del Proyecto, Decisiones Aprobadas y Tareas (Documento Maestro Vivo)

> **Última actualización:** 2026-12-01  
> **Rama activa:** `feature/hrm-modernizacion`

### 20.1 Tareas Completadas

1. **Fase 1A — Seguridad, RLS, Cuentas y Storage Privado (En producción desde 2026-11-30, commit `465e915`, etapas A, B y C completadas):**
   - Migración `1A.1` (RLS, funciones `current_app_role()` / `current_personnel_id()`, seguridad de cuentas y expiración 24h de contraseñas temporales).
   - Proyecciones SQL operacionales (`dashboard.sql`, `personnel.sql`, `reports.sql`, `supervisor.sql`).
   - Migración `1A.2` (buckets privados `documents` y `media`, `/api/documents/signed-url`, `institutional-media/Guia_App.mp4` y purga CDN).
   - Reglas operativas vigentes: `MARCELA` bloqueada en Auth; `to***@gmail.com` documentada para revisión administrativa; `src/lib/scheduler/**` protegido salvo autorización expresa.

2. **Motor de Roster `v2` (En código, verificado con datos sintéticos; detalle completo en `docs/plan-roster.md`):**
   - **Cerrados:** `ROSTER-01` (Plan vivo), `ROSTER-02` (Dotación y cobertura), `ROSTER-02A` (Feriados nacionales 2026–2027), `ROSTER-03` (Jornada 42h, 12h descanso, 2 días libres, 2 domingos/mes, cumpleaños obligatorio), `ROSTER-04` (Aeropuerto NS22 `22:00–07:00` = 8h con 1h colación, ciclo 4x4), `ROSTER-05` (Cobertura entre áreas y refuerzos), `ROSTER-06` (Vista previa comparativa `v1` vs `v2` en streaming con cancelación), `ROSTER-08` (Vacantes en Planificación Diaria y flujo `is_extra = true` hacia Bonos).

3. **Integración GeoVictoria y Permiso Operacional Pagado (`-12`) (En producción desde 2026-12-01, commit `6a52516`):**
   - Migración aditiva `supabase/migrations/20261201_geovictoria_operational_leave_and_export_logs.sql`: columnas `operational_leave_paid`, `operational_leave_reason`, `operational_leave_by`, `operational_leave_at`, `geov_roster_downloaded_at`, `geov_roster_exported_hash`, tabla `geovictoria_export_logs` (con RLS `ADMIN`/`HR`) y RPCs transaccionales `grant_operational_paid_leave_tx` / `revoke_operational_paid_leave_tx` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, exclusivas `service_role`).
   - Despliegue verificado: migración SQL ejecutada en producción, Dokploy `Done`, y verificación visual completada en Planificación Diaria, reporte de Roster y reporte de Permisos (validación funcional restante durante la operación habitual).
   - Catálogo centralizado configurable en `src/lib/geovictoria/catalog.ts` (`-1` a `-13`) y utilidades puras en `src/lib/geovictoria/export-utils.ts`.
   - Flujo exclusivo `ADMIN` en Planificación Diaria (`grantOperationalPaidLeave` / `revokeOperationalPaidLeave`) con auditoría en `roster_audit_logs`, cancelación de transporte abierto y exclusión de servicios realizados (`turno-aeropuerto.ts`, `blue-express-sin-peoneta.ts`, `planning-queries.ts`, `generate-requests.ts`, `fetchExtraAssignments`).
   - Exportaciones corregidas (`reports/geovictoria` y `reports/geovictoria-permisos`): solo roles publicados (`is_published = true`), conservación de turno original ante `-12`, separación de cancelaciones ordinarias, recorte de rango en permisos, control de modificaciones post-exportación, historial de exportaciones e identificación de cancelaciones históricas pendientes de revisión.

### 20.2 Decisiones Funcionales Aprobadas

- **Jornada y Roster:**
  - Límite de **42 horas semanales** (prorrateado por minutos reales en turnos que cruzan medianoche) o límite contractual menor; mínimo **12 horas** de descanso entre salida y entrada; **2 días libres** lun–dom; **2 domingos libres/mes**; cumpleaños (`birth_date`) como día libre obligatorio.
  - **Aeropuerto NS22:** `22:00–07:00` con 1h de colación = **8 horas** trabajadas; ciclo `4x4` continuo para los dos titulares (`JAVIER IGNACIO LOPEZ` y `MARCELO ANDRES JARA`).
  - **Feriados nacionales:** exclusión exclusiva de feriados nacionales de Chile para `Atrex — Operador de grúa`, `Base — Operador de grúa` y `Base — Supervisor`.
  - **Permisos vs. Turnos:** permisos de libre elección mueven descansos; licencias médicas y vacaciones se tratan por separado.
- **Permiso Operacional Pagado (Cancelación de servicio por cliente):**
  - Cuando un cliente cancela un servicio y se otorga permiso operacional pagado:
    - Conservar el turno original programado (no transformar a día libre `-1` en GeoVictoria).
    - Registrar el permiso operacional pagado y exportarlo junto al turno original a GeoVictoria.
    - No descontar remuneraciones, no consumir días libres ni vacaciones, y no contabilizar el turno como servicio efectivamente realizado.
    - Cancelar el transporte asociado cuando corresponda.
    - Conservar historial de la modificación (`roster_audit_logs` + campos de auditoría).
    - Autorización exclusiva para rol `ADMIN`, ejecutado dentro del flujo existente de **Planificación Diaria** (`/shifts/daily`).

- **Catálogo oficial de permisos GeoVictoria (`src/lib/geovictoria/catalog.ts`, configurable para futuras fases):**
  - Activos en HRM actualmente: `-1` Vacaciones, `-2` Licencia, `-12` Permiso con Goce (Permiso Operacional Pagado).
  - Reservados para fases siguientes: `-3` Otro, `-4` P. Administrativo, `-5` P. Fallecimiento, `-6` Capacitación, `-7` P. Sindical, `-8` Reunión, `-9` Accidentes, `-10` Compensación, `-11` Amamantamiento (Fuero), `-13` Permiso sin Goce.

### 20.3 Tareas Pendientes

1. **Integración GeoVictoria — Seguimiento post-despliegue:**
   - **Despliegue productivo completado (`2026-12-01`, commit `6a52516`):** migración SQL aplicada, Dokploy `Done`, y verificación visual aprobada en Planificación Diaria, reporte de Roster y reporte de Permisos.
   - **Seguridad HRM Testing (`2026-12-01`):** resuelta alerta crítica `RLS Disabled in Public: public.hrm_testing_marker` en `pxtsmwxeyruabdottqnl` (`ENABLE ROW LEVEL SECURITY` + `REVOKE ALL FROM PUBLIC, anon, authenticated` + `GRANT ALL TO service_role`, y actualizado `scripts/verify-phase1a-postgres-integration.mjs`); verificado `0` tablas sin RLS y `0` vistas sin `security_invoker=true` en `public`.
   - **Pendiente en operación / fases siguientes:** validación funcional restante durante la operación habitual; confirmar regla de imputación de turnos nocturnos (`NS 22`, `AM 00`) con GeoVictoria; revisión administrativa manual de cancelaciones históricas ordinarias; y habilitación gradual de códigos restantes del catálogo (`-3` a `-11`, `-13`).
   - Confirmar con GeoVictoria la regla de imputación requerida para turnos nocturnos que atraviesan medianoche (`NS 22`, `AM 00`).
   - Revisión administrativa de cancelaciones históricas ordinarias (identificadas en el reporte de permisos, sin reclasificación automática).
   - Habilitación gradual de códigos restantes del catálogo (`-3` a `-11`, `-13`) según requerimiento operacional.

2. **Activación controlada de Roster `v2` (En revisión, bloqueado hasta aprobación expresa):**
   - `ROSTER-07`: confirmación formal de exención de domingos para régimen `4x4_noche`, validación en PostgreSQL aislado (`scripts/verify-roster07-isolated-pg.mjs`), `ROSTER_V2_PUBLISH_USER_ID` y migraciones `roster07-*` / `roster08-*`.
   - `ROSTER-09`: validación en vista previa real de dotación nocturna Blue Express `AM 00`.

---

## 21. Integración Directa con GeoVictoria API (Diagnóstico Empírico y Propuesta Técnica)

*Actualizado el 2026-12-01 tras pruebas reales de solo lectura con credenciales DPAPI (`scripts/geovictoria-api-diag.ps1` / `scripts/geovictoria-api-diag.mjs` / `scripts/geovictoria-api-phase2.mjs`). No interfiere con el despliegue pendiente de las correcciones Excel.*

### 21.1 Resultados Empíricos Verificados (Solo Lectura, 0 Escrituras)

- **Autenticación dual operativa (`HTTP 200`):**
  - `https://apiv3.geovictoria.com` mediante **OAuth 1.0 (`HMAC-SHA1`)** con `ConsumerKey` y `ConsumerSecret`.
  - `https://customerapi.geovictoria.com/api/v1/Login` mediante **Bearer Token** (`{ "User": ConsumerKey, "Password": ConsumerSecret }`).
- **Trabajadores (`POST apiv3 /api/User/List`):** `113` registrados (`43` activos, `70` inactivos). El campo `Identifier` viene **sin puntos ni guion** (`len=8..9`, dígito verificador `K` cuando aplica), coincidiendo con `cleanGeoVictoriaRut()` en `src/lib/geovictoria/export-utils.ts` (se recomienda añadir `.toUpperCase()`).
- **Turnos (`POST apiv3 /api/Shift/List`):** `50` turnos configurados, **50/50** con `EXTERNAL_SHIFT_ID` poblado (`-4` Presential, `-1` No Work, `-3` No Shift, `-2` Time Off, `1..N` turnos operativos), permitiendo mapeo directo `shift_types.geov` ↔ `EXTERNAL_SHIFT_ID` → `ID_SHIFT`.
- **Catálogo de permisos (`POST customerapi /api/v1/TimeOff/GetTypes`):** `15` tipos configurados con `Id` encriptado y descripción.
- **Planificación y marcaciones (`POST customerapi /api/v1/attendancebook`):** `HTTP 200` (`492 ms` en muestra de 5 trabajadores / 8 días) enviando `{ "StartDate": "yyyyMMddHHmmss", "EndDate": "yyyyMMddHHmmss", "UserIds": "rut1,rut2,..." }`. Retorna `Users[].PlannedInterval[]` con `Shifts` (planificación asignada), `Punches` (marcaciones), `TimeOffs` y totales calculados. *(Nota: `apiv3 /api/AttendanceBook/Get` devolvió vacío o `HTTP 500` según contrato, por lo que `customerapi /api/v1/attendancebook` es el endpoint oficial operativo.)*
- **Marcaciones históricas sin alterar checkpoints (`POST customerapi /api/v1/Punch/ListByUsersDates`):** `HTTP 200` (`42` marcas en muestra de 5 trabajadores / 7 días) usando `{ "StartDate", "EndDate", "UserIds": "rut1,rut2,..." }`. Evita el efecto secundario de `Punch/ListPending`.
- **Permisos existentes (`POST customerapi /api/v1/TimeOff/Get`):** `HTTP 200` (`272 ms`, `6` permisos en ventana de 45 días) usando `{ "StartDate", "EndDate", "UserIds": "rut1,rut2,..." }`.

### 21.2 Propuesta de Implementación de Integración Directa

El diseño completo de la integración directa (vinculación RUT/códigos externos, contratos de escritura `POST /api/v1/Planning`, `POST /api/v1/TimeOff/Upsert` y `POST /api/v1/TimeOff/Delete`, cola idempotente, prevención de duplicidades, historial, reintentos con backoff, confirmación de recepción *read-after-write* y plan por fases) quedó documentado en [docs/propuesta-integracion-directa-geovictoria.md](docs/propuesta-integracion-directa-geovictoria.md).

---

## 22. Proyecto 2 — Integración GeoVictoria y Control de Asistencia (Autorizado 2026-12-01)

*HRM es el sistema maestro de RRHH de Grupo Minerquim (reemplazará posteriormente a Defontana RRHH para remuneraciones y liquidaciones). GeoVictoria se mantiene como sistema oficial de registro y regularización de asistencia.*

### 22.1 Decisiones Funcionales Consolidadas

1. **Integración híbrida y Outbox:**
   - Se mantiene la exportación Excel del roster mensual y permisos como contingencia; la carga masiva mensual vía API no es prioritaria, pero tras cargar el roster mensual en GeoVictoria se habilita la verificación de correspondencia contra HRM (`attendancebook`).
   - Cambios posteriores en turnos publicados (`is_published = true`), vacaciones, licencias médicas, permisos operacionales pagados (`-12`), modificaciones y reversiones se encolan en la arquitectura outbox (`geovictoria_sync_batches` / `geovictoria_sync_items`) con prevención de duplicidades, historial, reintentos con backoff y confirmación *read-after-write*. No se envían borradores ni se sobrescribe automáticamente información histórica.
   - **Seguridad por defecto:** las escrituras productivas hacia GeoVictoria permanecen desactivadas por defecto (`sync_writes_enabled = false`) hasta autorización expresa.
2. **Recepción automática de asistencia (24/7):**
   - Importación periódica cada `5` minutos (configurable por `ADMIN`, respetando rate limit de API) vía `Punch/ListByUsersDates` y `attendancebook`.
   - Conserva las marcaciones originales inmutables en `geovictoria_punches`, evita duplicidades, recupera ventanas tras interrupciones, detecta regularizaciones hechas en GeoVictoria, diferencia fecha calendario vs fecha operacional (turnos nocturnos que cruzan medianoche) y nunca genera falsas alertas de inasistencia ante caídas de conexión.
3. **Control de Asistencia, Modalidades, HE, Atrasos y Salidas Anticipadas:**
   - Reutiliza y amplía el módulo existente (`/supervisor/attendance` y vista consolidada `/attendance` para `ADMIN`/`HR`/`SUPERVISOR`) con filtros por empresa, área, cliente, servicio, cargo, trabajador, turno y período operacional.
   - **Modalidades:** coexistencia de reloj control (`BoxSn`), celular con geocerca (`app`) y modalidad mixta, aprovechando los campos reales que entrega GeoVictoria sin inventar validaciones de geocerca cuando la API no entrega coordenadas.
   - **Política Minerquim:** minuto trabajado = minuto pagado; atrasos desde el minuto 1 sin redondeo; llegadas anticipadas no generan HE por defecto (`allow_early_overtime = false`); salidas posteriores al término generan HE desde el minuto 1 cuando corresponde (`allow_post_overtime = true`, configurable por `ADMIN`). Salida posterior explícitamente fuera de geocerca se registra con `0` HE iniciales y comentario automático exacto `MARCAJE FUERA DE GEOCERCA`. `ADMIN` y `HR` pueden rectificar justificadamente. Minutos de atraso y minutos adicionales se conservan por separado.
   - **Salidas anticipadas:** autorización configurada por cliente y servicio (`allow_early_exit`); conserva hora real de salida sin descuentos automáticos.
4. **Teléfonos Corporativos y Alertas Operacionales:**
   - Campo independiente `personnel.corporate_phone` (puede ser compartido entre supervisores), preservando `personnel.phone`.
   - Alertas operacionales enviadas **exclusivamente** al `corporate_phone` del supervisor de turno en horario laboral vigente (nunca al teléfono personal, nunca fuera de horario, nunca en días libres/vacaciones/licencias). Si no hay supervisor disponible (ej. turno nocturno sin supervisor), la incidencia queda pendiente para el siguiente supervisor o `ADMIN`/`HR`.
   - Umbrales configurables: falta entrada `10` min, escalamiento `30` min, falta salida `15` min, atrasos/otras incidencias al detectarse; deduplicación estricta.
5. **Regularización e Incidencias (Decisión Definitiva):**
   - Prohibido crear/modificar/rellenar marcaciones manuales en HRM o desde *Mi Turno*; toda regularización ocurre en GeoVictoria. HRM detecta faltantes, abre incidencias clasificables en 6 estados (`Asistió, pero no marcó`, `Avisó que está enfermo`, `Ausencia justificada`, `No asistió y no avisó`, `Pendiente de confirmar`, `Falla del dispositivo o sistema de marcación`), recupera regularizaciones posteriores y conserva historial.
6. **Extensiones de Servicio, Informe Diario 08:00 y Mi Asistencia:**
   - Registro integrado en Planificación Diaria con únicamente 3 campos obligatorios (`Cliente`, `Fecha`, `Tiempo de extensión`) + usuario y fecha automáticos; reporte mensual filtrable y exportable a Excel sin tarifas ni facturación.
   - Mejora del cron existente `/api/cron/absences` (08:00 configurable) incluyendo asistencia real, atrasos, HE, faltantes, fuera de geocerca, salidas anticipadas, inasistencias, incidencias/extensiones pendientes y turnos nocturnos finalizados (carácter informativo, no cierre definitivo).
   - Sección `/worker/attendance` (*Mi Asistencia*) de solo lectura para cada trabajador con aviso de carácter preliminar.
7. **Cartas de Amonestación, Hoja de Vida y Bono de Responsabilidad:**
   - Sin amonestaciones verbales. Omisiones confirmadas (1 por entrada, 1 por salida, 2 si faltan ambas; excluye fallas de sistema; una regularización posterior no elimina una omisión confirmada) generan 1 carta cada `3` omisiones con arrastre entre períodos y sin reutilización. Atraso individual `>= 25` min (configurable por `ADMIN`) genera carta sin acumulación entre días. Ausencia injustificada confirmada genera carta.
   - Flujo documental: PDF corporativo → descarga/impresión → firma física o registro de negativa → carga en storage privado (Hoja de Vida) → notificación automática a `HR` → registro de trámite en Inspección del Trabajo y anulaciones justificadas.
   - **Bono de responsabilidad (solo registro de antecedentes, sin descuentos monetarios automáticos hasta validación jurídica):** 1ª ausencia injustificada (`$25.000` ref.), 2ª ausencia injustificada (pérdida completa ref.), otra amonestación (`$10.000` ref. c/u; carta por ausencia no duplica rebaja).
8. **Cierre Mensual de Asistencia y Panel GeoVictoria:**
   - Períodos operacionales de 4 o 5 semanas completas (lunes a domingo), checklist de 11 puntos, cierre por `ADMIN`/`HR`, reapertura exclusiva `ADMIN` con justificación e historial, snapshot reproducible para futuro motor de remuneraciones (sin desarrollar liquidaciones, cotizaciones, Previred, finiquitos, impuestos ni contabilidad en este proyecto).
   - Panel exclusivo `ADMIN` (`/settings/geovictoria`) para estado de conexión, cola/reintentos, discrepancias, frecuencia e historial.
9. **Excepción de atrasos por transporte coordinado por la empresa:**
   - Cuando un trabajador llegue atrasado por causas atribuibles al transporte asignado por Minerquim o al traslado coordinado mediante otro compañero de trabajo:
     - Conservar la marcación original de GeoVictoria.
     - No contabilizar minutos de atraso imputables al trabajador.
     - No generar descuentos de remuneraciones.
     - No afectar el bono de responsabilidad.
     - No generar amonestaciones ni sanciones.
     - Registrar el comentario exacto: `ATRASO JUSTIFICADO POR TRANSPORTE`.
   - **Pendiente de definición posterior:** mecanismo de identificación y validación automática de estos casos mediante el módulo de transporte existente (sin modificar todavía el módulo de transporte). Regla obligatoria para el diseño del cálculo de asistencia y las futuras remuneraciones.

### 22.2 Orden de Implementación y Avance

1. Integración API, vinculación y sincronización de cambios diarios (Migración `20261202_proyecto2_geovictoria_attendance_core.sql`, cliente dual, outbox, panel `/settings/geovictoria`).
2. Importación automática de marcaciones (`/api/cron/geovictoria-punches`) y conciliación.
3. Control de asistencia (`/attendance` + `/supervisor/attendance`), teléfonos corporativos y alertas.
4. Cálculo operacional de horas adicionales, atrasos y geocercas.
5. Registro de extensiones de servicio y reporte Excel mensual.
6. Mejora del informe diario existente (`/api/cron/absences`) y *Mi Asistencia* (`/worker/attendance`).
7. Cartas de amonestación, PDF corporativo, Hoja de Vida y antecedentes de bono de responsabilidad.
8. Cierre mensual de asistencia y snapshot reproducible.

### 22.3 Preparación del Despliegue Productivo y Activación Controlada

- **Compatibilidad de migración:** `supabase/migrations/20261202_proyecto2_geovictoria_attendance_core.sql` es 100% aditiva e idempotente (`IF NOT EXISTS` / `NULL` por defecto en `personnel.corporate_phone`), compatible con la aplicación productiva desplegada en el commit `6a52516`.
- **Activación segura por defecto (todos en `false` al desplegar):**
  - `sync_writes_enabled = false` (+ `GEOVICTORIA_ALLOW_WRITES` omitida/`false` en Dokploy): escrituras hacia GeoVictoria bloqueadas.
  - `punch_import_enabled = false`: importación automática 24/7 inactiva hasta configurar `GEOVICTORIA_CONSUMER_KEY` / `GEOVICTORIA_CONSUMER_SECRET` en Dokploy y habilitar el cron.
  - `alerts_enabled = false`, `auto_warning_letters_enabled = false`, `worker_attendance_visible = false`: alertas WhatsApp, cartas automáticas y publicación en *Mi Asistencia* controladas desde `/settings/geovictoria` (`ADMIN`) hasta validar la asistencia real.
- **Justificación manual de atrasos por transporte (`transport_delay`):** disponible desde Control de Asistencia conservando la marcación original, poniendo `tardiness_minutes = 0`, comentario `ATRASO JUSTIFICADO POR TRANSPORTE`, sin amonestaciones ni efectos económicos, y sin modificar todavía el módulo de transporte.
- **Primera etapa operativa autorizada al desplegar:** habilitar primero únicamente la recepción automática de marcaciones reales (`/api/cron/geovictoria-punches` reutilizando `CRON_SECRET` y el programador de Dokploy).
- **Endurecimiento RLS pre-despliegue (`2026-12-01`):**
  - Completada la protección RLS de `public.hrm_testing_marker` en HRM Testing (`ENABLE` + `FORCE ROW LEVEL SECURITY` + política `hrm_testing_marker_service_only` para `service_role`, sin acceso `anon`/`authenticated`).
  - Ajustadas las políticas RLS, privilegios mínimos y triggers de integridad de las 18 tablas del Proyecto 2 (`supabase/migrations/20261202_proyecto2_geovictoria_attendance_core.sql`): marcaciones `geovictoria_punches` inmutables ante modificaciones manuales; `geovictoria_integration_settings` exclusiva de `ADMIN`; `SUPERVISOR` acotado a incidencias operacionales, gestión de alertas, registro de extensiones y constancia/firma de cartas; rectificaciones económicas y trámite DT reservados a `ADMIN`/`HR`; auditoría y cierres mensuales protegidos (`append-only` / reapertura justificada); y validación en BD de `worker_attendance_visible`, `auto_warning_letters_enabled` y `sync_writes_enabled` para impedir elusión mediante API directa de Supabase (`4/4` pruebas en `scripts/tests/proyecto2-attendance.test.mjs`).
  - Verificados controles server-side (`src/lib/attendance/service.ts` y `src/lib/geovictoria/sync-engine.ts`) y trigger `enforce_attendance_records_security()` para bloquear cambios de incidencias, rectificaciones o reconciliación automática sobre períodos mensuales cerrados (`status = 'closed'`).
- **Corrección operativa post-despliegue (`2026-12-01`):**
  - `src/lib/geovictoria/api-client.ts` migrado a `node:https` con `Connection: close`, `agent: false`, `autoSelectFamily: true`, timeout `45s`, reintentos automáticos ante fallas de socket/`5xx`/`429` y detalle explícito `err.code` (eliminando `fetch failed` opaco de `undici`); lotes `Punch/ListByUsersDates` reducidos a `10` trabajadores (`src/lib/geovictoria/sync-engine.ts`).
  - Historial de corridas (`geovictoria_sync_runs`) registra siempre fallos y la UI (`/settings/geovictoria`) refresca inmediatamente también en errores.
  - `reconcileAttendanceRange` verifica `last_punch_sync_status = 'success'` + `last_punch_sync_at` antes de marcar `syncHealthy = true`, evitando falsas incidencias (`sync_pending`) mientras no exista importación exitosa de marcas.
  - Vinculación (`syncGeoVictoriaCatalogs` y `/settings/geovictoria`) acotada a personal activo y mostrando nombre completo en lugar de UUID.
  - Publicado en `origin/main` (commit base `edb4040`) sin requerir nuevas migraciones SQL; las 5 banderas de automatización y el bloqueo de escrituras hacia GeoVictoria permanecen desactivados hasta validar la importación real de marcaciones tras el Redeploy en Dokploy.
- **Optimización inteligente de consultas, telemetría API y geocerca real (`20261203_geovictoria_smart_polling_and_metrics.sql`):**
  - `src/lib/geovictoria/smart-polling.ts` y `runSmartGeoVictoriaCron` (`src/lib/geovictoria/sync-engine.ts`) mantienen el cron de 5 minutos consultando en lotes de 10 solo trabajadores con ventana de entrada/salida activa o marcación faltante dentro del límite configurable de reintentos frecuentes (`max_frequent_retries`), omitiendo días libres/licencias/períodos cerrados y sin efectuar llamadas (ni autenticación) cuando no hay pendientes; además ejecutan consulta general (`general_poll_interval_minutes`, default 60 min) y conciliación diaria (`daily_reconciliation_days`, default 3 días) con lock anti-concurrencia en BD (`acquire_geovictoria_cron_lock`).
  - Panel GeoVictoria (`/settings/geovictoria`) incorpora métricas reales diarias y mensuales (`api_calls_total` incluyendo `Login` y reintentos, consultas omitidas, trabajadores pendientes, próxima consulta, última consulta general, errores/reintentos).
  - Validado en producción API real que GeoVictoria entrega `Origin: "app"`, `Latitude`, `Longitude` y `Accuracy` sin veredicto booleano de geocerca; por seguridad, `calculator.ts` no aprueba automáticamente HE en marcaciones móviles sin validación (`HE PENDIENTE VALIDACIÓN GEOCERCA`) y `sync-engine.ts` persiste `Latitude`/`Longitude` reales. Investigación de geocercas cerrada para esta etapa (transición programada hacia relojes control).
- Optimización inteligente publicada en `origin/main` (base `19e68f9`), manteniendo las cinco banderas de automatización desactivadas y escrituras hacia GeoVictoria bloqueadas.

### 22.4 Análisis de Planificación Diaria e Integración con GeoVictoria (Solo Lectura)

- **Componentes reales analizados:** `src/app/(dashboard)/shifts/daily/{page.tsx,actions.ts,publish-actions.ts,daily-planning-client.tsx}`, `src/lib/shifts/daily-operational-data.ts`, `src/lib/transport/generate-requests.ts`, `src/app/(dashboard)/reports/bonos/actions.ts`, `src/app/(dashboard)/reports/report-queries.ts` y `src/lib/geovictoria/sync-engine.ts` (`enqueueAssignmentGeoVictoriaSync`).
- **Hallazgos clave del flujo existente:**
  1. **Persistencia inmediata vs confirmación diaria:** Todas las acciones de edición (`updateAssignmentShift`, `updateAssignmentDetails`, `cancelAssignment`, `reactivateAssignment`, `assignExtraPersonnel`, `grantOperationalPaidLeave`, `revokeOperationalPaidLeave`, `swapAssignments`, `resetDailyPlan`) escriben directamente en `public.shift_assignments` antes de publicar; **no existe tabla staging** separada.
  2. **Publicación diaria (`confirmPlan(date)`):** En `daily-planning-client.tsx` (`handleConfirm`), el botón de publicar ejecuta `confirmPlan(date)` (marca `is_confirmed = true` para asignaciones activas del día y llama `generateTransportRequestsForDate(date)`) y luego envía captura por WhatsApp (`sendDailyPlanScreenshotAction`).
  3. **Roster mensual y reportes:** Tanto Planificación Diaria como `/shifts/roster` y los reportes (`/reports/geovictoria`, `/reports/bonos`, `/reports/extras`) leen la misma tabla `public.shift_assignments`. `updateAssignmentDetails` marca `is_published = true` y registra `roster_audit_logs`; `assignExtraPersonnel` inserta con `is_extra = true` (`is_published` queda `false` por defecto) y los bonos extras se calculan dinámicamente desde `shift_assignments` (`is_extra = true`, `status <> 'cancelled'`, `attendance_status <> 'absent'`).
  4. **Permisos operacionales pagados (`-12`):** `grantOperationalPaidLeave` / `revokeOperationalPaidLeave` ejecutan RPCs atómicas (`grant_operational_paid_leave_tx` / `revoke_operational_paid_leave_tx`), preservan `shift_id`, limpian `transport_requests` (`ABIERTO`) y están excluidos de bonos operacionales (`operational_leave_paid !== true`).
  5. **Brechas en los hooks GeoVictoria actuales:**
     - `enqueueAssignmentGeoVictoriaSync` excluye `is_extra = true` (`not_published_or_extra`), por lo que turnos extras nunca se encolan.
     - Las ediciones individuales encolan en `geovictoria_sync_items` inmediatamente al guardar (antes de `confirmPlan`), mientras `confirmPlan`, `resetDailyPlan`, `assignExtraPersonnel` y `swapAssignments` no sincronizan el consolidado del día.
- **Propuesta mínima recomendada de integración (sin alterar el funcionamiento existente):**
  1. **Punto único de disparo al publicar (`confirmPlan(date)`):** Invocar una función consolidada no bloqueante (`enqueueDailyPlanGeoVictoriaSync(supabase, date, auth.userId)`) al finalizar `confirmPlan(date)` (después de `is_confirmed = true` y `generateTransportRequestsForDate(date)`).
  2. **Soporte completo de casos del día:** Evaluar todas las asignaciones de `date` (`is_published = true` o `is_confirmed = true`):
     - Cambios de turno/horario/reactivaciones -> `planning_upsert` con `SHIFT_ID` actualizado.
     - Cancelaciones (`status = 'cancelled'`) -> `planning_upsert` con código `-1` (*No Work*), salvo que exista otro turno activo/extra del mismo trabajador ese día.
     - Turnos extras (`is_extra = true`): al confirmar `confirmPlan(date)`, marcar `is_published = true` (o habilitar encolamiento para `is_confirmed = true`) y resolver prioridad por trabajador/día cuando coexistan turno ordinario y extra.
     - Permisos operacionales pagados (`operational_leave_paid = true` / reversión) -> `timeoff_upsert` / `timeoff_delete` vía `geovictoria_timeoff_type_maps`.
     - Recálculo de `geovictoria_poll_state` y `next_scheduled_poll_at = null` para la fecha publicada, preservando compatibilidad total con la sincronización inteligente de marcaciones.
  3. **Idempotencia y control de despacho:** Mantener `idempotency_key` (`sha256` en `geovictoria_sync_items`) para evitar duplicidades al republicar el mismo día sin cambios, manteniendo las escrituras reales bloqueadas mientras `sync_writes_enabled = false` o falte `GEOVICTORIA_ALLOW_WRITES=true`.

### 22.5 Sincronización de Planificación Diaria hacia GeoVictoria (Publicado en `origin/main` — Listo para Redeploy)

- **No se requiere nueva migración SQL:** Toda la sincronización reutiliza las tablas existentes de las migraciones `20261202_proyecto2_geovictoria_attendance_core.sql` y `20261203_geovictoria_smart_polling_and_metrics.sql` (`geovictoria_sync_items`, `geovictoria_sync_batches`, `geovictoria_sync_runs`, `geovictoria_poll_state`, `geovictoria_api_metrics_daily`).
- **Centralización en `confirmPlan(date)` (`src/app/(dashboard)/shifts/daily/actions.ts`):**
  - Se removió el encolamiento prematuro desde las ediciones individuales (`updateAssignmentShift`, `updateAssignmentDetails`, `cancelAssignment`, `reactivateAssignment`, `grantOperationalPaidLeave`, `revokeOperationalPaidLeave`).
  - Las modificaciones/cancelaciones/reactivaciones/intercambios de turnos ordinarios (`is_extra = false`) reinician `is_confirmed = false` hasta su publicación en `confirmPlan(date)`, sin tocar `is_extra = true`, el motor de roster, el módulo de bonos, el módulo de transporte ni las notificaciones de WhatsApp (`publish-actions.ts`).
  - Al publicar con `confirmPlan(date)`, se ejecuta de manera no bloqueante `enqueueDailyPlanGeoVictoriaSync(supabase, date, auth.userId)` y se devuelve `gvSync` + `gvSyncStatus`.
- **Motor Outbox e Idempotencia (`src/lib/geovictoria/sync-engine.ts`):**
  - `enqueueDailyPlanGeoVictoriaSync` cubre turnos ordinarios confirmados/publicados: cambios de horario/área/cargo/trabajador, cancelaciones (`-1`), reactivaciones, intercambios, `resetDailyPlan` y republicaciones.
  - Mantiene intactos los turnos extras (`is_extra = true`).
  - Para Permiso Operacional Pagado (`-12`), conserva el turno original en HRM y GeoVictoria y encola `timeoff_upsert` (`-12`); al revertirlo, encola únicamente `timeoff_delete` (`-12`).
  - `enqueueGeoVictoriaSyncItem` soporta secuencias `A → B → A` reemplazando ítems `pending`/`queued`/`failed` obsoletos (`skipped_unchanged`) y generando `idempotency_key` versionada (`|v<n>`), evitando duplicados cuando el estado efectivo no cambia.
  - `processGeoVictoriaOutbox` registra métricas API diarias, confirma mediante lectura posterior (`fetchAttendanceBook` / `fetchTimeOffGet`) cuando está habilitada la escritura real y opera en modo simulado mientras `sync_writes_enabled = false`.
  - Al publicar se limpia `geovictoria_poll_state` de la fecha y se resetea `next_scheduled_poll_at`, y `reconcileAttendanceRange` evita generar incidencias de marcación faltante sobre ediciones manuales ordinarias aún no confirmadas (`!is_extra && is_manual && !is_confirmed`).
- **Estado visual en Planificación Diaria (`page.tsx` y `daily-planning-client.tsx`):** Se muestra un badge compacto (`GV: Pendiente`, `GV: Sincronizado`, `GV: Error` o `GV: Sin cambios`) con enlace a `/settings/geovictoria`.
- **Seguridad y control:** Las 5 banderas de automatización permanecen desactivadas y las escrituras reales hacia GeoVictoria siguen bloqueadas. No se ha desplegado a Producción.

### 22.6 Corrección Incidencia Smart Polling GeoVictoria (Publicado en `origin/main` — Listo para Redeploy)

- **Causa raíz identificada sobre el commit productivo `e284e5c`:**
  1. En `importGeoVictoriaPunches` (`src/lib/geovictoria/sync-engine.ts`), `catch (err: unknown)` usaba `err instanceof Error ? err.message : 'Error de conexión GeoVictoria'`. Los errores de Supabase (`PostgrestError`) lanzados en `upsert` de `geovictoria_punches` o `attendance_records` (durante `daily_reconcile` de 72 h) son objetos planos y no `instanceof Error`, por lo que quedaban enmascarados bajo el mensaje genérico `"Error de conexión GeoVictoria"`, dejando `records_fetched = 0` y `error_calls_total = 0` en `geovictoria_api_metrics_daily` pese a las respuestas HTTP 200 de GeoVictoria.
  2. Al fallar `daily_reconcile` (`last_daily_reconcile_date !== todayCl`), `runSmartGeoVictoriaCron` no actualizaba `last_daily_reconcile_date` ni `last_general_poll_at`, ni aplicaba backoff en `next_scheduled_poll_at`, repitiendo la consulta general completa cada 5 minutos. Además, `runSmartGeoVictoriaCron` carecía de bloque `catch` propio y no guardaba `last_poll_error` en `geovictoria_poll_state`.
  3. En `src/app/(dashboard)/settings/geovictoria/actions.ts`, `pendingWorkersCount` contaba toda fila de `geovictoria_poll_state` con `next_poll_at IS NOT NULL`, incluyendo turnos futuros y jornadas en curso con entrada ya marcada.
- **Correcciones implementadas (sin nueva migración SQL):**
  - `formatUnknownError(err)` extrae `code`, `message`, `details` y `hint` de `PostgrestError` y excepciones internas; `importGeoVictoriaPunches` registra `phase`, `records_fetched` reales e incrementa `error_calls_total` ante fallos internos.
  - Upserts de `geovictoria_punches` y `attendance_records` fragmentados en lotes de 200 filas.
  - `runSmartGeoVictoriaCron` agrega `try / catch / finally` (garantizando liberación de lock), registra `last_poll_error` en `geovictoria_poll_state`, aplica backoff progresivo (`15 / 30 / 60 min`) en `next_scheduled_poll_at` ante fallos de `general` / `daily_reconcile` y recupera automáticamente al vencer el backoff.
  - `pendingWorkersCount` filtra estrictamente trabajadores con marcaciones vencidas (`now >= scheduled_start_at` sin entrada o `now >= scheduled_end_at` sin salida).

### 22.7 Protección de Inmutabilidad en `geovictoria_punches` (`trg_geovictoria_punches_immutable`) — Publicado en `origin/main`

- **Causa raíz (`d57ba8d`):** El `.upsert(..., { onConflict: 'punch_fingerprint' })` en `importGeoVictoriaPunches` ejecutaba `DO UPDATE` sobre columnas protegidas por `trg_geovictoria_punches_immutable` (`punch_fingerprint`, `user_identifier`, `punch_at`, `punch_date_cl`, `punch_type`, `origin`, `modality`, `box_sn`, `gps_latitude`, `gps_longitude`), rechazando con `[42501]` toda la corrida cuando GeoVictoria re-enviaba una marcación existente con enriquecimiento de GPS, cambio de origen/modalidad o regularización.
- **Solución implementada (sin nueva migración SQL y manteniendo el trigger intacto):**
  - `persistGeoVictoriaPunches` consulta los `punch_fingerprint` existentes antes de escribir: inserta únicamente marcaciones nuevas (con fallback fila a fila para que una fila conflictiva no aborte el lote), ignora duplicados idénticos y actualiza solo columnas mutables (`is_regularized`, `geofence_raw_status`, `assigned_in_book`, `upload_date`, `gv_checksum`, `group_description`, `personnel_id`, `raw_payload`, `updated_at`), registrando en `raw_payload._hrm_enrichment_audit` y en `geovictoria_sync_runs.details` (`immutableConflicts`, `immutableConflictFields`) los campos exactos que difieren respecto al registro original.
- **Parámetros operacionales vigentes en Producción (decisión del propietario):**
  - Frecuencia de sincronización inicial cambiada de `5` a **`15` minutos**.
  - Cron Dokploy configurado en `*/15 * * * *`.
  - Frecuencia de importación HRM configurada en `15` minutos; consulta general cada `60` minutos; conciliación histórica de `3` días.
  - Importación automática temporalmente desactivada hasta validar esta corrección en Producción; escrituras hacia GeoVictoria permanecen bloqueadas.

### 22.8 Investigación Solo Lectura: 14 Discrepancias Roster vs GeoVictoria (Licencias Médicas y Vacaciones)

- **Alcance observado en Producción (`monthly_verify`, 797 días verificados, 783 coincidencias, 14 discrepancias):**
  - Todas las 14 discrepancias reportan `hrmShiftCode: "-1"` frente a `gvShiftDisplay: "08:00 - 17:00 (60 mins)"`:
    - **Carlos Tobar (`10.273.083-6`) — 5 días (`2026-11-30` a `2026-12-04`):** Licencia médica aprobada (`sick`) del `2026-11-05` al `2026-12-04` (`geov_permisos_downloaded_at: 2026-11-30`). En HRM sus turnos `AM 08` (`08:00-17:00`) figuran con `status = 'cancelled'`.
    - **Benjamín Lastra (`21.813.306-1`) — 8 días (`2026-12-01..04`, `12-07..09`, `12-15`):** Licencia médica aprobada (`sick`) del `2026-12-01` al `2026-12-15` (registrada el `2026-12-01`, `geov_permisos_downloaded_at: null`). En HRM sus asignaciones figuran con `status = 'cancelled'`.
    - **Emilio Barros (`15.348.657-3`) — 1 día (`2026-12-04`):** Vacaciones aprobadas (`vacation`) del `2026-12-04` al `2026-12-06` (`geov_permisos_downloaded_at: 2026-11-30`). En HRM el `2026-12-04` (`AM 07`) figura con `status = 'cancelled'`.
- **Conclusiones técnicas:**
  1. **El código `-1` informado por el verificador NO corresponde a un día libre real, sino a una interpretación incorrecta de ausencias:** `verifyMonthlyRosterAgainstGeoVictoria` (`src/lib/geovictoria/sync-engine.ts`) no consulta `public.leaves` ni lee `iv.TimeOffs` del `AttendanceBook` de GeoVictoria; traduce cualquier `shift_assignments.status === 'cancelled'` a `-1` (*No Work*), mientras GeoVictoria conserva el turno base (`08:00 - 17:00`) con el permiso/licencia encima.
  2. **Validaciones de descansos en HRM (`src/lib/scheduler/v2/jornada.ts`):** `checkWeeklyDaysOff` y `checkMonthlySundaysOff` contabilizan solo días trabajados, pero la cuota mensual completa de 2 domingos libres sigue evaluándose sobre el calendario completo sin ajuste proporcional por licencia médica.
  3. **Sin intervención ni corrección automática:** No se modificó el motor de roster, licencias ni planificación, y no se deben corregir automáticamente estas 14 discrepancias hacia GeoVictoria.

### 22.9 Corrección del Verificador de Correspondencia y Prevención de Duplicidades de Permisos (Publicado en `origin/main` — Sin nueva migración SQL)

- **Verificador de correspondencia (`verifyMonthlyRosterAgainstGeoVictoria` + `verifyMonthlyRosterAction` + UI `/settings/geovictoria`):**
  - Consulta en HRM tanto `shift_assignments` como `leaves` aprobadas, y en GeoVictoria tanto `Shifts` como `TimeOffs` del `AttendanceBook`.
  - Diferencia cancelaciones ordinarias (`-1`) de asignaciones canceladas por licencia médica, vacaciones u otro permiso aprobado (`leaves`), sin tratar `status = 'cancelled'` automáticamente como día libre `-1`.
  - Compara por separado el **turno base** y los **permisos (`TimeOffs`)** usando `geovictoria_timeoff_type_maps`, exige conservación del turno original para permisos operacionales pagados `-12`, y clasifica discrepancias en lenguaje claro (`missing_permission`, `incorrect_permission`, `unexpected_permission`, `operational_leave_shift_mismatch`, `shift_mismatch`, `missing_gv_day`).
  - Soporta verificación por período operacional (`YYYY-MM`) o por rango de fechas personalizado (`startDate` .. `endDate`).
- **Sincronización y prevención de duplicidades de permisos (HRM como maestro, GeoVictoria como control de asistencia):**
  - `enqueueDailyPlanGeoVictoriaSync` y `enqueueAssignmentGeoVictoriaSync` consultan `leaves` aprobadas para no convertir en `-1` una asignación cancelada por licencia/vacación, preservando su turno base.
  - `processGeoVictoriaOutbox` (`timeoff_upsert`) ejecuta pre-consulta `fetchTimeOffGet` (`TimeOff/Get`): si el permiso ya existe exactamente igual en GeoVictoria, lo omite (`skipped_unchanged`) sin reenviarlo; si existe un permiso superpuesto o con fechas/tipo distintos (prórroga, diferencia parcial o carga manual divergente), bloquea la sobrescritura automática y registra alerta para revisión administrativa.
- **Pendientes registrados (sin abrir proyecto paralelo):**
  - **Proyecto 1:** Mejorar las validaciones de descansos semanales y domingos libres durante licencias médicas (prorrateo/exención proporcional en `jornada.ts`).
  - **Proyecto 2 (fase posterior):** Evaluar flujo controlado de alertas/revisión administrativa ante prórrogas, anulaciones o superposiciones parciales de permisos entre HRM y GeoVictoria (sin importar permisos desde GeoVictoria hacia HRM).

### 22.10 Ajuste de Conciliación de Días Libres, Diagnóstico (Lastra / Barros) y Ordenamiento Control de Asistencia (Publicado en `origin/main` — Listo para Redeploy)

- **Días libres solicitados desde Mi Turno (`isFreeDayRequest` en `src/lib/leaves/leave-overlap.ts`):**
  - Identificados por su origen real en HRM (`type === 'free_request'` o `type === 'other'` con `reason` `"Solicitud mensual de días libres"`), sin afectar otros permisos reales con código `-3`.
  - Excluidos de la expectativa de `TimeOffs` en `verifyMonthlyRosterAgainstGeoVictoria`, conciliando cuando el turno efectivo publicado en HRM es día libre (`-1`) y GeoVictoria informa `Break` (o `-1` / `Sin turno`).
  - Excluidos de `timeoff_upsert` / `timeoff_delete` en `enqueueLeaveGeoVictoriaSync`, `enqueueDailyPlanGeoVictoriaSync` y `enqueueAssignmentGeoVictoriaSync`, manteniendo la sincronización del turno ordinario (`-1`).
- **Diagnóstico de licencia médica de Benjamín Lastra (`01/12/2026` al `15/12/2026`):**
  - En Producción (`leaves`), la licencia (`type = 'sick'`, `status = 'approved'`) fue creada el `2026-12-01T14:24:55Z` con `geov_permisos_downloaded_at = null` (aún no exportada por Excel de permisos). En `AttendanceBook` (`monthly_verify` `0b06cf11`), GeoVictoria reporta `Sin permiso` los 15 días (`08:00 - 17:00` L-V y `Break` Sáb-Dom). La consulta directa a `TimeOff/Get` desde estación local no se ejecutó por ausencia de credenciales GeoVictoria en `.env.local` (configuradas únicamente en Dokploy Producción).
- **Diagnóstico de vacaciones de Emilio Barros (`04/12/2026` al `06/12/2026`):**
  - Las vacaciones (`vacation`) coinciden en ambos sistemas. Las 3 diferencias de turno base se originan porque en HRM sus asignaciones originales creadas el `2026-10-28` (`roster_audit_logs`, sin cambios posteriores) conservan `AM 07` (`18`, `07:00-16:00`) el `04/12` y `AM 04` (`35`, `04:00-13:00`) los días `05/12` y `06/12` (marcadas `cancelled`), mientras GeoVictoria mantiene el esquema L-V `08:00 - 17:00` y Sáb-Dom `Break`.
- **Mejora visual del Control de Asistencia (`src/lib/attendance/service.ts` + `attendance-client.tsx`):**
  - Ordenamiento predeterminado (`sortAttendanceControlRecords`): 1) `operational_date` ascendente (respetando fecha operacional nocturna), 2) hora programada real (`shift.start_time` `00:00`–`23:59`, ubicando registros sin horario al final de su fecha), 3) nombre completo alfabético. Se mantiene tras filtros, refrescos y cambios de rango, sin alterar cálculos ni lógica de conciliación.

### 22.11 Preparación de Primera Escritura Controlada y Preservación del Universo Verificado (Publicado en `origin/main`)

- **Corrección del universo verificado (`802/820` -> `811/829`):**
  - Los 9 días libres solicitados vía Mi Turno que no tenían fila publicada en `shift_assignments` desaparecían de `checkedDays` al excluirse de `hrmLeaveByKey`. Se agregó `freeDayKeys` en `verifyMonthlyRosterAgainstGeoVictoria` para mantenerlos dentro de `allKeys` (`checkedDays = 829`) sin expectativa de `TimeOff` y compararlos contra `Break` / `-1` en GeoVictoria.
- **Aislamiento efectivo del lado servidor y UI ADMIN (sin consola de navegador ni exposición de credenciales):**
  - `src/app/api/cron/geovictoria-punches/route.ts` exige explícitamente `GEOVICTORIA_CRON_OUTBOX_ENABLED=true` para despachar outbox desde el cron de 15 minutos, impidiendo que el cron despache otras operaciones durante la ventana de prueba.
  - `processGeoVictoriaOutbox` (`src/lib/geovictoria/sync-engine.ts`) soporta `GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID` (lock server-side a un único `source_id`), `sourceId` / `itemIds`, lectura posterior sobre el rango completo `StartDate..EndDate` y consulta previa a `TimeOff/Get` ante errores de conexión/ambiguos (`status === 0` o `>= 500`) antes de reintentar.
  - `inspectLeaveInGeoVictoriaAction` (solo lectura `TimeOff/Get` + `AttendanceBook`) y `runControlledSingleLeaveWriteAction` (ejecución aislada de una sola licencia que **re-bloquea automáticamente** `sync_writes_enabled = false` en `finally` y **nunca** ejecuta `TimeOff/Delete` automáticamente) están disponibles en `/settings/geovictoria` (pestaña *Verificación*).
- **Pasos exactos para el ADMIN (Licencia médica Benjamín Lastra `2f0ea9cb-91f9-4109-ab88-184313b9c234`, `01/12/2026`–`15/12/2026` — Todavía SIN autorizar ejecución real):**
  1. Confirmar `0` ítems pendientes/fallidos en la pestaña *Cola Outbox* de `/settings/geovictoria`.
  2. En `/settings/geovictoria` -> pestaña *Verificación* -> tarjeta **Prueba Controlada de Licencia Única**, ingresar `2f0ea9cb-91f9-4109-ab88-184313b9c234` y presionar **1. Pre-chequeo TimeOff/Get (Solo Lectura)** para confirmar `existingTimeOffs = []` y `hasConflict = false`.
  3. Cuando se autorice la prueba: en Dokploy configurar `GEOVICTORIA_ALLOW_WRITES=true`, `GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID=2f0ea9cb-91f9-4109-ab88-184313b9c234` (manteniendo `GEOVICTORIA_CRON_OUTBOX_ENABLED` sin definir/`false`), y en `/settings/geovictoria` activar temporalmente *Escrituras hacia GeoVictoria* y guardar.
  4. Presionar **2. Ejecutar Escritura Única Controlada**: el servidor verifica conflictos, encola y envía solo esa licencia, ejecuta `TimeOff/Get` posterior y **restablece automáticamente `sync_writes_enabled = false`**.
  5. Retirar `GEOVICTORIA_ALLOW_WRITES` y `GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID` de Dokploy.
  6. **Contingencia:** No se ejecuta `TimeOff/Delete` automáticamente; cualquier eliminación requerirá autorización expresa del propietario y evidencia de que el permiso fue creado por esta prueba.

### 22.12 Cierre de Primera Escritura Real y Preparación de Activación Permanente de Planificación Diaria (Publicado en `origin/main`)

- **Resultado confirmado en Producción (`2026-12-02T10:25:16Z`):**
  - Licencia médica de Benjamín Lastra (`source_id: 2f0ea9cb-91f9-4109-ab88-184313b9c234`, `01/12/2026`–`15/12/2026`) registrada en `geovictoria_sync_items` (`a74ac466-d464-4e4e-83f9-ecc048fc2db1`) con `status = 'confirmed'`, `http_status = 200`, `attempts = 1`, sin duplicados.
  - Verificado `0` ítems pendientes, en cola o fallidos históricos en `geovictoria_sync_items` y `sync_writes_enabled = false`, `punch_import_enabled = true`.
- **Ajuste de código incluido (sin nueva migración SQL):**
  - `processGeoVictoriaOutbox` (`src/lib/geovictoria/sync-engine.ts`) incorpora filtro opcional `targetDate`, **reclamo atómico (`status = 'queued'` con condición `status IN ('pending', 'failed')`)** antes de cada escritura real y **recuperación automática de operaciones `queued` abandonadas (`updated_at < now - 5 min`)** pasándolas a `pending` sin tocar las que siguen en ejecución y manteniendo pre-chequeo `TimeOff/Get` / upsert idempotente para evitar duplicidades.
  - `confirmPlan(date)` (`src/app/(dashboard)/shifts/daily/actions.ts`) intenta el despacho inmediato (`processGeoVictoriaOutbox(..., { targetDate: date, limit: 200 })`) inmediatamente después de `enqueueDailyPlanGeoVictoriaSync` cuando `sync_writes_enabled = true` y `GEOVICTORIA_ALLOW_WRITES=true`, acotado con `Promise.race` a `15s` y `catch` no bloqueante para que los tiempos de espera de GeoVictoria nunca impidan publicar Planificación Diaria.
- **Variables definitivas en Dokploy para transición a sincronización permanente (sin activar aún):**
  - Eliminar `GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID` (lock de licencia única).
  - Configurar `GEOVICTORIA_ALLOW_WRITES=true` y `GEOVICTORIA_CRON_OUTBOX_ENABLED=true`.
  - En `/settings/geovictoria` -> *Configuración*, activar `sync_writes_enabled` (*Escrituras hacia GeoVictoria*) antes de la publicación de Planificación Diaria (13:00–14:00 CL), manteniendo bloqueadas `alerts_enabled`, `auto_warning_letters_enabled` y `worker_attendance_visible`.
- **Bloqueo inmediato ante errores:** desactivar `sync_writes_enabled = false` en `/settings/geovictoria` (detiene inmediatamente todo envío tanto desde `confirmPlan` como desde el cron de 15 minutos, sin afectar la recepción de marcaciones).

### 22.14 Diagnóstico de Primera Sincronización Productiva de Planificación Diaria (`2026-12-03`) y Corrección Estructural

- **Hallazgos reales en Producción (`67f032c`, Planificación Diaria `2026-12-03` publicada el `2026-12-02`):**
  - En `geovictoria_sync_items` se registraron **`27` ítems `failed`** (`operation_type: 'planning_upsert'`, `target_date: '2026-12-03'`, `attempts: 2`, `http_status: 400`, `error_message: 'HTTP 400'`, `gv_response: null`) más `1` ítem `confirmed` correspondiente a la licencia médica previa (`a74ac466-d464-4e4e-83f9-ecc048fc2db1`).
  - **Causa 1 — Cuerpo HTTP 400 oculto:** `postJsonOnce` (`src/lib/geovictoria/api-client.ts`) devolvía `error: 'HTTP 400'` sin incluir el cuerpo (`rawText`), y `processGeoVictoriaOutbox` (`src/lib/geovictoria/sync-engine.ts`) omitía guardar `gv_response` cuando `!writeRes.ok`, impidiendo ver el mensaje de validación devuelto por `POST /api/v1/Planning` (ej. formato de `DATE`, `SHIFT_ID` o `user`).
  - **Causa 2 — Exceso de operaciones (`27` en vez de solo cambios reales):** `enqueueDailyPlanGeoVictoriaSync` encoló las `27` asignaciones ordinarias (`is_extra = false`, `25` `scheduled` + `2` `cancelled`) de `2026-12-03` sin compararlas previamente contra el `AttendanceBook` vigente en GeoVictoria, reenviando incluso turnos sin cambios.
  - **Causa 3 — Lentitud en confirmación + WhatsApp:** `confirmPlan` (`src/app/(dashboard)/shifts/daily/actions.ts`) ejecutaba `await Promise.race([outboxPromise, 15_000])` de forma síncrona antes de responder al cliente, retrasando hasta `15s` el retorno de la confirmación y el disparo posterior del envío de WhatsApp.
- **Corrección implementada (sin migraciones SQL ni alteración del historial Outbox):**
  - **Trazabilidad HTTP 4xx/5xx:** `api-client.ts` y `processGeoVictoriaOutbox` ahora persisten el cuerpo completo en `gv_response` y `error_message` (sin credenciales) y mantienen `next_retry_at = null` para errores `4xx` no transitorios.
  - **Diff previo contra `AttendanceBook`:** `enqueueDailyPlanGeoVictoriaSync` consulta `AttendanceBook` en lotes de 10 y omite encolar (`unchanged++`) los trabajadores cuyo turno en GeoVictoria ya coincide con el turno objetivo; además, `processGeoVictoriaOutbox` realiza pre-chequeo en reintentos (`attempts > 1`) para marcar `skipped_unchanged` si GeoVictoria ya refleja el cambio.
  - **Desacoplamiento completo de `confirmPlan`:** se reemplaza la espera síncrona de `15s` por `after(...)` de `next/server`, dejando la confirmación de Planificación Diaria y el envío de WhatsApp en velocidad normal. La persistencia previa en `geovictoria_sync_items` (`pending`), la recuperación automática de ítems `queued` abandonados (`> 5 min`) y el cron de 15 min (`/api/cron/geovictoria-punches` con `GEOVICTORIA_CRON_OUTBOX_ENABLED=true`) garantizan despacho durable incluso si el servidor se reinicia tras confirmar.
  - **Mecanismo de recuperación controlada de cambio único:** nuevas acciones `inspectPlanningItemInGeoVictoriaAction` y `runControlledSinglePlanningWriteAction` en `/settings/geovictoria` (protegidas por `ADMIN`, `GEOVICTORIA_ALLOW_WRITES=true`, `sync_writes_enabled=true` y `GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID`, filtrando estrictamente `itemIds: [item.id]`, `sourceId: item.source_id`, `limit: 1` sin tocar los otros `26` ítems `failed`, con re-bloqueo automático `sync_writes_enabled = false` en `finally` y verificación previa/posterior vía `AttendanceBook`).
- **Procedimiento controlado de recuperación para `2026-12-03` (sin republicar Planificación Diaria ni reenviar WhatsApp):**
  1. Mantener `sync_writes_enabled = false` tras el despliegue del commit definitivo en `main` y conservar intactos los `27` ítems `failed` existentes.
  2. Caso único seleccionado: **Marco Antonio Hogada Bravo** (`RUT 9.472.906-8` / `user_identifier: 94729068`, turno objetivo `AM03` `03:00-12:00`, `external_shift_id: 38`, `SHIFT_ID: C-sVGcni3RDAbOx0p801kA`):
     - `geovictoria_sync_items.id`: `0737aa84-c822-4995-aa2b-c99664c0f8b2`
     - `source_id` (`shift_assignments.id`): `c305ac75-2c92-4f2a-b160-7f6f4dd780b4`
  3. Configurar temporalmente en Dokploy `GEOVICTORIA_ALLOW_WRITES=true` y `GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID=c305ac75-2c92-4f2a-b160-7f6f4dd780b4` (manteniendo `GEOVICTORIA_CRON_OUTBOX_ENABLED` apagado o sin activar durante la prueba aislada).
  4. En `/settings/geovictoria` -> *Prueba Controlada de Turno Único (`planning_upsert`)*, ingresar `0737aa84-c822-4995-aa2b-c99664c0f8b2` (o `c305ac75-2c92-4f2a-b160-7f6f4dd780b4`) y ejecutar `1. Pre-chequeo AttendanceBook (Solo Lectura)` para confirmar el turno actual en GeoVictoria.
  5. Activar temporalmente `sync_writes_enabled = true` (*Configuración* -> Guardar), ejecutar `2. Ejecutar Turno Único Controlado` (el servidor re-bloquea `sync_writes_enabled = false` automáticamente en `finally` al finalizar).
  6. Si falla con HTTP 400, revisar el cuerpo completo ahora persistido en `gv_response` / `error_message` (en la respuesta de la acción y en Outbox) para corregir el payload antes de otro envío; si confirma (`200` + verificación en `AttendanceBook`), evaluar recién entonces los restantes cambios reales de `2026-12-03` sin reenviar turnos sin cambio.

### 22.15 Investigación y Recomendación Técnica: Simplificación de Detección de Cambios en Planificación Diaria (Solo Lectura / Pendiente de Aprobación)

- **Hallazgos en el código (`src/app/(dashboard)/shifts/daily/actions.ts`, `src/lib/geovictoria/export-utils.ts`) y en Producción (`2026-12-03`):**
  1. **Por qué `is_manual` por sí solo NO sirve como indicador de cambio diario:**
     - En Producción (`2026-12-03`), `14` de `27` asignaciones tienen `is_manual = true`, pero varias corresponden a ediciones previas a la publicación inicial del roster (ej. `2026-10-28` / `2026-11-05` con `was_published: false`, sin cambios en Planificación Diaria).
     - Además, `cancelAssignment` **no** marca `is_manual = true` (ej. Benjamín Lastra: `status = 'cancelled'`, `is_manual = false`), y `swapAssignments` marca `is_manual = true` aunque ambos trabajadores conserven exactamente el mismo horario.
  2. **Indicador real ya existente en HRM (`geov_roster_downloaded_at` + `geov_roster_exported_hash`):**
     - Las `27` filas de `2026-12-03` en Producción ya cuentan con `geov_roster_exported_hash` (`computeRosterExportHash({ geoVId, status, operationalLeavePaid, shiftId })`).
     - Todas las mutaciones relevantes de Planificación Diaria (`updateAssignmentShift`, `updateAssignmentDetails`, `cancelAssignment`, `reactivateAssignment`) limpian `geov_roster_downloaded_at = null` al modificar el turno o estado.
     - Adicionalmente, `geovictoria_sync_items` conserva el historial de operaciones `confirmed` enviadas por API.
  3. **Cobertura de escenarios:**
     - **Cambios de turno (`A -> B`), cancelaciones (`status = 'cancelled'`) y reincorporaciones (`reactivateAssignment`):** todos limpian `geov_roster_downloaded_at = null` y cambian el hash objetivo (`currentHash`).
     - **Intercambios (`swapAssignments`):** al exigir mismo horario (`sameShift`), si se compara por `(personnel_id, target_date)` contra el último estado sincronizado, no genera envíos redundantes si el turno efectivo del trabajador no cambió.
     - **Reversiones (`A -> B -> A`):** si solo se comparara contra el roster original, `B -> A` se perdería. Manteniendo el **último estado confirmado en GeoVictoria** (actualizando `geov_roster_exported_hash` + `geov_roster_downloaded_at` al confirmar en Outbox, o comparando contra el último ítem `confirmed` en `geovictoria_sync_items` y usando `geov_roster_exported_hash` como línea base inicial), cuando `B` se confirma pasa a ser el último estado sincronizado, por lo que una reversión `B -> A` (`A != B`) sí genera la operación Outbox `A`. Asimismo, para soportar ciclos `A -> B -> A -> B`, la deduplicación debe comparar contra el último estado pendiente/confirmado vigente y no bloquear históricamente un payload si hubo un estado distinto intermedio.
- **Recomendación técnica (sin implementar aún):**
  - Reemplazar la consulta previa masiva de `AttendanceBook` en `enqueueDailyPlanGeoVictoriaSync` por comparación local rápida en HRM contra el último estado sincronizado (`último planning_upsert confirmed` en `geovictoria_sync_items` -> fallback `geov_roster_exported_hash` cuando `geov_roster_downloaded_at` no es nulo), manteniendo `AttendanceBook` únicamente para: (a) lectura de confirmación post-escritura en Outbox, (b) pre-chequeo puntual en reintentos, y (c) conciliación general independiente.
  - Desacoplar `confirmPlan` de GeoVictoria (ya aplicado en `1073c69` vía `after(...)` + Outbox durable + cron 15 min) y validar primero el `HTTP 400` con la prueba controlada de Marco Hogada antes de implementar esta simplificación.

### 22.16 Corrección Específica del Payload de `POST /api/v1/Planning` (`HTTP 400 / Code 0029`)

- **Causa exacta confirmada en Producción (`1073c69`):**
  - La prueba controlada única de Marco Hogada (`0737aa84-c822-4995-aa2b-c99664c0f8b2`) capturó la respuesta real de GeoVictoria: `HTTP 400`, `Code: "0029"`, `CategoryException: "NonExistenceOfData"`, `Description: "The collection of schedules contains a empty shift."` (turno original `AM07` conservado y `writesReLocked: true`).
  - Se verificó en `geovictoria_shift_maps` que `C-sVGcni3RDAbOx0p801kA` (`external_shift_id: "38"`) corresponde efectivamente a `AM 03` (`03:00 - 12:00(60 mins)`).
  - La causa raíz del `0029` era la serialización en minúsculas/mayúsculas legacy (`user`, `shift`, `SHIFT_ID`, `DATE` del endpoint antiguo `SetSchedule`) en lugar del contrato PascalCase exigido por `POST /api/v1/Planning` (`User`, `Shift`, `ShiftId`, `Date`).
- **Corrección implementada:**
  - `GeoVictoriaApiClient.writePlanning` (`src/lib/geovictoria/api-client.ts`) serializa el cuerpo HTTP exactamente como `[{"User":"...","Shift":[{"ShiftId":"...","Date":"..."}]}]`, manteniendo compatibilidad con los payloads ya almacenados en `geovictoria_sync_items` (sin alterar el historial del Outbox).
  - Prueba controlada lista para repetirse reutilizando el mismo ítem `0737aa84-c822-4995-aa2b-c99664c0f8b2` (`source_id: c305ac75-2c92-4f2a-b160-7f6f4dd780b4`).

### 22.17 Simplificación Local de Cambios, Limpieza de `error_message` al Confirmar y Recuperación Clasificada del `03/12/2026`

- **Primera escritura real de turno confirmada (`eb29add`):**
  - Marco Antonio Hogada Bravo (`03/12/2026`, `AM07` -> `AM03`), `HTTP 200`, `processed: 1`, `confirmed: 1`, `failed: 0`, verificado en `AttendanceBook`, `writesReLocked: true`.
- **Simplificación definitiva implementada (`src/lib/geovictoria/sync-engine.ts`):**
  - `enqueueDailyPlanGeoVictoriaSync` excluye borradores (`is_published = true`, `!is_extra`) y compara primero localmente contra el último `planning_upsert` `confirmed` en `geovictoria_sync_items` (evitando consultas masivas previas a `AttendanceBook` y soportando cancelaciones, reincorporaciones, intercambios y reversiones `A -> B -> A -> B`).
  - Cuando no existe línea base confirmada en Outbox, realiza comprobación puntual en `AttendanceBook` únicamente para ese subconjunto de trabajadores (sin aceptar descargas Excel por sí solas como prueba suficiente de sincronización).
  - Al confirmar (`status = 'confirmed'`) o omitir por igualdad (`skipped_unchanged`) en `processGeoVictoriaOutbox`, se limpia `error_message = null` (preservando `attempts`, `http_status`, `gv_response` y trazabilidad histórica) y se actualiza `geov_roster_downloaded_at` + `geov_roster_exported_hash` en `shift_assignments` solo si no hubo una modificación posterior en HRM.
- **Recuperación clasificada de los 26 ítems fallidos restantes de `2026-12-03`:**
  - En `/settings/geovictoria` -> *Recuperación Controlada de Planificación Fallida por Fecha*, `classifyFailedPlanningDateAction` clasifica en solo lectura los 26 ítems restantes contra HRM y `AttendanceBook` en `pending_real_change`, `already_matches`, `obsolete` y `conflict` (excluyendo a Marco Hogada, ya `confirmed`).
  - `markNonPendingPlanningItemsSkippedAction` cierra coincidentes/obsoletos sin escribir en GeoVictoria, y `recoverPendingPlanningItemsAction` despacha exclusivamente `pending_real_change` re-bloqueando `sync_writes_enabled = false` en `finally` (sin republicar Planificación Diaria ni reenviar WhatsApp).
- **Habilitación permanente posterior (secuencia segura):**
  1. Durante toda la recuperación controlada del `03/12/2026`, mantener **`GEOVICTORIA_CRON_OUTBOX_ENABLED=false`** en Dokploy para impedir despachos automáticos ajenos mientras se habilita temporalmente `sync_writes_enabled = true`.
  2. **Recuperación productiva del `03/12/2026` confirmada (`36bdf04`):** `8` cambios reales de turnos sincronizados (Marco Hogada + `7` operaciones recuperadas: `7` confirmadas, `0` fallidas), `18` ítems coincidentes cerrados como `skipped_unchanged`, conciliación final `27/28` coincidencias con única discrepancia documentada del turno base de **Benjamín Lastra** (`83705f04-44c0-4b90-b989-af63e9ade435`, `status = 'failed'`, `next_retry_at = null`) durante licencia médica aprobada y sincronizada.
  3. **Corrección preventiva de exclusión automática:** se ajustó el filtro de `processGeoVictoriaOutbox` (`status.eq.pending,and(status.eq.failed,next_retry_at.lte.now)`) para garantizar que ítems `failed` con `next_retry_at = null` (como el de Benjamín Lastra) queden definitivamente excluidos de despachos y reintentos automáticos conservando su historial.
  4. **Habilitación permanente:** con este ajuste desplegado en `origin/main`, activar `GEOVICTORIA_CRON_OUTBOX_ENABLED=true` en Dokploy (con `GEOVICTORIA_ALLOW_WRITES=true`) y `sync_writes_enabled = true` en `/settings/geovictoria` -> *Configuración*.

### 22.18 Consolidación Funcional Proyecto 2 — Checklist Maestro Etapas A–H (Estado Vigente)

| Etapa | Alcance | Dependencias | Estado | Criterios clave de aceptación |
|---|---|---|---|---|
| **A** | Control de Asistencia: 14 KPIs seleccionables, filtros (`Hoy`, `Ayer`, `Esta semana`, `Este mes`, `Limpiar`, Estado, Incidencia), ordenamiento, paginación y retiro de geocercas de la vista diaria (`src/lib/attendance/control-view.ts`, `attendance-client.tsx`) | `f2c765a` (GeoVictoria operativo) | **Probado** (`feature/hrm-modernizacion`) | Presentes incluye atrasados; turnos futuros no son omisiones; filtros y ordenamiento antes de paginar; sin advertencias diarias de geocerca; sin mutaciones en GeoVictoria |
| **B** | Transporte, validación de atrasos desde 1 min, sincronización de justificaciones a GeoVictoria (según API real), alertas operacionales a supervisores de turno y políticas cliente/servicio (Blue Express, DHL, otros) | Etapa A | **Probado** (`feature/hrm-modernizacion`) | Solo atrasos propios validados son atribuibles; alertas sin duplicados solo a teléfonos corporativos en turno |
| **C** | Calendario centralizado de feriados (ADMIN), política Minerquim y cálculo por día calendario real en turnos nocturnos | Etapa A | **Probado** (`feature/hrm-modernizacion`) | Separación entre tiempo en feriado y HE ordinarias; descuento solo de colación no trabajada |
| **D** | Informe Diario de Gestión Operacional (correo único sin montos ni datos médicos) y Extensiones de Servicio (3 campos obligatorios, selector cliente, Excel, trazabilidad) | Etapas A, B, C | **Probado** (`feature/hrm-modernizacion`) | Cero contradicciones entre ausencias aprobadas y resumen; revisión de cron/TZ 08:00 CL |
| **E** | Módulo independiente de Gestión Disciplinaria (unificación `personnel_letters` + `disciplinary_*`, retiro de pestaña paralela en Asistencia, firma Gerencia, retiro de bloque monetario) | Diagnóstico `22.13`, Etapa A | **Pendiente** | Preservación íntegra de 12 registros/adjuntos históricos; sin emisión sin firma de Gerencia |
| **F** | Cierre de Asistencia con períodos flexibles (mes o rango libre), checklist integral, revisión de geocercas asociadas a HE, cierre/reapertura auditada | Etapas A–E | **Pendiente** | Inmutabilidad tras cierre; reapertura exclusiva ADMIN con motivo |
| **G** | Mi Asistencia en Mi Turno (solo lectura, datos propios básicos, sin montos/disciplina/geocercas) | Etapas A, F | **Pendiente** | Controles servidor; oculto hasta autorización expresa |
| **H** | Validación integral y activaciones progresivas (alertas, cartas, Mi Asistencia) | Etapas A–G | **Pendiente** | Pruebas end-to-end en HRM Testing y autorización explícita por funcionalidad |

- **Dependencias abiertas en Etapa A hacia Etapa B:**
  - `Atrasos validados` vs `Atrasos pendientes de validación` utiliza actualmente `incident_status === 'admin_resolved'` como línea base; la distinción automática según modalidad de transporte coordinada por Minerquim vs transporte propio se completará en la **Etapa B (B.1)**.
  - No se requieren migraciones SQL para la Etapa A.

### 22.19 Etapa B — Transporte, Validación de Atrasos, Justificaciones GeoVictoria, Alertas y Políticas Cliente/Servicio (Implementado en `feature/hrm-modernizacion`)

- **B.1 Validación de atrasos y Transporte (`src/lib/attendance/service.ts`, `attendance-client.tsx`):**
  - `getAttendanceControlData` cruza `transport_requests` (`type = 'INGRESO'`, `status != 'CANCELADO'`) y `personnel.requires_transport` para etiquetar automáticamente `transport_modality` (`coordinated`, `own_or_none`, `unknown`) sin modificar el módulo Transporte.
  - `validateTardinessService` implementa los 4 estados (`pending`, `attributable`, `transport` -> `ATRASO JUSTIFICADO POR TRANSPORTE`, `other` -> `ATRASO JUSTIFICADO POR OTRO MOTIVO`), conservando `raw_tardiness_minutes` y sin aplicar descuentos monetarios ni amonestaciones automáticas.
- **B.2 Soporte real de API GeoVictoria para justificaciones parciales (`src/lib/geovictoria/sync-engine.ts`):**
  - Investigación API GV3: GeoVictoria no dispone de un endpoint dedicado de "justificación de atraso/salida anticipada"; el mecanismo soportado por API es **`POST /api/v1/TimeOff/Upsert` con `StartTime` y `EndTime` (`HH:mm`)** (y `TimeOff/Delete` para reversión + `TimeOff/Get` para lectura), exclusivamente sobre un tipo de permiso parcial configurado en GeoVictoria (nunca permisos de día completo).
  - **Limitación actual en Producción:** `geovictoria_timeoff_type_maps` solo tiene mapeados tipos de día completo (`-1` a `-13`), sin un tipo parcial específico para `tardiness_justified` / `early_exit_authorized`.
  - **Implementación segura:** `enqueueAttendanceJustificationGeoVictoriaSync` y `processGeoVictoriaOutbox` (`StartTime`/`EndTime`) quedan preparados y bloqueados hasta que el propietario apruebe y mapee un `TimeOffTypeId` parcial explícito en `geovictoria_timeoff_type_maps` (`partial_timeoff_type_not_configured`).
- **B.3 Alertas operacionales (`src/lib/attendance/alerts.ts`, `attendance-client.tsx`):**
  - Eliminadas las alertas por geocercas (`outside_geofence`) y bloqueadas alertas de falta de entrada/salida cuando existe licencia o ausencia justificada vigente (`leaves` / `justified_absence` / `called_sick`).
  - Bandeja *Alertas Pendientes* muestra tipo, trabajador, empresa/área/cliente/servicio, hora programada, detección, supervisor responsable, envío y gestión (`Pendiente` / `En gestión` / `Resuelta`), manteniendo `alerts_enabled` desactivado en Producción.
- **B.4 Clientes y servicios (`attendance_clients`, `attendance_services`):**
  - Reutiliza catálogos existentes con selector vinculado Cliente -> Servicio, activación/desactivación con trazabilidad, botón ADMIN para inicializar **Blue Express** y **DHL** (`allow_early_exit = true`) y acción `authorizeEarlyExitService` que conserva `actual_exit_at`.
- **Migraciones SQL necesarias:** ninguna (`0` migraciones).
- **Pendientes registrados de Etapa B (antes de activación productiva):**
  - Configurar tipos de permisos parciales (`tardiness_justified` / `early_exit_authorized`) en GeoVictoria y mapearlos en `geovictoria_timeoff_type_maps`.
  - Validar posteriormente que dichos permisos parciales compensen exactamente los minutos correspondientes sin alterar las marcaciones originales.
  - Verificar cobertura de traslados efectuados por otros trabajadores por coordinación de Minerquim.
  - Verificar que trabajadores con transporte coordinado por la empresa no puedan quedar sujetos a descuentos contrarios a la política aprobada.
  - Verificar reutilización efectiva de `attendance_clients` y `attendance_services` evitando catálogos paralelos.

### 22.20 Etapa C — Calendario de Feriados y Horas Trabajadas (Implementado en `feature/hrm-modernizacion`)

- **Calendario centralizado en Ajustes (`/settings/holidays`):**
  - Reutiliza `public.chile_national_holidays` con administración exclusiva `ADMIN` (`src/app/(dashboard)/settings/holidays/`): selector de año, carga anual sin duplicidades desde fuentes oficiales verificables (`Gob.cl / LeyChile BCN`), alta, edición, activación/desactivación y ámbito territorial (`NACIONAL` o región).
- **Motor de cálculo por día calendario real en `America/Santiago` (`src/lib/attendance/holidays.ts`):**
  - `calculateHolidayWorkedBreakdown` divide turnos nocturnos en el límite exacto `00:00` -> `00:00` (`America/Santiago`), descuenta colación solo cuando es inequívoca (`holidayBreakReviewRequired = true` en cruces parciales con colación sin inventar horarios) y evita doble contabilización descontando de `ordinaryOvertimeMinutes` los minutos post-salida que caen en feriado.
  - Diferencia visualmente `HE ord` y `Feriado` en Control de Asistencia (`src/app/(dashboard)/attendance/attendance-client.tsx`) conservando íntegras las marcaciones originales.
- **Migración SQL pendiente (no ejecutada en Producción):** `supabase/migrations/20261202_etapa_c_holidays.sql` (agrega `holiday_type`, `region_scope`, `is_active`, `notes`, `created_by`, `updated_by`, `updated_at` a `chile_national_holidays`).

### 22.21 Etapa D — Informe Diario de Gestión Operacional y Extensiones de Servicio (Implementado en `feature/hrm-modernizacion`)

- **Informe Diario unificado (`src/lib/attendance/daily-report.ts`, `src/app/api/cron/absences/route.ts`):**
  - Reemplaza el generador anterior por `buildDailyOperationalReportData` + `renderDailyOperationalReportHtml` con identidad Grupo Minerquim, carácter preliminar, 11 secciones obligatorias y cero montos monetarios, cero datos médicos y cero geocercas.
  - Excluye licencias médicas y vacaciones aprobadas (`leaves`) de las inasistencias injustificadas, diferencia omisiones de inasistencias, incorpora turnos extras (programados vs realizados, excluyendo cancelados), horas de feriado (Etapa C, sin doble contabilización) y extensiones de servicio.
  - **Prevención de duplicados y vista previa:** registra envíos exitosos por `targetDate` en `geovictoria_sync_runs` (`run_type = 'daily_operational_report'`) para evitar reenvíos duplicados, soporta `?preview=true` y agrega botón **Vista Previa Informe Diario** en `/attendance` (ADMIN/HR) sin enviar correos reales.
  - **Diagnóstico horario 08:00 vs 09:00 CL:** el programador del cron corre en UTC; durante horario de verano (`UTC-3` en `America/Santiago`), un cron fijado para `08:00` en invierno (`12:00 UTC`) se dispara a las `09:00` hora Chile (no se modifica el cron productivo hasta autorización).
- **Extensiones de Servicio (`src/lib/attendance/service.ts`, `attendance-client.tsx`):**
  - Mantiene 3 campos obligatorios (`cliente`, `fecha`, `minutos`) + observación opcional + responsable automático + equivalencia `Xh Ym` + resumen por cliente + Excel + rectificación y anulación con trazabilidad (sin montos ni escrituras en GeoVictoria).
- **Migración SQL pendiente de ejecución autorizada (junto con `20261202_etapa_c_holidays.sql`):**
  - `supabase/migrations/20261202_etapa_d_service_extensions.sql` (agrega `observation`, `rectified_*`, `annulled_*` y estados `'rectified'`, `'annulled'` en `service_extensions`).
- **Complemento Etapa D — Ajustes visuales, destinatarios, horario y consistencia (Probado en `feature/hrm-modernizacion`):**
  1. **Destinatarios administrables (`Ajustes -> Notificaciones e Informes`, `/settings/notifications`):** permite a `ADMIN` agregar, eliminar, activar y desactivar destinatarios en `daily_report_recipients` sin modificar código; marcha blanca inicial solo para Gerente de Operaciones y Supervisores autorizados (sin Gerencia General, Administración ni RRHH en el nuevo informe completo hasta autorización, preservando `system_settings.email_recipients` para notificaciones administrativas existentes).
  2. **Horario (`08:00 America/Santiago`):** `evaluateDailyReportSchedule` adapta automáticamente verano (`UTC-3`) e invierno (`UTC-4`), configurable desde HRM (`daily_report_send_time`, `daily_report_timezone`, `daily_report_enabled`), manteniendo prevención de envíos duplicados en `geovictoria_sync_runs`. (Pendiente al momento del despliegue autorizado: ajustar el disparador del cron en `vercel.json`).
  3. **Mejoras visuales del informe HTML:** incorpora logo oficial Grupo Minerquim (`public/logo.png`), destaca `%` de cumplimiento de dotación, desglosa dotación por área + cliente + servicio (`staffingByClientService`), separa Sección 7 (*Omisiones de Marcación*) de Sección 10 (*Salidas Anticipadas*), simplifica abreviaturas y destaca incidencias prioritarias (sin información monetaria).
  4. **Consistencia resumen vs detalle:** todos los indicadores del resumen ejecutivo se derivan directamente de las listas finales de detalle.
  5. **Migración SQL adicional pendiente de ejecución autorizada:** `supabase/migrations/20261203_complemento_etapa_d_notifications.sql` (crea tabla `daily_report_recipients`).

### 22.22 Etapa E — Módulo Independiente de Gestión Disciplinaria (Probado en `feature/hrm-modernizacion`)

- **Módulo independiente `/disciplinary` (`Gestión Disciplinaria`):**
  - Ubicado en el menú lateral debajo de *Control de Asistencia*, accesible para `ADMIN`, `HR`, `SUPERVISOR` y `AIRPORT_ASSISTANT` con autorización estricta por acción en servidor.
  - **Eliminación de duplicidad en Control de Asistencia:** se retiró la pestaña paralela *Amonestaciones* de `/attendance` (`attendance-client.tsx`) y se enlazó `/reports/warnings` con `/disciplinary`.
  - **Unificación sin duplicados ni fechas inventadas (`src/lib/attendance/disciplinary-module.ts`):** `mergeUnifiedDisciplinaryRecords` consolida `disciplinary_warning_letters` y los `12` registros históricos (más felicitaciones) de `personnel_letters` excluyendo cualquier `personnel_letter_id` ya vinculado; `syncDisciplinaryFromAttendance` deja de crear registros prematuros en `personnel_letters` durante `draft_pdf` y el espejo a `personnel_letters` ocurre únicamente cuando Gerencia firma y emite formalmente.
  - **Flujo completo de solicitudes, firma de Gerencia, entrega y anulación:**
    - Solicitudes manuales por supervisores/RRHH/ADMIN (`manual_operational`, `manual_safety`, `manual_conduct`, `manual_documentation`, `manual_other` y `FELICITACION`) con adjuntos en bucket privado `documents`.
    - Facultad explícita de firma empresarial (`users.can_sign_disciplinary_letters`): no todo `ADMIN` puede aprobar, firmar o dejar cartas sin efecto en representación de la empresa.
    - Bloqueo estricto de entrega, descarga como impresa, firma del trabajador, negativa de firma o trámite DT antes de la firma de Gerencia.
    - Preparación para firma electrónica futura (Proyecto 3): columnas `signature_mode` (`physical | electronic_pending | electronic_signed`) y `electronic_signature_ref`.
    - Anulación con justificación obligatoria; si la carta anulada es `omission_x3`, las omisiones vinculadas pasan a `annulled_exempt` en `disciplinary_omissions_ledger` para evitar regeneración infinita.
  - **8 KPIs ejecutivos (`computeDisciplinaryKpis`):** Total amonestaciones (históricas + flujo nuevo), Pendientes revisión Gerencia, Pendientes firma Gerencia, Firmadas Gerencia / listas para entrega, Pendientes firma trabajador, Firmadas por trabajador, Negativa firma / trámite DT, y Anuladas.
  - **Separación total del bono de responsabilidad:** se eliminó todo bloque monetario de `responsibility_bonus_incidents` de la interfaz de Gestión Disciplinaria (conservando la tabla en base de datos solo como antecedente referencial para el Proyecto 4).
- **Migración SQL pendiente de ejecución autorizada (junto con `20261202_etapa_c_holidays.sql` y `20261202_etapa_d_service_extensions.sql`):**
  - `supabase/migrations/20261202_etapa_e_disciplinary.sql` (agrega `users.can_sign_disciplinary_letters`, columnas de solicitud manual, firma de Gerencia, entrega, `signature_mode`, `electronic_signature_ref` en `disciplinary_warning_letters`, amplía `trigger_type`/`status` e incorpora `'annulled_exempt'` en `disciplinary_omissions_ledger`).

### 22.23 Etapa F — Cierre de Asistencia (Probado en `feature/hrm-modernizacion`)

- **Períodos flexibles (`src/lib/attendance/closure.ts` — `resolveFlexibleClosurePeriod`):**
  - Se reemplaza *Cierre Mensual* por **Cierre de Asistencia** en `/attendance` (`closure-tab-client.tsx`).
  - Soporta **Mes Calendario** (`YYYY-MM`) y **Rango Personalizado (Desde/Hasta)**, incluyendo períodos que atraviesan meses y consultas parciales sin cierre definitivo, sin imponer bloques de 4 o 5 semanas.
- **Revisión y validación (`computeClosureSummary`, `validateOvertimeRecordService`, `resolveHolidayBreakReviewService`, `setWorkerClosureReviewStatusService`):**
  - Checklist consolidado de turnos conciliados, licencias médicas, vacaciones, otras ausencias, atrasos diferenciados (pendientes, validados, justificados por transporte), omisiones (entrada/salida), HE ordinarias (detectadas, pendientes, validadas, fuera de geocerca solo informativo), feriados (reutilizando `calculateHolidayWorkedBreakdown` de Etapa C sin doble contabilización), colación pendiente en turnos nocturnos de feriados, salidas anticipadas y turnos extras realizados.
  - Revisión individual por trabajador y jornada preservando marcaciones originales (`actual_entry_at`, `actual_exit_at`), sin descuentos automáticos por falta de geocerca y con indicadores de avance (`reviewedWorkersCount`, `pendingWorkersCount`, `%`).
- **Cierre definitivo, concurrencia, inmutabilidad y reapertura (`closeAttendancePeriodService`, `reopenAttendancePeriodService`):**
  - Bloquea cierres superpuestos en servidor y mediante restricción de exclusión GiST en base de datos (`EXCLUDE USING gist (daterange(period_start, period_end, '[]') WITH &&) WHERE (status = 'closed')`) incluyendo concurrencia (`23P01`).
  - Mantiene inmutabilidad de antecedentes cerrados; permite cierre por `ADMIN` y `HR` y reapertura excepcional exclusiva por `ADMIN` con justificación obligatoria y auditoría en `attendance_closure_events`.
  - Cartas disciplinarias pendientes o extensiones comerciales pendientes se muestran solo de forma informativa y **no bloquean** el cierre ni el pago de remuneraciones.
- **Exportación no monetaria para Remuneraciones (`buildPayrollExportRows`):**
  - Exportación Excel con trabajador, RUT, empresa, período, asistencia, ausencias, licencias/vacaciones, atrasos validados y justificados, omisiones, HE detectadas y validadas, tiempo trabajado en feriados, salidas anticipadas y turnos extras realizados, sin montos ni cálculos monetarios.
- **Migración SQL pendiente de ejecución autorizada (junto con Etapas C, D y E):**
  - `supabase/migrations/20261202_etapa_f_attendance_closure.sql` (flexibiliza `attendance_monthly_closures`, agrega restricción GiST anti-superposición, crea `attendance_closure_worker_reviews` y agrega campos de validación de HE y colación nocturna en `attendance_records`).
  - **Validación pendiente en PostgreSQL real:** comprobar en entorno con base de datos activa la restricción GiST de cierres superpuestos, concurrencia (`23P01`), inmutabilidad de períodos cerrados y reapertura autorizada por `ADMIN`.

### 22.24 Etapa G — Mi Asistencia en Mi Turno (Probado en `feature/hrm-modernizacion`)

- **Sección Mi Asistencia (`/worker/attendance`):**
  - Reutiliza navegación y autenticación existente de Mi Turno (`src/app/(worker)/layout.tsx`, `getWorkerSession`), con diseño móvil prioritario en tarjetas (`src/app/(worker)/worker/attendance/worker-attendance-client.tsx`).
  - **Navegación y fechas operacionales (`src/lib/attendance/worker-attendance.ts`):** muestra inicialmente el día actual en `America/Santiago`, permite navegar entre días, semanas y meses (`Anterior / Hoy / Siguiente`) y respeta `crosses_midnight` y la fecha operacional de turnos nocturnos.
  - **Datos mostrados y diferenciación:** exhibe exclusivamente fecha, turno programado, horario programado de entrada y salida, hora real de entrada, hora real de salida, días de descanso (`day_off`) y ausencias propias autorizadas genéricas (sin exponer datos médicos ni diagnósticos). Los turnos futuros o en curso nunca se muestran como omisión.
  - **Seguridad, aislamiento y solo lectura (`actions.ts`, `getWorkerOwnAttendanceView`):** utiliza únicamente datos ya importados en HRM (`attendance_records`, `shift_assignments`, `leaves`), sin llamadas directas a GeoVictoria, sin acciones de edición/eliminación y filtrando estrictamente en servidor por `session.id`. Respeta el feature flag `geovictoria_integration_settings.worker_attendance_visible` (mantiene desactivado en Producción).
  - **Exclusiones estrictas:** sin montos monetarios, descuentos, bonos, horas extraordinarias, geocercas, coordenadas, antecedentes disciplinarios ni información de otros trabajadores.
  - **Migraciones SQL adicionales:** no requiere migraciones adicionales.

### 22.25 Complemento Etapas B y E — Enfermedad sin Respaldo, Licencias Posteriores, Alertas Laborales Críticas y Pendientes Etapa B (Probado en `feature/hrm-modernizacion`)

- **Enfermedad informada sin respaldo documental (`control-view.ts`, `service.ts`, `daily-report.ts`, `closure.ts`, `disciplinary.ts`):**
  - Diferencia explícitamente `called_sick` (*Enfermedad informada sin respaldo*, `sick_proof_type = 'unbacked_notice'`), `medical_attention_receipt` (*Enfermedad con comprobante de atención*) y `medical_leave` (*Licencia médica aprobada*), registrando `sick_notice_at`, `sick_notice_received_by`, `sick_notice_notes` y trazabilidad de reclasificación (`reclassified_*`), sin diagnósticos médicos ni cálculos monetarios.
  - No se contabiliza como trabajada, no genera omisión de marcación, no genera amonestación automática y se refleja consistentemente en Control de Asistencia, Informe Diario, Gestión Disciplinaria, Cierre de Asistencia y Exportación Remuneraciones.
- **Regularización idempotente por licencias médicas posteriores (`src/lib/attendance/labor-alerts.ts` — `regularizeOnMedicalLeaveApprovedService`, conectado en `leaves/actions.ts`):**
  - Reclasifica jornadas abiertas cubiertas; si alguna fecha pertenece a un período cerrado, genera incidencia `closed_period_regularization` sin modificar silenciosamente el cierre definitivo.
  - Exime omisiones en `disciplinary_omissions_ledger` (`annulled_exempt`), deja sin efecto (`annulled`) cartas totalmente cubiertas y suspende (`suspended_partial`) cartas con múltiples causales parcialmente invalidadas conservando documentos/firmas originales.
  - Genera tareas trazables según estado previo: `worker_communication_task` (si entregada), `dt_regularization_task` (si informada a DT) y `termination_legal_review` (si existe desvinculación en trámite).
- **Separación de fechas y entrega al reincorporarse (`disciplinary-module.ts`, `disciplinary/actions.ts`):**
  - Separa expresamente `requestedAt`, `authorizedAt`, `managementSignedAt`, `issuedAt` y `deliveredAt`.
  - Gerencia puede firmar cartas con trabajador ausente; la entrega se gestiona en reincorporación verificando nuevamente vigencia de causal (bloquea si hay licencia médica aprobada o evaluación de desvinculación pendiente `suspended_termination_pending`).
- **Alertas Laborales Críticas Art. 160 N.º 3 CT y reincorporación (`evaluateLaborAlertsPure`, `syncLaborAlertsFromAttendanceService`, pestaña *Alertas Laborales Críticas* en `/disciplinary`):**
  - Evalúa 1ª inasistencia, 2 jornadas laborales consecutivas (respetando `day_off` intermedios y turnos nocturnos), 3+ consecutivas, 2 lunes en el mes, 3 días en el mes y enfermedades informadas sin respaldo reiteradas, sin usar omisiones solas como inasistencia y sin declarar automáticamente causal de despido.
  - Detecta primera entrada de reincorporación posterior a ausencias con advertencia explícita de riesgo de **perdón tácito de la causal y doble sanción**, solicitando decisión humana previa.
  - **Prohibición expresa de bloqueo GeoVictoria (`GEOVICTORIA_BLOCKING_FORBIDDEN = true`):** prohibido bloquear trabajadores o desactivar cuentas GeoVictoria por inasistencias o alertas laborales.
  - Bandeja con 6 indicadores, trazabilidad por `alert_key` único y filtrado por ámbito de rol (`SUPERVISOR` ve solo alertas asignadas a su ámbito), sin envío productivo de alertas activado.
- **Resolución / documentación de pendientes originales de Etapa B:**
  - **Transporte coordinado por Minerquim:** `service.ts` reconoce traslados coordinados incluso cuando `transport_requests.observations` o `transport_type` indica traslado efectuado por otro trabajador por coordinación de Minerquim, y reutiliza los catálogos existentes (`attendance_clients`, `attendance_services`) sin catálogos paralelos.
  - **Permisos parciales TimeOff de GeoVictoria:** `sync-engine.ts` ya implementa `TimeOff/Upsert` parcial con `StartTime`/`EndTime` (`HH:mm`, nunca permisos de día completo) y reversión vía `TimeOff/Delete`; queda documentado como pendiente externo al pase a Testing/Producción configurar los tipos parciales (`tardiness_justified`, `early_exit_authorized`) en GeoVictoria y validar su compensación en `AttendanceBook`/HNT sin escrituras experimentales en Producción.
- **Migración SQL pendiente de ejecución autorizada:**
  - `supabase/migrations/20261203_complemento_etapa_be_labor_alerts.sql` (agrega trazabilidad de aviso de enfermedad/reclasificación en `attendance_records`, `authorized_*`/`issued_at`/`regularization_*` y estados suspendidos en `disciplinary_warning_letters`, y crea tabla `disciplinary_labor_alerts`).

### 22.26 Complemento de Respaldo Documental de Inasistencias (Probado en `feature/hrm-modernizacion`)

- **Regla obligatoria de respaldo documental (`src/lib/attendance/absence-justifications.ts`):**
  - Diferencia aviso de inasistencia sin respaldo (`called_sick` en `b60bd9d`), solicitud de justificación documental (obligatorio adjuntar al menos un archivo PDF/JPG/PNG válido) y validación administrativa definitiva (exclusiva de `ADMIN` / `HR`).
  - Para ausencias por enfermedad (`illness`), exige certificado de atención médica, comprobante de atención de urgencia o licencia médica (solo RRHH/ADMIN pueden registrar excepcionalmente otro antecedente con motivo obligatorio).
  - Valida formato, tamaño (`<= 10 MB`), magic bytes (`%PDF-`, `FF D8 FF`, `89 50 4E 47`) y evita duplicidades entre canales mediante `file_sha256` único por trabajador.
- **Canales centralizados y privacidad (`absence_justification_requests`, `absence_justification_files`):**
  - **Mi Turno (`/worker/attendance`):** botón *Justificar inasistencia* con captura fotográfica móvil/PDF/JPG/PNG, envío deshabilitado sin archivo válido, visualización de estado de solicitudes y carga de antecedentes complementarios sin eliminar históricos.
  - **Control de Asistencia (`/attendance` -> *Respaldos Documentales*):** supervisores autorizados cargan documentos recibidos (WhatsApp, correo, presencial) para su ámbito sin poder validar definitivamente ni acceder a archivos médicos privados (`is_medical_document = true`, restringido también en RLS).
  - Todos los adjuntos se almacenan en el bucket privado `documents` y se sirven vía `privateFileHref('absence_justification_file', id)` sin rutas públicas ni diagnósticos médicos.
- **Validación parcial e integración con `b60bd9d` (`validateAbsenceJustificationService`):**
  - Soporta validación total o parcial por fechas, rechazo o solicitud de antecedentes con motivo obligatorio e historial en `decision_history`.
  - Al validar, reclasifica jornadas abiertas, protege períodos cerrados generando `closed_period_regularization`, exime omisiones, anula/suspende cartas vinculadas, recalcula alertas laborales críticas y señala derivación a `/leaves` cuando corresponde a licencia médica oficial.
- **Migración SQL pendiente de ejecución autorizada:**
  - `supabase/migrations/20261203_complemento_respaldo_documental.sql` (crea `absence_justification_requests` y `absence_justification_files` con políticas RLS de privacidad médica).

### 22.27 Etapa H.1 y H.2 — Validación Integral en HRM Testing (`pxtsmwxeyruabdottqnl`) — Bloqueada en ejecución SQL real por credenciales

- **Verificación de destino y protección de Producción:**
  - `.env.local` apunta al proyecto productivo `pvcjaxqcgiqlhjxkpbuk` (protegido, sin escrituras ni migraciones ejecutadas).
  - No se encontraron `TEST_DATABASE_URL`, `SUPABASE_ACCESS_TOKEN` ni credenciales de `pxtsmwxeyruabdottqnl` en el entorno actual, por lo que la aplicación real de las 7 migraciones y las pruebas PostgreSQL reales en HRM Testing quedan pendientes de la entrega de credenciales de `pxtsmwxeyruabdottqnl`.
- **Orden validado de migraciones pendientes para `pxtsmwxeyruabdottqnl`:**
  1. `20261202_etapa_c_holidays.sql`
  2. `20261202_etapa_d_service_extensions.sql`
  3. `20261202_etapa_e_disciplinary.sql`
  4. `20261202_etapa_f_attendance_closure.sql`
  5. `20261203_complemento_etapa_d_notifications.sql`
  6. `20261203_complemento_etapa_be_labor_alerts.sql`
  7. `20261203_complemento_respaldo_documental.sql`
- **Defectos detectados y corregidos en H.2:**
  1. **Políticas RLS de trabajador en respaldo documental:** corregido `20261203_complemento_respaldo_documental.sql` para utilizar `public.current_personnel_id()` en lugar de `auth.uid()` en `absence_justification_requests` y `absence_justification_files`.
  2. **Conexión operacional de alertas laborales:** conectado `syncLaborAlertsFromAttendanceService` dentro de `classifyAttendanceIncidentService` (`src/lib/attendance/service.ts`) para evaluar automáticamente alertas Art. 160 N.º 3 CT y reincorporaciones al clasificar incidencias operacionales (además de `validateAbsenceJustificationService` y `regularizeOnMedicalLeaveApprovedService`).
- **Propuesta de configuración del cron en Dokploy (sin modificar cron productivo todavía):**
  - Programar tarea cron en Dokploy hacia `GET /api/cron/absences` con expresión `0 11,12 * * *` (UTC) y header `Authorization: Bearer <CRON_SECRET>`.
  - `evaluateDailyReportSchedule` evalúa `08:00 America/Santiago` automáticamente en verano (`UTC-3` = `11:00 UTC`) e invierno (`UTC-4` = `12:00 UTC`), y `geovictoria_sync_runs` (`run_type = 'daily_operational_report'`) impide envíos duplicados para el mismo `targetDate`.

### 22.28 Complemento Final Etapa D — Indicadores de Transporte e Informe Real 2026-12-02 (Probado en `feature/hrm-modernizacion`)

- **Indicadores de Gestión de Transporte de Personal (`src/lib/attendance/daily-report.ts` — `computeTransportSummaryForReport`):**
  - Incorpora **Sección 11. Gestión de Transporte de Personal** (sin montos, tarifas ni valores monetarios) desglosada por Ingreso, Salida, Total, Realizados (`GESTIONADO`) y Programados/Pendientes.
  - Diferencia explícitamente: **Transporte propio asociado a bono** (`PROPIO`), **Recogida de compañeros** (fila de conductor `Recogida a ...` / `Carpooling / Colega`, informando pasajeros cubiertos `COLEGA` por separado sin duplicar servicios) y **Transporte contratado** (`REQUERIDO | EMPRESA | OTRO_PROVEEDOR | PENDIENTE`).
  - Excluye `CANCELADO`, no contabiliza trabajadores sin bono que llegan por sus propios medios y no asume ejecución efectiva si no está en estado `GESTIONADO` (y sin inasistencia del titular).
- **Corrección de compatibilidad de esquema productivo detectada al generar el informe real:**
  - Corregido `daily-report.ts` para leer `shift_requirements.required_count` (con `is_extra` excluido del requerimiento ordinario) y `bonus_records` (`status = 'active'`, solo nombre/código de `bonus_types`, sin montos).
- **Informe Real 2026-12-02 generado en modo estrictamente solo lectura:**
  - Archivo local en Escritorio: `Informe_Diario_Real_2026-12-02.html` (`SCHEMA_GAPS: []`, cero escrituras, cero envíos).
  - Resultados reales observados (`2026-12-02`): Dotación `23/26` (`88%`, `25` programados), `18` servicios de transporte (`11` propios c/bono + `5` recogidas de compañeros + `2` contratados), `9` atrasos (`147` min), `1` extensión (`60` min), `2` omisiones entrada / `4` salida, `5` salidas anticipadas sin autorización.

### 22.29 Corrección Funcional del Informe Diario de Gestión Operacional — V2 (Probado en `feature/hrm-modernizacion`)

- **Conciliación de fuentes reales (`src/lib/attendance/daily-report.ts`):**
  - Cruza `shift_requirements`, `shift_assignments` (incluyendo extras `is_extra = true` aunque `is_published = false`, y `cancelled` para detectar licencias/reemplazos), `attendance_records`, `geovictoria_punches` (solo lectura para verificar ejecución de extras y marcas sin parear), `leaves` aprobadas, `transport_requests` y `service_extensions`.
- **Nuevas secciones y reglas corregidas:**
  - **Sección 2 prioritaria — Turnos Requeridos sin Cobertura Confirmada:** muestra cargo, cliente/servicio, turno, faltante, trabajador original/final y motivo (`Turno sin asignación`, `Licencia médica`, `Asistencia pendiente de confirmar`, etc.), detectando `Operador Aeropuerto AM 04` sin asignación.
  - **Sección 3 — Cumplimiento de Dotación por Cargo:** agrupa por cargo efectivo en Planificación Diaria (`Operador Grúa Horquilla (Base Minerquim)` vs `(Atrex)`, `Conductor Camion Blue Express`, `Ayudante Blue Express`, `Operador DHL`, `Operador Fedex`, `Supervisor Aeropuerto`, `Supervisor Base`, `Operador Aeropuerto`, `Cazador`, `Tecnico en Mantencion de Equipos`), sin compensar déficits de un cargo con excedentes de otro.
  - **Sección 4 — Turnos Extras:** incorpora los `5` extras reales del `2026-12-02` (Tejos realizado confirmado con marcas `02:58–12:26` CL; Pizarro, Colina, Navarro y Noguera programados pendientes de confirmar).
  - **Sección 5 — Ausencias, Licencias y Reemplazos:** consulta `leaves` aprobadas aunque el turno haya sido cancelado/reemplazado, incluyendo a **Benjamín Lastra** (licencia 01/12–15/12), **Carlos Tobar** y **Matías Navarro** (`3` ausencias justificadas vigentes).
  - **Sección 7 — HE asociadas automáticamente a Extensiones de Servicio:** aplica tolerancia configurable por `ADMIN` desde `/settings/notifications` (`daily_report_extension_tolerance_minutes`, default `30` min). Para FedEx (`60` min ext. + `30` min tol. = `90` min), **Marco Hogada (77m)**, **Marco Cadima (64m)**, **Gervacio Millán (62m)** y **Roberto Villalobos (72m)** quedan asociados a *Extensión de servicio — FEDEX (en validación)*.
  - **Sección 10 — Salidas Anticipadas:** aplica política aprobada Blue Express / DHL (`isOperationallyAuthorizedEarlyExit`) reclasificando las `4` salidas de Blue Express como autorizadas operacionalmente (`earlyExitsUnauthorized` baja de `5` a `1`).
  - **Sección 12 — Acciones Pendientes Concretas:** reemplaza textos genéricos por acciones específicas y deduplicadas (`Verificar asistencia`, `Regularizar omisión de salida`, `Revisar horas extraordinarias`, `Confirmar ejecución de turno extra`, etc.).
- **Inconsistencias reales investigadas del `2026-12-02` (solo lectura):**
  - `Lizardo Pailapichun (433m HE)`: entrada `08:13 CL` y salida `00:13 CL` del `03/12` en GeoVictoria (`app`), equivalente a `433m` sobre `17:00 CL`.
  - `Gustavo Moya` y `Manuel González`: `0` marcas registradas en `geovictoria_punches` el `02/12` y `03/12` (pendientes de confirmar).
  - `Pablo Sepúlveda`: cargo real `Supervisor Aeropuerto`; entrada `04:01 CL` y marcas reloj `RCGPRS` `10:23`/`10:27 CL` etiquetadas en GeoVictoria como `'entry'` (por eso aparece `missing_exit`).
  - `Álvaro Morales`: entrada `02:59 CL` y marca reloj `RCGPRS` `13:01 CL` etiquetada en GeoVictoria como `'entry'` (por eso aparece `missing_exit`).
- **Informe Real V2 generado (`C:\Users\jpvas\OneDrive\Desktop\Informe_Diario_Real_2026-12-02_V2.html`):** cero errores de esquema, cero datos monetarios, sin envíos reales.
- **Migraciones SQL adicionales:** no requiere migraciones adicionales (usa `system_settings.daily_report_extension_tolerance_minutes`).

### 22.30 Informe Ejecutivo V3 y Ajustes Funcionales Definitivos (Implementado y Probado en `feature/hrm-modernizacion`)

- **Diseño ejecutivo simplificado (`src/lib/attendance/daily-report.ts`):**
  - Resumen ejecutivo limpio con los 12 indicadores clave aprobados (sin expresiones confusas como `5 / 1 / 4`, sin jerga técnica ni reglas internas en el HTML).
  - **Sección 2 — Turnos Requeridos sin Asignar:** muestra exclusivamente requerimientos sin trabajador asignado en Planificación Diaria (`7` slots el `02/12/2026`: `Supervisor Base AM 07` [1], `Operador Grúa Horquilla Base Minerquim AM 07` [1], `Operador Fedex AM 04` [4], `Operador Aeropuerto AM 04` [1]).
  - **Sección 3 — Cumplimiento de Dotación por Cargo:** calcula cobertura por requerimiento específico de cargo y turno/horario, sin compensar déficits entre turnos ni cargos, tope 100% sobre requeridos, excedentes mostrados por separado y `No aplica` cuando `Requeridos = 0` (`18/26 = 69%` consistente con la brecha real).
  - **Sección 4 — Control Operacional de Turnos Extras:** concentra la asistencia manual del supervisor (`/supervisor/attendance`) por defecto en turnos extras (`is_extra`), asumiendo presencia operacional salvo inasistencia informada, conservando marcaciones reales de GeoVictoria (`5` extras utilizados el `02/12/2026`: Blue Express `3`, DHL `1`, FedEx `1`).
  - **Sección 5 — Novedades de Personal respecto al Roster Publicado:** excluye vacaciones/licencias previas sin turno publicado (`Matías Pablo Andrés`) y mantiene las novedades que afectaron turnos publicados (`Benjamín Lastra` cubierto por reemplazo `Manuel Alejandro Pizarro`, y `Carlos Tobar`).
  - **Sección 6 — Atrasos y Responsabilidad del Transporte (`src/lib/attendance/transport-attribution.ts` y `service.ts`):** corrige consulta `.in('type', ['ENTRADA', 'INGRESO'])`, considera `shifts.requires_transport` y múltiples solicitudes por persona (`PROPIO`, `COLEGA`, `OTRO_PROVEEDOR`, conductor con recogidas). Para el `02/12/2026`: `6` atribuibles (`117` min: Vignes `7m`, Lizana `4m`, Pailapichun `13m`, Ponce `8m`, Cornejo `54m`, Sepúlveda conductor `31m`) y `3` justificados por transporte (`30` min: Medina Uber `1m`, Castro colega `14m`, Ibáñez colega `15m`). Modificaciones manuales requieren motivo obligatorio (`validateTardinessAction`).
  - **Sección 7 — Validación de Horas Extraordinarias (`closure.ts`, `attendance/actions.ts`, `attendance-client.tsx`):** permite validar HE desde Control de Asistencia individualmente o agrupadas por cliente (`bulkValidateOvertimeByClientService`). Resumen ejecutivo por cliente (`FedEx`: `4` trabajadores, `275` min autorizados automáticamente por extensión `60m + 30m` tol.; detalle nominal solo para `681` min pendientes). Se documenta que GeoVictoria no posee API confirmada para sincronizar validaciones de HE ni justificaciones parciales.
  - **Sección 10 — Salidas Anticipadas No Autorizadas:** muestra exclusivamente salidas no autorizadas (`1`: Alex Vignes `1` min), excluyendo del detalle ejecutivo las autorizadas operacionalmente por política Blue Express / DHL (`4`).
  - **Sección 12 — Nuevas Propuestas Automáticas de Amonestación:** reemplaza Acciones Pendientes y Conclusiones reutilizando `disciplinary.ts` (umbral `25` min, excluye atrasos justificados por transporte y omisiones no confirmadas; `2` propuestas el `02/12/2026`: Cornejo `54m` y Sepúlveda `31m`, pendientes de firma Gerencia).
- **Informe Real V3 generado (`C:\Users\jpvas\OneDrive\Desktop\Informe_Diario_Real_2026-12-02_V3.html`):** lectura estricta solo lectura sobre Producción, sin envíos ni migraciones adicionales.

### 22.31 Ajustes Finales Informe Ejecutivo V4 (Implementado y Probado en `feature/hrm-modernizacion`)

- **Conciliación de requerimientos con cambios de horario verificables (`src/lib/attendance/daily-report.ts`):**
  - Cruza `shift_requirements` con `roster_audit_logs` (`previous_shift_id -> new_shift_id`) y asignaciones confirmadas/manuales en el nuevo turno. Solo reemplaza el turno operacional del requerimiento cuando existe antecedente verificable y `0` asignaciones en el turno original (sin equivalencias indiscriminadas).
  - **Caso FedEx `02/12/2026`:** `4` operadores requeridos originalmente en `AM 04` confirmados en `AM 03` (evidencia en `roster_audit_logs` `AM 04 -> AM 03` + `5` ordinarios y `1` extra confirmados en `AM 03`). Eliminados los `4` puestos FedEx `AM 04` de *Sin asignar*, quedando `Operador Fedex` en `4/4` cubiertos (`100%`, `+2` excedentes) y brecha `0`.
  - **Revisión de otros cargos:** `Operador Grúa Horquilla (Base Minerquim)` mantiene `AM 07` (`1` sin asignar, sin registro de cambio `AM 07 -> AM 08` para Lizardo Pailapichun en `AM 08`); `Supervisor Base AM 07` (`1` sin asignar) y `Operador Aeropuerto AM 04` (`1` sin asignar) se mantienen vigentes (`3` turnos sin asignar en total; cobertura global `22/26 = 85%`).
- **Cumplimiento de dotación compactado por cargo:** una sola fila consolidada por cargo (`Cargo`, `Requeridos`, `Ordinarios`, `Extras`, `Cubiertos`, `Brecha`, `Cumplimiento`), manteniendo cálculo interno por turno específico sin compensación cruzada, tope `100%`, excedentes aparte, `No aplica` sin requerimiento, y detalle de turno únicamente cuando existe brecha (`> 0`).
- **Detalle nominal de atrasos compactado:** muestra exclusivamente los `6` atrasos atribuibles al trabajador ordenados de mayor a menor minutos y destacando `>= 25` min (`Víctor Cornejo 54m`, `Pablo Sepúlveda 31m`), excluyendo los `3` justificados por transporte (preservados en Resumen Ejecutivo y Control de Asistencia) e informando pendientes por separado si existieran.
- **Informe Real V4 generado (`C:\Users\jpvas\OneDrive\Desktop\Informe_Diario_Real_2026-12-02_V4.html`):** lectura estricta solo lectura sobre Producción, sin envíos ni migraciones adicionales.

### 22.32 Diagnóstico Solo Lectura — Operador Grúa Horquilla Base Minerquim (AM 07 vs AM 08)

- **Causa raíz verificada en Producción (solo lectura):**
  - **Plantilla maestra desactualizada (`requirement_templates`):** el registro `e50d1d1a-1737-4897-a51a-4ebf528e67fc` (creado el `12/05/2026`) define `Operador Grúa Horquilla` (`f3bfc9c6-8219-47fe-8854-774202767720`, Área `Base Minerquim`) en turno **`AM 07` (`07:00–16:00`)**, `required_count = 1`, `priority = CRITICAL`.
  - **Requerimientos diarios (`shift_requirements`):** generados en `AM 07` para los `21` días hábiles de noviembre (`02/11–30/11`) y `21` días hábiles de diciembre (`01/12–31/12`).
  - **Asignación de Lizardo Pailapichún (`shift_assignments` / `roster_audit_logs`):** del `02/11` al `04/12` fue asignado **manualmente** a `Operador Grúa Horquilla (Base Minerquim)` en **`AM 08` (`08:00–17:00`)** (`is_manual = true`), lo que produce `0/1` (`0%`) en `AM 07` y `+1` excedente en `AM 08`. Además, del `07/12` al `31/12` (`17` días) el motor automático volvió a asignarlo en **`AM 07`** por culpa de la plantilla maestra.
  - **Ficha de personal (`personnel`):** `main_position` apunta a `Operador Grúa Horquilla` Área **`Atrex`** (`02c8f047-8ff2-45be-bd94-eb071ccbdd57`) en lugar de `Base Minerquim` (`f3bfc9c6-8219-47fe-8854-774202767720`), y `secondary_positions` tampoco incluye `Base Minerquim`.
- **Otros cargos:** `Operador Grúa Horquilla (Base Minerquim)` es el único cargo con desfase `AM 07` vs `AM 08`; `Tecnico en Mantencion de Equipos` (`Gustavo Moya`, `AM 08:30`) no posee requerimiento configurado (`0` requeridos → `No aplica`).
- **Solución definitiva sin cambios de código (pendiente de ejecución por ADMIN en interfaz HRM):**
  1. En **Turnos → Dotación (`/shifts/dotacion`)**, editar la plantilla maestra de `Base Minerquim · Operador Grúa Horquilla` cambiando `AM 07` por `AM 08 (08:00–17:00)` y aplicar el cambio **únicamente** a los requerimientos fechados desde la fecha vigente en adelante (preservando históricos anteriores).
  2. En **Personal (`/personnel/d1dd0000-0000-0000-0000-000000000000/edit`)**, actualizar el cargo principal de Lizardo Pailapichún a `Operador Grúa Horquilla (Base Minerquim)`.
  3. En **Roster (`/shifts/roster`)** o **Planificación Diaria (`/shifts/daily`)**, actualizar las asignaciones automáticas de Lizardo del `07/12` al `31/12` de `AM 07` a `AM 08`.

### 22.33 Diagnóstico Solo Lectura — Inasistencia Roberto Villalobos (`03/12/2026`, Planificación Diaria)

- **Hallazgo en Producción (solo lectura):**
  - El registro `2a1adb58-0e4a-4818-ac07-a4f11eaaa4f3` (`ROBERTO IGNACIO VILLALOBOS`, `Operador Fedex · AM 03`, `2026-12-03`) mantiene **`is_extra = false`**, `status = 'scheduled'`, `is_published = true`, `attendance_status = 'absent'` y `attendance_comment = 'indica estar enfermo'`. No hay registros de alteración en `roster_audit_logs`.
  - La acción `updateAttendance` (`src/app/(supervisor)/actions.ts`) NO modifica `is_extra` ni la naturaleza ordinaria del turno.
  - En `attendance_records` (`9269942a-3893-4453-b9eb-4951630e3447`) figura aún con `status = 'missing_entry'` e `incident_type = null` (pendiente de clasificar como `called_sick` en Control de Asistencia).
- **Causa raíz:** problema **exclusivamente de representación visual** en `src/app/(dashboard)/shifts/daily/daily-planning-client.tsx` (`getPersonnelStyles` y `getPersonnelInlineStyle`), donde `isAbsent` (`#fef2f2` / `#fecaca`) y `isExtra` (`#ffe4e6` / `#fda4af`) comparten prácticamente la misma paleta roja/rosada sin badges diferenciadores (`EXTRA` vs `AUSENTE`).
- **Impacto:** sin impacto en indicadores de dotación, turnos extras ni Informe Diario (sigue contabilizándose como turno ordinario ausente).
- **Solución propuesta (pendiente de autorización):** diferenciar visualmente en `daily-planning-client.tsx` los 4 estados (Turno ordinario, Turno extra con color distinto y badge `EXTRA`, Inasistencia en turno ordinario con badge `AUSENTE`, e Inasistencia en turno extra con `EXTRA · AUSENTE`), sin modificar datos ni GeoVictoria.

### 22.34 Corrección Visual de Inasistencias en Planificación Diaria y Verificación de Integración (Implementado Visual / Diagnóstico Integración en `feature/hrm-modernizacion`)

- **Corrección visual implementada (`src/app/(dashboard)/shifts/daily/daily-planning-client.tsx`):**
  - Turno ordinario: conserva diseño actual.
  - Turno extra: conserva fondo rosado (`bg-rose-100` / `#ffe4e6`) y agrega etiqueta **`EXTRA`**.
  - Inasistencia en turno ordinario: fondo gris claro (`bg-slate-100` / `#f1f5f9`), nombre tachado (`line-through`) y etiqueta **`AUSENTE`** en rojo (`#dc2626`).
  - Inasistencia en turno extra: conserva fondo rosado (`bg-rose-100` / `#ffe4e6`), nombre tachado y etiqueta **`EXTRA · AUSENTE`**.
  - Aplicado consistentemente en pantalla y en la Programación Operativa exportada (`html2canvas-pro`), sin modificar `is_extra` ni atributos operacionales.
- **Verificación de integración de inasistencias (caso Roberto Villalobos `03/12/2026`):**
  - **Desconexión verificada (causa raíz):** `updateAttendance` (`src/app/(supervisor)/actions.ts`) solo recibe `'present' | 'absent'` + texto libre y escribe en `shift_assignments` (`attendance_status`, `attendance_comment`), mientras `reconcileAttendanceRange` (`src/lib/geovictoria/sync-engine.ts`) no lee `attendance_status`, dejando `attendance_records` como `missing_entry` con `incident_type = null`.
  - Una vez clasificada la incidencia en Control de Asistencia como `called_sick` (`classifyAttendanceIncidentService`), las reglas aprobadas (inasistencia efectiva, no omisión, sin amonestación automática, respaldo posterior e Informe Diario) sí funcionan correctamente.
  - **Propuesta de corrección (pendiente de autorización, sin implementar):** agregar selector estructurado de causal en la app del supervisor (sin interpretar texto libre) e impactar idempotente y sin duplicados en `attendance_records` por `shift_assignment_id` (respetando cierres y licencias aprobadas).

### 22.35 Integración de Inasistencias entre Planificación Diaria / Supervisor y Control de Asistencia (Implementado y Probado en `feature/hrm-modernizacion`)

- **Registro estructurado (`src/app/(supervisor)/actions.ts` y `src/app/(supervisor)/supervisor/attendance/attendance-client.tsx`):**
  - `updateAttendance` incorpora `absenceReason` estructurado (`called_sick`, `other_notice`, `unexcused_no_notice`, `pending_confirmation`) más observaciones opcionales, sin interpretar texto libre automáticamente. Respaldo documental sigue siendo opcional para informar la ausencia y obligatorio para solicitudes formales.
  - Permisos del supervisor: solo registra antecedentes (`incident_status = 'supervisor_reviewed'`); `other_notice` queda en `pending_confirmation` para decisión final de RRHH/ADMIN y nunca sobrescribe resoluciones `admin_resolved` ni licencias aprobadas.
- **Sincronización idempotente (`syncSupervisorAbsenceToAttendanceService` en `src/lib/attendance/service.ts`):**
  - Sincroniza por `shift_assignment_id` hacia `attendance_records` sin duplicar registros, preservando `is_extra`, turno original y marcaciones.
  - Si existen marcaciones incompatibles (`actual_entry_at`, `actual_exit_at` o `geovictoria_punches`), conserva las marcaciones reales y genera incidencia `pending_confirmation` para revisión.
  - Si la fecha corresponde a un período cerrado, no altera `attendance_records` y genera solicitud de regularización en `attendance_alerts`.
  - Si `called_sick`: clasifica como `called_sick` (`unbacked_notice`), registra `sick_notice_at` / `sick_notice_received_by`, excluye omisiones y amonestaciones automáticas, y sincroniza alertas laborales.
- **Protección en `reconcileAttendanceRange` (`src/lib/geovictoria/sync-engine.ts`):**
  - No sobrescribe clasificaciones de ausencia válidas (`called_sick`, `medical_attention_receipt`, `justified_absence`, `unexcused_no_notice`, `admin_resolved`) cuando no llegan marcaciones nuevas; si llegan marcaciones contradictorias tras un reporte de supervisor, conserva las marcaciones y marca `pending_confirmation` para revisión.
- **Informe Diario (`src/lib/attendance/daily-report.ts`):**
  - Refleja `attendance_status = 'absent'` en turnos ordinarios aún pendientes de clasificación en `Novedades de Personal` sin interpretar texto libre ni alterar `is_extra`.

### 22.36 Cobertura Operacional Inteligente por Cargo (Implementado y Probado en `feature/hrm-modernizacion`)

- **Determinación automática del criterio de cobertura (`resolvePositionCoverageMode` en `src/lib/attendance/daily-report.ts`):**
  - Soporta criterio `auto` (predeterminado), `daily` y `strict_shift` sin crear infraestructura adicional ni migraciones productivas.
  - Cuando un cargo operacional tiene **1 único horario requerido** en la fecha (ej. `Operador Grúa Horquilla (Base Minerquim)`), evalúa **Cobertura diaria** (`1/1` = `100%`, sin brecha ni excedente aunque Lizardo Pailapichún esté en `AM 08` y el requerimiento en `AM 07`; la diferencia de horario se mantiene visible en Control de Asistencia para puntualidad).
  - Cuando un cargo tiene **múltiples horarios requeridos** en la fecha (ej. `Operador Aeropuerto`), evalúa **Cobertura por horario** sin compensar déficits entre turnos (`AM 04` `0/1` sin asignar, `AM 07` `2/1` con `+1` excedente, `PM 13:30` `1/1`, `NS 22` `1/1` → `3/4` = `75%`).
  - Preserva cambios de horario verificables de V4 (FedEx `AM 04 -> AM 03`: `4/4` = `100%`, `+2` excedentes).
- **Resultados reales verificados del `02/12/2026` (solo lectura):** `23/26` cubiertos (**`88.5%`**), **`2`** turnos requeridos sin asignar (`Supervisor Base AM 07` y `Operador Aeropuerto AM 04`) y `1` brecha adicional por ausencia/pendiente (`Ayudante Blue Express AM 11`).

### 22.37 Correcciones Definitivas Informe Ejecutivo V4 y Excepciones Configurables por Cargo (Pendiente de Validación Funcional en HRM Testing)

- **Confirmación operacional de asistencia sin marcación (`attended_no_punch`):**
  - `src/lib/attendance/daily-report.ts` reconoce turnos con `incident_status === 'attended_no_punch'` (y soporta `reviewConfirmedAttendance` en ejecución solo lectura) como turnos efectivamente cubiertos, conservando las omisiones de entrada/salida (`missing_both` / `missing_entry` / `missing_exit`) sin generar marcaciones ficticias ni asumir asistencia automática para otros trabajadores sin marcaciones.
  - Caso verificado del `02/12/2026`: **Manuel Jesús González** (`Ayudante Blue Express AM 11`) pasa a cubrir su requerimiento conservando la omisión de entrada y salida.
- **Separación de Dotación Efectiva vs. Cobertura de Requerimientos Específicos y Cargos sin Requerimiento:**
  - **Dotación efectiva** (`effectiveStaffingCount / requiredHeadcount * 100`) sin tope de `100%`: `29/26` = **`111.5%`** (`Ayudante Blue Express` `125%`, `Conductor Camion Blue Express` `125%`, `Operador Fedex` `150%`, `Operador Aeropuerto` `100%`).
  - **Cobertura de requerimientos específicos** (`coveredEffective / requiredHeadcount * 100`) con tope `100%` por slot: `24/26` = **`92.3%`**, manteniendo **`2`** requeridos sin asignar (`Supervisor Base AM 07` y `Operador Aeropuerto AM 04`) y **`5`** excedentes.
  - **Cargos sin requerimiento diario (`required === 0`):** se separan en `unrequiredStaffing` (`Tecnico en Mantencion de Equipos`, `1` ordinario programado: Gustavo Moya) sin porcentaje ni distorsión del KPI global.
- **Excepciones configurables por cargo (`src/lib/attendance/position-policies.ts`, solo `ADMIN`):**
  - Configuración persistida en `system_settings` (`position_attendance_policies`) y modificable solo por `ADMIN` (`savePositionPoliciesService` / `savePositionPoliciesAction`), integrada transversalmente en `daily-report.ts`, `disciplinary.ts`, `alerts.ts` y `closure.ts`.
  - `Cazador` (Víctor Cornejo): conserva marcaciones y tiempos trabajados reales, pero queda excluido del flujo habitual de atrasos/descuentos (`5` atrasos imputables = `63 min`), pago/autorización de HE habitual (`957 min` pendientes/autorizadas restantes) y propuestas automáticas de amonestación por atraso (`1` propuesta vigente: Pablo Sepúlveda `31 min`).
  - `Tecnico en Mantencion de Equipos` (Gustavo Moya): `usesPunchControl: false` (sin control automático de omisiones, atrasos, HE ni propuestas de amonestación por omisión, conservando eventuales marcaciones reales).
- **Estado funcional e inventario previo a revisión en HRM Testing:**
  - El Informe Diario Ejecutivo V4 (`Informe_Diario_Real_2026-12-02_V4_DEFINITIVO.html`) queda **pendiente de validación funcional** hasta verificar en HRM Testing los mecanismos existentes de regularización de asistencia, justificación de atrasos, autorización de HE, omisiones, ausencias y sincronización GeoVictoria (`/attendance`, `/supervisor/attendance`, `/disciplinary`, `/worker/attendance`, `/settings/geovictoria` y `/settings/notifications`). No se crean nuevas interfaces ni se despliega en Producción (`f2c765a`).

### 22.38 Reanudación H.1 y Pendientes de Validación Funcional en HRM Testing (`pxtsmwxeyruabdottqnl`)

- **Preparación de credenciales aisladas (`.env.testing.local`):**
  - Archivo independiente `.env.testing.local` preparado y verificado como excluido de Git (`.gitignore` línea 34: `.env*`), con las variables `TEST_DATABASE_URL`, `TEST_SUPABASE_URL`, `TEST_SUPABASE_ANON_KEY` y `TEST_SUPABASE_SERVICE_ROLE_KEY`.
  - Destino autorizado: **`pxtsmwxeyruabdottqnl`** (HRM Testing). Proyecto productivo **`pvcjaxqcgiqlhjxkpbuk`** y `.env.local` protegidos e intactos. Sin ejecución de migraciones ni escrituras en base de datos todavía.
- **Antecedentes H.1 / H.2 preservados (sección `22.27` y commit `8c2bc28`):**
  - Se mantienen registradas las **7 migraciones acumuladas** pendientes de aplicar en `pxtsmwxeyruabdottqnl` (`20261202_etapa_c_holidays.sql`, `20261202_etapa_d_service_extensions.sql`, `20261202_etapa_e_disciplinary.sql`, `20261202_etapa_f_attendance_closure.sql`, `20261203_complemento_etapa_d_notifications.sql`, `20261203_complemento_etapa_be_labor_alerts.sql`, `20261203_complemento_respaldo_documental.sql`) y los **2 defectos/pruebas fallidas** previamente identificados y documentados en H.2 (políticas RLS de trabajador en respaldo documental y conexión operacional de `syncLaborAlertsFromAttendanceService` en `classifyAttendanceIncidentService`).
  - Se preservan todos los desarrollos hasta `8c2bc28` en `feature/hrm-modernizacion`, con Producción en `f2c765a` y sin despliegue ni publicación en `origin/main`.
- **Pendientes de validación funcional (sin implementar nuevas funcionalidades todavía):**
  1. Confirmación de asistencia sin marcaciones y justificación de omisiones como decisiones independientes.
  2. Validación y rectificación de atrasos.
  3. Autorización individual, grupal y parcial de HE.
  4. Gestión de inasistencias y respaldo documental.
  5. Interfaz administrativa de excepciones por cargo.
  6. Verificación de la integración entre Gestión Disciplinaria y `personnel_letters`, considerando que el último informe contradice el resultado previamente informado en Etapa E.
  7. Sincronización de validaciones hacia GeoVictoria.
  8. Validación del Informe Diario Ejecutivo después de regularizar incidencias.
  9. Cierre de Asistencia.

### 22.39 Ejecución H.1 y H.2 en HRM Testing (`pxtsmwxeyruabdottqnl`), Conciliación Outbox 03/12/2026 y Preparación H.3

- **Conciliación puntual de operaciones productivas del `03/12/2026` (solo lectura en `pvcjaxqcgiqlhjxkpbuk`):**
  - `geovictoria_sync_items` (creados el `2026-12-03`): **`3`** ítems totales, todos en estado final **`confirmed`** (`2` `planning_upsert:confirmed` de Planificación Diaria `2026-12-04` y `1` `timeoff_upsert:confirmed` para licencia médica de **Roberto Ignacio Villalobos** `2026-12-03` al `2026-12-05`), **`0` duplicados**, **`0` errores** y **`0` reintentos** (`attempts = 1`).
  - `geovictoria_sync_runs`: ejecuciones `punch_import` en estado `success` sin errores.
- **Versión desplegada en Producción y mejoras aprobadas de Etapa D (para H.3, sin implementar todavía):**
  - Producción (`origin/main`) se encuentra en **`f2c765a`**. El botón *Extensión Servicio* (cliente texto libre, fecha, minutos) ya aparece en Producción porque fue introducido en el commit ancestro **`3e88561`** (`feat(proyecto2): prepare GeoVictoria API integration and attendance control with controlled activation`).
  - **Mejoras funcionales aprobadas dentro de Etapa D (pendientes para ciclo H.3):**
    1. Reemplazar el texto libre de cliente por una lista desplegable de clientes existentes desde la fuente maestra, evitando duplicidades y nombres manuales.
    2. Exclusivamente para **Blue Express**, permitir seleccionar el turno operacional cuya extensión fue solicitada (desde la programación de la fecha seleccionada), aplicando la extensión únicamente a los conductores y ayudantes de ese turno.
    3. Para los demás clientes, mantener la extensión por cliente y fecha.
    4. Preservar la autorización automática de HE efectivamente trabajadas hasta la extensión registrada más `30` minutos de tolerancia, sin incorporar montos comerciales.
- **H.1 — Aplicación de migraciones en HRM Testing (`pxtsmwxeyruabdottqnl`):**
  - Respaldo previo recuperable generado antes de migrar (`63` tablas iniciales).
  - Aplicadas en orden las **7 migraciones acumuladas** (`20261202_etapa_c_holidays.sql`, `20261202_etapa_d_service_extensions.sql`, `20261202_etapa_e_disciplinary.sql`, `20261202_etapa_f_attendance_closure.sql`, `20261203_complemento_etapa_d_notifications.sql`, `20261203_complemento_etapa_be_labor_alerts.sql`, `20261203_complemento_respaldo_documental.sql`): **7/7 exitosas**, resultando **`68`** tablas base en `public` con RLS habilitado en todas (`0` tablas sin RLS).
- **H.2 — Pruebas reales de integración en `pxtsmwxeyruabdottqnl`:**
  - `E2E PostgreSQL HRM Testing` y `Seguridad RLS Proyecto 2 + hrm_testing_marker` (`scripts/tests/proyecto2-attendance.test.mjs` con `.env.testing.local`): **`2/2` exitosas**.
  - Suite real `scripts/tests/h2-testing-integration.mjs` (sesiones autenticadas `ADMIN`, `HR`, `SUPERVISOR`, `workerA` con `sb_publishable_*`, Storage privado `documents`, concurrencia e inmutabilidad de cierres, `attended_no_punch`, atrasos transporte, HE parcial, extensiones, respaldo documental, licencia posterior, excepciones por cargo, `disciplinary_warning_letters` + `personnel_letters` e Informe Diario): **`1/1` exitosa (`0` fallos)**.
  - **Defectos previos de H.2:** verificados resueltos en Testing real (`current_personnel_id()` en RLS de respaldo documental y regularización automática en licencias médicas posteriores).
  - **Bug real detectado y corregido durante H.2:** `src/lib/attendance/disciplinary-module.ts` y `src/app/(dashboard)/disciplinary/actions.ts` enviaban una columna inexistente `created_by` al insertar en `personnel_letters`; corregido eliminando `created_by` del payload.
  - **Limitación conocida (mocks):** en `scripts/tests/proyecto2-attendance.test.mjs`, `2` pruebas unitarias con `mockSupabase` (líneas `1212` y `1985` de Outbox/Verificador GeoVictoria) fallan porque `mockSupabase.or()` es un no-op desactualizado frente a los filtros actuales.
- **Preparación de H.3 (`scripts/seed-h3-testing-scenarios.mjs`):**
  - Escenarios ficticios/anonimizados cargados en `pxtsmwxeyruabdottqnl` para la fecha **`2026-12-01`** cubriendo los 11 puntos de revisión funcional del propietario (Informe Ejecutivo permanece pendiente de aprobación).

### 22.40 Inicio H.3 — Validación Funcional en HRM Testing (`http://localhost:3001`)

- **Pendientes obligatorios antes de cierre definitivo de H.2 y despliegue:**
  - Corregir las **`2`** pruebas unitarias fallidas de Outbox/Verificador GeoVictoria en `scripts/tests/proyecto2-attendance.test.mjs` (líneas `1212` y `1985`, mock en memoria).
- **Entorno local aislado de HRM Testing:**
  - Instancia ejecutada en `http://localhost:3001` con variables de proceso forzadas desde `.env.testing.local` hacia **`pxtsmwxeyruabdottqnl`** (sin fallback a `.env.local` / `pvcjaxqcgiqlhjxkpbuk`), escrituras a GeoVictoria (`GEOVICTORIA_ALLOW_WRITES=false`, `GEOVICTORIA_CRON_OUTBOX_ENABLED=false`, `GEOVICTORIA_SIMULATION_MODE=true`), WhatsApp y correo deshabilitados.
  - Primer escenario de revisión: **Control de Asistencia (`/attendance`), fecha `01/12/2026`, `Trabajador SinteticoA`** (asistencia efectiva sin marcaciones por problema con su celular).
  - **Diagnóstico y corrección de carga de filtros en `/attendance`:** los `6` escenarios H.3 del `01/12/2026` sí persistían en PostgreSQL y eran visibles para la sesión `ADMIN` sintética (`getAttendanceControlData` devuelve `6` registros y `3` presentes/`1` pendiente), pero `src/app/(dashboard)/attendance/attendance-client.tsx` solo actualizaba estado local al cambiar `Desde`/`Hasta`/selectores sin invocar `fetchAttendanceControlAction` (requería pulsar el botón lupa junto a *Trabajador*). Corregido para consultar automáticamente al cambiar fechas/filtros de servidor. El `1 Issue` reportado por Next.js Dev corresponde a un aviso de hidratación de desarrollo en `/login` y `/dashboard` (`aria-valuetext` `100%` vs `100 %` por locale y Recharts `width(-1)`), sin error en `/attendance`.
  - **Nota UI registrada para revisión H.3:** el subtítulo de Control de Asistencia (`src/app/(dashboard)/attendance/attendance-client.tsx` línea 518) está desactualizado al indicar *"regularizaciones se realizan exclusivamente en GeoVictoria"*; pendiente de actualización en el bloque de ajustes funcionales H.3.
  - El Informe Diario Ejecutivo permanece pendiente de aprobación hasta concluir la revisión funcional H.3.

### 22.41 Consolidado de Revisión Funcional H.3 (03/12/2026) y Plan de Ejecución por Bloques (A–F)

Definición funcional vigente aprobada con Administración de Minerquim (reemplaza definiciones previas contradictorias; Producción intacta en `f2c765a`, `pvcjaxqcgiqlhjxkpbuk` y `.env.local` protegidos, Testing en `pxtsmwxeyruabdottqnl` / `http://localhost:3001`, `referencias_h3/` excluido en `.gitignore`):

- **Principio transversal (`H.3.1`–`H.3.2`):** Gestión por excepción, resolución automática de incidencias cuando aplique, prevalencia de decisiones manuales autorizadas sobre sincronizaciones posteriores, presencia operacional por defecto (diferenciada de asistencia confirmada, marcaciones reales y horarios acreditados) sin inventar marcaciones ni horarios.
- **Bloque A — Fundamentos y seguridad (`H.3.3`, `H.3.4`, `H.3.5`):**
  - Prioridad absoluta de licencias médicas aprobadas (prevalecen sobre planificación diaria, presencia por defecto, omisiones, atrasos, regularizaciones y outbox GeoVictoria; cancela solicitudes pendientes ante licencia posterior; conserva marcaciones reales para RRHH y genera tarea de conciliación si ya se envió dato incompatible).
  - Ventana de gestión de **48 horas** desde término del turno para `SUPERVISOR` (en backend, RLS y server actions) con filtros rápidos Hoy / Ayer / Últimas 48 horas; `ADMIN` y `RRHH` en cualquier período abierto.
  - Políticas configurables por cargo en Ajustes (`position-policies.ts`: `Cazador`, `Tecnico en Mantencion de Equipos`), y resolución automática de atrasos por transporte.
  - Corrección previa de las **2 pruebas unitarias pendientes** de Outbox/Verificador GeoVictoria en `scripts/tests/proyecto2-attendance.test.mjs`.
- **Bloque B — Gestión de incidencias (`H.3.1`, `H.3.6`, `H.3.7`, `H.3.11`, `H.3.12`, `H.3.13`):**
  - Simplificación de tarjetas superiores en `/attendance` (sin tarjeta permanente de feriados, tarjetas redundantes de atrasos validados/justificados, geocercas en resúmenes ni botones manuales de procesos automáticos) y actualización de textos/subtítulos.
  - Separación estricta de: (1) confirmación de asistencia, (2) regularización manual de horarios acreditados (sin alterar marcaciones originales; investigar compatibilidad oficial GeoVictoria `AddActivityPunch`) y (3) justificación disciplinaria de omisión (motivos: sin justificación, olvido, problemas celular, falla GeoVictoria, técnicos justificados, otro).
  - Atrasos (originales vs justificados vs injustificados; `>= 25 min` -> propuesta al día siguiente) y HE (preservar minutos originalmente detectados al validar parcialmente; investigar diferencia de `Dup Uno`; simplificar motivos; ocultar *Validar HE* una vez resuelto conservando *Rectificar*).
  - Feriados: autorización automática de todo el tiempo real entrada-salida **incluyendo colación** (sin revisión manual de colación pendiente ni doble conteo con HE).
  - Inasistencias y Respaldo Documental centralizado: plazo interno hasta `23:59` del día siguiente para certificados médicos (distinto a licencia médica); carga directa sin depender de *Cargar Solicitudes* ni solicitud previa, búsqueda por nombre/apellido/RUT, sin acceso permanente del supervisor a documentos médicos privados.
- **Bloque C — Gestión operacional (`H.3.8`, `H.3.9`, `H.3.10`):**
  - Maestro parametrizable de clientes (`DHL`: sin turno, `Blue Express`: con turno, `FedEx`: sin turno; exclusivo `ADMIN`; sin texto libre ni confusión con áreas/Aeropuerto).
  - Extensiones de servicio (Blue Express por turno a conductores y ayudantes; DHL/FedEx por fecha; recálculo automático hasta `extensión + 30 min` sin sobrescribir decisiones manuales; eliminar botón manual grupal; Excel; sin montos).
  - Autorizaciones de salida anticipada (modalidad colectiva por cliente/fecha/turno y modalidad individual; supervisor dentro de 48h con efecto inmediato; registro pendiente normativo de delegación de facultades).
- **Bloque D — Gestión Disciplinaria (`H.3.14`–`H.3.20`):**
  - Generación automática programada (Chile, medianoche): atraso injustificado `>= 25m` al día siguiente; 3 omisiones injustificadas en **ventana móvil de 30 días corridos** (máx. 1 por fecha operacional, sin reinicio mensual, no reutilizables aunque se anule carta) al día siguiente de la tercera; inasistencia sin justificativo al tercer día.
  - Plantillas corporativas (atraso, inasistencia, nueva tabla de omisiones) parametrizables por empresa empleadora (`Transportes Minerquim SpA` vs `Minerquim Ltda.`); referencias generales a contrato y RIOHS sin inventar artículos; corrección del defecto PDF `/api/attendance/warning-letters/[id]/pdf` (*"Carta de amonestación no encontrada"*).
  - Flujo simplificado con **firmas físicas** (eliminar etapa digital de firma Gerencia y botón *Facultad de Firma*; permitir carga de carta firmada por supervisor y negativa de firma).
  - Botón *Dejar sin efecto* (`ADMIN`) + anulación automática por licencia/justificativo posterior; historial unificado dinámico (sin texto fijo "12 amonestaciones", integración efectiva con `personnel_letters`); solicitudes manuales y *Nueva Felicitación*; alertas laborales críticas (Art. 160 N°3) con ventana emergente en login `ADMIN`/`RRHH` solo para posibles causales de despido.
- **Bloque E — Consolidación (`H.3.21`, `H.3.22`):**
  - Cierre de Asistencia flexible (investigar por qué Diciembre 2026 mostró `0` trabajadores en Testing), sin exigir revisión individual completa, reapertura excepcional auditable y versionada exclusiva `ADMIN`, Excel remuneraciones.
  - Informe Diario Ejecutivo V4 en pestaña independiente (maximizable, imprimir/PDF, selector de fecha, actualización), cobertura `> 100%` efectiva vs `<= 100%` específica, denominador `0` sin `100%`, aplicación de todas las nuevas reglas.
- **Bloque F y Política Corporativa (`H.3.23`, `H.3.24`):**
  - Escenarios de aceptación completos en HRM Testing y registro de actualización futura de Política Corporativa, Procedimiento de Gestión de Asistencia, infografía y actualización focalizada de `RIOHS_MINERQUIM.pdf` v3 (mayo 2025): Arts. 14 y 19 (44 a 42h), Art. 23 (bono responsabilidad), Art. 27 N°21 (licencias), Art. 17 (facultades supervisores), Art. 37 (procedimiento disciplinario) y diferenciación por razón social.

### 22.42 Ejecución de Bloques A–F del Consolidado H.3 (`feature/hrm-modernizacion`)

- **Bloque A (`06caef4`):**
  - Corregidas las **2 pruebas unitarias pendientes** de Outbox/Verificador GeoVictoria (`scripts/tests/proyecto2-attendance.test.mjs`).
  - Implementado `src/lib/attendance/guards.ts`: ventana de gestión de **48 horas** para `SUPERVISOR` en `service.ts` y `(supervisor)/actions.ts` + vista rápida *Últimas 48 horas* en `/attendance`; prioridad absoluta de licencias médicas aprobadas en `service.ts`, `closure.ts`, `labor-alerts.ts`, `sync-engine.ts` y UI `/attendance`; panel ADMIN de políticas por cargo en `/settings/notifications`.
- **Bloque B (`363ecc9`):**
  - Simplificación de tarjetas superiores, subtítulo actualizado y fechas `DD/MM/AAAA` en `/attendance`; separación de confirmación de asistencia, motivos de omisión y horarios acreditados sin alterar marcas originales; preservación inmutable de HE detectadas (`control-view.ts` y `closure.ts`) + corrección de `Dup Uno`; feriados con colación incluida y descuento `0` (`holidays.ts`).
- **Bloque C (`4632bf1`):**
  - Nueva migración en HRM Testing `20261204_h3_operational_clients_and_early_exits.sql` (`attendance_clients` parametrizable para `DHL`, `Blue Express` con turno, `FedEx`; `early_exit_authorizations`).
  - Extensiones por turno para `Blue Express`, sincronización automática de HE (`extensión + 30m`) sin botón manual grupal, y autorizaciones de salida anticipada colectivas e individuales (`H.3.10`).
- **Bloque D (`5b7ef42`):**
  - Ventana móvil de **30 días corridos** y máximo `1` omisión injustificada por fecha operacional (`disciplinary.ts`); exclusión de motivos justificados (`phone_issue`, `geovictoria_failure`, etc.); corrección del defecto `/api/attendance/warning-letters/[id]/pdf` (soporte `disciplinary_warning_letters`, `personnel_letter_id`, `personnel_letters` y `main_position` texto/UUID); plantillas corporativas (`warning-letter-pdf.ts`) con tabla de omisiones y referencias generales RIOHS/contrato; flujo simplificado de firmas físicas e historial dinámico en `disciplinary-client.tsx`.
- **Bloque E (`257b8c0`):**
  - Corregido el bug de relaciones en `closure.ts` (`attendance_clients`, `attendance_services`, `companies` a nivel superior) que hacía que Diciembre 2026 mostrara `0` trabajadores (`6/6` visibles en Testing); nueva ruta independiente `/reports/daily-executive` abierta en pestaña nueva con selector de fecha, actualización e impresión/PDF.
- **Pendiente dependiente de API GeoVictoria:**
  - Empuje directo de regularizaciones de marcaciones faltantes (`AddActivityPunch`), validaciones de HE y justificaciones parciales de atraso hacia GeoVictoria (pendiente de confirmación de endpoint compatible en la API contratada).

### 22.43 Complemento Funcional H.3 — Atrasos Autorizados (`04/12/2026`)

- **Nueva clasificación independiente (`authorized_tardiness`):**
  - Migración en Testing `supabase/migrations/20261204_h3_authorized_tardiness.sql`: agrega `authorized_tardiness_minutes`, `tardiness_authorized_by`, `tardiness_authorized_at`, `tardiness_authorization_reason` y `tardiness_authorization_history` en `attendance_records`, y actualiza `attendance_records_incident_type_check`.
  - **Reglas funcionales y auditoría (`service.ts`, `control-view.ts`, `closure.ts`, `sync-engine.ts`):** permite autorizar total o parcialmente los minutos detectados sin alterar marcaciones ni horarios programados originales, sin generar marcaciones/envíos hacia GeoVictoria, sin compensar con HE, sin descuentos/penalizaciones por los minutos autorizados y preservando los minutos no autorizados para gestión/disciplina habitual. Anula automáticamente cartas `draft_pdf` de atraso cuando los minutos no autorizados bajan del umbral (`< 25m`).
  - **Permisos y prioridad:** `SUPERVISOR` dentro de 48h con efecto inmediato (sin segunda aprobación); `ADMIN`/`RRHH` en cualquier período abierto; períodos cerrados inmutables; licencias médicas conservan prioridad absoluta; `reconcileAttendanceRange` preserva la autorización ante sincronizaciones posteriores.
  - **UI (`/attendance`):** opción *Atraso autorizado* en clasificación y modal de atrasos con campo numérico de minutos a autorizar, detalle de detectado/pendiente y registro en Política Corporativa futura.

### 22.44 Complemento Bloque A — Inconsistencia Real de Licencias/Ausencias Aprobadas en Control de Asistencia (`04/12/2026`)

- **Causa raíz identificada (caso Roberto Ignacio Villalobos del `04/12/2026`):**
  1. `reconcileAttendanceRange` (`src/lib/geovictoria/sync-engine.ts`) filtraba `.neq('status', 'cancelled')`, por lo que al cancelarse una asignación en Planificación Diaria o aprobarse una licencia posterior a una reconciliación previa, el registro obsoleto `attendance_records` (`status = 'scheduled'`) jamás se actualizaba.
  2. `getAttendanceControlData` (`src/lib/attendance/service.ts`) leía `attendance_records` sin excluir asignaciones `cancelled` ni jornadas cubiertas por licencias/vacaciones aprobadas, mostrándolas en la lista habitual con botones *Clasificar* y *Rectificar*.
- **Corrección arquitectónica transversal:**
  - `reconcileAttendanceRange` ahora reconcilia asignaciones `cancelled` con `attendance_records` previos (`status = 'leave'` si existe ausencia aprobada o `'day_off'` si fue cancelación sin licencia, conservando marcaciones reales si las hubiera).
  - `getAttendanceControlData` excluye de la lista habitual (`records`) e indicadores (`Programados`, `Presentes`, `Atrasos`, `Omisiones`) a trabajadores con asignación cancelada o licencia/vacación aprobada, manteniéndolos accesibles en `approvedLeaveRecords` (filtro *Ausencias aprobadas (Licencias / Vacaciones)* en `/attendance`) y en `Cierre de Asistencia`.
  - `syncDisciplinaryFromAttendance` (`src/lib/attendance/disciplinary.ts`) excluye explícitamente registros cubiertos por licencias aprobadas.

### 22.45 Complemento H.3 — Prohibición de Autoautorizaciones (Segregación de Funciones)

- **Regla transversal:** Ningún usuario con rol `SUPERVISOR` puede autorizar, validar, justificar favorablemente ni rectificar incidencias de su propia asistencia (identificada por `personnel_id` interno vía `personnel.user_id = auth.uid()` / `current_personnel_id()`, nunca por nombre ni correo): atrasos autorizados, salidas anticipadas, horas extraordinarias, justificación de omisiones, regularización de marcaciones, clasificaciones favorables de inasistencias (`attended_no_punch`, `medical_attention_receipt`, `justified_absence`, `device_or_system_failure`, `transport_delay`, `authorized_tardiness`) ni aceptación de documentos justificativos propios.
- **Acciones permitidas al supervisor sobre su propia asistencia:** Informar ausencias (`called_sick`, `pending_confirmation`, `unexcused_no_notice`) y presentar documentación de respaldo, quedando la resolución exclusiva en manos de `ADMIN` o `HR`.
- **Bloqueo de elusión colectiva:** En autorizaciones colectivas (`registerEarlyExitAuthorizationService`), si el supervisor figura entre los beneficiarios, su registro individual queda excluido y pendiente de resolución administrativa (`excludedSelf = true`), sin bloquear la autorización del resto de trabajadores.
- **Capas implementadas:** Migración DB (`supabase/migrations/20261204_h3_no_self_authorization.sql` con trigger `enforce_no_supervisor_self_authorization` y `current_personnel_id()`), guardas de dominio (`src/lib/attendance/guards.ts` -> `resolveActorPersonnelId`, `assertSupervisorNotSelf`), servicios (`src/lib/attendance/service.ts`) y UI (`/attendance` -> `src/app/(dashboard)/attendance/page.tsx` y `attendance-client.tsx`).

### 22.13 Diagnóstico Solo Lectura: Módulo de Amonestaciones Anterior vs. Control de Asistencia (Propuesta de Unificación)

- **Módulo anterior (`public.personnel_letters`):**
  - **Pantallas y flujo:** Carga manual en la ficha del trabajador (`/personnel/[id]`, `LettersCard` -> `uploadLetter` / `deleteLetter`, roles `ADMIN` y `AIRPORT_ASSISTANT`) y consulta/exportación Excel en `/reports/warnings`.
  - **Datos reales en Producción:** **`12` registros históricos**, todos `type = 'AMONESTACION'` (`0` `FELICITACION`), todos con `file_url` adjunto en el bucket `documents` (`letters/{personnelId}/...`). No tiene estados (`status`), plantillas PDF, firma/negativa de firma, notificaciones, trámite DT ni vínculo con el bono de responsabilidad; solo texto libre `reason` (ej. faltas sin justificación, asistencia sin cédula).
- **Nuevo módulo en Control de Asistencia (`disciplinary_warning_letters`, `disciplinary_omissions_ledger`, `responsibility_bonus_incidents`):**
  - **Botones:** `Actualizar` lee las tablas disciplinarias del período (`0` registros hoy en Producción); `Evaluar y Generar Cartas` ejecuta `syncDisciplinaryFromAttendance` (actualmente bloqueado por `auto_warning_letters_enabled = false`).
  - **Reglas:** Sin amonestaciones verbales; acumula omisiones confirmadas (`attended_no_punch`, excluyendo fallas de sistema) entre períodos de a 3 (`omissions_x3`) sin reutilización; genera cartas por atraso `>= 25 min` (`tardiness_threshold`, excluyendo transporte justificado/licencias) y ausencia injustificada confirmada (`unexcused_absence`).
  - **Flujo documental y bono:** Genera PDF formal (`jsPDF`), soporta estados `draft_pdf` -> `signed_uploaded` (notifica a `HR`/`ADMIN`) / `worker_refused_signature` -> `dt_submitted` / `annulled`, y registra antecedentes referenciales en `responsibility_bonus_incidents` (`legal_validation_pending = true`, sin descuentos automáticos).
  - **Relación actual:** Es híbrido (crea/actualiza espejo en `personnel_letters` vía `personnel_letter_id`), pero opera como bandeja paralela separada de `/personnel/[id]` y `/reports/warnings`.
- **Propuesta de unificación (pendiente de autorización, sin implementación):**
  - Conservar íntegros los 12 registros históricos de `personnel_letters` en la ficha del trabajador y reutilizar el flujo documental completo de `disciplinary_warning_letters` (PDF, firmas, negativa de firma, notificación a RRHH, trámite DT y anulación), extendiéndolo también a causales manuales/operacionales (ej. seguridad, conducta, documentación) y unificando `/reports/warnings` con `/attendance` -> *Amonestaciones*.

### 22.46 Segunda Ronda de Correcciones H.3 — Validación Funcional del Propietario (`04/12/2026`, `VF-01` a `VF-151`)

- **Estado de H.3 tras la revisión funcional del `04/12/2026`:** **NO CERRADA NI APROBADA PARA PRODUCCIÓN.** Sobre el commit base `e657d19`, Administración registró 151 observaciones funcionales (2 aclaradas: `VF-05` Sintético A ubicado en Ausencias aprobadas y `VF-07` salida anticipada localizada aunque requiere reubicación; 149 pendientes de corrección o comprobación).
- **Estándar obligatorio de validación:** Ninguna funcionalidad con interfaz se considera terminada solo con `tsc`, ESLint, pruebas unitarias o llamadas directas a servicios; debe comprobarse mediante navegación y uso efectivo en HRM Testing (`http://localhost:3001`), preferentemente con pruebas E2E de navegador, verificando formularios, selectores, botones, mensajes, persistencia, permisos y resultados posteriores.
- **Orden de ejecución por bloques (commits independientes por bloque en `feature/hrm-modernizacion`):**
  1. Verificación de versión ejecutada en Testing y diagnóstico de inconsistencias.
  2. **Bloque A:** Unificación de la lógica de negocio (resolución efectiva única usada por Planificación Diaria, Control de Asistencia, Indicadores, Supervisor, Disciplina, Cierre, Exportación Excel, Informe V4 y GV; prioridades: licencias/ausencias aprobadas -> rectificaciones válidas -> autorizaciones/novedades -> políticas por cargo -> marcaciones reales -> programación efectiva/presencia operacional presunta).
  3. **Bloque B:** Control de Asistencia (8 tarjetas exactas en 2 filas de 4, eliminación de tarjetas redundantes, políticas de *Cazador* y *Técnico en Mantención*, transporte Sintético B, acciones contextuales, formulario completo de *Atrasos autorizados*, checkbox transversal *Autorizar todos los minutos*, rectificación administrativa integral sin geocerca en UI general, diferenciación de HE autorizadas/no autorizadas/pendientes, licencias médicas sin clasificaciones históricas obsoletas en vista vigente).
  4. **Bloque C:** Clientes (`attendance_clients` administrable por ADMIN sin dependencia de botón inicializador), aclaración de salida anticipada expresa, selector de turnos únicos *Blue Express* con horarios y bloqueo si no hay turnos, pestaña independiente *Salidas Anticipadas* (eliminando referencias técnicas como `H.3.10`), mejoras en salidas colectivas e individuales y reporte completo de Extensiones (`Registrada`, responsable real, Excel).
  5. **Bloque D:** Respaldos Documentales (carga automática de trabajadores y registros sin depender de *Cargar Solicitudes*, búsqueda directa por nombre/apellido/RUT sin exigir solicitud previa, facultad de `SUPERVISOR` para aceptar certificados de atención médica en ventana 48h/ámbito sin doble aprobación, integración transversal e ingreso directo desde modal de clasificación).
  6. **Bloque E:** Cierre de Asistencia (eliminar segunda revisión obligatoria `0/6` y botón *Revisado*, corregir totales e inconsistencias de *Dup Dos*, *Sintético A*, *Técnico en Mantención*, *Sintético B* y *Dup Uno*, simplificar resumen, ampliar modal de jornadas ~95% sin scroll horizontal innecesario, bloquear cierre de período inconcluso en backend, reapertura excepcional auditada solo `ADMIN`, verificación real de exportación Excel).
  7. **Bloque F:** Gestión Disciplinaria y Reconocimientos (eliminar firma digital Gerencia obligatoria y corregir máquina de estados hacia firma física, 4 tarjetas activas con contadores reales, corregir endpoint PDF `/api/attendance/warning-letters/[id]/pdf` y validar 3 plantillas corporativas descargables e imprimibles, ventana móvil 30 días de omisiones sin depender del mes calendario, automatización 25m / 3 omisiones / 3er día inasistencia, acción *Dejar sin efecto*, separar bandeja / historial / auditoría, pestaña *Felicitaciones* con botón *Nueva Felicitación*, mejoras en solicitudes manuales, y simplificar *Alertas Laborales Críticas* a 1 indicador rojo con aviso y reevaluación automática).
  8. **Bloque G:** Ajustes e Informe Diario Ejecutivo V4 (mover *Políticas de Asistencia* fuera de *Notificaciones e Informes* con edición completa por ID de cargo, unificar ambos accesos en `/reports/daily-executive` con impresión limpia, corregir denominador `0/0 = 100%`, preservar cobertura `29/26 = 111,5%` y `24/26 = 92,3%`, corregir novedades/omisiones de *Dup Dos* y *Sintético A*, columna de HE no autorizadas y comprobar las 12 secciones).
  9. **Bloque H:** Seguridad, cuentas sintéticas de los 4 perfiles (`ADMIN`, `HR`, `SUPERVISOR`, `USER`), ventana 48h escritorio/móvil, ampliación de prohibición de autoautorizaciones, GeoVictoria, datos sintéticos completos y matriz E2E de 33 pruebas en navegador.
- **Registro agrupado de observaciones `VF-01` a `VF-151`:**
  - `VF-01` a `VF-25`: Control de Asistencia, indicadores, licencias, clasificación y rectificaciones (`VF-05` aclarada).
  - `VF-26` a `VF-47`: Extensiones, salidas anticipadas y autorizaciones totales/parciales (`VF-07` aclarada).
  - `VF-48` a `VF-54`: Maestro de clientes.
  - `VF-55` a `VF-64`: Respaldos Documentales.
  - `VF-65` a `VF-81`: Cierre de Asistencia y detalle de jornadas.
  - `VF-82` a `VF-93`: Flujo disciplinario y PDFs.
  - `VF-94` a `VF-99`: Omisiones acumuladas.
  - `VF-100` a `VF-104`: Historial Unificado.
  - `VF-105` a `VF-116`: Felicitaciones y solicitudes.
  - `VF-117` a `VF-123`: Alertas críticas.
  - `VF-124` a `VF-129`: Políticas por cargo y configuración.
  - `VF-130` a `VF-146`: Informe Diario Ejecutivo V4.
  - `VF-147` a `VF-151`: Cuentas, permisos y validación de supervisores.

### 22.47 Cierre de Pruebas Funcionales Interactivas H.3 (`04/12/2026` — Matriz E2E de 33 pruebas y correcciones en vivo)

- **Ejecución interactiva real vía Playwright en HRM Testing (`http://localhost:3001`, Supabase `pxtsmwxeyruabdottqnl`)**:
  - Se completaron las **33 pruebas funcionales interactivas** sobre los 4 perfiles (`ADMIN`, `HR`, `SUPERVISOR` móvil `390x844` + herramientas operacionales habilitadas, y `USER`), preservando intacto el escenario `2026-12-01` y sin cerrar el período `2026-12`.
  - Se utilizó el script aislado `scripts/seed-h3-e2e-interactive.mjs` con datos sintéticos en `2026-12-03`, `2026-11-28` y `2026-10-15`.
- **Correcciones técnicas detectadas y resueltas durante la ejecución interactiva E2E:**
  1. `src/lib/attendance/service.ts`: en `rectifyAttendanceService`, corregido `regularization_status` (`'admin_regularized'` → `'pending_gv'`) para cumplir `attendance_records_regularization_status_check` y eliminadas columnas inexistentes `regularized_entry_at` / `regularized_exit_at`; en `registerServiceExtensionService`, agregado `actorRole` para que `ADMIN`/`HR` registren extensiones directamente en estado `registered`.
  2. `src/lib/attendance/daily-report.ts`: eliminados joins implícitos `PGRST200` en `shift_requirements` y `shift_assignments` (`area`, `position`, `shift`, `personnel`), hidratando desde consultas dedicadas.
  3. `src/app/(dashboard)/attendance/actions.ts`: corregida referencia inexistente `personnel.main_area_id` en `createAbsenceJustificationRequestAction`, infiriendo `area_id` desde `shift_assignments`.
  4. `src/app/(dashboard)/personnel/page.tsx`, `src/app/(dashboard)/personnel/[id]/page.tsx` y `src/lib/attendance/disciplinary-module.ts`: eliminados joins implícitos `PGRST200` (`personnel -> companies/documents`, `personnel_letters -> personnel`, `disciplinary_labor_alerts -> personnel/areas`) mediante hidratación explícita por mapas.
  5. `src/app/(dashboard)/dashboard/page.tsx` y `src/components/layout/sidebar.tsx`: agregado banner rojo de alertas laborales críticas abiertas en `/dashboard` y badge rojo en el menú lateral junto a *Gestión Disciplinaria* (se limpia automáticamente al resolver la alerta).
  6. `src/app/(supervisor)/supervisor/attendance/attendance-client.tsx`: corregida anidación del banner `Abrir Control Completo →` fuera del contenedor flex del Top Bar para eliminar desborde horizontal en móvil `390x844` (`width <= 374.67px <= 390px`).
- **Trazabilidad `VF-01` a `VF-151`:**
  - `VF-01` a `VF-151`: implementadas y verificadas en pruebas de integración y E2E interactivo en HRM Testing (con `VF-05` y `VF-07` aclaradas funcionalmente, y controles desktop exclusivos de `ADMIN`/`HR` marcados como *No aplica* para `SUPERVISOR` móvil conforme a la aclaración de alcance). Listo para aceptación funcional final por Administración.

### 22.48 Incorporación funcional H.3 en Aplicación Móvil del Supervisor (`04/12/2026`)

- **Rutas móviles integradas reutilizando componentes y backend existentes (sin segundo motor ni Dashboard administrativo):**
  - `src/app/(supervisor)/supervisor/attendance/control/page.tsx`: expone `AttendanceControlClient` dentro de `SupervisorLayout` móvil (enlazado desde `/supervisor` y `/supervisor/attendance` vía `Abrir Control Completo →`, evitando la redirección de `DashboardLayout` en pantallas `< 768px`).
  - `src/app/(supervisor)/supervisor/disciplinary/page.tsx`: expone `DisciplinaryClient` dentro de `SupervisorLayout` móvil (solicitudes de amonestación, propuestas de felicitación, registro de entrega y carga de cartas firmadas, manteniendo oculto *Dejar sin efecto*).
  - `src/app/(supervisor)/supervisor/page.tsx` y `src/app/(supervisor)/supervisor/layout.tsx`: accesos rápidos a *Control de Asistencia H.3* y *Gestión Disciplinaria*, y `overflow-x-hidden`.
  - `src/app/(dashboard)/attendance/attendance-client.tsx` y `src/app/(dashboard)/disciplinary/disciplinary-client.tsx`: `TabsList` actualizado con `flex-wrap !h-auto gap-1 w-full justify-start` para evitar superposición en viewport móvil `390x844`.
  - `supabase/migrations/20261204_allow_manual_disciplinary_requests.sql`: actualizado trigger `enforce_disciplinary_letters_security()` en HRM Testing (`pxtsmwxeyruabdottqnl`) para permitir `source_origin = 'manual_request'` aunque `auto_warning_letters_enabled = false`.
- **Verificación Playwright móvil (`390x844`) con `sup@synthetic.test`:**
  - Confirmado en `390x844` sin desborde horizontal (`width <= 374.67px <= 390px`), sin superposición de `TabsList`, con carga de equipo, `Clasificar` / `Atraso autorizado`, `Extensiones de Servicio`, `Salidas Anticipadas`, `Respaldos Documentales` (aceptación de certificado médico y reserva de licencias médicas), bloqueo 48h, `Solicitar Amonestación`, `Nueva Felicitación` y `Registrar Entrega`.

### 22.49 Correcciones Finales H.3 y Evidencias para Aceptación Funcional (`04/12/2026`)

- **Núcleo compartido, Cierre y Excel 3 hojas (`effective-resolution.ts`, `closure.ts`, `closure-tab-client.tsx`):**
  - Calculado `creditedWorkedMinutes` desde marcaciones reales descontando colación (sin convertir presencia presunta sin marcación en horas ficticias), corrigiendo `Horas_Trabajadas_Min = 0`.
  - Exportación Excel actualizada a 3 hojas: `Consolidado_Remuneraciones`, `Detalle_Jornadas` (horario programado, marcaciones, horas acreditadas, estado efectivo, responsable) e `Informacion_Cierre` (período, estado, generación, versión, responsable, antecedentes).
- **Salidas Anticipadas, Respaldos y Políticas (`calculator.ts`, `service.ts`, `attendance-client.tsx`, `justifications-tab-client.tsx`, `policies-client.tsx`):**
  - Eliminada autorización implícita de salidas anticipadas por cliente/servicio (`calculator.ts`, `daily-report.ts`); toda salida anticipada requiere autorización expresa colectiva o individual.
  - Autorizaciones colectivas validan elegibles reales (excluyendo licencias/vacaciones/permisos y autoautorización del supervisor) y muestran/exportan responsable.
  - Opción `"Todos"` oculta el input numérico mostrando confirmación explícita de totalidad en Atrasos, Salidas y HE.
  - Respaldos Documentales: oculta `Validar`/`Pedir Antec.`/`Rechazar` en resueltos, muestra `Validado` en verde y permite `Rectificar` auditado por `ADMIN`/`RRHH`.
  - Políticas por cargo: ancho adaptable, observaciones completas sin recorte y responsable visible.
- **Gestión Disciplinaria y Reconocimientos + PDFs (`disciplinary-client.tsx`, `disciplinary/actions.ts`, `warning-letter-pdf.ts`, `warning-letters/[id]/pdf/route.ts`, `critical-alerts-modal.tsx`):**
  - Renombrado a *Gestión Disciplinaria y Reconocimientos*; Bandeja muestra solo accionables (archivadas en Historial, anuladas en Auditoría con *Ver trazabilidad*).
  - Flujo unificado **`Registrar entrega de amonestación`** con 3 resultados (`Entregada y firmada`, `Entregada, trabajador se niega a firmar`, `Entregada y firmada, pendiente de carga documental`).
  - Generador PDF corporativo (`referencias_h3`) enriquecido desde BD (eliminados `undefined`, etiquetas de prueba y datos faltantes; soporte formal para 3 causales de amonestación + carta de felicitación).
  - Ventana emergente de alerta laboral crítica al iniciar sesión `ADMIN`/`RRHH` (`CriticalAlertsLoginModal`), sin resolver el caso al cerrarla.
- **Informe Diario Ejecutivo V4 (`daily-report.ts`):**
  - Prioridad estricta de licencias aprobadas en `01/12/2026` (`Dup Dos` y `Trabajador SinteticoA` como `Licencia médica aprobada`, `0` omisiones, `1` ayudante Blue Express efectivo, `3/4` = `75%`, `0` excedentes, HE `120 / 105 / 15 / 0`) y atraso atribuible `15m` en `03/12/2026` (`E2E PruebaUno`).
- **Aplicación Móvil `SUPERVISOR` (`(supervisor)/supervisor/attendance`):**
  - `Todos los Turnos` por defecto, 6 indicadores interactivos filtrables (`Presentes op.`, `Ausentes`, `Marca completa`, `Sin entrada`, `Sin salida` excluyendo turnos en curso, `Atrasos pend.`), tarjetas compactas con horario programado + entrada/salida real GV + estado de marcación, detalle móvil interactivo y accesos rápidos móviles (`Extensiones`, `Salidas`, `Respaldos`, `Disciplina`) sin depender de *Abrir Control Completo*.
- **Cierre de aceptación final H.3 y correcciones de verificación (`04/12/2026`):**
  - Resueltos errores de ESLint/TypeScript en `(supervisor)/supervisor/attendance/attendance-client.tsx` y `page.tsx` (`0` errores en `tsc --noEmit` y `eslint --quiet`).
  - Corregido esquema en `src/app/(dashboard)/disciplinary/actions.ts` (`refusal_witness_notes` y estado `'worker_refused_signature'`) y validado en Playwright (`Registrar entrega de amonestación` -> `Negativa de firma (trámite DT pendiente)`, `CriticalAlertsLoginModal` al iniciar sesión `ADMIN`).
  - **Últimas correcciones de aceptación H.3 (`04/12/2026`):**
    - *Excel (`effective-resolution.ts`, `closure.ts`, `attendance/actions.ts`, `closure-tab-client.tsx`):* descuento de colación ordinaria según jornada del turno (`duration_hours` vs tramo programado; p.ej. `585 → 525m`, `575 → 515m`, `597 → 537m`, `530 → 470m`), manteniendo colación incluida exclusivamente en feriados; conciliación de `Dias_Asistidos` excluyendo ausencias (`E2E PruebaDos`: `0` asistidos / `1` aus. justificada); anulación de salida anticipada cuando `actual_exit_at >= scheduled_end_at` (`E2E PruebaUno`: `0m` salida anticipada); y reemplazo de `"Sesión actual"` por el nombre real del responsable en `Informacion_Cierre`.
    - *Cartas (`api/attendance/warning-letters/[id]/pdf/route.ts`, `warning-letter-pdf.ts`, `service.ts`, `daily-report.ts`):* unificación estricta del umbral reglamentario a `25` minutos injustificados desde `geovictoria_integration_settings.tardiness_warning_threshold_minutes` (fallback `25`) en configuración, motor disciplinario, generador PDF (bloqueo HTTP `400` en borradores `< 25m` sin anular documentos ya entregados/firmados como `E2E PruebaUno` `signed_uploaded` `15m`), Control de Asistencia e Informe V4 (`E2E PruebaUno` `40m/25m/15m` no genera nueva propuesta automática); PDF de prueba válido generado sobre escenario `>= 25m` (`Dup Uno`, `30m` injustificados, `04/12/2026`); resolución de `Cargo` y horario real desde `shift_assignments`, detalle de las 3 omisiones y redacción formal de felicitaciones.
    - *Informe V4 (`daily-report.ts`, `(dashboard)/layout.tsx`):* visualización de `18 min` en atraso justificado por transporte (`raw_tardiness_minutes`) el `01/12/2026`; paleta semántica por % de cobertura (verde `≥95%`, ámbar `75–94%`, rojo `<75%`); y eliminación de menú lateral/topbar en el visor independiente `/reports/daily-executive`.
    - *Aplicación móvil `SUPERVISOR` (`(supervisor)/supervisor/attendance/page.tsx`, `attendance-client.tsx`):* inclusión de `approvedLeaveRecords` y doble indexación en `controlByAsgId` para resaltar correctamente presente/ausente (`Dup Dos` y `Trabajador SinteticoA` con botón rojo activo), diferenciación visual de atraso original/autorizado/no autorizado (`40m / 25m / 15m`), acciones filtradas exclusivamente por incidencias efectivas y permisos, y mensajes específicos en filtros vacíos.
- **Estado H.3:** **ACEPTADA** por Administración (`9a2443b`).

---

### 22.50 H.4 — Preparación del Despliegue Productivo (`04/12/2026`)

- **Estado H.4:** **PREPARADA** (sin ejecución productiva ni push/merge a `main` hasta autorización expresa de H.5).
- **Commit definitivo preparado:** `9a2443b` en `feature/hrm-modernizacion` (incluye el hotfix `9f35903` de Planificación Diaria y `20261204_shift_requirement_adjustments_audit.sql`).
- **Migraciones pendientes en Producción (`pvcjaxqcgiqlhjxkpbuk`):** `12` migraciones incrementales (`20261202_etapa_c_holidays` a `20261204_h3_r2_bloque_c_clients`) más `area_supervisors` (ámbito estricto desde `main_position` para supervisores, sin cargos secundarios ni asignaciones recientes) consolidadas en `h4_prod_consolidated_migration.sql` y `h4_prod_verification.sql`. Validado integralmente en Testing (`pxtsmwxeyruabdottqnl`): SQL aplicado sin errores, pruebas RLS con `ADMIN`, `HR` y `SUPERVISOR` (incluyendo `absence_just_files_select`, `disciplinary_labor_alerts_select_scoped`, `absence_just_req_select` y `early_exit_auth_select`), estados H.3 en `enforce_disciplinary_letters_security()`, e identificación inequívoca del actor en `service_role` (`42501` en autoautorización sin inferir responsables históricos). Sin datos, usuarios ni credenciales de Testing.
- **Respaldo y recuperación:** Respaldo físico de Supabase confirmado al `04/12/2026 09:44` hora Chile (no incluye archivos de Storage), complementado con respaldo completo REST de las `63` tablas `public` de Producción (`18,570` filas, `17,557,616` bytes, SHA-256 `1553859b7840ea56c5a626eef5cf6e524090b5de5b8ac0a1ea017269ea5cda25`).
- **GeoVictoria y automatizaciones en Producción:** Conservadas credenciales, Outbox (`29` confirmed, `20` skipped_unchanged, `1` failed), `tardiness_warning_threshold_minutes = 25`, `auto_warning_letters_enabled = false` y `alerts_enabled = false` (activación controlada posterior sin generación histórica masiva). Crons configurados en `America/Santiago` (`vercel.json` + `/api/cron/geovictoria-punches`).

---

### 22.51 H.5 — Despliegue Productivo Controlado (`04/12/2026`)

- **Estado H.5:** **DESPLEGADO EN `main` (Auto Deploy Dokploy)**.
- **Migración productiva (`pvcjaxqcgiqlhjxkpbuk`):** Ejecutados correctamente `h4_prod_consolidated_migration.sql` (`SHA-256: DF62B73C...`) y `h4_prod_verification.sql` (`SHA-256: 71E9E6C1...`) sobre respaldo físico previo (`04/12/2026 09:44` hora Chile) + respaldo REST (`18,570` filas). Verificado directamente en Producción `attendance_clients` con `enabled_for_extensions = true` = **`3`** (`Blue Express`, `DHL`, `FedEx`).
- **Incorporación a `main`:** Merge de `feature/hrm-modernizacion` (incluyendo `75ed81c` con refuerzo `assertSupervisorNotSelf` en `syncSupervisorAbsenceToAttendanceService`) sobre `origin/main` (`9f35903`), preservando el hotfix de Planificación Diaria (`shift_requirement_adjustments`, permiso `-12`).
- **Automatizaciones desactivadas hasta nueva autorización expresa:** Confirmado en Producción `auto_warning_letters_enabled = false`, `alerts_enabled = false`, `daily_report_enabled = 'false'` y `tardiness_warning_threshold_minutes = 25`, manteniendo operativa la sincronización GeoVictoria (`last_punch_sync_status = 'success'`, `sync_writes_enabled = true`, `punch_import_enabled = true`).

---

### HOTFIX URGENTE POST-H.5 (`04/12/2026`) — Rectificación Administrativa Integral (Pendiente autorización de despliegue en Producción)

- **Caso reportado:** Deimar Noguera, `04/12/2026`, turno `04:00–13:00`, al ingresar `Salida acreditada = 13:09` el sistema duplicaba el texto en `rectification_reason`, no resolvía `Falta Salida` y mostraba el campo vacío al reabrir.
- **Solución implementada en rama aislada `hotfix/rectified-punches-structured` (desde `f154923`) e incorporada a `feature/hrm-modernizacion`:**
  - Migración aditiva `supabase/migrations/20261204_rectified_punches_structured.sql`: agrega `rectified_entry_at` y `rectified_exit_at` (`timestamptz NULL`) en `public.attendance_records`, preservando intactas las marcaciones originales (`actual_entry_at` / `actual_exit_at`) y `geovictoria_punches`.
  - `rectifyAttendanceService` y `classifyAttendanceIncidentService` (`service.ts`): persisten horarios acreditados en `rectified_entry_at`/`rectified_exit_at` (con soporte cruce de medianoche), recalculan `status`, `worked_minutes` (con descuento de colación), atrasos y HE detectadas, resuelven la omisión correspondiente y guardan `rectification_reason` limpio sin duplicación.
  - `reconcileAttendanceRange` (`sync-engine.ts`): preserva `rectified_entry_at`, `rectified_exit_at`, `regularization_status`, `early_exit_authorized` y `geofence_status` en sincronizaciones posteriores de GeoVictoria, recalculando desde las marcaciones efectivas sin sobrescribir la rectificación.
  - `effective-resolution.ts`, `closure.ts`, `daily-report.ts` y `attendance-client.tsx`: utilizan `rectified_* ?? actual_*` en Control, V4, Cierre y Excel (`Marcaciones_Originales` + `Marcaciones_Acreditadas`), muestran insignia diferenciada `Acred: HH:mm / HH:mm` y recuperan los valores guardados al reabrir.
- **Validación en Testing (`pxtsmwxeyruabdottqnl`):** Verificado en Playwright (`/attendance?force=desktop`, `2026-12-04`) con recarga, doble guardado sin duplicación y re-ejecución automática de `reconcileAttendanceRange`: `status = 'present'`, `actual_exit_at = null`, `rectified_exit_at = 13:09`, `worked_minutes = 490`, `post_exit_overtime_minutes = 9`. `tsc --noEmit` y `eslint` con `0` errores.

---

### MEJORAS COMPLEMENTARIAS POST-H.5 (`04/12/2026`) — Separación Omisión/Regularización, Motor de Interpretación en Tiempo Real y Conciliación Diaria 08:00 (Testing OK — Pendiente autorización de despliegue en Producción)

- **Migración SQL requerida en Producción (adicional a `20261204_rectified_punches_structured.sql`):**
  - `supabase/migrations/20261204_punch_interpretation_and_daily_reconcile.sql`: agrega `entry_interpretation_status`, `exit_interpretation_status`, `interpreted_entry_at`, `interpreted_exit_at`, `reconciled_at` y `reconciled_by` en `public.attendance_records`, crea `public.attendance_daily_reconciliation_logs` con RLS e inserta `system_settings.daily_punch_reconciliation_enabled = 'false'` (desactivada por defecto hasta autorización expresa).
- **1. Separación de omisión y regularización administrativa (`disciplinary.ts`, `attendance-client.tsx`):**
  - Omisión atribuible al trabajador (`unexcused_omission`, `forgot_punch`): regulariza la jornada sin eliminar la omisión del contador móvil de 30 días.
  - Error de clasificación del reloj (`clock_classification_error`) y fallas técnicas justificadas (`geovictoria_failure`, `phone_issue`, `justified_technical`, `other_justified`): regularizan sin contabilizar omisión disciplinaria.
  - Ambas marcaciones omitidas en la misma jornada: contabiliza como máximo 1 omisión por fecha operacional.
- **2. Motor de interpretación de marcaciones en tiempo real (`calculator.ts`, `sync-engine.ts`, `alerts.ts`, `effective-resolution.ts`):**
  - `matchPunchesToShift` y `calculateOperationalAttendance` evalúan turno programado, secuencia cronológica, proximidad al inicio/término, cruce de medianoche y duplicados/ambigüedades (`correct`, `interpreted`, `ambiguous`, `omission`, `in_progress`).
  - Cuando una segunda marcación `entry` corresponde inequívocamente a salida de turno, se persiste `interpreted_exit_at` y `exit_interpretation_status = 'interpreted'` sin sobrescribir `actual_entry_at`/`actual_exit_at` ni generar falsas alertas `missing_exit`.
  - Visibilidad diferenciada en Control de Asistencia (`/attendance`) y Vista Móvil de Supervisor (`/supervisor/attendance`) mediante badge `Interpretada HRM (error reloj)` / `Interpretada HRM` y conteos de KPIs consistentes con marcaciones efectivas (`rectified || interpreted || actual`).
- **3. Motor de Conciliación Diaria (`08:00 America/Santiago`, `/api/cron/daily-reconciliation`, `service.ts`, `vercel.json`):**
  - `runDailyPunchReconciliationService` reevalúa jornadas finalizadas, consolida interpretaciones confiables, detecta omisiones efectivas, prepara regularizaciones con `[CONCILIACION_SUGERIDA:HH:MM-HH:MM]` para aprobación colectiva (`approvePreparedRegularizationsService`), excluye `absent`/`leave`/`day_off`/permisos operacionales/licencias, respeta rectificaciones administrativas previas y registra auditoría idempotente en `attendance_daily_reconciliation_logs`.
- **Validación en Testing (`pxtsmwxeyruabdottqnl`, `http://localhost:3001`, `04/12/2026`):**
  - `GET /api/cron/daily-reconciliation` sin `force=1`: `{"success":true,"skipped":true,"reason":"Conciliación diaria automática deshabilitada (daily_punch_reconciliation_enabled != true)."}`.
  - `GET /api/cron/daily-reconciliation?force=1&date=2026-12-04` (2 ejecuciones consecutivas idempotentes): `evaluatedCount: 4, interpretedConsolidatedCount: 2, effectiveOmissionsCount: 1, preparedRegularizationsCount: 1, skippedExcludedCount: 0`.
  - Playwright desktop (`/attendance?force=desktop`, `2026-12-04`) y móvil (`390x844`, `/supervisor/attendance?date=2026-12-04`): `Trabajador SinteticoA` (`03:59 / 13:09`) y `E2E PruebaDos` (`03:47 / 13:00`) mostrados como `Presente` con `Interpretada HRM (error reloj)` y KPIs móviles consistentes (`Marca completa: 3`, `Sin entrada: 1`, `Sin salida: 1`).
  - `npx tsc --noEmit` y `npx eslint --quiet` sobre los 12 archivos modificados/nuevos: `0` errores.
- **Despliegue en Producción (`04/12/2026`):**
  - Verificación en solo lectura sobre Supabase Producción (`pvcjaxqcgiqlhjxkpbuk`): confirmadas las 8 columnas nuevas en `attendance_records`, tabla `attendance_daily_reconciliation_logs` (`0` filas), `daily_punch_reconciliation_enabled = 'false'`, `daily_report_enabled = 'false'`, `alerts_enabled = false`, `auto_warning_letters_enabled = false`, `worker_attendance_visible = false` (`punch_import_enabled = true`, `sync_writes_enabled = true`).
  - Endurecimiento de `/api/cron/daily-reconciliation`: validación fail-closed de `CRON_SECRET` (`Authorization: Bearer <CRON_SECRET>`) aplicada antes de `force=1` (verificado `HTTP 401 Unauthorized` sin token en `GET /api/cron/daily-reconciliation?force=1` con `HRM_TESTING_MODE=false`), además de ventana `>= 08:00 America/Santiago` e idempotencia diaria por `execution_source = 'cron'`.
  - Programación real en Dokploy: `Dockerfile` ejecuta `CMD ["node", "server.js"]` sin crontab interno y `vercel.json` no aplica en Dokploy; la ejecución futura a las `08:00 America/Santiago` queda documentada para *Scheduled Job* en Dokploy (`0 11,12 * * *` UTC con `Authorization: Bearer <CRON_SECRET>`), desactivada hasta autorización expresa.
  - Incorporado y publicado en `origin/main` (`f154923..2b56429`, incluyendo `85be86e` + endurecimiento de `force=1`) para Auto Deploy de Dokploy.
  - Casos reales `2026-12-04` validados en Producción (`pvcjaxqcgiqlhjxkpbuk`, sin escrituras a GeoVictoria):
    - **Deimar Noguera** (`9872289e-c418-4093-9ee8-fd0caf7eaf15`): `status = 'present'`, `actual_entry_at = 03:59:24 CL`, `actual_exit_at = null`, `interpreted_exit_at = 13:09:08 CL`, `exit_interpretation_status = 'interpreted'`, `worked_minutes = 489`, `post_exit_overtime_minutes = 9`, `tardiness_minutes = 0`, `early_exit_minutes = 0`, `incident_type = null`.
    - **Álvaro Morales** (`bec180f2-7579-42cd-ad3d-2d8e5221ed8a`): `status = 'present'`, `actual_entry_at = 03:47:38 CL`, `actual_exit_at = null`, `interpreted_exit_at = 13:00:17 CL`, `exit_interpretation_status = 'interpreted'`, `worked_minutes = 492`, `post_exit_overtime_minutes = 0`, `tardiness_minutes = 0`, `early_exit_minutes = 0`, `incident_type = null`.
  - Pendiente únicamente validación visual directa en la URL productiva de Dokploy (fuera de entorno local sin sesión productiva ni acceso al panel Dokploy) de `/attendance` y `/supervisor/attendance?date=2026-12-04`.

---

### HOTFIX (`04/12/2026`) — Vinculación por Identificador Único de Clientes Operacionales (`area_id` + `position_id`) (Testing OK — Pendiente autorización de despliegue)

- **Causa raíz confirmada (código y datos en Producción `pvcjaxqcgiqlhjxkpbuk`):**
  - En `attendance_clients`, `Blue Express` (`id: a3b00794-9c52-4751-962a-50d77d1aec4b`, `requires_shift_selection = true`) tenía `area_id = null`, `attendance_services` estaba vacío y en `areas` el área publicada se llama `BlueExpress` (`id: 1e805b0f-6d6c-471e-bad9-c48669342735`, sin espacio).
  - Además, `DHL` y `FedEx` comparten el área `Bodegas` (`97c68ec1-a98b-4f59-9a43-b51f925b5ee4`), diferenciándose exclusivamente por cargo (`Operador DHL` vs `Operador Fedex`), sin requerir selección obligatoria de turno.
  - `fetchOperationalShiftsForDateAction`, `fetchEarlyExitEligibleWorkersAction` (`actions.ts`), `applyExtensionOvertimeSync` y `registerEarlyExitAuthorizationService` (`service.ts`) filtraban por coincidencia textual `includes(...)`.
- **Solución implementada (reutilizando `attendance_clients` + `attendance_services`, sin tablas ni columnas nuevas, sin renombrar áreas ni modificar roles):**
  - **Migraciones SQL idempotentes:**
    1. [20261204_link_operational_clients_area_id.sql](supabase/migrations/20261204_link_operational_clients_area_id.sql) (ya ejecutada en Producción: `Blue Express` → `BlueExpress`).
    2. [20261204_link_operational_clients_area_and_positions.sql](supabase/migrations/20261204_link_operational_clients_area_and_positions.sql): crea índice `idx_attendance_services_client_area_pos` y vincula en `attendance_clients` + `attendance_services`: `Blue Express` → `BlueExpress` (todos los cargos, `requires_shift_selection = true`), `DHL` → `Bodegas` + `Operador DHL` (`requires_shift_selection = false`), `FedEx` → `Bodegas` + `Operador Fedex` (`requires_shift_selection = false`).
  - **Backend (`service.ts`, `actions.ts`):** `resolveClientAreaScope` y `matchesOperationalClientScope` evalúan reglas `(areaId, positionId)` usando el área y cargo asignados al turno publicado (`shift_assignments.area_id` / `shift_assignments.position_id` y `attendance_records`), aplicados uniformemente en Extensiones de Servicio, `applyExtensionOvertimeSync` (autorización automática de HE), `fetchOperationalShiftsForDateAction`, `fetchEarlyExitEligibleWorkersAction` y `registerEarlyExitAuthorizationService` (Salidas Anticipadas Colectivas). `saveOperationalClientConfigService` persiste `areaId` y `positionIds[]` en `attendance_services`.
  - **Frontend (`attendance-client.tsx` — Escritorio y Móvil Supervisor):** pasa `clientId` en Extensiones y Salidas Anticipadas, agrega selector de `Área operacional` y selección múltiple opcional de `Cargos vinculados` en *Maestro Operacional de Clientes* (`Todos los cargos del área` cuando no hay cargos específicos).
- **Validación en Testing (`pxtsmwxeyruabdottqnl`, `http://localhost:3001`, `04/12/2026`):**
  - En `Base Testing H3` (`2026-12-04`), configurados `Blue Express` (sin restricción de cargos), `DHL` (`Ayudante Blue Express`) y `FedEx` (`Operador Sintético`) en la misma área.
  - Playwright escritorio (`/attendance?force=desktop`) y móvil (`390x844`, `/supervisor/attendance/control`): `Blue Express` muestra turno publicado `AM 04 H3 (04:00–13:00)` (`1` elegible); `DHL` muestra `1` elegible sin turno obligatorio; `FedEx` muestra `0` elegibles sin turno obligatorio (aislamiento estricto por cargo dentro de la misma área).
  - Aislamiento de autorización automática de HE (`applyExtensionOvertimeSync`, `2026-12-04`, área compartida `Base Testing H3`): extensión `FedEx` (`Operador Sintético`) mantuvo `pending` / `0m` al trabajador `Ayudante Blue Express`; extensión `DHL` (`Ayudante Blue Express`) validó sus `9m` (`Extensión DHL (30m + 30m tol.)`).
  - Inspección en solo lectura de Producción (`pvcjaxqcgiqlhjxkpbuk`): confirmados UUID reales (`Blue Express`: `a3b00794-9c52-4751-962a-50d77d1aec4b` → `BlueExpress` `1e805b0f-6d6c-471e-bad9-c48669342735`; `DHL`: `b0f216ff-13b2-4d00-b83a-5252e08868af` → `Bodegas` `97c68ec1-a98b-4f59-9a43-b51f925b5ee4` + `Operador DHL` `59d72c16-a45f-4b6a-a2b0-c5214562adc4`; `FedEx`: `9c1906ac-be8c-4308-ba2e-ca555a308235` → `Bodegas` + `Operador Fedex` `6e0bf4a2-dca2-4564-a277-03457ac51783`), determinándose que la migración adicional estaba pendiente de ejecución y sin discrepancia de nombres. Entregado SQL definitivo por UUIDs.
  - `npx tsc --noEmit` y `npx eslint --quiet` sobre los 3 archivos modificados: `0` errores.
- **Despliegue en Producción (`04/12/2026`):**
  - SQL definitivo ejecutado por Administración en Supabase Producción (`pvcjaxqcgiqlhjxkpbuk`).
  - Incorporado y publicado en `origin/main` (`2b56429..1b46d56`) para Auto Deploy de Dokploy.
  - Verificación en solo lectura sobre Producción (`2026-12-04`) con la lógica `1b46d56`:
    - `Blue Express` (`BlueExpress`, todos los cargos): `9` trabajadores, turnos publicados **`AM 00 (00:00-08:30)`**, **`AM 11 (11:00-20:00)`**, **`AM 08 (08:00-17:00)`**.
    - `DHL` (`Bodegas` + `Operador DHL`): `3` trabajadores (`AM 04 (04:00-13:00)`).
    - `FedEx` (`Bodegas` + `Operador Fedex`): `4` trabajadores (`AM 04 (04:00-13:00)`).
    - Solapamiento de trabajadores entre `DHL` y `FedEx`: **`0`**.
  - Automatizaciones pendientes (`daily_punch_reconciliation_enabled`, `daily_report_enabled`, `alerts_enabled`, `auto_warning_letters_enabled`, `worker_attendance_visible`) permanecen en `false`; sin escrituras a GeoVictoria ni modificación de roles publicados.

---

### HOTFIX (`04/12/2026`) — Regularización de Jornada Completa en Clasificaciones `attended_no_punch` (Testing OK — Pendiente autorización de despliegue)

- **Caso real reproducido:** Manuel Jesús González (`2026-12-04`, área `BlueExpress`, cargo `Ayudante`, turno `AM 11` `11:00–20:00`) mostraba `Sin Marcas` y `Asistió, pero no marcó` pese a estar clasificado (`incident_type = 'attended_no_punch'`, `incident_notes = '[OMISION:phone_issue]'`), al haberse guardado sin `[HORARIO_ACREDITADO:11:00-20:00]`.
- **Solución implementada:**
  - `classifyAttendanceIncidentService` (`service.ts`): al confirmar jornada completa (`[HORARIO_ACREDITADO:HH:MM-HH:MM]`), acredita `rectified_entry_at` / `rectified_exit_at` solo donde falta marca real, conserva `actual_entry_at` / `actual_exit_at` intactos, recalcula `status = 'present'` y `worked_minutes`, y registra auditoría de regularización (`reclassified_from`, `reclassified_reason`, `rectified_by/at`) incluso sobre clasificaciones ya guardadas.
  - Escritorio (`attendance-client.tsx`): al abrir *Clasificar* sobre un registro ya clasificado, preselecciona `[OMISION:...]` sin duplicar etiquetas ni filtrar tags en `Observaciones`, y precarga horarios de turno / acreditados.
  - Móvil Supervisor (`supervisor/attendance/attendance-client.tsx`): mantiene `attended_no_punch` para omisiones atribuibles (`[OMISION:unexcused_omission]`) y envía `[HORARIO_ACREDITADO:HH:MM-HH:MM]` para acreditar jornada completa.
  - `disciplinary_omissions_ledger` (`disciplinary.ts`) conserva máximo `1` omisión por trabajador y fecha operacional si es injustificada.
- **Validación en Testing (`pxtsmwxeyruabdottqnl`, `http://localhost:3001`, `04/12/2026`):**
  - Playwright sobre `Dup Uno` (`missing_both`, preclasificado `attended_no_punch` + `[OMISION:unexcused_omission]`): al confirmar jornada completa `04:00–13:00` y recargar, pasa a **`Presente`**, muestra `Acred: 04:00 / 13:00`, conserva `actual_entry_at = null` / `actual_exit_at = null`, `worked_minutes = 480`, `reclassified_from = 'attended_no_punch'`.
  - `npx tsc --noEmit` y `npx eslint --quiet` sobre los 3 archivos modificados: `0` errores.
- **Despliegue en Producción (`04/12/2026`):**
  - Incorporado y publicado en `origin/main` (`1b46d56..be41abc`) para Auto Deploy de Dokploy.
  - Verificación en código y Producción (`pvcjaxqcgiqlhjxkpbuk`, solo lectura):
    - `disciplinary.ts`: `isJustifiedOmissionByNote` excluye `phone_issue` y motivos técnicos/justificados del conteo de omisiones; omisiones injustificadas (`unexcused_omission`, `forgot_punch`) permanecen en `disciplinary_omissions_ledger` (contador móvil de 30 días, máximo `1` por fecha operacional) aun tras acreditar `rectified_entry_at` / `rectified_exit_at` y pasar `status = 'present'`.
    - Automatizaciones pendientes (`alerts_enabled`, `auto_warning_letters_enabled`, `worker_attendance_visible`, `daily_report_enabled`, `daily_punch_reconciliation_enabled`) permanecen en `false`; `punch_import_enabled = true`, `sync_writes_enabled = true`; sin escrituras a GeoVictoria.

---

### INCIDENCIA PRIORITARIA EN PRODUCCIÓN (`04/12/2026`) — Permiso Operacional Pagado (-12) en Planificación Diaria (Hotfix independiente de H.3)

- **Caso reportado:** Domingo `06/12/2026`, Cliente Blue Express (`00:00–08:30`), trabajador `JORGE ARTURO PRICE LIZAMA`, motivo `"Blue cancela camion nocturno"`.
- **Diagnóstico solo lectura en Producción (`pvcjaxqcgiqlhjxkpbuk`, commit `f2c765a`):**
  - `shift_assignments` (`1460c2d1-e80d-4c60-8eda-7d1b34e327cd`): `status = 'scheduled'`, `is_published = true`, `operational_leave_paid = true`, `operational_leave_reason = 'Blue cancela camion nocturno'`, `operational_leave_at = 2026-12-04T15:55:19Z`.
  - `roster_audit_logs`: trazabilidad registrada (`'Permiso operacional pagado (-12) [ADMIN]: Blue cancela camion nocturno'`).
  - `leaves`: 0 filas (el permiso `-12` vive en `shift_assignments`, no en `leaves`).
  - `geovictoria_sync_items` (`2026-12-06`): 0 filas encoladas.
- **Causa raíz (presente desde `9ed370f` en `f2c765a`, no es regresión post-`f2c765a`):**
  1. `daily-planning-client.tsx` filtraba `activeAssignments` solo por `status !== 'cancelled'` sin excluir `operational_leave_paid === true`, manteniendo al trabajador en la tripulación operativa (solo en morado), mientras `cancelAssignment` bloqueaba retirarlo manualmente para no perder el turno en GeoVictoria.
  2. No existía sección visible de novedades para `operational_leave_paid` en Planificación Diaria ni mecanismo para reducir `shift_requirements.required_count` ante cancelación de camión.
  3. `grantOperationalPaidLeave` / `revokeOperationalPaidLeave` no llamaban a `enqueueAssignmentGeoVictoriaSync` para encolar `-12` en `geovictoria_sync_items` cuando el día ya estaba publicado.
- **Hotfix independiente preparado (NO mezclado con H.3 ni desplegado en Producción):**
  - Rama `hotfix/operational-leave-daily-planning` desde `f2c765a` (commit definitivo `9f35903` en worktree aislado): excluye `operational_leave_paid === true` de `activeAssignments`, agrega panel *Novedades — Permisos con Goce de Sueldo (-12)* con motivo y botón *Revertir (-12)* para `ADMIN`, agrega `adjustOrdinaryRequirementCount` / `revertOrdinaryRequirementAdjustment` respaldados por tabla `shift_requirement_adjustments` y RPCs atómicas (`adjust_ordinary_requirement_tx`, `revert_ordinary_requirement_tx`), restringiendo `delta < 0`, ámbito `SUPERVISOR` vía `area_supervisors`, protección de auditoría (`REVOKE INSERT, UPDATE, DELETE`) y restauración exacta `v_restore` (probada `2 → 1 → 0` y reversión en ambos órdenes = `2`).
  - Migración inicial `20261204_shift_requirement_adjustments_audit.sql` + SQL correctivo de `9f35903` ejecutados en Producción (`pvcjaxqcgiqlhjxkpbuk`); verificado `shift_requirement_adjustments` (`0` filas), `REVOKE INSERT/UPDATE/DELETE` y RPCs `adjust_ordinary_requirement_tx` / `revert_ordinary_requirement_tx`.
- **Despliegue y regularización productiva (`04/12/2026`):**
  - Respaldo previo de Producción verificado: `backup_prod_pvcjaxqcgiqlhjxkpbuk_20261204.json` (`3,004,043` bytes, SHA-256 `a09687952cb8dd890327f2e4871ccbe0e6949df4fa8b3daee73e7ce62dfc696e`).
  - Commit definitivo en `origin/main`: **`9f35903`** (`f2c765a..9f35903`, exclusivo del hotfix, sin cambios de H.3).
  - Regularización idempotente de Jorge Price (`2026-12-06`): encolado `timeoff_upsert` (`71e8a431-0e67-4e25-9581-61c860dba308`, `idempotency_key: 3484b2b83b6e39acbc44ae6e90f040c5d2794f7e5e5d69e2243fd619c75a84c8`, `status: pending`, `alreadyQueued=true` en segunda lectura), conservando `status = 'scheduled'`, `operational_leave_paid = true`, motivo `'Blue cancela camion nocturno'` y `attendance_records` sin incidencias.
  - Pendiente únicamente confirmar/ejecutar *Redeploy* en Dokploy sobre `main` (`9f35903`) y validar visualmente `/shifts/daily?date=2026-12-06` en la URL productiva.

---

## 23. PROYECTO 1 — Licencias Médicas (Pendiente de evaluación y diseño funcional — No constituye autorización de implementación)

- Registro centralizado por Recursos Humanos en HRM.
- Validación de duplicidades, fechas y folios.
- Respaldo documental privado.
- Sincronización automática de permisos con GeoVictoria.
- Notificación automática a Operaciones.
- Conservación de los turnos originales durante las ausencias.
- Bloqueo de disponibilidad operacional.
- Corrección de las validaciones de jornada y descansos durante licencias médicas.
- Historial y trazabilidad.
- Evaluar posteriormente la integración con Outlook e IMED para generar borradores de licencias sujetos a confirmación de RRHH.

---

## 24. ORDEN ESTRATÉGICO DEFINITIVO DE PROYECTOS Y ALCANCE FUTURO

Orden definitivo aprobado por Administración (`04/12/2026`):
1. Modernización de Recursos Humanos.
2. GeoVictoria y Control de Asistencia.
3. Documentación laboral y firma electrónica.
4. Sistema de Remuneraciones.
5. Previred, finiquitos y Libro de Remuneraciones Electrónico.
6. Modernización integral UX/UI de HRM (anterior Proyecto 7).
7. Reemplazo definitivo de Defontana RRHH (anterior Proyecto 6).

### PROYECTO 6 — Modernización integral UX/UI de HRM (Pendiente — No iniciar dentro de H.3 salvo correcciones específicas solicitadas)

- Alcance para perfiles `ADMIN`, `RRHH`, `SUPERVISOR` y `USER / Mi Turno` en escritorio, celular y tablet (navegación, dashboards, formularios, tablas, modales, identidad visual, usabilidad, rendimiento, accesibilidad y consistencia visual).
- Mantener una arquitectura centralizada reutilizando backend, base de datos, autenticación y permisos aprobados.

### PROYECTO 7 — Reemplazo definitivo de Defontana RRHH (Pendiente de evaluación y diseño funcional)

---

## 25. PROYECTO CORPORATIVO INDEPENDIENTE (Fuera del alcance tecnológico de HRM)

- **Actualización de la Política Corporativa de Ausencias, Faltas y Disciplina de Grupo Minerquim** (política corporativa, actualización del RIOHS, procedimiento y facultades para supervisores, bono de responsabilidad, reglas de asistencia/atrasos/omisiones/licencias/HE/feriados, procedimiento disciplinario, formatos, infografías y toma de conocimiento).
- No desarrollar documentos normativos en esta etapa; no activar consecuencias laborales improcedentes por falta de formalización normativa.

---
