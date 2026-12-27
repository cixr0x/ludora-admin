BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.store_items
    ADD COLUMN identity_sku text,
    ADD CONSTRAINT store_items_identity_sku_check CHECK (
        identity_sku IS NULL OR (
            btrim(identity_sku) <> ''
            AND identity_sku = btrim(identity_sku)
            AND identity_sku = store_sku
        )
    );

DROP INDEX public.store_items_discovery_url_pair_uidx;
DROP INDEX public.store_items_active_target_uidx;

CREATE UNIQUE INDEX store_items_discovery_url_pair_uidx
    ON public.store_items (store_id, coalesce(source_url_origin, ''), source_url, coalesce(identity_sku, ''));

CREATE UNIQUE INDEX store_items_active_target_uidx
    ON public.store_items (store_id, source_url, coalesce(identity_sku, ''))
    WHERE store_id IS NOT NULL AND store_active = true AND listing_status <> 'REJECTED';

COMMIT;
