-- =============================================================================
-- PROYECTO 2 (Ronda 2 H.3 - Bloque C.1 & C.6)
-- Maestro operacional de clientes y soporte de salidas anticipadas / todos los min
-- =============================================================================

ALTER TABLE public.attendance_clients
  ADD COLUMN IF NOT EXISTS enabled_for_early_exits boolean NOT NULL DEFAULT false;

ALTER TABLE public.early_exit_authorizations
  ADD COLUMN IF NOT EXISTS all_minutes boolean NOT NULL DEFAULT false;

UPDATE public.attendance_clients
SET enabled_for_extensions = true,
    enabled_for_early_exits = true,
    requires_shift_selection = true,
    is_active = true
WHERE upper(trim(name)) = 'BLUE EXPRESS';

UPDATE public.attendance_clients
SET enabled_for_extensions = true,
    enabled_for_early_exits = true,
    requires_shift_selection = false,
    is_active = true
WHERE upper(trim(name)) IN ('DHL', 'FEDEX');

UPDATE public.attendance_clients
SET enabled_for_extensions = false,
    enabled_for_early_exits = false,
    requires_shift_selection = false
WHERE upper(trim(name)) = 'AEROPUERTO';
