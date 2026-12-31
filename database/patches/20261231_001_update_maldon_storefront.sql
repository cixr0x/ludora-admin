BEGIN;

UPDATE public.stores
SET website_url = 'https://tienda.juegosmaldon.mx/',
    canonical_domain = 'tienda.juegosmaldon.mx',
    updated_at = now()
WHERE id = 88
  AND website_url = 'https://juegosmaldon.mx/'
  AND canonical_domain = 'juegosmaldon.mx'
RETURNING id, name, website_url, canonical_domain, platform;

COMMIT;
