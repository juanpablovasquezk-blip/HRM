-- =============================================================================
-- Hotfix: Persistencia estructurada de entrada/salida acreditadas en rectificación
-- Preserva marcaciones originales (actual_entry_at / actual_exit_at) y auditoría.
-- =============================================================================

ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS rectified_entry_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS rectified_exit_at timestamptz NULL;
