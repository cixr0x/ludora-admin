BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.store_items ADD COLUMN affiliate_link text;
GRANT SELECT (affiliate_link) ON TABLE public.store_items TO ludora_public_api;

COMMIT;
