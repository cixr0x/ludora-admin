import type { Database, SessionDatabase } from '../db.js';
import { normalizeTitle } from '../itemMatching/itemMatcher.js';
import { boundedList, boundedText, objectValue, websiteError, type WebsiteCapture } from './websiteCapture.js';
import { boundedNumber, parseItemType, parseWebsiteNumbers, type ItemType, type WebsiteNumbers } from './websiteFields.js';

type NamedChoice = { id: string } | { name: string };
export type ReviewedWebsiteGame = WebsiteNumbers & {
  title: string;
  spanishTitle: string;
  description: string;
  descriptionEs: string;
  shortDescription: string;
  itemType: ItemType;
  parentId: string | null;
  coverIndex: number | null;
  publishers: NamedChoice[];
  designers: NamedChoice[];
  artists: NamedChoice[];
  categoryIds: string[];
  mechanicIds: string[];
};

type Titles = Pick<ReviewedWebsiteGame, 'title' | 'spanishTitle'>;
type Duplicate = { id: string; title: string; sourceMatch: boolean; titleMatch: boolean };
type CatalogOption = { id: string; name: string; aliases?: string[] };
type SaveResult = { id: string; conflict: boolean };
type PrepareCover = (index: number) => Promise<{ url: string; hash: string | null }>;

export function parseWebsiteTitles(input: unknown): Titles {
  const body = objectValue(input, 'Titles');
  return {
    title: boundedText(body.title, 200, 'Title'),
    spanishTitle: boundedText(body.spanishTitle, 200, 'Spanish title')
  };
}

export function parseReviewedWebsiteGame(input: unknown, capture: WebsiteCapture): ReviewedWebsiteGame {
  const body = objectValue(input, 'Reviewed draft');
  if (body.confirmed !== true) throw websiteError(400, 'Confirm the reviewed title and item type before saving.');
  const titles = parseWebsiteTitles(body);
  const normalizedTitle = normalizedName(titles.title);
  if (!normalizedTitle) throw websiteError(400, 'Enter a title containing letters or numbers.');
  if (Buffer.byteLength(normalizedTitle) > 1_000) throw websiteError(400, 'The title is too long after normalization.');
  if (titles.spanishTitle && !normalizedName(titles.spanishTitle)) {
    throw websiteError(400, 'Enter a Spanish title containing letters or numbers.');
  }
  const itemType = parseItemType(body.itemType);
  const parentId = body.parentId === null ? null : catalogId(body.parentId);
  if (parentId && itemType !== 'expansion') throw websiteError(400, 'A base game cannot have an expansion parent.');
  const shortDescription = boundedText(body.shortDescription, 500, 'Spanish short description');
  if (/[\r\n\u2028\u2029]/u.test(shortDescription)) {
    throw websiteError(400, 'Spanish short description must be a single line.');
  }
  return {
    ...titles,
    ...parseWebsiteNumbers(body),
    description: boundedText(body.description, 6_000, 'Source description'),
    descriptionEs: boundedText(body.descriptionEs, 6_000, 'Spanish description'),
    shortDescription,
    itemType,
    parentId,
    coverIndex: boundedNumber(body.coverIndex, 0, capture.images.length - 1, 'coverIndex'),
    publishers: namedChoices(body.publishers, 'Publishers'),
    designers: namedChoices(body.designers, 'Designers'),
    artists: namedChoices(body.artists, 'Artists'),
    categoryIds: [...new Set(boundedList(body.categoryIds, 20, 'Categories', catalogId))],
    mechanicIds: [...new Set(boundedList(body.mechanicIds, 20, 'Mechanics', catalogId))]
  };
}

