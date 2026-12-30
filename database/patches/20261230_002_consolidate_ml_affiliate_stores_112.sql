BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $consolidate$
DECLARE
    urls CONSTANT text[] := ARRAY[
        'https://meli.la/2B34pkk', 'https://meli.la/2jgXzaj', 'https://meli.la/17wNe1v',
        'https://meli.la/2H7Esbq', 'https://meli.la/13ZQsCS'
    ];
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtext('ludora:item-discovery-coordinator'))
       OR NOT pg_try_advisory_xact_lock_shared(hashtext('ludora:store-item-update-coordinator')) THEN
        RAISE EXCEPTION 'Discovery or an exclusive update is running';
    END IF;

    PERFORM id FROM public.stores WHERE id BETWEEN 112 AND 116 ORDER BY id FOR UPDATE;
    IF (SELECT array_agg(website_url ORDER BY id) FROM public.stores
        WHERE id BETWEEN 112 AND 116 AND platform = 'ml_affiliate'
          AND active AND discovery_active AND update_active) IS DISTINCT FROM urls THEN
        RAISE EXCEPTION 'Expected the five original active Mercado Libre stores in order';
    END IF;

    PERFORM id FROM public.store_items WHERE store_id BETWEEN 112 AND 116 ORDER BY id FOR UPDATE;
    IF EXISTS (SELECT FROM public.job_store_item_discovery_log
               WHERE store_id BETWEEN 112 AND 116 AND completed_at IS NULL)
       OR EXISTS (SELECT FROM public.job_store_item_update_log
                  WHERE store_id BETWEEN 112 AND 116 AND completed_at IS NULL)
       OR EXISTS (SELECT FROM public.store_items
                  WHERE store_id BETWEEN 112 AND 116 AND update_lease_token IS NOT NULL) THEN
        RAISE EXCEPTION 'An affected store has an unfinished job or leased item';
    END IF;

    IF (SELECT count(*) <> 1068 OR count(DISTINCT source_url) <> 1068 OR count(DISTINCT store_sku) <> 948
               OR bool_or(store_sku !~ '^MLM[0-9]+$' OR identity_sku IS NOT NULL OR
                          source_url_origin IS DISTINCT FROM 'https://articulo.mercadolibre.com.mx/MLM-' || substr(store_sku, 4))
        FROM public.store_items WHERE store_id BETWEEN 112 AND 116)
       OR EXISTS (SELECT FROM public.store_items WHERE store_id BETWEEN 112 AND 116
                  GROUP BY store_sku HAVING count(*) > 2 OR count(DISTINCT store_id) <> count(*)
                  OR count(DISTINCT item_id) > 1 OR count(DISTINCT affiliate_link) > 1
                  OR count(DISTINCT matched_bgg_id) > 1)
       OR EXISTS (SELECT FROM public.store_item_additional_items AS m
                  JOIN public.store_items AS i ON i.id = m.store_item_id
                  WHERE i.store_id BETWEEN 112 AND 116) THEN
        RAISE EXCEPTION 'Unexpected Mercado Libre inventory or conflicting SKU metadata';
    END IF;

    -- Keep one original row per seller listing. A displaced 112 row takes its peer's old store.
    WITH ranked AS (
        SELECT id, max(store_id) OVER (PARTITION BY store_sku) AS peer,
               row_number() OVER (PARTITION BY store_sku ORDER BY
                   store_active DESC, (listing_status = 'LISTED') DESC,
                   (affiliate_link IS NOT NULL) DESC, (item_id IS NOT NULL) DESC,
                   is_boardgame_confirmed DESC NULLS LAST,
                   CASE WHEN listing_status = 'LISTED' THEN availability = 'unavailable' END ASC NULLS LAST,
                   CASE WHEN listing_status = 'LISTED' THEN last_seen_at END DESC NULLS LAST,
                   (store_id = 112) DESC, id) AS position
        FROM public.store_items WHERE store_id BETWEEN 112 AND 116
    )
    UPDATE public.store_items AS i
    SET store_id = CASE WHEN r.position = 1 THEN 112 WHEN i.store_id = 112 THEN r.peer ELSE i.store_id END,
        store_active = i.store_active AND r.position = 1
    FROM ranked AS r
    WHERE i.id = r.id AND (r.position > 1 OR i.store_id <> 112);

    UPDATE public.stores SET website_url = array_to_string(urls, ', '), updated_at = now() WHERE id = 112;
    UPDATE public.stores SET active = false, discovery_active = false, update_active = false, updated_at = now()
    WHERE id BETWEEN 113 AND 116;

    IF (SELECT count(*) <> 948 OR count(DISTINCT store_sku) <> 948
               OR count(*) FILTER (WHERE store_active) <> 940
               OR count(*) FILTER (WHERE listing_status = 'LISTED') <> 241
               OR count(item_id) <> 279 OR count(affiliate_link) <> 197
        FROM public.store_items WHERE store_id = 112)
       OR (SELECT count(*) FROM public.store_items WHERE store_id BETWEEN 113 AND 116) <> 120
       OR EXISTS (
           SELECT FROM public.store_items AS a
           LEFT JOIN public.store_items AS w ON w.store_id = 112 AND w.store_sku = a.store_sku
           WHERE a.store_id BETWEEN 113 AND 116
             AND (a.store_active OR w.id IS NULL
                  OR (a.listing_status = 'LISTED' AND w.listing_status <> 'LISTED')
                  OR (a.item_id IS NOT NULL AND a.item_id IS DISTINCT FROM w.item_id)
                  OR (a.matched_bgg_id IS NOT NULL AND a.matched_bgg_id IS DISTINCT FROM w.matched_bgg_id)
                  OR (a.affiliate_link IS NOT NULL AND a.affiliate_link IS DISTINCT FROM w.affiliate_link))
       ) THEN
        RAISE EXCEPTION 'Unexpected consolidated counts or loss of a mapping or affiliate link';
    END IF;
END;
$consolidate$;

COMMIT;
