-- =====================================================================================================
-- HRM Fase 1A — 18: Estado de cuenta asociada a MARCELA en producción (SOLO LECTURA, correo enmascarado)
-- NO modifica, desactiva ni elimina cuentas.
-- =====================================================================================================
BEGIN TRANSACTION READ ONLY;

SELECT
  u.id AS auth_user_id,
  left(split_part(coalesce(u.email, ''), '@', 1), 2) || '***@' || split_part(coalesce(u.email, ''), '@', 2) AS correo_enmascarado,
  (u.banned_until IS NOT NULL AND u.banned_until > now()) AS bloqueado_en_auth,
  u.last_sign_in_at::date AS ultimo_ingreso,
  p.id IS NOT NULL AS tiene_perfil_public_users,
  p.role AS rol_public_users
FROM auth.users u
LEFT JOIN public.users p ON p.id = u.id
WHERE u.email ILIKE '%marcela%'
   OR p.email ILIKE '%marcela%'
ORDER BY u.created_at;

ROLLBACK;
