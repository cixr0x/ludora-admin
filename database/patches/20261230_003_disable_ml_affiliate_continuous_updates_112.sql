UPDATE public.stores
SET update_active = false, updated_at = now()
WHERE id = 112
  AND platform = 'ml_affiliate'
  AND active AND discovery_active AND update_active
RETURNING id, platform, active, discovery_active, update_active;
