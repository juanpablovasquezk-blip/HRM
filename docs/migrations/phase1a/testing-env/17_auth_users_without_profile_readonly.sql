-- =====================================================================================================
-- HRM Fase 1A — 17: Auth users SIN registro válido en public.users (SOLO LECTURA)
-- No crea perfiles, no cambia roles, no desactiva cuentas, no modifica datos.
-- Devuelve únicamente identificadores técnicos y la categoría del problema (sin correos completos, sin
-- contraseñas, sin tokens, sin metadatos). El correo se enmascara (primeras 2 letras + dominio).
-- Ejecución: psql -v ON_ERROR_STOP=1 -f 17_auth_users_without_profile_readonly.sql
-- =====================================================================================================
BEGIN TRANSACTION READ ONLY;

WITH a AS (
  SELECT u.id, u.created_at, u.last_sign_in_at, u.email,
         (u.banned_until IS NOT NULL AND u.banned_until > now()) AS banned
  FROM auth.users u
),
j AS (
  SELECT a.*, p.id AS profile_id, p.role AS profile_role
  FROM a
  LEFT JOIN public.users p ON p.id = a.id
)
SELECT
  j.id AS auth_user_id,
  CASE
    WHEN j.profile_id IS NULL THEN 'SIN_PERFIL'
    WHEN j.profile_role IS NULL OR btrim(j.profile_role::text) = '' THEN 'PERFIL_SIN_ROL'
    WHEN upper(btrim(j.profile_role::text)) NOT IN ('ADMIN','HR','SUPERVISOR','SAFETY_OFFICER','AIRPORT_ASSISTANT','ASSISTANT','USER') THEN 'ROL_NO_RECONOCIDO'
  END AS problema,
  left(split_part(coalesce(j.email, ''), '@', 1), 2) || '***@' || split_part(coalesce(j.email, ''), '@', 2) AS correo_enmascarado,
  j.created_at::date AS creado,
  j.last_sign_in_at::date AS ultimo_ingreso,
  j.banned AS bloqueado_en_auth,
  EXISTS (SELECT 1 FROM public.personnel pe WHERE pe.user_id = j.id OR lower(pe.email) = lower(j.email)) AS tiene_ficha_personal
FROM j
WHERE j.profile_id IS NULL
   OR j.profile_role IS NULL OR btrim(j.profile_role::text) = ''
   OR upper(btrim(j.profile_role::text)) NOT IN ('ADMIN','HR','SUPERVISOR','SAFETY_OFFICER','AIRPORT_ASSISTANT','ASSISTANT','USER')
ORDER BY j.created_at;

ROLLBACK;
