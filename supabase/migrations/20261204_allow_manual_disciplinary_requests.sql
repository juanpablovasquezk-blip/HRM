-- Permitir solicitudes manuales de amonestación (source_origin = 'manual_request')
-- aun cuando la emisión automática de cartas (auto_warning_letters_enabled) esté desactivada.
CREATE OR REPLACE FUNCTION public.enforce_disciplinary_letters_security()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user NOT IN ('postgres', 'supabase_admin')
       AND COALESCE(NEW.source_origin, '') <> 'manual_request'
       AND NOT public.gv_auto_warning_letters_enabled() THEN
      RAISE EXCEPTION 'La emisión automática de cartas de amonestación está desactivada' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  v_role := public.current_app_role();
  IF v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR') THEN
    RAISE EXCEPTION 'Rol no autorizado para actualizar cartas de amonestación' USING ERRCODE = '42501';
  END IF;

  IF NEW.personnel_id IS DISTINCT FROM OLD.personnel_id
     OR NEW.trigger_type IS DISTINCT FROM OLD.trigger_type
     OR NEW.operational_period IS DISTINCT FROM OLD.operational_period
     OR NEW.event_dates IS DISTINCT FROM OLD.event_dates
     OR NEW.summary_reason IS DISTINCT FROM OLD.summary_reason
     OR NEW.source_origin IS DISTINCT FROM OLD.source_origin
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Campos inmutables en carta de amonestación' USING ERRCODE = '42501';
  END IF;

  IF v_role = 'SUPERVISOR' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NEW.status NOT IN ('delivered_physical', 'signed_by_worker', 'worker_refused', 'dt_submitted') THEN
      RAISE EXCEPTION 'SUPERVISOR no puede aprobar/firmar/anular cartas de amonestación' USING ERRCODE = '42501';
    END IF;
    IF NEW.management_signed_by IS DISTINCT FROM OLD.management_signed_by
       OR NEW.management_signed_at IS DISTINCT FROM OLD.management_signed_at
       OR NEW.management_signature_hash IS DISTINCT FROM OLD.management_signature_hash THEN
      RAISE EXCEPTION 'SUPERVISOR no puede firmar por Gerencia' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
