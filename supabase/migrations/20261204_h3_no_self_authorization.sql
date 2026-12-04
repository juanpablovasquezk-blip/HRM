-- =============================================================================
-- PROYECTO 2 (Complemento H.3 — Prohibición de Autoautorizaciones)
-- Segregación de funciones a nivel de base de datos / RLS / RPC
-- =============================================================================

CREATE OR REPLACE FUNCTION public.enforce_no_supervisor_self_authorization()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
  v_actor_personnel uuid;
BEGIN
  v_role := public.current_app_role();
  IF v_role = 'SUPERVISOR' THEN
    v_actor_personnel := public.current_personnel_id();
    IF v_actor_personnel IS NOT NULL AND NEW.personnel_id = v_actor_personnel THEN
      IF TG_TABLE_NAME = 'attendance_records' THEN
        IF (
          COALESCE(NEW.authorized_tardiness_minutes, 0) > COALESCE(OLD.authorized_tardiness_minutes, 0)
          OR (NEW.early_exit_authorized = true AND COALESCE(OLD.early_exit_authorized, false) = false)
          OR NEW.incident_type IN (
            'attended_no_punch',
            'medical_attention_receipt',
            'justified_absence',
            'device_or_system_failure',
            'transport_delay',
            'authorized_tardiness'
          )
        ) THEN
          RAISE EXCEPTION 'No puedes autorizar incidencias correspondientes a tu propia asistencia. Esta gestión debe ser realizada por Administración o Recursos Humanos.'
            USING ERRCODE = '42501';
        END IF;
      ELSIF TG_TABLE_NAME = 'absence_justification_requests' THEN
        IF NEW.status IN ('validated', 'partially_validated') THEN
          RAISE EXCEPTION 'No puedes autorizar incidencias correspondientes a tu propia asistencia. Esta gestión debe ser realizada por Administración o Recursos Humanos.'
            USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_no_self_auth_attendance ON public.attendance_records;
CREATE TRIGGER trg_no_self_auth_attendance
  BEFORE UPDATE ON public.attendance_records
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_no_supervisor_self_authorization();

DROP TRIGGER IF EXISTS trg_no_self_auth_justifications ON public.absence_justification_requests;
CREATE TRIGGER trg_no_self_auth_justifications
  BEFORE UPDATE ON public.absence_justification_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_no_supervisor_self_authorization();
