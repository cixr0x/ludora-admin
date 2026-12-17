-- $1 is the reviewed JSON manifest of pending Devir México covers to repair.
with repair_rows as (
    select *
    from jsonb_to_recordset($1::jsonb) as repair(
        id bigint,
        source_url text,
        old_image_url text,
        new_image_url text,
        last_updated timestamptz,
        store_active boolean
    )
)
update public.store_items as listing
set image_url = repair.new_image_url,
    store_active = true,
    item_id = null,
    is_boardgame_confirmed = false,
    match_source = '',
    matched_bgg_id = null,
    matched_name = '',
    match_score = null,
    match_reasons = '[]'::jsonb,
    match_payload = '{}'::jsonb,
    auto_list_result = null,
    matched_at = null,
    processed_at = null,
    processing_error = '',
    last_updated = now()
from repair_rows as repair
join public.stores as store on store.id = 111 and store.canonical_domain = 'devir.mx'
where listing.id = repair.id
  and listing.store_id = store.id
  and listing.source_url = repair.source_url
  and listing.image_url = repair.old_image_url
  and listing.image_url <> repair.new_image_url
  and listing.last_updated = repair.last_updated
  and listing.store_active = repair.store_active
  and listing.listing_status = 'PENDING'
  and listing.is_boardgame
  and listing.match_source in ('', 'LOCAL', 'BGG', 'NONE')
  and (
      listing.store_active or (
          listing.id = 186500
          and listing.processing_error = 'timeout exceeded when trying to connect'
          and listing.source_url_origin is null
          and not exists (
              select 1
              from public.store_items as representative
              where representative.store_id = listing.store_id
                and representative.source_url = listing.source_url
                and representative.id <> listing.id
                and representative.store_active
          )
      )
  )
  and not exists (
      select 1
      from public.store_item_additional_items as association
      where association.store_item_id = listing.id
  )
returning listing.id, listing.store_active;
