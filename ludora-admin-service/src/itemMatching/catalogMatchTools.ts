import type { Database } from '../db.js';
import { normalizeTitle } from './itemMatcher.js';

export type CatalogMatchListing = {
  id: number | string;
  title: string;
  source_url?: string | null;
  image_url?: string | null;
  item_type?: string | null;
  language?: string | null;
  publisher?: string | null;
};

type CatalogItemSummary = {
  id: number;
  title: string;
  title_es: string;
  item_type: string;
  parent_item_id: number | null;
  is_version: boolean;
};

export type CatalogMatchItem = CatalogItemSummary & {
  bgg_id: number | null;
  parent_title: string | null;
  edition_of_item_id: number | null;
  edition_of_title: string | null;
  editions: CatalogItemSummary[];
  publishers: string[];
  image_url: string | null;
  image_url_es: string | null;
};

export type LinkedCatalogListing = {
  id: number;
  item_id: number;
  title: string;
  source_url: string;
  image_url: string | null;
};

type PgId = number | string;

type ItemRow = Omit<CatalogItemSummary, 'id' | 'parent_item_id'> & {
  id: PgId;
  parent_item_id: PgId | null;
};

type ItemDetailRow = ItemRow & Omit<CatalogMatchItem, keyof CatalogItemSummary | 'bgg_id' | 'edition_of_item_id' | 'editions'> & {
  bgg_id: PgId | null;
  edition_of_item_id: PgId | null;
  editions: ItemRow[];
};

type LinkedListingRow = Omit<LinkedCatalogListing, 'id' | 'item_id'> & { id: PgId; item_id: PgId };

const resultLimit = 6;

export function createCatalogMatchTools(database: Database, listing: CatalogMatchListing) {
  return {
    async searchCatalog(query: string): Promise<CatalogItemSummary[]> {
      const normalized = normalizeTitle(query);
      if (!normalized) return [];
      const { rows } = await database.query(
        `with names as (
           select id as item_id, normalized_name as name from items
           union all
           select id as item_id, normalized_name_es as name from items
           union all
           select item_id, normalized_alias as name from item_aliases
         ), ranked as (
           select item_id, max(case when name = $1 then 2 when position($1 in name) > 0 then 1 else 0 end) as rank
           from names
           where string_to_array(name, ' ') @> string_to_array($1, ' ')
           group by item_id
           order by rank desc, item_id
           limit $2
         )
         select i.id, left(i.canonical_name, 240) as title, left(i.canonical_name_es, 240) as title_es,
                i.item_type, i.parent_item_id, i.is_version
         from ranked join items i on i.id = ranked.item_id
         order by ranked.rank desc, i.id`,
        [normalized, resultLimit]
      );
      return (rows as ItemRow[]).map(catalogSummary);
    },

    async searchLinkedListings(query: string, itemId: number | null = null): Promise<LinkedCatalogListing[]> {
      const normalized = normalizeTitle(query.slice(0, 240));
      if (!normalized) return [];
      const { rows } = await database.query(
        `select si.id, si.item_id, left(si.title, 240) as title,
                si.source_url, si.image_url
         from store_items si
         join items i on i.id = si.item_id
         cross join lateral (
           select trim(regexp_replace(
             lower(translate(replace(si.title, '&', ' and '),
               'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')), '[^a-z0-9]+', ' ', 'g'
           )) as title_key
         ) normalized
         where si.id <> $1
           and ($2 = '' or rtrim(si.source_url, '/') <> rtrim($2, '/'))
           and si.listing_status = 'LISTED'
           and si.is_boardgame_confirmed
           and ($3::bigint is null or si.item_id = $3)
           and string_to_array(normalized.title_key, ' ') @> string_to_array($4, ' ')
         order by (normalized.title_key = $4) desc, (position($4 in normalized.title_key) > 0) desc,
                  length(normalized.title_key), si.id
         limit $5`,
        [listing.id, listing.source_url?.trim() ?? '', itemId, normalized, resultLimit]
      );
      return (rows as LinkedListingRow[]).map((row) => ({
        ...row,
        id: Number(row.id),
        item_id: Number(row.item_id),
        source_url: boundedUrl(row.source_url) ?? '',
        image_url: boundedUrl(row.image_url)
      }));
    },

    async getCatalogItem(id: number): Promise<CatalogMatchItem | null> {
      const { rows } = await database.query(
        `select i.id, left(i.canonical_name, 240) as title, left(i.canonical_name_es, 240) as title_es,
                i.item_type, i.parent_item_id, i.is_version, i.bgg_id, i.image_url, i.image_url_es,
                left(parent.canonical_name, 240) as parent_title,
                edition_parent.id as edition_of_item_id,
                left(edition_parent.canonical_name, 240) as edition_of_title,
                array(select left(p.name, 120)
                      from item_publishers ip join publishers p on p.id = ip.publisher_id
                      where ip.item_id = i.id order by p.name limit $2) as publishers,
                coalesce((select jsonb_agg(editions order by editions.id) from (
                  select edition.id::text as id, left(edition.canonical_name, 240) as title,
                         left(edition.canonical_name_es, 240) as title_es, edition.item_type,
                         edition.parent_item_id::text, edition.is_version
                  from items edition
                  where not i.is_version and edition.is_version and edition.version_of = i.bgg_id
                  order by edition.id limit $2
                ) editions), '[]'::jsonb) as editions
         from items i
         left join items parent on parent.id = i.parent_item_id
         left join items edition_parent on i.is_version and not edition_parent.is_version and edition_parent.bgg_id = i.version_of
         where i.id = $1`,
        [id, resultLimit]
      );
      const row = rows[0] as ItemDetailRow | undefined;
      if (!row) return null;
      return {
        ...catalogSummary(row),
        bgg_id: nullableId(row.bgg_id),
        parent_title: row.parent_title ?? null,
        edition_of_item_id: nullableId(row.edition_of_item_id),
        edition_of_title: row.edition_of_title ?? null,
        editions: (row.editions ?? []).map(catalogSummary),
        publishers: row.publishers ?? [],
        image_url: boundedUrl(row.image_url),
        image_url_es: boundedUrl(row.image_url_es)
      };
    }
  };
}

function catalogSummary(row: ItemRow): CatalogItemSummary {
  return {
    id: Number(row.id),
    title: row.title,
    title_es: row.title_es,
    item_type: row.item_type,
    parent_item_id: nullableId(row.parent_item_id),
    is_version: row.is_version
  };
}

function nullableId(id: PgId | null | undefined): number | null {
  return id == null ? null : Number(id);
}

export function boundedUrl(value: string | null | undefined): string | null {
  if (!value?.trim() || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
