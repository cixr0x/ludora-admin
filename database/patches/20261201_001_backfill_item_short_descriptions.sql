-- Run only through the backfill CLI with an approved batch. $1 is the staged
-- JSON array and $2 requires active_item.has_approved_listing when true.
WITH staged AS (
    SELECT *
    FROM jsonb_to_recordset($1::jsonb) AS staged_row(
        item_id bigint,
        source_store_item_id bigint,
        source_fingerprint text,
        short_description text
    )
), whitespace AS (
    SELECT U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF' AS characters
)
UPDATE public.items AS item
SET short_description = staged.short_description,
    updated_at = now()
FROM staged
CROSS JOIN whitespace
WHERE item.id = staged.item_id
  AND staged.item_id IN (SELECT item_id FROM staged GROUP BY item_id HAVING count(*) = 1)
  AND nullif(btrim(item.short_description, whitespace.characters), '') IS NULL
  AND btrim(staged.short_description, whitespace.characters) <> ''
  AND char_length(staged.short_description) <= 160
  AND staged.short_description !~ U&'[\000A\000B\000C\000D\0085\2028\2029]'
  AND (NOT $2::boolean OR EXISTS (
      SELECT 1
      FROM public.active_item AS active
      WHERE active.id = item.id AND active.has_approved_listing
  ))
  AND EXISTS (
      SELECT 1
      FROM (
          SELECT
              CASE WHEN nullif(btrim(item.canonical_name_es, whitespace.characters), '') IS NOT NULL
                  THEN item.canonical_name_es ELSE item.canonical_name END AS title,
              nullif(btrim(item.description_es, whitespace.characters), '') AS item_es,
              nullif(btrim(item.description, whitespace.characters), '') AS item_original
      ) AS fields
      LEFT JOIN LATERAL (
          SELECT store_item.id, nullif(btrim(store_item.description, whitespace.characters), '') AS description
          FROM public.store_items AS store_item
          WHERE fields.item_es IS NULL AND fields.item_original IS NULL
            AND store_item.item_id = item.id
            AND store_item.listing_status = 'LISTED'
            AND nullif(btrim(store_item.description, whitespace.characters), '') IS NOT NULL
          ORDER BY store_item.id
          LIMIT 1
          FOR SHARE OF store_item
      ) AS fallback ON true
      WHERE fallback.id IS NOT DISTINCT FROM staged.source_store_item_id
        AND coalesce(fields.item_es, fields.item_original, fallback.description) IS NOT NULL
        AND encode(sha256(convert_to(jsonb_build_array(
            fields.title,
            CASE WHEN fields.item_es IS NOT NULL THEN 'item_es'
                 WHEN fields.item_original IS NOT NULL THEN 'item_original'
                 ELSE 'listed_store' END,
            fallback.id::text,
            coalesce(fields.item_es, fields.item_original, fallback.description)
        )::text, 'UTF8')), 'hex') = staged.source_fingerprint
  )
RETURNING item.id::text AS id;
