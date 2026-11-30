-- Corrige a concessão inicial da 0053. O titular recebe todas as chaves pelo resolvedor.
WITH form_permissions(keys) AS (
  VALUES (ARRAY['forms.access', 'forms.create', 'forms.edit', 'forms.delete']::text[])
)
UPDATE account_members AS member
SET permissions = ARRAY(
      SELECT permission.key
      FROM unnest(member.permissions) WITH ORDINALITY AS permission(key, position)
      WHERE array_position(form_permissions.keys, permission.key) IS NULL
      ORDER BY permission.position
    ),
    version = member.version + 1,
    updated_at = now()
FROM accounts AS account CROSS JOIN form_permissions
WHERE account.id = member.account_id
  AND (member.role_label = 'OWNER'
    OR (member.role_label = 'MANAGER' AND member.user_id = account.owner_user_id))
  AND member.permissions && form_permissions.keys;
