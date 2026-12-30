import { Router } from 'express';

import type { BggItemImporter } from '../bgg/bggItemImporter.js';
import { parseBggThingResponse } from '../bgg/bggParser.js';
import { BGG_CACHE_REQUEST_TYPES } from '../bgg/bggTypes.js';
import type { Database, SessionDatabase } from '../db.js';
import {
  INVALID_SHORT_DESCRIPTION_CHARACTERS,
  MAX_GENERATED_SHORT_DESCRIPTION_LENGTH,
  normalizeGeneratedShortDescription
} from '../descriptionGeneration/descriptionGenerationService.js';
import { prepareCatalogImageHash, type CatalogImageHasher } from '../catalogImageHash.js';
import type { ItemMatchingService, ManualAiItemMatchResult } from '../itemMatching/itemMatchingService.js';
import {
  hasMissingProductDetails,
  type ProductDetails,
  type ProductDetailsEnrichmentService,
  type ProductDetailsExtractionResult
} from '../productDetailsExtraction/productDetailsExtractionService.js';
import { createTraceLoggerFromHeaders } from '../trace.js';
import { parsePagination } from './pagination.js';
import { storeSelect, storeWebsiteUrl } from './stores.js';
import { buildTableWhere, columnSql, integerRangeSql, parseTableSort, type TableQueryConfig } from './tableFilters.js';

const bggCacheRequestTypesSql = `array[${BGG_CACHE_REQUEST_TYPES.map((type) => `'${type}'`).join(', ')}]`;
const automatedMatchRequestIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_PENDING_AUTOMATED_MATCHES = 1024;
const MAX_COMPLETED_AUTOMATED_MATCHES = 4096;
// Cover Discovery's four 180-second socket timeouts and retry delays.
const COMPLETED_AUTOMATED_MATCH_TTL_MS = 15 * 60_000;

function bggThingMetadataJoin(itemAlias: 'item_record' | 'updated_item'): string {
  return `
    left join lateral (
      select raw_xml, parsed_json
      from bgg_thing_cache
      where not ${itemAlias}.is_version
        and bgg_id = ${itemAlias}.bgg_id
        and request_type = any(${bggCacheRequestTypesSql})
        and (parsed_json ? 'alternateNames' or raw_xml ~ '<item[[:space:]>]')
      order by array_position(${bggCacheRequestTypesSql}, request_type)
      limit 1
    ) thing_cache on true
  `;
}

type StoreCandidateInput = {
  canonical_domain: string;
  city: string;
  confidence: number;
  country: string;
  evidence: string[];
  facebook_url: string;
  instagram_url: string;
  state: string;
  store_logo: string;
  store_name: string;
  website_url: string;
};

type StoreInput = {
  active: boolean | null;
  canonical_domain: string;
  city: string;
  country: string;
  discovery_active: boolean | null;
  facebook_url: string;
  instagram_url: string;
  logo_url: string;
  name: string;
  platform: string;
  state: string;
  status: string;
  update_active: boolean | null;
  website_url: string;
};

type FrontPageCategoryInput = {
  category_id: number;
  category_type: 'category' | 'family' | 'mechanic';
  order: number;
  title: string;
};

type ItemCandidateInput = {
  affiliate_link?: string | null;
  availability: string;
  availability_source: string;
  category_confidence: number | null;
  classification_reasons: string;
  currency: string;
  description: string;
  image_url: string;
  is_boardgame: boolean;
  is_boardgame_confirmed: boolean;
  item_id: number | null;
  item_type: string;
  language: string;
  language_evidence: string;
  language_source: string;
  match_payload: string;
  match_reasons: string;
  match_score: number | null;
  match_source: string;
  matched_bgg_id: number | null;
  matched_name: string;
  max_minutes: number | null;
  max_players: number | null;
  min_age: number | null;
  min_minutes: number | null;
  min_players: number | null;
  original_title: string;
  price: number | null;
  price_source: string;
  processing_error: string;
  publisher: string;
  raw_payload: string;
  raw_price: string;
  source_listing_url: string;
  source_url: string;
  listing_status: string;
  store_id: number | null;
  store_sku: string;
  title: string;
};

type ItemInput = {
  bgg_id: number | null;
  bgg_url: string;
  canonical_name: string;
  canonical_name_es: string;
  complexity: number | null;
  description: string;
  description_es: string;
  generated_short_description?: string;
  image_url: string;
  image_url_es: string;
  item_type: string;
  max_minutes: number | null;
  max_players: number | null;
  min_age: number | null;
  min_minutes: number | null;
  min_players: number | null;
  normalized_name: string;
  normalized_name_es: string;
  parent_item_id: number | null;
  rating: number | null;
  short_description?: string | null;
  status: string;
  weight: number | null;
  year_published: number | null;
};

type CoverImageField = 'image_url' | 'image_url_es';

type ItemRelationshipInput = {
  direction: 'incoming' | 'outgoing';
  link_type: string;
  related_item_id: number;
  source: string;
  source_ref: string;
};

const storeCandidateSelect = `
  id, store_name, canonical_domain, website_url, instagram_url,
  facebook_url, city, state, country, store_logo, status, confidence,
  source_queries, evidence, first_seen_at, last_seen_at
`;

// Serialize target changes with discovery's per-store check for mixed identity modes.
async function withDiscoveryLock<T>(
  database: Database, storeId: number | null, write: (db: Database) => Promise<T>
): Promise<T> {
  const pool = database as Partial<SessionDatabase>;
  if (!pool.withSession || storeId === null) return write(database);
  return pool.withSession(async session => {
    await session.query('begin');
    try {
      await session.query('select pg_advisory_xact_lock(hashtext($1))', [`ludora:discovery-pairs:${storeId}`]);
      const result = await write(session);
      await session.query('commit');
      return result;
    } catch (error) {
      try { await session.query('rollback'); } catch { await session.close?.(); }
      throw error;
    }
  });
}

const itemCandidateSelect = `
  id, store_id, source_url, source_listing_url, affiliate_link, title, original_title, publisher, description,
  item_id, item_type, min_players, max_players, min_minutes, max_minutes,
  min_age, language, language_source, language_evidence, image_url, listing_status,
  raw_price, price, price_source, currency, availability, availability_source,
  store_sku, raw_payload, is_boardgame, is_boardgame_confirmed, category_confidence,
  classification_reasons, match_source,
  matched_bgg_id, matched_name, match_score, match_reasons, match_payload,
  auto_list_result, matched_at, processed_at, processing_error, last_seen_at, last_updated, refreshed_date,
  source_url_origin, store_active, identity_sku,
  (select s.name from stores s where s.id = store_id) as store_name
`;

const itemSelect = `
  id, canonical_name, normalized_name, canonical_name_es, normalized_name_es,
  item_type, is_accessory, is_rpg, parent_item_id, bgg_id, bgg_url, is_version, version_of, bgg_last_sync_at,
  year_published, rating, weight, description, description_es, short_description,
  owned, language_dependence, min_players, max_players,
  min_minutes, max_minutes, complexity, min_age, image_url, image_url_es, status,
  created_at, updated_at
`;

const itemLinkedCandidateSelect = `
  dic.id, dic.store_id, s.name as store_name, s.canonical_domain as store_domain,
  dic.source_url, dic.source_listing_url, dic.title, dic.original_title, dic.publisher,
  dic.description, dic.item_id, dic.item_type, dic.min_players, dic.max_players,
  dic.language, dic.image_url, dic.listing_status, dic.raw_price, dic.price, dic.currency,
  dic.availability, dic.match_source, dic.match_score,
  dic.last_seen_at, dic.last_updated, dic.source_url_origin, dic.store_active
`;

const itemRelationshipSelect = `
  ir.id, ir.item_a_id, ir.link_type, ir.item_b_id, ir.source, ir.source_ref, ir.created_at,
  case when ir.item_a_id = $1::bigint then 'outgoing' else 'incoming' end as direction,
  related_item.id as related_item_id,
  related_item.canonical_name as related_item_name,
  related_item.canonical_name_es as related_item_name_es,
  related_item.item_type as related_item_type,
  related_item.bgg_id as related_item_bgg_id
`;

const unlinkItemStoreItemsCtes = `
  with target_item as materialized (
    select id
    from items
    where id = $1
  ),
  associated_store_items as materialized (
    select store_item.id as store_item_id
    from store_items store_item
    join target_item on target_item.id = store_item.item_id
    union
    select additional_item.store_item_id
    from store_item_additional_items additional_item
    join target_item on target_item.id = additional_item.item_id
  ),
  reset_store_items as (
    update store_items store_item
    set item_id = case
          when store_item.item_id = $1 then null
          else store_item.item_id
        end,
        auto_list_result = null,
        listing_status = 'PENDING',
        last_updated = now()
    where store_item.id in (
      select associated_store_items.store_item_id
      from associated_store_items
    )
    -- The primary link can change while this update waits for the row lock.
    and (
      store_item.item_id = $1
      or exists (
        select 1
        from store_item_additional_items additional_item
        where additional_item.store_item_id = store_item.id
          and additional_item.item_id = $1
      )
    )
    returning store_item.id
  ),
  deleted_additional_links as (
    delete from store_item_additional_items additional_item
    using target_item
    where additional_item.item_id = target_item.id
      and (select count(*) from reset_store_items) >= 0
    returning additional_item.store_item_id
  )
`;

const frontPageCategorySelect = `
  fpc.id, fpc.category_type, fpc.category_id, fpc.title, fpc."order",
  coalesce(bc.name, bf.name, bm.name, '') as category_name,
  coalesce(bc.name_es, bf.name_es, bm.name_es, '') as category_name_es,
  fpc.created_at, fpc.updated_at
`;

const frontPageCategoryFromSql = `
  from front_page_categories fpc
  left join boardgame_categories bc on fpc.category_type = 'category' and bc.id = fpc.category_id
  left join boardgame_families bf on fpc.category_type = 'family' and bf.id = fpc.category_id
  left join boardgame_mechanics bm on fpc.category_type = 'mechanic' and bm.id = fpc.category_id
`;

const frontPageCategoryAssignmentCandidatePredicateSql = `
  (
    (
      oc.category_type = 'category'
      and exists (
        select 1
        from item_categories ic
        where ic.item_id = ai.id
          and ic.category_id = oc.category_id
      )
    )
    or (
      oc.category_type = 'family'
      and exists (
        select 1
        from item_families ifa
        where ifa.item_id = ai.id
          and ifa.family_id = oc.category_id
      )
    )
    or (
      oc.category_type = 'mechanic'
      and exists (
        select 1
        from item_mechanics im
        where im.item_id = ai.id
          and im.mechanic_id = oc.category_id
      )
    )
  )
`;

const randomFrontPageCategoryAssignmentsSql = `
  with recursive
  existing_count as (
    select count(*)::int as replaced_count
    from front_page_category_items
  ),
  ordered_categories as (
    select
      fpc.id as front_page_category_id,
      fpc.category_type,
      fpc.category_id,
      row_number() over (order by fpc."order" asc, fpc.id asc) as category_position
    from front_page_categories fpc
  ),
  category_cycles as (
    select
      oc.front_page_category_id,
      oc.category_type,
      oc.category_id,
      oc.category_position,
      cycle_number.cycle_number
    from ordered_categories oc
    cross join generate_series(1, 32) as cycle_number(cycle_number)
  ),
  assignment_slots as (
    select
      front_page_category_id,
      category_type,
      category_id,
      category_position,
      cycle_number,
      row_number() over (order by cycle_number asc, category_position asc) as position
    from category_cycles
  ),
  assignments(position, front_page_category_id, item_id, item_order, assigned_item_ids) as (
    select
      oc.position,
      oc.front_page_category_id,
      candidate.item_id,
      oc.cycle_number as item_order,
      case
        when candidate.item_id is null then array[]::bigint[]
        else array[candidate.item_id]::bigint[]
      end as assigned_item_ids
    from assignment_slots oc
    left join lateral (
      select ai.id as item_id
      from active_item ai
      where ai.has_approved_listing = true
        and ai.is_expansion = false
        and ${frontPageCategoryAssignmentCandidatePredicateSql}
      order by random()
      limit 1
    ) candidate on true
    where oc.position = 1

    union all

    select
      oc.position,
      oc.front_page_category_id,
      candidate.item_id,
      oc.cycle_number as item_order,
      previous.assigned_item_ids ||
        case
          when candidate.item_id is null then array[]::bigint[]
          else array[candidate.item_id]::bigint[]
        end as assigned_item_ids
    from assignments previous
    join assignment_slots oc on oc.position = previous.position + 1
    left join lateral (
      select ai.id as item_id
      from active_item ai
      where ai.has_approved_listing = true
        and ai.is_expansion = false
        and ${frontPageCategoryAssignmentCandidatePredicateSql}
        and not (ai.id = any(previous.assigned_item_ids))
      order by random()
      limit 1
    ) candidate on true
  ),
  upserted as (
    insert into front_page_category_items (front_page_category_id, item_id, item_order)
    select front_page_category_id, item_id, item_order
    from assignments
    where item_id is not null
    on conflict (item_id) do update
    set front_page_category_id = excluded.front_page_category_id,
        item_order = excluded.item_order,
        updated_at = now()
    returning front_page_category_id, item_id, item_order
  ),
  deleted as (
    delete from front_page_category_items fpci
    where not exists (
      select 1
      from assignments assigned
      where assigned.item_id is not null
        and assigned.item_id = fpci.item_id
    )
    returning item_id
  ),
  deleted_count as (
    select count(*)::int as removed_count
    from deleted
  )
  select
    count(upserted.item_id)::int as assigned_count,
    ((select count(*) from assignment_slots) - count(upserted.item_id))::int as skipped_count,
    (select replaced_count from existing_count)::int as replaced_count,
    (select removed_count from deleted_count)::int as removed_count
  from upserted
`;

