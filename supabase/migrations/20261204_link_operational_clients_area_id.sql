-- =============================================================================
-- Hotfix: Vinculación por identificador único (area_id) entre clientes
-- operacionales y áreas del planificador (p. ej. "Blue Express" -> "BlueExpress"),
-- sin renombrar áreas existentes ni modificar roles publicados.
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_attendance_clients_area_id
  ON public.attendance_clients (area_id);

UPDATE public.attendance_clients c
SET
  area_id = a.id,
  updated_at = now()
FROM public.areas a
WHERE c.area_id IS NULL
  AND lower(regexp_replace(trim(c.name), '\s+', '', 'g')) =
      lower(regexp_replace(trim(a.name), '\s+', '', 'g'));
