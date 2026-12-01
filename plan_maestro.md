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

3. **Integración GeoVictoria y Permiso Operacional Pagado (`-12`) (Validado en PG 17 local y en HRM Testing `pxtsmwxeyruabdottqnl` — 1/1 E2E aprobada, 0 fallos; listo para despliegue productivo):**
   - Migración aditiva `supabase/migrations/20261201_geovictoria_operational_leave_and_export_logs.sql`: columnas `operational_leave_paid`, `operational_leave_reason`, `operational_leave_by`, `operational_leave_at`, `geov_roster_downloaded_at`, `geov_roster_exported_hash`, tabla `geovictoria_export_logs` (con RLS `ADMIN`/`HR`) y RPCs transaccionales `grant_operational_paid_leave_tx` / `revoke_operational_paid_leave_tx` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, exclusivas `service_role`).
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

1. **Integración GeoVictoria — Estado de despliegue productivo:**
   - **Validación en HRM Testing (`pxtsmwxeyruabdottqnl`):** completada (`1/1` E2E aprobada, `0` fallos) con almacén DPAPI del SO en `scripts/hrm-testing-session.ps1`.
   - **Código en `main`:** integrado y publicado en GitHub (derivado de `9ed370f`, preservando `465e915` y mejoras operacionales previas; Autodeploy desactivado).
   - **Migración aditiva compatible con app previa:** `supabase/migrations/20261201_geovictoria_operational_leave_and_export_logs.sql` agrega columnas con valores por defecto seguros (`DEFAULT false` / `NULL`), tabla `geovictoria_export_logs` y RPCs nuevos sin alterar lecturas/escrituras de la versión actualmente en producción.
   - **Pendiente de ejecución manual:** ejecutar SQL en Supabase Producción (+ `NOTIFY pgrst, 'reload schema';`) y lanzar **Redeploy** manual en Dokploy.
   - **Procedimiento de recuperación (Rollback controlado):**
     1. En Dokploy: revertir/replegar al commit previo `465e915`.
     2. En Supabase Producción (solo si fuera necesario retirar objetos nuevos, sin pérdida de datos históricos):
        ```sql
        DROP FUNCTION IF EXISTS public.grant_operational_paid_leave_tx(uuid, uuid, text);
        DROP FUNCTION IF EXISTS public.revoke_operational_paid_leave_tx(uuid, uuid, text);
        -- Opcional solo si no se requiere conservar historial de exportaciones ni columnas nuevas:
        -- DROP TABLE IF EXISTS public.geovictoria_export_logs;
        -- ALTER TABLE public.shift_assignments DROP COLUMN IF EXISTS operational_leave_paid, DROP COLUMN IF EXISTS operational_leave_reason, DROP COLUMN IF EXISTS operational_leave_by, DROP COLUMN IF EXISTS operational_leave_at, DROP COLUMN IF EXISTS geov_roster_downloaded_at, DROP COLUMN IF EXISTS geov_roster_exported_hash;
        NOTIFY pgrst, 'reload schema';
        ```
   - Confirmar con GeoVictoria la regla de imputación requerida para turnos nocturnos que atraviesan medianoche (`NS 22`, `AM 00`).
   - Revisión administrativa de cancelaciones históricas ordinarias (identificadas en el reporte de permisos, sin reclasificación automática).
   - Habilitación gradual de códigos restantes del catálogo (`-3` a `-11`, `-13`) según requerimiento operacional.

2. **Activación controlada de Roster `v2` (En revisión, bloqueado hasta aprobación expresa):**
   - `ROSTER-07`: confirmación formal de exención de domingos para régimen `4x4_noche`, validación en PostgreSQL aislado (`scripts/verify-roster07-isolated-pg.mjs`), `ROSTER_V2_PUBLISH_USER_ID` y migraciones `roster07-*` / `roster08-*`.
   - `ROSTER-09`: validación en vista previa real de dotación nocturna Blue Express `AM 00`.

---