const balancedRandomFrontPageCategoryAssignmentsSql = `
  with
  existing_count as (
    select count(*)::int as replaced_count
    from front_page_category_items
  ),
  eligible_items as (
    select
      ai.id as item_id,
      row_number() over (order by random()) as position
    from active_item ai
    where ai.has_approved_listing = true
      and ai.is_expansion = false
  ),
  matching_categories as (
    select
      ei.position,
      ei.item_id,
      fpc.id as front_page_category_id,
      fpc.category_type,
      fpc.category_id
    from front_page_categories fpc
    join eligible_items ei on (
      (
        fpc.category_type = 'category'
        and exists (
          select 1
          from item_categories ic
          where ic.item_id = ei.item_id
            and ic.category_id = fpc.category_id
        )
      )
      or (
        fpc.category_type = 'family'
        and exists (
          select 1
          from item_families ifa
          where ifa.item_id = ei.item_id
            and ifa.family_id = fpc.category_id
        )
      )
      or (
        fpc.category_type = 'mechanic'
        and exists (
          select 1
          from item_mechanics im
          where im.item_id = ei.item_id
            and im.mechanic_id = fpc.category_id
        )
      )
    )
  ),
  ranked_matches as (
    select
      mc.position,
      mc.item_id,
      mc.front_page_category_id,
      count(remaining.item_id)::int as remaining_unassigned_count,
      row_number() over (partition by mc.item_id order by count(remaining.item_id) asc, random()) as category_rank
    from matching_categories mc
    join eligible_items remaining
      on remaining.position >= mc.position
     and (
      (
        mc.category_type = 'category'
        and exists (
          select 1
          from item_categories ic
          where ic.item_id = remaining.item_id
            and ic.category_id = mc.category_id
        )
      )
      or (
        mc.category_type = 'family'
        and exists (
          select 1
          from item_families ifa
          where ifa.item_id = remaining.item_id
            and ifa.family_id = mc.category_id
        )
      )
      or (
        mc.category_type = 'mechanic'
        and exists (
          select 1
          from item_mechanics im
          where im.item_id = remaining.item_id
            and im.mechanic_id = mc.category_id
        )
      )
    )
    group by mc.position, mc.item_id, mc.front_page_category_id
  ),
  selected_assignments as (
    select position, item_id, front_page_category_id
    from ranked_matches
    where category_rank = 1
  ),
  ordered_assignments as (
    select
      front_page_category_id,
      item_id,
      row_number() over (partition by front_page_category_id order by position asc)::int as item_order
    from selected_assignments
  ),
  upserted as (
    insert into front_page_category_items (front_page_category_id, item_id, item_order)
    select front_page_category_id, item_id, item_order
    from ordered_assignments
    on conflict (item_id) do update
    set front_page_category_id = excluded.front_page_category_id,
        item_order = excluded.item_order,
        updated_at = now()
    returning front_page_category_id, item_id, item_order
  ),
  deleted as (
    delete from front_page_category_items fpci
    where not exists (
      select 1
      from ordered_assignments assigned
      where assigned.item_id = fpci.item_id
    )
    returning item_id
  ),
  deleted_count as (
    select count(*)::int as removed_count
    from deleted
  )
  select
    count(upserted.item_id)::int as assigned_count,
    ((select count(*) from eligible_items) - (select count(*) from selected_assignments))::int as skipped_count,
    (select replaced_count from existing_count)::int as replaced_count,
    (select removed_count from deleted_count)::int as removed_count
  from upserted
`;

const frontPagePreviewSql = `
  select
    fpc.id,
    fpc.category_type,
    fpc.category_id,
    fpc.title,
    fpc.title_display,
    fpc."order",
    coalesce(bc.name, bf.name, bm.name, '') as category_name,
    coalesce(bc.name_es, bf.name_es, bm.name_es, '') as category_name_es,
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', i.id,
          'canonical_name', i.canonical_name,
          'canonical_name_es', i.canonical_name_es,
          'image_url', i.image_url,
          'image_url_es', i.image_url_es,
          'item_type', i.item_type,
          'year_published', i.year_published
        )
        order by i.rating desc nulls last, fpci.item_order asc, i.canonical_name asc, i.id asc
      ) filter (where i.id is not null),
      '[]'::jsonb
    ) as products
  from front_page_categories fpc
  left join boardgame_categories bc on fpc.category_type = 'category' and bc.id = fpc.category_id
  left join boardgame_families bf on fpc.category_type = 'family' and bf.id = fpc.category_id
  left join boardgame_mechanics bm on fpc.category_type = 'mechanic' and bm.id = fpc.category_id
  left join front_page_category_items fpci on fpci.front_page_category_id = fpc.id
  left join active_item i on i.id = fpci.item_id
  group by fpc.id, bc.name, bc.name_es, bf.name, bf.name_es, bm.name, bm.name_es
  order by fpc."order" asc, fpc.id asc
`;

const offerReviewEligibility = `
  dic.is_boardgame = true
  and dic.is_boardgame_confirmed = true
  and dic.store_active is not false
`;

const offerReviewSelect = `
  dic.id as candidate_id,
  dic.title as candidate_name,
  dic.description as candidate_description,
  dic.image_url as candidate_image_url,
  dic.source_url as candidate_url,
  dic.affiliate_link,
  dic.publisher as candidate_publisher,
  dic.language as candidate_language,
  dic.price as candidate_price,
  dic.availability as candidate_availability,
  dic.match_source,
  dic.match_score,
  dic.matched_name,
  dic.last_updated as candidate_last_updated,
  dic.store_active,
  dic.id as store_item_id,
  dic.price as store_item_price,
  dic.availability as store_item_availability,
  dic.listing_status as store_item_listing_status,
  dic.last_seen_at as store_item_last_seen_at,
  i.id as item_id,
  i.canonical_name as item_name,
  i.canonical_name_es as item_name_es,
  i.description as item_description,
  i.description_es as item_description_es,
  i.image_url as item_image_url,
  i.image_url_es as item_image_url_es,
  i.bgg_id as item_bgg_id,
  i.bgg_url as item_bgg_url,
  i.item_type,
  i.year_published as item_year_published,
  s.name as store_name,
  s.canonical_domain as store_domain
`;

const cleanStoresTableConfig: TableQueryConfig = {
  columns: {
    active: columnSql('active', 'boolean'),
    canonical_domain: columnSql('canonical_domain'),
    city: columnSql('city'),
    country: columnSql('country'),
    discovery_active: columnSql('discovery_active', 'boolean'),
    facebook_url: columnSql('facebook_url'),
    instagram_url: columnSql('instagram_url'),
    logo_url: columnSql('logo_url'),
    name: columnSql('name'),
    platform: columnSql('platform'),
    state: columnSql('state'),
    status: columnSql('status'),
    updated_at: columnSql('updated_at', 'date'),
    update_active: columnSql('update_active', 'boolean'),
    website_url: columnSql('website_url')
  },
  defaultSortColumnId: 'canonical_domain',
  defaultSortDirection: 'asc',
  fromSql: 'from stores',
  selectSql: storeSelect
};

const frontPageCategoriesTableConfig: TableQueryConfig = {
  columns: {
    category_id: columnSql('fpc.category_id', 'integer'),
    category_name: {
      filterSql: "coalesce(bc.name, bf.name, bm.name, '')",
      sortSql: "coalesce(bc.name, bf.name, bm.name, '')"
    },
    category_type: columnSql('fpc.category_type', 'choice'),
    order: columnSql('fpc."order"', 'number'),
    title: columnSql('fpc.title'),
    updated_at: columnSql('fpc.updated_at', 'date')
  },
  defaultSortColumnId: 'order',
  defaultSortDirection: 'asc',
  fromSql: frontPageCategoryFromSql,
  selectSql: frontPageCategorySelect
};

const storeCandidatesTableConfig: TableQueryConfig = {
  columns: {
    canonical_domain: columnSql('canonical_domain'),
    city: columnSql('city'),
    confidence: {
      ...columnSql('confidence', 'number'),
      filterSql: 'round(case when confidence <= 1 then confidence * 100 else confidence end, 2)'
    },
    country: columnSql('country'),
    evidence: columnSql('evidence'),
    facebook_url: columnSql('facebook_url'),
    first_seen_at: columnSql('first_seen_at', 'date'),
    instagram_url: columnSql('instagram_url'),
    last_seen_at: columnSql('last_seen_at', 'date'),
    state: columnSql('state'),
    status: columnSql('status', 'choice'),
    store_logo: columnSql('store_logo'),
    store_name: columnSql('store_name'),
    website_url: columnSql('website_url')
  },
  defaultSortColumnId: 'canonical_domain',
  defaultSortDirection: 'asc',
  fromSql: 'from discovery_store_candidates',
  selectSql: storeCandidateSelect
};

const itemCandidatesTableConfig: TableQueryConfig = {
  columns: {
    affiliate_link: columnSql('affiliate_link'),
    auto_list_result: {
      filterSql: "coalesce(auto_list_result ->> 'verdict', auto_list_result ->> 'status', '')",
      sortSql: "coalesce(auto_list_result ->> 'verdict', auto_list_result ->> 'status', '')"
    },
    availability: columnSql('availability', 'choice'),
    store_active: {
      ...columnSql('store_active', 'nullableBoolean'),
      normalizeFilterValue: normalizeVisibilityFilter
    },
    availability_source: columnSql('availability_source'),
    category_confidence: columnSql('category_confidence', 'number'),
    classification_reasons: columnSql('classification_reasons'),
    currency: columnSql('currency'),
    image_url: columnSql('image_url'),
    is_boardgame: columnSql('is_boardgame', 'boolean'),
    is_boardgame_confirmed: columnSql('is_boardgame_confirmed', 'boolean'),
    item_type: columnSql('item_type', 'choice'),
    language: columnSql('language'),
    language_evidence: columnSql('language_evidence'),
    language_source: columnSql('language_source'),
    last_seen_at: columnSql('last_seen_at', 'date'),
    last_updated: columnSql('last_updated', 'date'),
    max_minutes: columnSql('max_minutes', 'integer'),
    match_score: columnSql('match_score', 'number'),
    match_source: columnSql('match_source'),
    matched_name: columnSql('matched_name'),
    min_age: columnSql('min_age', 'integer'),
    min_minutes: columnSql('min_minutes', 'integer'),
    original_title: columnSql('original_title'),
    players: integerRangeSql('min_players', 'max_players'),
    price: columnSql('price', 'number'),
    price_source: columnSql('price_source'),
    processing_error: columnSql('processing_error'),
    publisher: columnSql('publisher'),
    raw_payload: columnSql('raw_payload'),
    refreshed_date: columnSql('refreshed_date', 'date'),
    source_listing_url: columnSql('source_listing_url'),
    source_url: columnSql('source_url'),
    listing_status: columnSql('listing_status', 'choice'),
    store: columnSql('store_id', 'integer'),
    store_sku: columnSql('store_sku'),
    identity_sku: columnSql('identity_sku'),
    title: columnSql('title')
  },
  defaultSortColumnId: 'title',
  defaultSortDirection: 'asc',
  fromSql: 'from store_items',
  selectSql: itemCandidateSelect
};

