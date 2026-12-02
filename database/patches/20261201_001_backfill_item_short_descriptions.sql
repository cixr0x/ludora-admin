-- Run only through the backfill CLI with an approved batch. $1 is the staged
-- JSON array and $2 requires active_item.has_approved_listing when true.
WITH staged AS (
    SELECT *
    FROM jsonb_to_recordset($1::jsonb) AS staged_row(
        item_id bigint,
        expected_short_description text,
        canonical_name text,
        canonical_name_es text,
        description text,
        description_es text,
        source_store_item_id bigint,
        store_descriptions jsonb,
        short_description text
    )
)
UPDATE public.items AS item
SET short_description = staged.short_description,
    updated_at = now()
FROM staged
WHERE item.id = staged.item_id
  AND staged.item_id IN (SELECT item_id FROM staged GROUP BY item_id HAVING count(*) = 1)
  AND ROW(item.short_description, item.canonical_name, item.canonical_name_es, item.description, item.description_es)
      IS NOT DISTINCT FROM
      ROW(staged.expected_short_description, staged.canonical_name, staged.canonical_name_es, staged.description, staged.description_es)
  AND (NOT $2::boolean OR EXISTS (
      SELECT 1
      FROM public.active_item AS active
      WHERE active.id = item.id AND active.has_approved_listing
  ))
  AND (staged.source_store_item_id IS NULL OR staged.store_descriptions = (
      SELECT jsonb_object_agg(listing.id::text, listing.description)
      FROM (
          SELECT store_item.id, store_item.description
          FROM public.store_items AS store_item
          WHERE store_item.item_id = item.id
            AND store_item.listing_status = 'LISTED'
            AND store_item.description IS NOT NULL
            AND store_item.id <= staged.source_store_item_id
          FOR SHARE
      ) AS listing
  ))
RETURNING item.id::text AS id;
