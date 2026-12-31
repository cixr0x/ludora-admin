BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.stores
    ADD COLUMN item_discovery_url text;

UPDATE public.stores
SET item_discovery_url = 'https://www.amazon.com.mx/stores/page/CB25CE1B-CD1F-4443-8F12-10A22247E24D',
    updated_at = now()
WHERE id = 11
  AND platform = 'amazon';

COMMIT;