const itemsTableConfig: TableQueryConfig = {
  columns: {
    bgg_id: columnSql('bgg_id', 'integer'),
    bgg_last_sync_at: columnSql('bgg_last_sync_at', 'date'),
    bgg_url: columnSql('bgg_url'),
    canonical_name: { ...columnSql('canonical_name'), sortTieBreakerSql: 'id asc' },
    canonical_name_es: columnSql('canonical_name_es'),
    complexity: columnSql('complexity', 'number'),
    created_at: columnSql('created_at', 'date'),
    description: columnSql('description'),
    description_es: columnSql('description_es'),
    image_url: columnSql('image_url'),
    image_url_es: columnSql('image_url_es'),
    id: columnSql('id', 'integer'),
    item_type: columnSql('item_type', 'choice'),
    name: {
      filterSql: "concat_ws(' ', canonical_name, canonical_name_es, normalized_name, normalized_name_es)",
      normalizeFilterValue: normalizeItemName,
      sortSql: 'canonical_name',
      sortTieBreakerSql: 'id asc'
    },
    max_minutes: columnSql('max_minutes', 'integer'),
    max_players: columnSql('max_players', 'integer'),
    min_age: columnSql('min_age', 'integer'),
    min_minutes: columnSql('min_minutes', 'integer'),
    min_players: columnSql('min_players', 'integer'),
    normalized_name: columnSql('normalized_name'),
    normalized_name_es: columnSql('normalized_name_es'),
    parent_item_id: columnSql('parent_item_id', 'integer'),
    minutes: integerRangeSql('min_minutes', 'max_minutes'),
    players: integerRangeSql('min_players', 'max_players'),
    rating: columnSql('rating', 'number'),
    status: columnSql('status'),
    updated_at: columnSql('updated_at', 'date'),
    weight: columnSql('weight', 'number'),
    year_published: columnSql('year_published', 'integer')
  },
  defaultSortColumnId: 'canonical_name',
  defaultSortDirection: 'asc',
  fromSql: 'from items',
  selectSql: itemSelect
};

const offerReviewsTableConfig: TableQueryConfig = {
  columns: {
    affiliate_link: columnSql('dic.affiliate_link'),
    bgg: columnSql('i.bgg_id', 'integer'),
    candidate_availability: columnSql('dic.availability', 'choice'),
    candidate_image: columnSql('dic.image_url'),
    candidate_language: columnSql('dic.language'),
    candidate_name: columnSql('dic.title'),
    candidate_price: columnSql('dic.price', 'number'),
    candidate_url: columnSql('dic.source_url'),
    item_image: columnSql('i.image_url'),
    item_name: {
      filterSql: "concat_ws(' ', i.canonical_name, i.canonical_name_es)",
      sortSql: 'i.canonical_name'
    },
    item_type: columnSql('i.item_type', 'choice'),
    match_score: columnSql('dic.match_score', 'number'),
    match_source: columnSql('dic.match_source'),
    store_item_availability: columnSql('dic.availability', 'choice'),
    store_item_price: columnSql('dic.price', 'number'),
    store: {
      filterSql: "concat_ws(' ', s.name, s.canonical_domain)",
      sortSql: 's.name'
    },
    store_active: {
      ...columnSql('dic.store_active', 'nullableBoolean'),
      normalizeFilterValue: normalizeVisibilityFilter,
      sortSql: '(dic.store_active, dic.id)'
    },
    store_item_listing_status: columnSql('dic.listing_status', 'choice')
  },
  defaultSortColumnId: 'candidate_name',
  defaultSortDirection: 'asc',
  fromSql: `
    from store_items dic
    left join items i on i.id = dic.item_id
    left join stores s on s.id = dic.store_id
  `,
  selectSql: offerReviewSelect,
  whereSql: offerReviewEligibility
};

const reviewTaskEntityType = `coalesce(
  nullif(to_jsonb(admin_review_tasks) ->> 'entity_type', ''),
  case
    when discovery_store_candidate_id is not null then 'Store candidate'
    when discovery_item_candidate_id is not null then 'Store item'
  end
)`;
const reviewTaskEntityId = `coalesce(
  nullif(to_jsonb(admin_review_tasks) ->> 'entity_id', ''),
  discovery_store_candidate_id::text,
  discovery_item_candidate_id::text
)`;

const reviewTasksTableConfig: TableQueryConfig = {
  columns: {
    entity: {
      filterSql: `concat_ws(' ', ${reviewTaskEntityType}, ${reviewTaskEntityId})`,
      sortSql: reviewTaskEntityType
    },
    status: columnSql('status'),
    task: {
      filterSql: `concat_ws(' ', task_type, to_jsonb(admin_review_tasks) ->> 'type', to_jsonb(admin_review_tasks) ->> 'title')`,
      sortSql: 'task_type'
    },
    updated: {
      ...columnSql('coalesce(updated_at, created_at)', 'date'),
      sortSql: 'updated_at'
    }
  },
  defaultSortColumnId: 'updated',
  defaultSortDirection: 'desc',
  fromSql: 'from admin_review_tasks',
  selectSql: '*'
};

function normalizeVisibilityFilter(value: string) {
  switch (value.toLowerCase()) {
    case 'visible':
      return 'true';
    case 'hidden':
      return 'false';
    default:
      return value;
  }
}