export function createWebsiteCatalog(database: Database) {
  return {
    async duplicates(sourceUrl: string, titles: Titles): Promise<Duplicate[]> {
      const names = [...new Set([titles.title, titles.spanishTitle].flatMap((title) =>
        [normalizedName(title), normalizeTitle(title)]).filter(Boolean))];
      const matches = await database.query(
        'select id::text, coalesce(nullif(canonical_name_es, \'\'), canonical_name) as title, "sourceMatch", "titleMatch" ' +
        'from (' +
        '  select i.id, i.canonical_name, i.canonical_name_es, coalesce(i.source_website_url = $1, false) as "sourceMatch",' +
        '    (i.normalized_name = any($2::text[]) or i.normalized_name_es = any($2::text[]) or exists (' +
        '      select 1 from item_aliases a where a.item_id = i.id and a.normalized_alias = any($2::text[])' +
        '    )) as "titleMatch"' +
        '  from items i' +
        ') matches where "sourceMatch" or "titleMatch" order by "sourceMatch" desc, "titleMatch" desc, id limit 20',
        [sourceUrl, names]
      );
      return matches.rows as Duplicate[];
    },
    async options(kind: string, query: string): Promise<CatalogOption[]> {
      const matches = await database.query(optionSql(kind), ['%' + escapeLike(query) + '%']);
      return matches.rows as CatalogOption[];
    },
    async save(capture: WebsiteCapture, review: ReviewedWebsiteGame, prepareCover?: PrepareCover): Promise<SaveResult> {
      const sessionDatabase = database as Partial<SessionDatabase>;
      if (!sessionDatabase.withSession) throw websiteError(503, 'A catalog write session is unavailable. Try again shortly.');
      if (review.coverIndex !== null && !prepareCover) throw websiteError(503, 'Cover storage is unavailable. Try again or choose No cover.');
      const cover = review.coverIndex === null ? null : await prepareCover!(review.coverIndex);
      return sessionDatabase.withSession(async (session): Promise<SaveResult> => {
        await session.query('begin');
        let committed = false;
        try {
          const normalizedTitle = normalizedName(review.title);
          const inserted = await session.query(insertItemSql, [
            review.title, normalizedTitle, review.spanishTitle, normalizedName(review.spanishTitle), review.itemType,
            review.year, review.description, review.descriptionEs, review.shortDescription || null,
            review.minPlayers, review.maxPlayers, review.minMinutes, review.maxMinutes, review.minAge,
            cover?.url ?? '', cover?.hash ?? null, capture.sourceUrl
          ]);
          const id = firstId(inserted.rows);
          if (!id) {
            const existing = await session.query(
              'select id from items where source_website_url = $1 and normalized_name = $2',
              [capture.sourceUrl, normalizedTitle]
            );
            const existingId = firstId(existing.rows);
            if (!existingId) throw websiteError(409, 'The source and title were just saved. Check again for duplicates.');
            return { id: existingId, conflict: true };
          }
          if (review.parentId) {
            const parent = await session.query(
              "select id from items where id = $1 and item_type = 'base_game' and not is_version and not is_accessory and not is_rpg for share",
              [review.parentId]
            );
            if (!firstId(parent.rows)) throw websiteError(400, 'The selected base game is no longer available.');
          }
          await linkTaxonomy(session, id, review.categoryIds, 'categories', 'category');
          await linkTaxonomy(session, id, review.mechanicIds, 'mechanics', 'mechanic');
          for (const publisher of sortChoices(review.publishers)) {
            const publisherId = await resolvePublisher(session, publisher);
            await session.query('insert into item_publishers (item_id, publisher_id) values ($1, $2) on conflict do nothing',
              [id, publisherId]);
          }
          for (const [role, credits] of [['designer', review.designers], ['artist', review.artists]] as const) {
            for (const credit of sortChoices(credits)) {
              const contributorId = await resolveContributor(session, credit);
              await session.query(
                'insert into item_contributors (item_id, contributor_id, contribution_role) values ($1, $2, $3) on conflict do nothing',
                [id, contributorId, role]
              );
            }
          }
          if (review.parentId) {
            await session.query('update items set parent_item_id = $1 where id = $2', [review.parentId, id]);
            await session.query(
              "insert into item_relationships (item_a_id, link_type, item_b_id, source, source_ref) values ($1, 'extension', $2, 'Website', $3)",
              [id, review.parentId, capture.sourceUrl]
            );
          }
          await session.query('commit');
          committed = true;
          return { id, conflict: false };
        } finally {
          if (!committed) {
            await session.query('rollback').catch(async () => session.close?.());
          }
        }
      });
    }
  };
}

const insertItemSql = [
  'insert into items (',
  'canonical_name, normalized_name, canonical_name_es, normalized_name_es, item_type,',
  'year_published, description, description_es, short_description, min_players, max_players,',
  'min_minutes, max_minutes, min_age, image_url, image_phash, source_website_url, status',
  ') values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, \'draft\')',
  'on conflict (source_website_url, normalized_name) where source_website_url is not null do nothing',
  'returning id'
].join(' ');

