-- =============================================================================
-- Hotfix: Configuración operacional por identificadores únicos (area_id y
-- position_id) reutilizando attendance_clients y attendance_services:
-- - Blue Express: área BlueExpress, todos los cargos, requires_shift_selection = true
-- - DHL: área Bodegas, cargo Operador DHL, requires_shift_selection = false
-- - FedEx: área Bodegas, cargo Operador Fedex, requires_shift_selection = false
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_attendance_services_client_area_pos
  ON public.attendance_services (client_id, area_id, position_id)
  WHERE is_active = true;

-- 1. Vincular Blue Express -> área BlueExpress (sin restricción de cargo)
UPDATE public.attendance_clients c
SET
  area_id = a.id,
  requires_shift_selection = true,
  updated_at = now()
FROM public.areas a
WHERE lower(trim(c.name)) = 'blue express'
  AND lower(trim(a.name)) = 'blueexpress';

-- 2. Vincular DHL -> área Bodegas y cargo Operador DHL
UPDATE public.attendance_clients c
SET
  area_id = a.id,
  requires_shift_selection = false,
  updated_at = now()
FROM public.areas a
WHERE lower(trim(c.name)) = 'dhl'
  AND lower(trim(a.name)) = 'bodegas';

INSERT INTO public.attendance_services (client_id, name, area_id, position_id, is_active)
SELECT c.id, p.name, a.id, p.id, true
FROM public.attendance_clients c
JOIN public.areas a ON lower(trim(a.name)) = 'bodegas'
JOIN public.positions p ON lower(trim(p.name)) = 'operador dhl'
WHERE lower(trim(c.name)) = 'dhl'
ON CONFLICT (client_id, name) DO UPDATE
SET
  area_id = EXCLUDED.area_id,
  position_id = EXCLUDED.position_id,
  is_active = true;

-- 3. Vincular FedEx -> área Bodegas y cargo Operador Fedex
UPDATE public.attendance_clients c
SET
  area_id = a.id,
  requires_shift_selection = false,
  updated_at = now()
FROM public.areas a
WHERE lower(trim(c.name)) = 'fedex'
  AND lower(trim(a.name)) = 'bodegas';

INSERT INTO public.attendance_services (client_id, name, area_id, position_id, is_active)
SELECT c.id, p.name, a.id, p.id, true
FROM public.attendance_clients c
JOIN public.areas a ON lower(trim(a.name)) = 'bodegas'
JOIN public.positions p ON lower(trim(p.name)) = 'operador fedex'
WHERE lower(trim(c.name)) = 'fedex'
ON CONFLICT (client_id, name) DO UPDATE
SET
  area_id = EXCLUDED.area_id,
  position_id = EXCLUDED.position_id,
  is_active = true;
