-- Auditoría y reversibilidad atómica de ajustes operacionales de requerimientos diarios
CREATE TABLE IF NOT EXISTS public.shift_requirement_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  date date NOT NULL,
  area_id uuid NOT NULL REFERENCES public.areas(id) ON DELETE CASCADE,
  position_id uuid NOT NULL REFERENCES public.positions(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES public.shifts(id) ON DELETE CASCADE,
  previous_count integer NOT NULL,
  new_count integer NOT NULL,
  delta integer NOT NULL,
  reason text NOT NULL,
  adjusted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  adjusted_by_name text,
  reverted_at timestamptz,
  reverted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  revert_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shift_requirement_adjustments_date
  ON public.shift_requirement_adjustments (date, created_at DESC);

ALTER TABLE public.shift_requirement_adjustments ENABLE ROW LEVEL SECURITY;

REVOKE INSERT, UPDATE, DELETE ON public.shift_requirement_adjustments FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS shift_requirement_adjustments_select_ops ON public.shift_requirement_adjustments;
CREATE POLICY shift_requirement_adjustments_select_ops
  ON public.shift_requirement_adjustments
  FOR SELECT
  TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE OR REPLACE FUNCTION public.adjust_ordinary_requirement_tx(
  p_date date,
  p_area_id uuid,
  p_position_id uuid,
  p_shift_id uuid,
  p_delta integer,
  p_reason text,
  p_actor_user_id uuid,
  p_actor_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.shift_requirements%ROWTYPE;
  v_reason text;
  v_prev integer;
  v_next integer;
  v_adj_id uuid;
BEGIN
  v_reason := btrim(coalesce(p_reason, ''));
  IF v_reason = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Debe ingresar el motivo del ajuste de requerimiento.');
  END IF;

  IF p_delta IS NULL OR p_delta >= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'El ajuste de reducción debe ser un valor negativo válido.');
  END IF;

  SELECT * INTO v_req
  FROM public.shift_requirements
  WHERE date = p_date
    AND area_id = p_area_id
    AND position_id = p_position_id
    AND shift_id = p_shift_id
    AND is_extra = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Requerimiento ordinario no encontrado.');
  END IF;

  v_prev := coalesce(v_req.required_count, 0);
  v_next := greatest(0, v_prev + coalesce(p_delta, 0));
  IF v_next = v_prev THEN
    RETURN jsonb_build_object('ok', false, 'error', 'El requerimiento no presentó cambios.');
  END IF;

  IF v_next <= 0 THEN
    DELETE FROM public.shift_requirements WHERE id = v_req.id;
  ELSE
    UPDATE public.shift_requirements SET required_count = v_next WHERE id = v_req.id;
  END IF;

  INSERT INTO public.shift_requirement_adjustments (
    date, area_id, position_id, shift_id,
    previous_count, new_count, delta, reason,
    adjusted_by, adjusted_by_name
  ) VALUES (
    p_date, p_area_id, p_position_id, p_shift_id,
    v_prev, v_next, v_next - v_prev, v_reason,
    p_actor_user_id, p_actor_name
  ) RETURNING id INTO v_adj_id;

  RETURN jsonb_build_object('ok', true, 'adjustment_id', v_adj_id, 'previous_count', v_prev, 'new_count', v_next);
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_ordinary_requirement_tx(date, uuid, uuid, uuid, integer, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_ordinary_requirement_tx(date, uuid, uuid, uuid, integer, text, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.revert_ordinary_requirement_tx(
  p_adjustment_id uuid,
  p_actor_user_id uuid,
  p_revert_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_adj public.shift_requirement_adjustments%ROWTYPE;
  v_req public.shift_requirements%ROWTYPE;
  v_restore integer;
BEGIN
  SELECT * INTO v_adj
  FROM public.shift_requirement_adjustments
  WHERE id = p_adjustment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Registro de ajuste no encontrado.');
  END IF;

  IF v_adj.reverted_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Este ajuste ya fue revertido.');
  END IF;

  v_restore := greatest(1, abs(coalesce(v_adj.delta, 0)));

  SELECT * INTO v_req
  FROM public.shift_requirements
  WHERE date = v_adj.date
    AND area_id = v_adj.area_id
    AND position_id = v_adj.position_id
    AND shift_id = v_adj.shift_id
    AND is_extra = false
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.shift_requirements
    SET required_count = coalesce(v_req.required_count, 0) + v_restore
    WHERE id = v_req.id;
  ELSE
    INSERT INTO public.shift_requirements (date, area_id, position_id, shift_id, required_count, is_extra)
    VALUES (v_adj.date, v_adj.area_id, v_adj.position_id, v_adj.shift_id, v_restore, false);
  END IF;

  UPDATE public.shift_requirement_adjustments
  SET
    reverted_at = now(),
    reverted_by = p_actor_user_id,
    revert_reason = coalesce(nullif(btrim(coalesce(p_revert_reason, '')), ''), 'Reversión manual desde Planificación Diaria')
  WHERE id = p_adjustment_id;

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.revert_ordinary_requirement_tx(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revert_ordinary_requirement_tx(uuid, uuid, text) TO service_role;