function optionSql(kind: string): string {
  switch (kind) {
    case 'parent':
      return "select id::text, coalesce(nullif(canonical_name_es, ''), canonical_name) as name from items" +
        " where item_type = 'base_game' and not is_version and not is_accessory and not is_rpg and" +
        " (canonical_name ilike $1 or canonical_name_es ilike $1 or exists" +
        " (select 1 from item_aliases a where a.item_id = items.id and a.alias ilike $1)) order by name, id limit 20";
    case 'publisher':
      return 'select id::text, name, array(select alias from publisher_aliases where publisher_id = p.id order by alias) as aliases' +
        ' from publishers p where name ilike $1 or exists' +
        ' (select 1 from publisher_aliases a where a.publisher_id = p.id and a.alias ilike $1) order by name, id limit 20';
    case 'contributor':
      return 'select id::text, name from contributors where name ilike $1 order by name, id limit 20';
    case 'category':
    case 'mechanic':
      return "select id::text, coalesce(nullif(name_es, ''), name) as name from " +
        (kind === 'category' ? 'boardgame_categories' : 'boardgame_mechanics') +
        ' where name ilike $1 or name_es ilike $1 order by name, id limit 20';
    default:
      throw websiteError(400, 'Unsupported catalog lookup.');
  }
}

async function linkTaxonomy(
  database: Database, itemId: string, ids: string[], plural: 'categories' | 'mechanics', singular: 'category' | 'mechanic'
): Promise<void> {
  if (!ids.length) return;
  const linked = await database.query(
    'insert into item_' + plural + ' (item_id, ' + singular + '_id) ' +
    'select $1, id from boardgame_' + plural + ' where id = any($2::bigint[]) returning ' + singular + '_id',
    [itemId, ids]
  );
  if (linked.rows.length !== ids.length) throw websiteError(400, 'A reviewed ' + singular + ' is no longer available.');
}

async function resolvePublisher(database: Database, choice: NamedChoice): Promise<string> {
  if ('id' in choice) return requiredLookup(database, 'publishers', choice.id);
  const normalized = normalizedName(choice.name);
  const names = [...new Set([normalized, normalizeTitle(choice.name)].filter(Boolean))];
  const existing = await database.query(
    'select p.id from publishers p where p.normalized_name = any($1::text[]) or exists (' +
    'select 1 from publisher_aliases a where a.publisher_id = p.id and a.normalized_alias = any($1::text[])) order by p.id limit 2',
    [names]
  );
  if (existing.rows.length > 1) throw websiteError(400, 'Select a specific publisher for ' + choice.name + '.');
  return firstId(existing.rows) ?? requiredId(await database.query(
    'insert into publishers (name, normalized_name) values ($1, $2) on conflict (name) do update set name = excluded.name returning id',
    [choice.name, normalized]
  ), 'Publisher could not be added.');
}

async function resolveContributor(database: Database, choice: NamedChoice): Promise<string> {
  if ('id' in choice) return requiredLookup(database, 'contributors', choice.id);
  const existing = await database.query(
    'select id from contributors where lower(btrim(name)) = lower($1) order by id limit 2', [choice.name]
  );
  if (existing.rows.length > 1) throw websiteError(400, 'Select a specific contributor for ' + choice.name + '.');
  return firstId(existing.rows) ?? requiredId(await database.query(
    'insert into contributors (name) values ($1) ' +
    'on conflict (lower(btrim(name))) where bgg_id is null do update set name = contributors.name returning id',
    [choice.name]
  ), 'Contributor could not be added.');
}

async function requiredLookup(database: Database, table: 'contributors' | 'publishers', id: string): Promise<string> {
  return requiredId(await database.query('select id from ' + table + ' where id = $1', [id]),
    'A reviewed ' + (table === 'contributors' ? 'contributor' : 'publisher') + ' is no longer available.');
}

function requiredId(result: { rows: unknown[] }, message: string): string {
  const id = firstId(result.rows);
  if (!id) throw websiteError(400, message);
  return id;
}

function firstId(rows: unknown[]): string | null {
  const value = (rows[0] as { id?: unknown } | undefined)?.id;
  return value == null ? null : String(value);
}

function sortChoices(choices: NamedChoice[]): NamedChoice[] {
  return [...choices].sort((a, b) => choiceKey(a).localeCompare(choiceKey(b), 'en'));
}

function choiceKey(choice: NamedChoice): string {
  return 'id' in choice ? 'id:' + choice.id : 'name:' + choice.name.toLowerCase();
}

function namedChoices(value: unknown, field: string): NamedChoice[] {
  const choices = boundedList(value, 15, field, (entry) => {
    const choice = objectValue(entry, field + ' entry');
    if (choice.id !== undefined) return { id: catalogId(choice.id) };
    const name = boundedText(choice.name, 140, field + ' name').replace(/\s+/gu, ' ');
    if (!normalizedName(name)) throw websiteError(400, field + ' name is required.');
    return { name };
  });
  return [...new Map(choices.map((choice) => [choiceKey(choice), choice])).values()];
}

function catalogId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9_223_372_036_854_775_807n) {
    throw websiteError(400, 'A reviewed catalog ID is invalid.');
  }
  return value;
}

function normalizedName(value: string): string {
  return value.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().normalize('NFC');
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}