export function createDiscoveryRouter(
  database: Database,
  itemMatchingService?: ItemMatchingService,
  bggItemImporter?: BggItemImporter,
  productDetailsEnrichmentService?: ProductDetailsEnrichmentService,
  catalogImageHasher?: CatalogImageHasher
): Router {
  const router = Router();
  const runAutomatedMatch = createAutomatedMatchRunner();

  router.get('/stores', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, cleanStoresTableConfig, request.query));
        return;
      }

      const result = await database.query(
        `select ${storeSelect}
         from stores
         order by canonical_domain asc
         limit 200`
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/stores/:id', async (request, response, next) => {
    try {
      const input = parseStoreInput(request.body);
      const result = await database.query(
        `
        update stores
        set name = $1,
            canonical_domain = $2,
            website_url = $3,
            platform = $4,
            instagram_url = $5,
            facebook_url = $6,
            city = $7,
            state = $8,
            country = $9,
            logo_url = $10,
            status = $11,
            active = coalesce($12, active),
            discovery_active = coalesce($13, discovery_active),
            update_active = coalesce($14, update_active),
            updated_at = now()
        where id = $15
        returning ${storeSelect}
        `,
        [...storeParams(input), request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Store not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.get('/front-page-category-options', async (request, response, next) => {
    try {
      const onlyUnlinkedGames = booleanField(request.query as Record<string, unknown>, 'only_unlinked_games');
      const result = await database.query(frontPageCategoryOptionsSql(onlyUnlinkedGames));

      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/front-page-category-options/:categoryType/:categoryId/products', async (request, response, next) => {
    try {
      const categoryId = integerPathParam(request.params.categoryId ?? '');
      const result = await database.query(frontPageCategoryProductsSql(request.params.categoryType ?? ''), [categoryId]);

      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/front-page-preview', async (_request, response, next) => {
    try {
      const result = await database.query(frontPagePreviewSql);
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/front-page-categories', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, frontPageCategoriesTableConfig, request.query));
        return;
      }

        const result = await database.query(
          `select ${frontPageCategorySelect}
           ${frontPageCategoryFromSql}
           order by fpc."order" asc, fpc.title asc
           limit 200`
        );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/front-page-categories', async (request, response, next) => {
    try {
      const input = parseFrontPageCategoryInput(request.body);
      const result = await database.query(
          `
          with saved as (
            insert into front_page_categories (category_type, category_id, title, "order")
            values ($1, $2, $3, $4)
            returning *
          )
        select ${frontPageCategorySelect}
        from saved fpc
        left join boardgame_categories bc on fpc.category_type = 'category' and bc.id = fpc.category_id
        left join boardgame_families bf on fpc.category_type = 'family' and bf.id = fpc.category_id
        left join boardgame_mechanics bm on fpc.category_type = 'mechanic' and bm.id = fpc.category_id
        `,
        frontPageCategoryParams(input)
      );

      response.status(201).json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/front-page-categories/random-item-assignments', async (_request, response, next) => {
    try {
      const result = await database.query(randomFrontPageCategoryAssignmentsSql);

      response.json({
        data: result.rows[0] ?? {
          assigned_count: 0,
          replaced_count: 0,
          skipped_count: 0
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/front-page-categories/balanced-random-item-assignments', async (_request, response, next) => {
    try {
      const result = await database.query(balancedRandomFrontPageCategoryAssignmentsSql);

      response.json({
        data: result.rows[0] ?? {
          assigned_count: 0,
          removed_count: 0,
          replaced_count: 0,
          skipped_count: 0
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/front-page-categories/:id', async (request, response, next) => {
    try {
      const input = parseFrontPageCategoryInput(request.body);
      const result = await database.query(
        `
          with saved as (
            update front_page_categories
            set category_type = $1,
                category_id = $2,
                title = $3,
                "order" = $4,
                updated_at = now()
            where id = $5
            returning *
          )
        select ${frontPageCategorySelect}
        from saved fpc
        left join boardgame_categories bc on fpc.category_type = 'category' and bc.id = fpc.category_id
        left join boardgame_families bf on fpc.category_type = 'family' and bf.id = fpc.category_id
        left join boardgame_mechanics bm on fpc.category_type = 'mechanic' and bm.id = fpc.category_id
        `,
        [...frontPageCategoryParams(input), request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Front page category not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/front-page-categories/:id', async (request, response, next) => {
    try {
      const result = await database.query(
        `
        with deleted as (
          delete from front_page_categories
          where id = $1
          returning *
        )
        select ${frontPageCategorySelect}
        from deleted fpc
        left join boardgame_categories bc on fpc.category_type = 'category' and bc.id = fpc.category_id
        left join boardgame_families bf on fpc.category_type = 'family' and bf.id = fpc.category_id
        left join boardgame_mechanics bm on fpc.category_type = 'mechanic' and bm.id = fpc.category_id
        `,
        [request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Front page category not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, itemsTableConfig, request.query));
        return;
      }

      const result = await database.query(
        `select ${itemSelect}
         from items
         order by canonical_name asc
         limit 200`
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/items/import-from-bgg', async (request, response, next) => {
    try {
      if (!bggItemImporter) {
        throw httpError(503, 'BGG item importer is not configured');
      }

      const bggId = positiveIntegerBodyField(request.body, 'bgg_id');
      const itemId = await bggItemImporter.importBggId(bggId);
      if (!itemId) {
        throw httpError(404, 'BGG item not found');
      }

      const result = await database.query(
        `
        select
          item_record.*,
          thing_cache.raw_xml as bgg_thing_raw_xml,
          thing_cache.parsed_json as bgg_thing_parsed_json
        from (
          select ${itemSelect}
          from items
          where id = $1
        ) item_record
        ${bggThingMetadataJoin('item_record')}
        `,
        [itemId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Imported item not found');
      }

      response.status(201).json({ data: itemDetailResponse(result.rows[0] as Record<string, unknown>) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/items/import-bgg-version', async (request, response, next) => {
    try {
      if (!bggItemImporter?.importBggVersion) {
        throw httpError(503, 'BGG edition importer is not configured');
      }
      const parentBggId = positiveIntegerBodyField(request.body, 'parent_bgg_id');
      const versionBggId = positiveIntegerBodyField(request.body, 'version_bgg_id');
      if (!Number.isSafeInteger(parentBggId) || !Number.isSafeInteger(versionBggId)) {
        throw httpError(400, 'BGG IDs must be safe integers');
      }

      const description: unknown = request.body?.description;
      if (description !== undefined && (typeof description !== 'string' || description.length > 20_000 || description.includes('\u0000'))) {
        throw httpError(400, 'Edition description must be text up to 20,000 characters');
      }
      const nickname: unknown = request.body?.nickname;
      if (nickname !== undefined && (typeof nickname !== 'string' || nickname.length > 200 || /[\u0000-\u001f\u007f]/.test(nickname))) {
        throw httpError(400, 'Edition nickname must be plain text up to 200 characters');
      }
      const itemId = await bggItemImporter.importBggVersion(parentBggId, versionBggId, description?.trim(), nickname?.trim());
      if (!itemId) throw httpError(404, 'BGG edition or parent not found');

      const result = await database.query(`select ${itemSelect} from items where id = $1`, [itemId]);
      if (!result.rows[0]) throw httpError(404, 'Imported item not found');

      response.status(201).json({ data: itemDetailResponse(result.rows[0] as Record<string, unknown>) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items/:id/bgg-versions', async (request, response, next) => {
    try {
      if (!bggItemImporter?.listBggVersions) {
        throw httpError(503, 'BGG edition importer is not configured');
      }
      const itemId = integerPathParam(request.params.id);
      const versions = await bggItemImporter.listBggVersions(itemId);
      if (versions === null) throw httpError(404, 'BGG parent item not found');

      response.json({ data: versions });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items/:id', async (request, response, next) => {
    try {
      const result = await database.query(
        `
        select
          item_record.*,
          thing_cache.raw_xml as bgg_thing_raw_xml,
          thing_cache.parsed_json as bgg_thing_parsed_json
        from (
          select ${itemSelect}, to_jsonb(items)->>'source_website_url' as source_website_url
          from items
          where id = $1
        ) item_record
        ${bggThingMetadataJoin('item_record')}
        `,
        [request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item not found');
      }

      response.json({ data: itemDetailResponse(result.rows[0] as Record<string, unknown>) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items/:id/candidates', async (request, response, next) => {
    try {
      const result = await database.query(
        `select ${itemLinkedCandidateSelect}
         from store_items dic
         left join stores s on s.id = dic.store_id
         where dic.item_id = $1
         order by dic.last_updated desc`,
        [request.params.id]
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items/:id/store-items', async (request, response, next) => {
    try {
      const result = await database.query(
        `select ${itemLinkedCandidateSelect}
         from store_items dic
         left join stores s on s.id = dic.store_id
         where dic.item_id = $1
         order by dic.last_seen_at desc`,
        [request.params.id]
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/items/:id/store-items', async (request, response, next) => {
    try {
      const itemId = request.params.id;
      if (!isPositiveBigintId(itemId)) {
        throw httpError(400, 'id must be a positive bigint');
      }

      const result = await database.query(
        `
        ${unlinkItemStoreItemsCtes}
        select
          target_item.id,
          (select count(*)::integer from reset_store_items) as reset_store_item_count,
          (select count(*)::integer from deleted_additional_links) as deleted_additional_link_count
        from target_item
        `,
        [itemId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/items/:id/store-items/:storeItemId', async (request, response, next) => {
    try {
      const { id: itemId, storeItemId } = request.params;
      if (!isPositiveBigintId(itemId)) {
        throw httpError(400, 'id must be a positive bigint');
      }
      if (!isPositiveBigintId(storeItemId)) {
        throw httpError(400, 'storeItemId must be a positive bigint');
      }

      await database.query(
        `
        with unlinked_store_item as (
          update store_items store_item
          set item_id = null, auto_list_result = null, listing_status = 'PENDING', last_updated = now()
          where store_item.item_id = $1 and store_item.id = $2
          returning store_item.id
        )
        delete from store_item_additional_items additional_item
        using unlinked_store_item
        where additional_item.item_id = $1 and additional_item.store_item_id = unlinked_store_item.id
        `,
        [itemId, storeItemId]
      );

      response.json({ data: { id: storeItemId } });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items/:id/taxonomy', async (request, response, next) => {
    try {
      const [categories, mechanics, families] = await Promise.all([
        database.query(
          `
          select bc.id, bc.bgg_id, bc.name as value, bc.name_es as value_es
          from item_categories ic
          join boardgame_categories bc on bc.id = ic.category_id
          where ic.item_id = $1
          order by bc.name asc
          `,
          [request.params.id]
        ),
        database.query(
          `
          select bm.id, bm.bgg_id, bm.name as value, bm.name_es as value_es
          from item_mechanics im
          join boardgame_mechanics bm on bm.id = im.mechanic_id
          where im.item_id = $1
          order by bm.name asc
          `,
          [request.params.id]
        ),
        database.query(
          `
          select bf.id, bf.bgg_id, bf.name as value, bf.name_es as value_es
          from item_families ifa
          join boardgame_families bf on bf.id = ifa.family_id
          where ifa.item_id = $1
          order by bf.name asc
          `,
          [request.params.id]
        )
      ]);

      response.json({
        data: {
          categories: categories.rows,
          families: families.rows,
          mechanics: mechanics.rows
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/items/:id/relationships', async (request, response, next) => {
    try {
      const result = await database.query(
        `
        select ${itemRelationshipSelect}
        from item_relationships ir
        join items related_item
          on related_item.id = case
            when ir.item_a_id = $1::bigint then ir.item_b_id
            else ir.item_a_id
          end
        where ir.item_a_id = $1::bigint or ir.item_b_id = $1::bigint
        order by ir.link_type asc, related_item.canonical_name asc, ir.id asc
        `,
        [request.params.id]
      );

      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/items/:id/relationships', async (request, response, next) => {
    try {
      const input = parseItemRelationshipInput(request.body);
      if (String(input.related_item_id) === String(request.params.id)) {
        throw httpError(400, 'related_item_id must be different from the current item id');
      }

      const result = await database.query(
        `
        with relationship_input as (
          select
            $1::bigint as current_item_id,
            $2::bigint as related_item_id,
            $3::text as link_type,
            $4::text as source,
            $5::text as source_ref,
            $6::text as direction
        ),
        resolved as (
          select
            case when relationship_input.direction = 'incoming' then target_item.id else current_item.id end as item_a_id,
            relationship_input.link_type,
            case when relationship_input.direction = 'incoming' then current_item.id else target_item.id end as item_b_id,
            relationship_input.source,
            relationship_input.source_ref
          from relationship_input
          join items current_item on current_item.id = relationship_input.current_item_id
          join items target_item on target_item.id = relationship_input.related_item_id
        ),
        removed_inverse_relationship as (
          delete from item_relationships inverse_relationship
          using resolved
          where resolved.link_type in ('extension', 'implementation')
            and inverse_relationship.link_type = resolved.link_type
            and inverse_relationship.item_a_id = resolved.item_b_id
            and inverse_relationship.item_b_id = resolved.item_a_id
          returning inverse_relationship.id
        ),
        saved as (
          insert into item_relationships (item_a_id, link_type, item_b_id, source, source_ref)
          select item_a_id, link_type, item_b_id, source, source_ref
          from resolved
          cross join (select count(*) as deleted_count from removed_inverse_relationship) inverse_cleanup
          on conflict (item_a_id, link_type, item_b_id) do update set
            source = excluded.source,
            source_ref = excluded.source_ref
          returning *
        ),
        copied_base_categories as (
          insert into item_categories (item_id, category_id)
          select saved.item_a_id, base_categories.category_id
          from saved
          join item_categories base_categories on base_categories.item_id = saved.item_b_id
          where saved.link_type = 'implementation'
          on conflict do nothing
        ),
        copied_base_families as (
          insert into item_families (item_id, family_id)
          select saved.item_a_id, base_families.family_id
          from saved
          join item_families base_families on base_families.item_id = saved.item_b_id
          where saved.link_type = 'implementation'
          on conflict do nothing
        ),
        copied_base_mechanics as (
          insert into item_mechanics (item_id, mechanic_id)
          select saved.item_a_id, base_mechanics.mechanic_id
          from saved
          join item_mechanics base_mechanics on base_mechanics.item_id = saved.item_b_id
          where saved.link_type = 'implementation'
          on conflict do nothing
        )
        select ${itemRelationshipSelect}
        from saved ir
        join items related_item
          on related_item.id = case
            when ir.item_a_id = $1::bigint then ir.item_b_id
            else ir.item_a_id
          end
        `,
        [
          request.params.id,
          input.related_item_id,
          input.link_type,
          input.source,
          input.source_ref,
          input.direction
        ]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item relationship target not found');
      }

      response.status(201).json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/items/:id/relationships/:relationshipId', async (request, response, next) => {
    try {
      const result = await database.query(
        `
        with deleted as (
          delete from item_relationships ir
          where ir.id = $2::bigint
            and (ir.item_a_id = $1::bigint or ir.item_b_id = $1::bigint)
          returning *
        )
        select ${itemRelationshipSelect}
        from deleted ir
        join items related_item
          on related_item.id = case
            when ir.item_a_id = $1::bigint then ir.item_b_id
            else ir.item_a_id
          end
        `,
        [request.params.id, request.params.relationshipId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item relationship not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/items/:id', async (request, response, next) => {
    try {
      const itemId = integerPathParam(request.params.id);
      const result = await database.query(
        `
        ${unlinkItemStoreItemsCtes},
        deleted_item as (
          delete from items
          using target_item
          where items.id = target_item.id
            and (select count(*) from reset_store_items) >= 0
            and (select count(*) from deleted_additional_links) >= 0
          returning items.*
        )
        select
          deleted_item.*,
          (select count(*)::integer from reset_store_items) as reset_store_item_count,
          (select count(*)::integer from deleted_additional_links) as deleted_additional_link_count
        from deleted_item
        `,
        [itemId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/items/:id', async (request, response, next) => {
    try {
      const input = parseItemInput(request.body);
      const [imageHash, spanishImageHash] = await Promise.all([
        prepareCatalogImageHash(catalogImageHasher, input.image_url),
        prepareCatalogImageHash(catalogImageHasher, input.image_url_es)
      ]);
      const result = await database.query(
        `
        with updated_item as (
          update items
          set canonical_name = $1,
              normalized_name = $2,
              canonical_name_es = $3,
              normalized_name_es = $4,
              item_type = $5,
              parent_item_id = $6,
              bgg_id = case when is_version then bgg_id else $7 end,
              bgg_url = case when is_version then bgg_url else $8 end,
              owned = case when not is_version and bgg_id is distinct from $7 then null else owned end,
              language_dependence = case when not is_version and bgg_id is distinct from $7 then null else language_dependence end,
              year_published = $9,
              description = $10,
              description_es = $11,
              short_description = case
                when $26 then $27
                when $28::text is not null and (short_description is null or short_description ~ '^[[:space:]]*$') then $28
                else short_description
              end,
              min_players = $12,
              max_players = $13,
              min_minutes = $14,
              max_minutes = $15,
              complexity = $16,
              rating = $17,
              weight = $18,
              min_age = $19,
              image_url = $20,
              image_url_es = $21,
              image_phash = $24,
              image_phash_es = $25,
              status = $22,
              updated_at = now()
          where id = $23
          returning ${itemSelect}
        )
        select
          updated_item.*,
          thing_cache.raw_xml as bgg_thing_raw_xml,
          thing_cache.parsed_json as bgg_thing_parsed_json
        from updated_item
        ${bggThingMetadataJoin('updated_item')}
        `,
        [...itemParams(input), request.params.id, imageHash, spanishImageHash,
          input.short_description !== undefined, input.short_description ?? null, input.generated_short_description ?? null]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item not found');
      }

      response.json({ data: itemDetailResponse(result.rows[0] as Record<string, unknown>) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/discovery/stores', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, storeCandidatesTableConfig, request.query));
        return;
      }

      const result = await database.query(
        `select ${storeCandidateSelect}
         from discovery_store_candidates
         order by last_seen_at desc
         limit 200`
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/stores', async (request, response, next) => {
    try {
      const input = parseStoreCandidateInput(request.body);
      const result = await database.query(
        `
        insert into discovery_store_candidates (
          store_name,
          canonical_domain,
          website_url,
          instagram_url,
          facebook_url,
          city,
          state,
          country,
          store_logo,
          confidence,
          evidence
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
        returning ${storeCandidateSelect}
        `,
        storeCandidateParams(input)
      );
      response.status(201).json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/discovery/stores/:id', async (request, response, next) => {
    try {
      const input = parseStoreCandidateInput(request.body);
      const result = await database.query(
        `
        update discovery_store_candidates
        set store_name = $1,
            canonical_domain = $2,
            website_url = $3,
            instagram_url = $4,
            facebook_url = $5,
            city = $6,
            state = $7,
            country = $8,
            store_logo = $9,
            confidence = $10,
            evidence = $11::jsonb,
            last_seen_at = now()
        where id = $12
        returning ${storeCandidateSelect}
        `,
        [...storeCandidateParams(input), request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Store candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/stores/:id/approve', async (request, response, next) => {
    try {
      const result = await database.query(
        `
        with candidate as (
          select *
          from discovery_store_candidates
          where id = $1
            and status = 'PENDING'
        ),
        upserted_store as (
          insert into stores (
            name,
            canonical_domain,
            website_url,
            instagram_url,
            facebook_url,
            city,
            state,
            country,
            logo_url,
            updated_at
          )
          select
            coalesce(nullif(store_name, ''), canonical_domain),
            canonical_domain,
            website_url,
            instagram_url,
            facebook_url,
            city,
            state,
            country,
            store_logo,
            now()
          from candidate
          on conflict (canonical_domain) do update set
            name = excluded.name,
            website_url = excluded.website_url,
            instagram_url = excluded.instagram_url,
            facebook_url = excluded.facebook_url,
            city = excluded.city,
            state = excluded.state,
            country = excluded.country,
            logo_url = excluded.logo_url,
            updated_at = now()
          returning canonical_domain
        )
        update discovery_store_candidates
        set status = 'ACCEPTED',
            last_seen_at = now()
        where id = $1
          and exists (select 1 from upserted_store)
        returning ${storeCandidateSelect}
        `,
        [request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Pending store candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/stores/:id/reject', async (request, response, next) => {
    try {
      const result = await database.query(
        `
        update discovery_store_candidates
        set status = 'REJECTED',
            last_seen_at = now()
        where id = $1
          and status = 'PENDING'
        returning ${storeCandidateSelect}
        `,
        [request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Pending store candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.get('/discovery/listings', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, itemCandidatesTableConfig, request.query));
        return;
      }

      const result = await database.query(
        `select ${itemCandidateSelect}
         from store_items
         order by title asc
         limit 200`
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/discovery/listings/:id', async (request, response, next) => {
    try {
      const result = await database.query(
        `select ${itemCandidateSelect}
         from store_items
         where id = $1`,
        [request.params.id]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.get('/discovery/listings/:id/additional-items', async (request, response, next) => {
    try {
      const storeItemId = integerPathParam(request.params.id);
      const result = await database.query(
        `
        select ${itemSelect}
        from store_item_additional_items siai
        join items on items.id = siai.item_id
        where siai.store_item_id = $1
        order by items.canonical_name asc, items.id asc
        `,
        [storeItemId]
      );

      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/additional-items', async (request, response, next) => {
    try {
      const storeItemId = integerPathParam(request.params.id);
      const itemId = positiveIntegerBodyField(request.body, 'item_id');
      const result = await database.query(
        `
        with candidate as (
          select id, item_id
          from store_items
          where id = $1
        ),
        linked_item as (
          select *
          from items
          where id = $2
        ),
        inserted as (
          insert into store_item_additional_items (store_item_id, item_id)
          select candidate.id, linked_item.id
          from candidate
          cross join linked_item
          where candidate.item_id is distinct from linked_item.id
          on conflict (store_item_id, item_id) do nothing
          returning item_id
        )
        select
          linked_item.*,
          candidate.item_id as current_primary_item_id,
          exists (select 1 from inserted) as association_inserted
        from candidate
        cross join linked_item
        `,
        [storeItemId, itemId]
      );

      const row = result.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw httpError(404, 'Store item or catalog item not found');
      }
      if (Number(row.current_primary_item_id) === itemId) {
        throw httpError(400, 'The primary catalog item cannot also be an additional item');
      }

      const { association_inserted: _associationInserted, current_primary_item_id: _currentPrimaryItemId, ...item } = row;
      response.status(201).json({ data: item });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/discovery/listings/:id/additional-items/:itemId', async (request, response, next) => {
    try {
      const storeItemId = integerPathParam(request.params.id);
      const itemId = integerPathParam(request.params.itemId);
      const result = await database.query(
        `
        delete from store_item_additional_items
        where store_item_id = $1
          and item_id = $2
        returning store_item_id, item_id
        `,
        [storeItemId, itemId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Additional item association not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/discovery/listings/:id', async (request, response, next) => {
    try {
      const candidateId = integerPathParam(request.params.id);
      const result = await database.query(
        `
        with deleted_store_item as (
          delete from store_items
          where id = $1
          returning *
        ),
        deleted_click_stats as (
          delete from store_item_click_stats
          where store_item_id in (select id from deleted_store_item)
        )
        select ${itemCandidateSelect}
        from deleted_store_item
        `,
        [candidateId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Store item not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/create-item', async (request, response, next) => {
    try {
      const createOptions = parseCreateItemFromCandidateOptions(request.body);
      const candidateResult = await database.query(
        `select ${itemCandidateSelect}
         from store_items
         where id = $1`,
        [request.params.id]
      );
      const candidate = candidateResult.rows[0] as Record<string, unknown> | undefined;
      if (!candidate) {
        throw httpError(404, 'Item candidate not found');
      }
      if (!hasRowValue(candidate.store_id)) {
        throw httpError(400, 'Item candidate must have a store before creating an item');
      }

      const title = rowString(candidate, 'title');
      if (!title || !rowString(candidate, 'source_url')) {
        throw httpError(400, 'title and source_url are required');
      }

      let implementedItemId: number | null = null;
      if (createOptions.implementsBggItem) {
        if (!bggItemImporter) {
          throw httpError(503, 'BGG item importer is not configured');
        }
        const implementationBggId = createOptions.bggId;
        if (implementationBggId === null) {
          throw httpError(400, 'bgg_id must be a positive integer');
        }
        implementedItemId = await bggItemImporter.importBggId(implementationBggId);
        if (!implementedItemId) {
          throw httpError(404, 'Implemented BGG item not found');
        }
      }

      if (productDetailsEnrichmentService && hasMissingProductDetails(productDetailsFromCandidate(candidate))) {
        await productDetailsEnrichmentService.enrichCandidate(integerPathParam(request.params.id), { updateLinkedItem: false });
      }

      const imageUrl = rowString(candidate, 'image_url');
      const imageHash = await prepareCatalogImageHash(catalogImageHasher, imageUrl);

      const result = await database.query(
        `
        with candidate as (
          select *
          from store_items
          where id = $1
        ),
        created_item as (
          insert into items (
            canonical_name,
            normalized_name,
            item_type,
            parent_item_id,
            bgg_id,
            bgg_url,
            year_published,
            rating,
            description,
            min_players,
            max_players,
            min_minutes,
            max_minutes,
            min_age,
            image_url,
            image_phash,
            status,
            updated_at
          )
          select
            candidate.title,
            $2,
            $3,
            $9::bigint,
            null,
            '',
            null,
            null,
            case
              when $11::boolean then (
                select implemented_item.description
                from items implemented_item
                where implemented_item.id = $7::bigint
              )
              else candidate.description
            end,
            candidate.min_players,
            candidate.max_players,
            candidate.min_minutes,
            candidate.max_minutes,
            candidate.min_age,
            $12,
            $13,
            'active',
            now()
          from candidate
          returning id
        ),
        upserted_publisher as (
          insert into publishers (name, normalized_name, updated_at)
          select trim(candidate.publisher), $4, now()
          from candidate
          where nullif(trim(candidate.publisher), '') is not null
          on conflict (name) do update set
            normalized_name = excluded.normalized_name,
            updated_at = now()
          returning id
        ),
        linked_publisher as (
          insert into item_publishers (item_id, publisher_id)
          select created_item.id, upserted_publisher.id
          from created_item
          cross join upserted_publisher
          on conflict do nothing
        ),
        implementation_relationship as (
          insert into item_relationships (item_a_id, link_type, item_b_id, source, source_ref)
          select created_item.id, 'implementation', $7::bigint, 'admin', $8
          from created_item
          where $7::bigint is not null
          on conflict (item_a_id, link_type, item_b_id) do update set
            source = excluded.source,
            source_ref = excluded.source_ref
        ),
        extension_relationship as (
          insert into item_relationships (item_a_id, link_type, item_b_id, source, source_ref)
          select created_item.id, 'extension', $9::bigint, 'admin', $10
          from created_item
          where $9::bigint is not null
          on conflict (item_a_id, link_type, item_b_id) do update set
            source = excluded.source,
            source_ref = excluded.source_ref
        ),
        taxonomy_parent_items as (
          select $7::bigint as item_id
          where $7::bigint is not null
          union
          select $9::bigint as item_id
          where $9::bigint is not null
        ),
        copied_parent_categories as (
          insert into item_categories (item_id, category_id)
          select created_item.id, parent_categories.category_id
          from created_item
          cross join taxonomy_parent_items
          join item_categories parent_categories on parent_categories.item_id = taxonomy_parent_items.item_id
          on conflict do nothing
        ),
        copied_parent_families as (
          insert into item_families (item_id, family_id)
          select created_item.id, parent_families.family_id
          from created_item
          cross join taxonomy_parent_items
          join item_families parent_families on parent_families.item_id = taxonomy_parent_items.item_id
          on conflict do nothing
        ),
        copied_parent_mechanics as (
          insert into item_mechanics (item_id, mechanic_id)
          select created_item.id, parent_mechanics.mechanic_id
          from created_item
          cross join taxonomy_parent_items
          join item_mechanics parent_mechanics on parent_mechanics.item_id = taxonomy_parent_items.item_id
          on conflict do nothing
        ),
        updated_candidate as (
          update store_items
          set item_id = created_item.id,
              is_boardgame = true,
              is_boardgame_confirmed = true,
              match_source = 'MANUAL',
              matched_bgg_id = null,
              matched_name = candidate.title,
              match_score = 1.0,
              match_reasons = $5::jsonb,
              match_payload = $6::jsonb,
              auto_list_result = null,
              matched_at = now(),
              processed_at = now(),
              processing_error = '',
              last_updated = now()
          from candidate
          cross join created_item
          where store_items.id = candidate.id
          returning store_items.*
        )
        select ${itemCandidateSelect}
        from updated_candidate
        `,
        [
          request.params.id,
          normalizeItemName(title),
          itemTypeFromCandidate(candidate),
          normalizeItemName(rowString(candidate, 'publisher')),
          JSON.stringify(['Manual item creation from admin candidate form']),
          JSON.stringify(createOptions.matchPayload),
          implementedItemId,
          createOptions.implementsBggItem ? String(createOptions.bggId) : null,
          createOptions.extendsItemId,
          createOptions.extendsItem ? String(createOptions.extendsItemId) : null,
          createOptions.overrideDescription,
          imageUrl,
          imageHash
        ]
      );

      response.status(201).json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/create-item-from-bgg', async (request, response, next) => {
    try {
      if (!bggItemImporter) {
        throw httpError(503, 'BGG item importer is not configured');
      }

      const bggId = positiveIntegerBodyField(request.body, 'bgg_id');
      const candidateResult = await database.query(
        `select ${itemCandidateSelect}
         from store_items
         where id = $1`,
        [request.params.id]
      );
      const candidate = candidateResult.rows[0] as Record<string, unknown> | undefined;
      if (!candidate) {
        throw httpError(404, 'Item candidate not found');
      }
      if (!hasRowValue(candidate.store_id)) {
        throw httpError(400, 'Item candidate must have a store before creating an item');
      }
      if (!rowString(candidate, 'title') || !rowString(candidate, 'source_url')) {
        throw httpError(400, 'title and source_url are required');
      }

      const itemId = await bggItemImporter.importBggId(bggId);
      if (!itemId) {
        throw httpError(404, 'BGG item not found');
      }

      const result = await database.query(
        `
        with candidate as (
          select *
          from store_items
          where id = $1
        ),
        linked_item as (
          select id, canonical_name
          from items
          where id = $2
        ),
        updated_candidate as (
          update store_items
          set item_id = linked_item.id,
              is_boardgame = true,
              is_boardgame_confirmed = true,
              match_source = 'BGG_MANUAL',
              matched_bgg_id = $3,
              matched_name = linked_item.canonical_name,
              match_score = 1.0,
              match_reasons = $4::jsonb,
              match_payload = $5::jsonb,
              auto_list_result = null,
              matched_at = now(),
              processed_at = now(),
              processing_error = '',
              last_updated = now()
          from candidate
          cross join linked_item
          where store_items.id = candidate.id
          returning store_items.*
        )
        select ${itemCandidateSelect}
        from updated_candidate
        `,
        [
          request.params.id,
          itemId,
          bggId,
          JSON.stringify(['Manual BGG ID import from admin candidate form']),
          JSON.stringify({ bgg_id: bggId, source: 'admin_bgg_id_import' })
        ]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Imported item not found');
      }

      response.status(201).json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/confirm-boardgame', async (request, response, next) => {
    try {
      const confirmBoardgameAndMatch = itemMatchingService?.confirmBoardgameAndMatch;
      if (!confirmBoardgameAndMatch) {
        throw httpError(503, 'Item matching service is not configured');
      }

      const candidateId = integerPathParam(request.params.id);
      const confirmationSource = parseConfirmationSource(request.body);
      const requestId = confirmationSource === 'automated' ? request.get('X-Ludora-Match-Request-Id') : undefined;
      if (requestId !== undefined && !automatedMatchRequestIdPattern.test(requestId)) {
        throw httpError(400, 'X-Ludora-Match-Request-Id must be a UUID');
      }
      const traceLogger = createTraceLoggerFromHeaders(request.headers, database);
      const match = () => confirmBoardgameAndMatch.call(itemMatchingService, candidateId, {
        confirmationSource,
        ...(traceLogger ? { traceLogger } : {})
      });
      try {
        if (requestId) {
          await runAutomatedMatch(`${candidateId}:${requestId.toLowerCase()}`, match);
        } else {
          await match();
        }
      } finally {
        await traceLogger?.flush?.();
      }

      if (requestId && response.destroyed) return;

      const result = await database.query(
        `select ${itemCandidateSelect}
         from store_items
         where id = $1`,
        [candidateId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/match-ai', async (request, response, next) => {
    try {
      if (!itemMatchingService?.matchWithAi) {
        throw httpError(503, 'Manual AI item matching is not configured');
      }

      const candidateId = integerPathParam(request.params.id);
      const traceLogger = createTraceLoggerFromHeaders(request.headers, database);
      let matchResult: ManualAiItemMatchResult;
      try {
        matchResult = await itemMatchingService.matchWithAi(candidateId, {
          ...(traceLogger ? { traceLogger } : {})
        });
      } finally {
        await traceLogger?.flush?.();
      }

      const result = await database.query(
        `select ${itemCandidateSelect}
         from store_items
         where id = $1`,
        [candidateId]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Item candidate not found');
      }

      response.json({
        data: {
          candidate: result.rows[0],
          result: matchResult.status === 'matched'
            ? {
                status: 'matched',
                item_id: matchResult.itemId,
                bgg_id: matchResult.bggId,
                matched_name: matchResult.matchedName
              }
            : { status: 'not_found' }
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/associate-item', async (request, response, next) => {
    try {
      const candidateId = integerPathParam(request.params.id);
      const itemId = positiveIntegerBodyField(request.body, 'item_id');
      const matchReasons = JSON.stringify(['Manually associated with an existing catalog item from store item review']);
      const matchPayload = JSON.stringify({ item_id: itemId, source: 'admin_store_item_review' });
      const result = await database.query(
        `
        with linked_item as (
          select id, case when is_version then null else bgg_id end as bgg_id, canonical_name
          from items
          where id = $2
        ),
        updated_candidate as (
          update store_items
          set item_id = linked_item.id,
              is_boardgame = true,
              is_boardgame_confirmed = true,
              match_source = 'MANUAL',
              matched_bgg_id = linked_item.bgg_id,
              matched_name = linked_item.canonical_name,
              match_score = 1.0,
              match_reasons = $3::jsonb,
              match_payload = $4::jsonb,
              auto_list_result = null,
              matched_at = now(),
              processed_at = now(),
              processing_error = '',
              last_updated = now()
          from linked_item
          where store_items.id = $1
          returning store_items.*
        ),
        deleted_duplicate_additional_item as (
          delete from store_item_additional_items siai
          using updated_candidate
          where siai.store_item_id = updated_candidate.id
            and siai.item_id = updated_candidate.item_id
        )
        select ${itemCandidateSelect}
        from updated_candidate
        `,
        [candidateId, itemId, matchReasons, matchPayload]
      );

      if (!result.rows[0]) {
        throw httpError(404, 'Store item or catalog item not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/discovery/listings/:id/copy-cover-to-item', async (request, response, next) => {
    try {
      const candidateId = integerPathParam(request.params.id);
      const targetField = coverImageField(request.body);
      const sourceResult = await database.query('select item_id, image_url from store_items where id = $1', [candidateId]);
      const source = sourceResult.rows[0] as Record<string, unknown> | undefined;
      const sourceUrl = source ? rowString(source, 'image_url') : '';
      const sourceItemId = source?.item_id;
      if (!sourceUrl.trim() || !sourceItemId) {
        throw httpError(400, 'Store item must have a linked catalog item and cover image');
      }
      const imageHash = await prepareCatalogImageHash(catalogImageHasher, sourceUrl);
      const hashField = targetField === 'image_url' ? 'image_phash' : 'image_phash_es';
      const result = await database.query(
        `
        with updated_item as (
          update items i
          set ${targetField} = $2,
              ${hashField} = $3,
              updated_at = now()
          from store_items source
          where source.id = $1
            and source.item_id = i.id
            and source.item_id = $4
            and source.image_url is not distinct from $2
            and nullif(trim(source.image_url), '') is not null
          returning
            i.id, i.canonical_name, i.normalized_name, i.canonical_name_es, i.normalized_name_es,
            i.item_type, i.is_accessory, i.is_rpg, i.parent_item_id, i.bgg_id, i.bgg_url, i.is_version, i.version_of, i.bgg_last_sync_at,
            i.year_published, i.rating, i.weight, i.description, i.description_es, i.short_description,
            i.min_players, i.max_players, i.min_minutes, i.max_minutes, i.complexity,
            i.min_age, i.image_url, i.image_url_es, i.status, i.created_at, i.updated_at
        )
        select
          updated_item.*,
          thing_cache.raw_xml as bgg_thing_raw_xml,
          thing_cache.parsed_json as bgg_thing_parsed_json
        from updated_item
        ${bggThingMetadataJoin('updated_item')}
        `,
        [candidateId, sourceUrl, imageHash, sourceItemId]
      );

      if (!result.rows[0]) {
        throw httpError(409, 'Store item cover or linked item changed while preparing the cover; retry');
      }

      response.json({ data: itemDetailResponse(result.rows[0] as Record<string, unknown>) });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/discovery/listings/:id/listing-status', async (request, response, next) => {
    try {
      const listingStatus = listingStatusField((request.body ?? {}) as Record<string, unknown>, 'listing_status');
      const result = await database.query(
        `
        update store_items
        set listing_status = $1,
            last_updated = now()
        where id = $2
          and ($1 = 'REJECTED' or not store_active or not exists (
            select 1 from store_items sibling
            where sibling.store_id = store_items.store_id and sibling.source_url = store_items.source_url
              and sibling.store_active and sibling.listing_status <> 'REJECTED'
              and (sibling.identity_sku is null) <> (store_items.identity_sku is null)
          ))
        returning ${itemCandidateSelect}
        `,
        [listingStatus, request.params.id]
      );

      if (!result.rows[0]) {
        const prior = await database.query('select id from store_items where id = $1', [request.params.id]);
        if (prior.rows.length) throw httpError(409, 'This URL already uses a different SKU identity. Refresh it through discovery.');
        throw httpError(404, 'Item candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/discovery/listings/:id', async (request, response, next) => {
    try {
      const input = parseItemCandidateInput(request.body);
      const result = await withDiscoveryLock(database, input.store_id, session => session.query(
        `
        with updated_candidate as (
          update store_items
          set store_id = $1,
              source_url = $2,
              source_listing_url = $3,
              title = $4,
              original_title = $5,
              publisher = $6,
              description = $7,
              auto_list_result = case
                when item_id is distinct from $8
                  or title is distinct from $4
                  or image_url is distinct from $18
                then null
                else auto_list_result
              end,
              item_id = $8,
              item_type = $9,
              min_players = $10,
              max_players = $11,
              min_minutes = $12,
              max_minutes = $13,
              min_age = $14,
              language = $15,
              language_source = $16,
              language_evidence = $17,
              image_url = $18,
              listing_status = $19,
              raw_price = $20,
              price = $21,
              price_source = $22,
              currency = $23,
              availability = $24,
              availability_source = $25,
              store_sku = $26,
              raw_payload = $27::jsonb,
              is_boardgame = $28,
              is_boardgame_confirmed = $29,
              category_confidence = $30,
              classification_reasons = $31::jsonb,
              match_source = $32,
              matched_bgg_id = $33,
              matched_name = $34,
              match_score = $35,
              match_reasons = $36::jsonb,
              match_payload = $37::jsonb,
              processing_error = $38,
              affiliate_link = case when $40::boolean then $41::text else affiliate_link end,
              last_updated = now()
          where id = $39
            and (identity_sku is null or
                 (identity_sku = $26 and store_id is not distinct from $1 and source_url = $2))
            and (identity_sku is not null or (not store_active and store_id is not distinct from $1 and source_url = $2 and store_sku = $26)
                 or not exists (
              select 1 from store_items sibling
              where sibling.store_id = $1 and sibling.source_url = $2
                and sibling.identity_sku is not null and sibling.id <> $39
            ))
            and ((source_url_origin is null and store_active = true)
                 or (store_id is not distinct from $1 and source_url = $2))
          returning ${itemCandidateSelect}
        ),
        deleted_duplicate_additional_item as (
          delete from store_item_additional_items siai
          using updated_candidate
          where siai.store_item_id = updated_candidate.id
            and siai.item_id = updated_candidate.item_id
        )
        select ${itemCandidateSelect}
        from updated_candidate
        `,
        [...itemCandidateParams(input), request.params.id, input.affiliate_link !== undefined, input.affiliate_link ?? null]
      ));

      if (!result.rows[0]) {
        const existing = await database.query(
          'select source_url_origin, store_id, source_url, store_active, identity_sku from store_items where id = $1',
          [request.params.id]
        );
        const existingRow = existing.rows[0] as { source_url_origin: string | null; store_id: number | null; source_url: string; store_active: boolean } | undefined;
        if (existingRow && (existingRow.source_url_origin != null || !existingRow.store_active) &&
            (existingRow.store_id !== input.store_id || existingRow.source_url !== input.source_url)) {
          throw httpError(409, 'Discovery URL-pair identity cannot be edited; discover the new source/target pair instead.');
        }
        if (existingRow) throw httpError(409, 'A shared product URL requires its original store and SKU. Refresh it through discovery.');
        throw httpError(404, 'Item candidate not found');
      }

      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/discovery/offer-reviews/next', async (request, response, next) => {
    try {
      const excludedIds = parseReviewExclusions(request.query);
      const result = await database.query(
        `select dic.id
         from store_items dic
         where ${offerReviewEligibility}
           and dic.listing_status = 'PENDING'
           and not (dic.id = any($1::bigint[]))
         order by dic.title asc, dic.id asc
         limit 1`,
        [excludedIds]
      );
      const candidate = result.rows[0] as { id: string | number } | undefined;
      response.json({ data: { candidate_id: candidate ? String(candidate.id) : null } });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/discovery/offer-reviews', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, offerReviewsTableConfig, request.query));
        return;
      }

      const result = await database.query(
        `select ${offerReviewSelect}
         from store_items dic
         left join items i on i.id = dic.item_id
         left join stores s on s.id = dic.store_id
         where ${offerReviewEligibility}
         order by dic.last_updated desc`
      );
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/discovery/item-candidates/:id/product-details', async (request, response, next) => {
    try {
      if (!productDetailsEnrichmentService) {
        throw httpError(503, 'Product details extraction service is not configured');
      }

      const result = await productDetailsEnrichmentService.enrichCandidate(integerPathParam(request.params.id), {
        updateLinkedItem: true
      });

      response.json({
        data: result.candidate,
        extraction: productDetailsExtractionPayload(result.extraction)
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/discovery/item-candidates/:id/catalog-match-preview', async (request, response, next) => {
    try {
      if (!itemMatchingService?.previewCatalogMatch) {
        throw httpError(503, 'Catalog match preview is not configured');
      }
      const result = await itemMatchingService.previewCatalogMatch(integerPathParam(request.params.id));
      response.set('Cache-Control', 'no-store').json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/discovery/item-candidates/:id/match-candidates', async (request, response, next) => {
    try {
      if (!itemMatchingService) {
        throw httpError(503, 'Item matching service is not configured');
      }
      const rows = await itemMatchingService.generateMatchCandidates(integerPathParam(request.params.id));
      response.status(201).json({ data: rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/discovery/item-candidates/:id/match-candidates', async (request, response, next) => {
    try {
      if (!itemMatchingService) {
        throw httpError(503, 'Item matching service is not configured');
      }
      const rows = await itemMatchingService.listMatchCandidates(integerPathParam(request.params.id));
      response.json({ data: rows });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin/review-tasks', async (request, response, next) => {
    try {
      if (hasTableQuery(request.query)) {
        response.json(await queryTable(database, reviewTasksTableConfig, request.query));
        return;
      }

      const result = await database.query('select * from admin_review_tasks order by updated_at desc limit 200');
      response.json({ data: result.rows });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function parseReviewExclusions(query: Record<string, unknown>): string[] {
  if (Object.keys(query).some((key) => key !== 'exclude_ids')) {
    throw httpError(400, 'Only exclude_ids is supported for next review selection');
  }
  if (query.exclude_ids === undefined) {
    return [];
  }
  if (typeof query.exclude_ids !== 'string') {
    throw httpError(400, 'exclude_ids must be a comma-separated list of positive bigint IDs');
  }
  const ids = query.exclude_ids.split(',');
  if (ids.some((id) => !isPositiveBigintId(id))) {
    throw httpError(400, 'exclude_ids must contain only positive bigint IDs');
  }
  return [...new Set(ids)];
}

function isPositiveBigintId(id: string): boolean {
  return /^[1-9]\d*$/.test(id) && id.length <= 19 && BigInt(id) <= 9223372036854775807n;
}

async function queryTable(database: Database, config: TableQueryConfig, query: Record<string, unknown>) {
  const pagination = parsePagination(query);
  const { orderBySql } = parseTableSort(query, config);
  const whereClause = buildTableWhere(query, config);
  const dataParams = [...whereClause.params, pagination.pageSize, pagination.page * pagination.pageSize];
  const limitParam = whereClause.params.length + 1;
  const offsetParam = whereClause.params.length + 2;

  const result = await database.query(
    `select ${config.selectSql}
     ${config.fromSql}
     ${whereClause.sql}
     order by ${orderBySql}
     limit $${limitParam} offset $${offsetParam}`,
    dataParams
  );
  const countResult = await database.query(
    `select count(*)::int as total
     ${config.fromSql}
     ${whereClause.sql}`,
    whereClause.params
  );
  const total = numberField((countResult.rows[0] ?? {}) as Record<string, unknown>, 'total');

  return {
    data: result.rows,
    meta: {
      page: pagination.page,
      page_size: pagination.pageSize,
      total
    }
  };
}

function hasTableQuery(query: Record<string, unknown>) {
  return Object.keys(query).some((key) => key === 'page' || key === 'page_size' || key === 'sort' || key.startsWith('filter_'));
}

function integerPathParam(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw httpError(400, 'id must be a positive integer');
  }
  return parsed;
}

function positiveIntegerBodyField(body: unknown, key: string): number {
  const value = (body ?? {}) as Record<string, unknown>;
  const rawValue = value[key];
  const parsed = typeof rawValue === 'string' || typeof rawValue === 'number' ? Number(rawValue) : NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw httpError(400, `${key} must be a positive integer`);
  }
  return parsed;
}

function parseStoreInput(body: unknown): StoreInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const input: StoreInput = {
    active: value.active == null ? null : booleanField(value, 'active', true),
    canonical_domain: stringField(value, 'canonical_domain'),
    city: stringField(value, 'city'),
    country: stringField(value, 'country') || 'Mexico',
    discovery_active: value.discovery_active == null ? null : booleanField(value, 'discovery_active', true),
    facebook_url: stringField(value, 'facebook_url'),
    instagram_url: stringField(value, 'instagram_url'),
    logo_url: stringField(value, 'logo_url'),
    name: stringField(value, 'name'),
    platform: stringField(value, 'platform'),
    state: stringField(value, 'state'),
    status: stringField(value, 'status') || 'active',
    update_active: value.update_active == null ? null : booleanField(value, 'update_active', true),
    website_url: stringField(value, 'website_url')
  };

  if (!input.name || !input.canonical_domain || !input.website_url) {
    throw httpError(400, 'name, canonical_domain, and website_url are required');
  }
  input.website_url = storeWebsiteUrl(input.platform, input.website_url);

  return input;
}

function storeParams(input: StoreInput): unknown[] {
  return [
    input.name,
    input.canonical_domain,
    input.website_url,
    input.platform,
    input.instagram_url,
    input.facebook_url,
    input.city,
    input.state,
    input.country,
    input.logo_url,
    input.status,
    input.active,
    input.discovery_active,
    input.update_active
  ];
}

function parseFrontPageCategoryInput(body: unknown): FrontPageCategoryInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const categoryType = stringField(value, 'category_type').toLowerCase();
  if (categoryType !== 'category' && categoryType !== 'family' && categoryType !== 'mechanic') {
    throw httpError(400, 'category_type must be category, family, or mechanic');
  }

  const input: FrontPageCategoryInput = {
    category_id: positiveIntegerBodyField(body, 'category_id'),
    category_type: categoryType,
    order: numberField(value, 'order'),
    title: stringField(value, 'title')
  };

  if (!input.title) {
    throw httpError(400, 'title is required');
  }

  return input;
}

function frontPageCategoryParams(input: FrontPageCategoryInput): unknown[] {
  return [input.category_type, input.category_id, input.title, input.order];
}

function frontPageCategoryOptionsSql(onlyUnlinkedGames: boolean): string {
  const unlinkedFilterSql = onlyUnlinkedGames
    ? `
      where not exists (
        select 1
        from item_categories existing_ic
        join front_page_categories existing_category_fpc
          on existing_category_fpc.category_type = 'category'
         and existing_category_fpc.category_id = existing_ic.category_id
        where existing_ic.item_id = qi.item_id
      )
      and not exists (
        select 1
        from item_families existing_ifa
        join front_page_categories existing_family_fpc
          on existing_family_fpc.category_type = 'family'
         and existing_family_fpc.category_id = existing_ifa.family_id
        where existing_ifa.item_id = qi.item_id
      )
      and not exists (
        select 1
        from item_mechanics existing_im
        join front_page_categories existing_mechanic_fpc
          on existing_mechanic_fpc.category_type = 'mechanic'
         and existing_mechanic_fpc.category_id = existing_im.mechanic_id
        where existing_im.item_id = qi.item_id
      )
    `
    : '';

  return `
    with qualified_items as (
      ${frontPageCategoryQualifiedItemsSql()}
    ),
    countable_items as (
      select qi.item_id
      from qualified_items qi
      ${unlinkedFilterSql}
    )
    select category_type, category_id, bgg_id, name, name_es, front_page_category_id, game_count
    from (
      select
        'category' as category_type,
        bc.id as category_id,
        bc.bgg_id,
        bc.name,
        bc.name_es,
        fpc.id as front_page_category_id,
        coalesce(ic.game_count, 0) as game_count
      from boardgame_categories bc
      left join (
        select min(id) as id, category_id
        from front_page_categories
        where category_type = 'category'
        group by category_id
      ) fpc on fpc.category_id = bc.id
      left join (
        select ic.category_id, count(*)::int as game_count
        from item_categories ic
        join countable_items ci on ci.item_id = ic.item_id
        group by ic.category_id
      ) ic on ic.category_id = bc.id
      union all
      select
        'family' as category_type,
        bf.id as category_id,
        bf.bgg_id,
        bf.name,
        bf.name_es,
        fpc.id as front_page_category_id,
        coalesce(ifa.game_count, 0) as game_count
      from boardgame_families bf
      left join (
        select min(id) as id, category_id
        from front_page_categories
        where category_type = 'family'
        group by category_id
      ) fpc on fpc.category_id = bf.id
      left join (
        select ifa.family_id as category_id, count(*)::int as game_count
        from item_families ifa
        join countable_items ci on ci.item_id = ifa.item_id
        group by ifa.family_id
      ) ifa on ifa.category_id = bf.id
      union all
      select
        'mechanic' as category_type,
        bm.id as category_id,
        bm.bgg_id,
        bm.name,
        bm.name_es,
        fpc.id as front_page_category_id,
        coalesce(im.game_count, 0) as game_count
      from boardgame_mechanics bm
      left join (
        select min(id) as id, category_id
        from front_page_categories
        where category_type = 'mechanic'
        group by category_id
      ) fpc on fpc.category_id = bm.id
      left join (
        select im.mechanic_id as category_id, count(*)::int as game_count
        from item_mechanics im
        join countable_items ci on ci.item_id = im.item_id
        group by im.mechanic_id
      ) im on im.category_id = bm.id
    ) options
    order by category_type asc, name asc
  `;
}

function frontPageCategoryProductsSql(categoryType: string): string {
  const normalizedType = categoryType.toLowerCase();

  if (normalizedType === 'category') {
    return frontPageCategoryProductsSqlFor('item_categories ic', 'ic.item_id', 'ic.category_id');
  }
  if (normalizedType === 'family') {
    return frontPageCategoryProductsSqlFor('item_families ifa', 'ifa.item_id', 'ifa.family_id');
  }
  if (normalizedType === 'mechanic') {
    return frontPageCategoryProductsSqlFor('item_mechanics im', 'im.item_id', 'im.mechanic_id');
  }

  throw httpError(400, 'category_type must be category, family, or mechanic');
}

function frontPageCategoryProductsSqlFor(relationSql: string, itemIdSql: string, categoryIdSql: string): string {
  return `
    with qualified_items as (
      ${frontPageCategoryQualifiedItemsSql()}
    )
    select
      i.id,
      i.canonical_name,
      i.canonical_name_es,
      i.image_url,
      i.image_url_es,
      i.item_type,
      i.year_published
    from ${relationSql}
    join qualified_items qi on qi.item_id = ${itemIdSql}
    join items i on i.id = ${itemIdSql}
    where ${categoryIdSql} = $1
    order by i.canonical_name asc
    limit 500
  `;
}

function frontPageCategoryQualifiedItemsSql(): string {
  return `
      select ai.id as item_id
      from active_item ai
      where ai.has_approved_listing = true
        and ai.is_expansion = false
  `.trim();
}

function parseStoreCandidateInput(body: unknown): StoreCandidateInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const input: StoreCandidateInput = {
    canonical_domain: stringField(value, 'canonical_domain'),
    city: stringField(value, 'city'),
    confidence: numberField(value, 'confidence'),
    country: stringField(value, 'country') || 'Mexico',
    evidence: listField(value, 'evidence'),
    facebook_url: stringField(value, 'facebook_url'),
    instagram_url: stringField(value, 'instagram_url'),
    state: stringField(value, 'state'),
    store_logo: stringField(value, 'store_logo'),
    store_name: stringField(value, 'store_name'),
    website_url: stringField(value, 'website_url')
  };

  if (!input.store_name || !input.canonical_domain || !input.website_url) {
    throw httpError(400, 'store_name, canonical_domain, and website_url are required');
  }

  return input;
}

function storeCandidateParams(input: StoreCandidateInput): unknown[] {
  return [
    input.store_name,
    input.canonical_domain,
    input.website_url,
    input.instagram_url,
    input.facebook_url,
    input.city,
    input.state,
    input.country,
    input.store_logo,
    input.confidence,
    JSON.stringify(input.evidence)
  ];
}

function parseItemInput(body: unknown): ItemInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const canonicalName = stringField(value, 'canonical_name');
  const normalizedName = stringField(value, 'normalized_name') || normalizeItemName(canonicalName);
  const canonicalNameEs = stringField(value, 'canonical_name_es');
  const normalizedNameEs = stringField(value, 'normalized_name_es') || normalizeItemName(canonicalNameEs);
  const shortDescription = value.short_description;
  if (shortDescription !== undefined && shortDescription !== null &&
      (typeof shortDescription !== 'string' || INVALID_SHORT_DESCRIPTION_CHARACTERS.test(shortDescription))) {
    throw httpError(400, 'short_description must be a single line of text or null');
  }
  const generatedShortDescription = normalizeGeneratedShortDescription(value.generated_short_description);
  if (value.generated_short_description !== undefined && generatedShortDescription === undefined) {
    throw httpError(400, `generated_short_description must contain 1 to ${MAX_GENERATED_SHORT_DESCRIPTION_LENGTH} characters on one line`);
  }
  const input: ItemInput = {
    bgg_id: nullableIntegerField(value, 'bgg_id'),
    bgg_url: stringField(value, 'bgg_url'),
    canonical_name: canonicalName,
    canonical_name_es: canonicalNameEs,
    complexity: nullableNumberField(value, 'complexity'),
    description: stringField(value, 'description'),
    description_es: stringField(value, 'description_es'),
    generated_short_description: generatedShortDescription,
    image_url: stringField(value, 'image_url'),
    image_url_es: stringField(value, 'image_url_es'),
    item_type: stringField(value, 'item_type') || 'base_game',
    max_minutes: nullableIntegerField(value, 'max_minutes'),
    max_players: nullableIntegerField(value, 'max_players'),
    min_age: nullableIntegerField(value, 'min_age'),
    min_minutes: nullableIntegerField(value, 'min_minutes'),
    min_players: nullableIntegerField(value, 'min_players'),
    normalized_name: normalizedName,
    normalized_name_es: normalizedNameEs,
    parent_item_id: nullableIntegerField(value, 'parent_item_id'),
    rating: nullableNumberField(value, 'rating'),
    short_description: typeof shortDescription === 'string' ? shortDescription.trim() || null : shortDescription,
    status: stringField(value, 'status') || 'draft',
    weight: nullableNumberField(value, 'weight'),
    year_published: nullableIntegerField(value, 'year_published')
  };

  if (!input.canonical_name || !input.normalized_name || !input.item_type) {
    throw httpError(400, 'canonical_name, normalized_name, and item_type are required');
  }

  return input;
}

function itemParams(input: ItemInput): unknown[] {
  return [
    input.canonical_name,
    input.normalized_name,
    input.canonical_name_es,
    input.normalized_name_es,
    input.item_type,
    input.parent_item_id,
    input.bgg_id,
    input.bgg_url,
    input.year_published,
    input.description,
    input.description_es,
    input.min_players,
    input.max_players,
    input.min_minutes,
    input.max_minutes,
    input.complexity,
    input.rating,
    input.weight,
    input.min_age,
    input.image_url,
    input.image_url_es,
    input.status
  ];
}

function parseItemRelationshipInput(body: unknown): ItemRelationshipInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const direction = stringField(value, 'direction').toLowerCase() || 'outgoing';
  if (direction !== 'incoming' && direction !== 'outgoing') {
    throw httpError(400, 'direction must be incoming or outgoing');
  }

  const input: ItemRelationshipInput = {
    direction,
    link_type: stringField(value, 'link_type').toLowerCase(),
    related_item_id: positiveIntegerBodyField(body, 'related_item_id'),
    source: stringField(value, 'source') || 'admin',
    source_ref: stringField(value, 'source_ref')
  };

  if (!input.link_type) {
    throw httpError(400, 'link_type is required');
  }

  return input;
}

function parseAffiliateLink(value: unknown): string | null | undefined {
  // Older clients omit this field. Only an explicit blank or null clears it.
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') {
    const link = value.trim();
    if (!link) return null;
    if (/^https?:\/\/[^/?#]/i.test(link) && !/[\s\\\x00-\x1f\x7f]/.test(link) && URL.canParse(link)) {
      const url = new URL(link);
      if (!url.username && !url.password) return link;
    }
  }
  throw httpError(400, 'affiliate_link must be a valid HTTP or HTTPS URL without credentials, or blank');
}

function parseItemCandidateInput(body: unknown): ItemCandidateInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const title = stringField(value, 'title');
  const input: ItemCandidateInput = {
    affiliate_link: parseAffiliateLink(value.affiliate_link),
    availability: stringField(value, 'availability') || 'unknown',
    availability_source: stringField(value, 'availability_source') || 'none',
    category_confidence: nullableNumberField(value, 'category_confidence'),
    classification_reasons: jsonField(value, 'classification_reasons', []),
    currency: stringField(value, 'currency') || 'MXN',
    description: stringField(value, 'description'),
    image_url: stringField(value, 'image_url'),
    is_boardgame: booleanField(value, 'is_boardgame'),
    is_boardgame_confirmed: booleanField(value, 'is_boardgame_confirmed'),
    item_id: nullableIntegerField(value, 'item_id'),
    item_type: stringField(value, 'item_type') || 'unknown',
    language: stringField(value, 'language'),
    language_evidence: stringField(value, 'language_evidence'),
    language_source: stringField(value, 'language_source'),
    match_payload: jsonField(value, 'match_payload', {}),
    match_reasons: jsonField(value, 'match_reasons', []),
    match_score: nullableNumberField(value, 'match_score'),
    match_source: stringField(value, 'match_source'),
    matched_bgg_id: nullableIntegerField(value, 'matched_bgg_id'),
    matched_name: stringField(value, 'matched_name'),
    max_minutes: nullableIntegerField(value, 'max_minutes'),
    max_players: nullableIntegerField(value, 'max_players'),
    min_age: nullableIntegerField(value, 'min_age'),
    min_minutes: nullableIntegerField(value, 'min_minutes'),
    min_players: nullableIntegerField(value, 'min_players'),
    original_title: stringField(value, 'original_title') || title,
    price: nullableNumberField(value, 'price'),
    price_source: stringField(value, 'price_source') || 'none',
    processing_error: stringField(value, 'processing_error'),
    publisher: stringField(value, 'publisher'),
    raw_payload: jsonField(value, 'raw_payload', {}),
    raw_price: stringField(value, 'raw_price'),
    source_listing_url: stringField(value, 'source_listing_url'),
    source_url: stringField(value, 'source_url'),
    listing_status: listingStatusField(value, 'listing_status'),
    store_id: nullableIntegerField(value, 'store_id'),
    store_sku: stringField(value, 'store_sku'),
    title
  };

  if (!input.title || !input.source_url) {
    throw httpError(400, 'title and source_url are required');
  }

  return input;
}

function itemCandidateParams(input: ItemCandidateInput): unknown[] {
  return [
    input.store_id,
    input.source_url,
    input.source_listing_url,
    input.title,
    input.original_title,
    input.publisher,
    input.description,
    input.item_id,
    input.item_type,
    input.min_players,
    input.max_players,
    input.min_minutes,
    input.max_minutes,
    input.min_age,
    input.language,
    input.language_source,
    input.language_evidence,
    input.image_url,
    input.listing_status,
    input.raw_price,
    input.price,
    input.price_source,
    input.currency,
    input.availability,
    input.availability_source,
    input.store_sku,
    input.raw_payload,
    input.is_boardgame,
    input.is_boardgame_confirmed,
    input.category_confidence,
    input.classification_reasons,
    input.match_source,
    input.matched_bgg_id,
    input.matched_name,
    input.match_score,
    input.match_reasons,
    input.match_payload,
    input.processing_error
  ];
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  return typeof field === 'string' ? field.trim() : '';
}

function listingStatusField(value: Record<string, unknown>, key: string): string {
  const status = stringField(value, key).toUpperCase() || 'PENDING';
  if (!['PENDING', 'LISTED', 'UNLISTED', 'REJECTED'].includes(status)) {
    throw httpError(400, `${key} must be PENDING, LISTED, UNLISTED, or REJECTED`);
  }
  return status;
}

function booleanField(value: Record<string, unknown>, key: string, defaultValue = false): boolean {
  const field = value[key];
  if (typeof field === 'boolean') {
    return field;
  }
  if (typeof field === 'number') {
    return field !== 0;
  }
  if (typeof field === 'string') {
    const normalized = field.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes';
  }
  return defaultValue;
}

function parseConfirmationSource(body: unknown): 'admin' | 'automated' {
  const value = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const source = stringField(value, 'confirmation_source').toLowerCase();
  if (!source || source === 'admin') {
    return 'admin';
  }
  if (source === 'automated') {
    return 'automated';
  }
  throw httpError(400, 'confirmation_source must be admin or automated');
}

function createAutomatedMatchRunner() {
  const pending = new Map<string, Promise<void>>();
  const completed = new Map<string, number>();

  return async (key: string, match: () => Promise<void>): Promise<void> => {
    const existing = pending.get(key);
    if (existing) return existing;

    const expiresAt = completed.get(key);
    if (expiresAt !== undefined) {
      if (expiresAt > Date.now()) return;
      completed.delete(key);
    }
    if (pending.size >= MAX_PENDING_AUTOMATED_MATCHES) {
      throw httpError(429, 'Too many automated item matches in progress');
    }

    // The match can succeed even when the following row read or response fails.
    const operation = Promise.resolve().then(match).then(() => {
      completed.set(key, Date.now() + COMPLETED_AUTOMATED_MATCH_TTL_MS);
      if (completed.size > MAX_COMPLETED_AUTOMATED_MATCHES) {
        const oldest = completed.keys().next();
        if (!oldest.done) completed.delete(oldest.value);
      }
    }).finally(() => pending.delete(key));
    pending.set(key, operation);
    return operation;
  };
}

function rowString(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  return typeof field === 'string' || typeof field === 'number' ? String(field).trim() : '';
}

function rowInteger(value: Record<string, unknown>, key: string): number | null {
  const field = value[key];
  if (field === null || field === undefined || field === '') {
    return null;
  }
  const parsed = typeof field === 'number' ? field : Number(field);
  return Number.isInteger(parsed) ? parsed : null;
}

function coverImageField(body: unknown): CoverImageField {
  const value = stringField((body ?? {}) as Record<string, unknown>, 'target_field');
  if (value !== 'image_url' && value !== 'image_url_es') {
    throw httpError(400, 'target_field must be image_url or image_url_es');
  }
  return value;
}

function itemDetailResponse(row: Record<string, unknown>): Record<string, unknown> {
  const { bgg_thing_parsed_json: parsedJson, bgg_thing_raw_xml: rawXml, ...item } = row;
  return rowInteger(item, 'bgg_id')
    ? { ...item, bgg_alternate_names: bggAlternateNamesFromCache(parsedJson, rawXml) }
    : item;
}

function bggAlternateNamesFromCache(parsedJson: unknown, rawXml: unknown): string[] {
  const parsed = parsedJsonObject(parsedJson);
  if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'alternateNames')) {
    return uniqueStringList(parsed.alternateNames);
  }

  if (typeof rawXml !== 'string' || !rawXml.trim()) {
    return [];
  }

  try {
    return uniqueStringList(parseBggThingResponse(rawXml)?.alternateNames);
  } catch {
    return [];
  }
}

function parsedJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function uniqueStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
}

function productDetailsFromCandidate(candidate: Record<string, unknown>): ProductDetails {
  return {
    maxMinutes: rowInteger(candidate, 'max_minutes'),
    maxPlayers: rowInteger(candidate, 'max_players'),
    minAge: rowInteger(candidate, 'min_age'),
    minMinutes: rowInteger(candidate, 'min_minutes'),
    minPlayers: rowInteger(candidate, 'min_players')
  };
}

function productDetailsExtractionPayload(result: ProductDetailsExtractionResult): Record<string, unknown> {
  return {
    details: productDetailsPayload(result.details),
    extracted_details: productDetailsPayload(result.extractedDetails),
    metadata: result.metadata,
    model: result.model,
    prompt_version: result.promptVersion,
    skipped: result.skipped
  };
}

function productDetailsPayload(details: ProductDetails): Record<string, number | null> {
  return {
    max_minutes: details.maxMinutes,
    max_players: details.maxPlayers,
    min_age: details.minAge,
    min_minutes: details.minMinutes,
    min_players: details.minPlayers
  };
}

function hasRowValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function itemTypeFromCandidate(candidate: Record<string, unknown>): 'base_game' | 'expansion' {
  return rowString(candidate, 'item_type') === 'expansion' ? 'expansion' : 'base_game';
}

function parseCreateItemFromCandidateOptions(body: unknown): {
  bggId: number | null;
  extendsItem: boolean;
  extendsItemId: number | null;
  implementsBggItem: boolean;
  matchPayload: Record<string, unknown>;
  overrideDescription: boolean;
} {
  const value = (body ?? {}) as Record<string, unknown>;
  const implementsBggItem = booleanField(value, 'implements');
  const extendsItem = booleanField(value, 'extends');
  const overrideDescription = booleanField(value, 'override_description');
  const bggId = implementsBggItem ? positiveIntegerBodyField(body, 'bgg_id') : null;
  const extendsItemId = extendsItem ? positiveIntegerBodyField(body, 'extends_item_id') : null;
  if (overrideDescription && !implementsBggItem) {
    throw httpError(400, 'override_description requires implements');
  }
  const matchPayload: Record<string, unknown> = {};
  if (implementsBggItem && bggId !== null) {
    matchPayload.bgg_id = bggId;
    matchPayload.implements = true;
  }
  if (overrideDescription) {
    matchPayload.override_description = true;
  }
  if (extendsItem && extendsItemId !== null) {
    matchPayload.extends = true;
    matchPayload.extends_item_id = extendsItemId;
  }
  matchPayload.source = 'admin_manual_create_item';
  return {
    bggId,
    extendsItem,
    extendsItemId,
    implementsBggItem,
    matchPayload,
    overrideDescription
  };
}

function normalizeItemName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function numberField(value: Record<string, unknown>, key: string): number {
  const field = value[key];
  if (field === '' || field === null || field === undefined) {
    return 0;
  }

  const parsed = typeof field === 'number' ? field : Number(field);
  return Number.isFinite(parsed) ? parsed : 0;
}

function nullableIntegerField(value: Record<string, unknown>, key: string): number | null {
  const parsed = nullableNumberField(value, key);
  return parsed === null || !Number.isInteger(parsed) ? null : parsed;
}

function nullableNumberField(value: Record<string, unknown>, key: string): number | null {
  const field = value[key];
  if (field === '' || field === null || field === undefined) {
    return null;
  }

  const parsed = typeof field === 'number' ? field : Number(field);
  return Number.isFinite(parsed) ? parsed : null;
}

function jsonField(value: Record<string, unknown>, key: string, fallback: unknown): string {
  const field = value[key];
  if (field === '' || field === null || field === undefined) {
    return JSON.stringify(fallback);
  }

  if (typeof field === 'string') {
    try {
      return JSON.stringify(JSON.parse(field));
    } catch {
      throw httpError(400, `${key} must be valid JSON`);
    }
  }

  return JSON.stringify(field);
}

function listField(value: Record<string, unknown>, key: string): string[] {
  const field = value[key];
  if (Array.isArray(field)) {
    return field.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof field === 'string') {
    return field
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

function httpError(status: number, message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}
