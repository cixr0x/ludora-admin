import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import type { Database } from '../db.js';
import {
  normalizeBackfillShortDescription,
  SHORT_DESCRIPTION_BACKFILL_PROMPT_VERSION,
  ShortDescriptionGenerationError
} from '../descriptionGeneration/shortDescriptionBackfillClient.js';
import {
  isCatalogId,
  openBackfillCheckpoint,
  type CheckpointEntry,
  type CheckpointSource
} from './shortDescriptionBackfillCheckpoint.js';

const UPDATE_FILE = new URL('../../../database/patches/20261201_001_backfill_item_short_descriptions.sql', import.meta.url);
const MAX_CONSECUTIVE_INVALID_RESPONSES = 3;

export type BackfillOptions = { mode: 'help' } | { mode: 'inventory' } | {
  mode: 'preview' | 'apply';
  limit: number;
  checkpoint: string;
  scope: 'approved' | 'all';
  batchSize: number;
  stagedOnly: boolean;
  retryFailed: boolean;
  itemIds: string[];
};

export function parseBackfillArgs(args: string[]): BackfillOptions {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean' },
    inventory: { type: 'boolean' },
    preview: { type: 'boolean' },
    apply: { type: 'boolean' },
    limit: { type: 'string' },
    checkpoint: { type: 'string' },
    scope: { type: 'string' },
    'batch-size': { type: 'string' },
    'staged-only': { type: 'boolean' },
    'retry-failed': { type: 'boolean' },
    'item-id': { type: 'string', multiple: true }
  } });
  if (values.help) return { mode: 'help' };
  const modes = [values.inventory, values.preview, values.apply].filter(Boolean);
  if (modes.length > 1) throw new Error('Choose only one of --inventory, --preview, or --apply');
  if (!values.preview && !values.apply) {
    if (Object.keys(values).some(option => option !== 'inventory')) {
      throw new Error('Backfill options require --preview or --apply');
    }
    return { mode: 'inventory' };
  }

  const limit = positiveInteger(values.limit, '--limit');
  if (!values.checkpoint?.trim()) throw new Error('--checkpoint is required for preview and apply');
  const scope = values.scope ?? 'approved';
  if (scope !== 'approved' && scope !== 'all') throw new Error('--scope must be approved or all');
  if (values['staged-only'] && !values.apply) throw new Error('--staged-only requires --apply');
  if (values['staged-only'] && values['retry-failed']) throw new Error('--staged-only only applies reviewed lines');
  const itemIds = [...new Set(values['item-id'] ?? [])];
  if (!itemIds.every(isCatalogId)) throw new Error('--item-id requires a positive PostgreSQL bigint');

  return {
    mode: values.apply ? 'apply' : 'preview',
    limit,
    checkpoint: values.checkpoint,
    scope,
    batchSize: positiveInteger(values['batch-size'] ?? '25', '--batch-size', 100),
    stagedOnly: values['staged-only'] ?? false,
    retryFailed: values['retry-failed'] ?? false,
    itemIds
  };
}

function positiveInteger(value: string | undefined, flag: string, max = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!value || !/^[1-9]\d*$/.test(value) || number > max) {
    throw new Error(`${flag} requires an integer between 1 and ${max}`);
  }
  return number;
}

// These source rules must match the guarded update, including stored title bytes and trimming.
const SOURCES = String.raw`
WITH whitespace AS (
    SELECT U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF' AS characters
), sources AS (
    SELECT item.id AS item_id,
           CASE WHEN nullif(btrim(item.canonical_name_es, whitespace.characters), '') IS NOT NULL
                THEN item.canonical_name_es ELSE item.canonical_name END AS title,
           CASE WHEN active.has_approved_listing THEN 0 ELSE 1 END AS priority,
           coalesce(-item.owned, 1) AS owned_order,
           CASE WHEN fields.item_es IS NOT NULL THEN 'item_es'
                WHEN fields.item_original IS NOT NULL THEN 'item_original'
                WHEN fallback.id IS NOT NULL THEN 'listed_store' END AS source_kind,
           fallback.id::text AS source_store_item_id,
           coalesce(fields.item_es, fields.item_original, fallback.description) AS source_text
    FROM public.items AS item
    CROSS JOIN whitespace
    LEFT JOIN public.active_item AS active ON active.id = item.id
    CROSS JOIN LATERAL (
        SELECT nullif(btrim(item.description_es, whitespace.characters), '') AS item_es,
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
    ) AS fallback ON true
    WHERE nullif(btrim(item.short_description, whitespace.characters), '') IS NULL
          CANDIDATE_FILTER
)`;

const INVENTORY = SOURCES.replace('CANDIDATE_FILTER', '') + `
SELECT count(*)::int AS empty_all,
       count(*) FILTER (WHERE priority = 0)::int AS empty_approved,
       count(*) FILTER (WHERE source_kind = 'item_es')::int AS item_es_all,
       count(*) FILTER (WHERE priority = 0 AND source_kind = 'item_es')::int AS item_es_approved,
       count(*) FILTER (WHERE source_kind = 'item_original')::int AS item_original_all,
       count(*) FILTER (WHERE priority = 0 AND source_kind = 'item_original')::int AS item_original_approved,
       count(*) FILTER (WHERE source_kind = 'listed_store')::int AS listed_store_all,
       count(*) FILTER (WHERE priority = 0 AND source_kind = 'listed_store')::int AS listed_store_approved,
       count(*) FILTER (WHERE source_kind IS NULL)::int AS without_source_all,
       count(*) FILTER (WHERE priority = 0 AND source_kind IS NULL)::int AS without_source_approved
FROM sources`;

const CANDIDATES = SOURCES.replace('CANDIDATE_FILTER', `
    AND (NOT $1::boolean OR active.has_approved_listing)
    AND ($2::bigint[] IS NULL OR item.id = ANY($2::bigint[]))`) + `
SELECT item_id::text AS item_id, title, source_kind, source_store_item_id, source_text, priority, owned_order,
       encode(sha256(convert_to(jsonb_build_array(title, source_kind, source_store_item_id, source_text)::text, 'UTF8')), 'hex') AS source_fingerprint
FROM sources
WHERE source_kind IS NOT NULL
  AND ($5::bigint IS NULL OR (priority, owned_order, item_id) > ($3::int, $4::int, $5::bigint))
ORDER BY priority, owned_order, sources.item_id
LIMIT $6`;

type Candidate = Omit<CheckpointSource, 'model' | 'prompt_version'> & {
  source_text: string;
  priority: number;
  owned_order: number;
};

type BackfillDependencies = {
  model: string;
  generate: (source: Candidate) => Promise<string>;
  onEntry?: (entry: CheckpointEntry) => void;
};

type ReviewedEntry = Extract<CheckpointEntry, { status: 'ready' | 'skipped' }>;

function isReviewed(entry: CheckpointEntry | undefined): entry is ReviewedEntry {
  return entry?.status === 'ready' || entry?.status === 'skipped';
}

export async function runShortDescriptionBackfill(database: Database, options: BackfillOptions, generator?: BackfillDependencies) {
  if (options.mode === 'help') throw new Error('Specify inventory, preview, or apply');
  if (options.mode === 'inventory') {
    const { rows } = await database.query(INVENTORY);
    return rows[0] as Record<string, number>;
  }
  if (!generator) throw new Error('A configured CodexAPI client is required for preview or apply');

  const update = options.mode === 'apply' ? await readFile(UPDATE_FILE, 'utf8') : undefined;
  const checkpoint = await openBackfillCheckpoint(options.checkpoint, options.stagedOnly);
  const totals = { selected: 0, generated: 0, reused: 0, failed: 0, previouslyFailed: 0, written: 0, skipped: 0 };
  const approved = options.scope === 'approved';
  const promptVersion = SHORT_DESCRIPTION_BACKFILL_PROMPT_VERSION;
  const matchesGenerator = (entry: CheckpointEntry) => entry.model === generator.model && entry.prompt_version === promptVersion;
  const requestedIds = new Set(options.itemIds);
  const reviewed = new Map<string, ReviewedEntry>();
  if (options.stagedOnly) {
    for (const [id, entry] of checkpoint.records) {
      if (isReviewed(entry) && matchesGenerator(entry) && (!requestedIds.size || requestedIds.has(id))) {
        reviewed.set(id, entry);
      }
    }
  }
  const itemIds = options.stagedOnly ? [...reviewed.keys()] : options.itemIds.length ? options.itemIds : null;
  let cursor: Candidate | undefined;
  let consecutiveInvalid = 0;

  async function record(entries: CheckpointEntry[]): Promise<void> {
    await checkpoint.append(entries);
    entries.forEach(entry => generator?.onEntry?.(entry));
  }

  try {
    if (itemIds?.length === 0) return totals;
    while (totals.selected < options.limit) {
      const limit = Math.min(options.limit - totals.selected, options.batchSize);
      const { rows } = await database.query(CANDIDATES, [
        approved, itemIds, cursor?.priority ?? null, cursor?.owned_order ?? null, cursor?.item_id ?? null, limit
      ]);
      const candidates = rows as Candidate[];
      const ready: ReviewedEntry[] = [];
      for (const candidate of candidates) {
        const { item_id, title, source_kind, source_store_item_id, source_fingerprint } = candidate;
        const source = { item_id, title, source_kind, source_store_item_id, source_fingerprint,
          model: generator.model, prompt_version: promptVersion };
        const prior = checkpoint.records.get(item_id);
        const matches = prior && matchesGenerator(prior) && prior.source_fingerprint === source_fingerprint
          && prior.source_kind === source_kind && prior.source_store_item_id === source_store_item_id && prior.title === title;
        reviewed.delete(item_id);

        if (matches && prior.status === 'failed' && !options.retryFailed) {
          totals.previouslyFailed++;
          continue;
        }

        totals.selected++;
        if (matches && isReviewed(prior)) {
          totals.reused++;
          ready.push(prior);
          if (options.mode === 'preview') generator.onEntry?.({ ...prior, status: 'ready' });
          continue;
        }
        if (options.stagedOnly && isReviewed(prior)) {
          totals.skipped++;
          await record([{ ...prior, status: 'skipped', reason: 'source_changed' }]);
          continue;
        }

        let line: string | undefined;
        const started = Date.now();
        try {
          line = normalizeBackfillShortDescription(await generator.generate(candidate));
          if (!line) throw new ShortDescriptionGenerationError('invalid_response');
        } catch (error) {
          totals.failed++;
          const code = error instanceof ShortDescriptionGenerationError ? error.code : 'codexapi_request';
          await record([{ ...source, status: 'failed', error: code, duration_ms: Date.now() - started }]);
          if (code === 'codexapi_request') throw error;
          if (++consecutiveInvalid === MAX_CONSECUTIVE_INVALID_RESPONSES) {
            throw new Error(`CodexAPI returned ${consecutiveInvalid} consecutive invalid short descriptions`);
          }
          continue;
        }
        consecutiveInvalid = 0;
        const entry = { ...source, status: 'ready' as const, short_description: line, duration_ms: Date.now() - started };
        await record([entry]);
        totals.generated++;
        ready.push(entry);
      }

      if (update && ready.length) {
        const payload = ready.map(({ item_id, source_store_item_id, source_fingerprint, short_description }) =>
          ({ item_id, source_store_item_id, source_fingerprint, short_description }));
        const result = await database.query(update, [JSON.stringify(payload), approved]);
        const written = new Set((result.rows as { id: string }[]).map(row => row.id));
        totals.written += written.size;
        totals.skipped += ready.length - written.size;
        await record(ready.map(entry => written.has(entry.item_id)
          ? { ...entry, status: 'written' }
          : { ...entry, status: 'skipped', reason: 'guard_mismatch' }));
      }

      if (candidates.length < limit) {
        const missing = [...reviewed.values()].slice(0, options.limit - totals.selected);
        totals.selected += missing.length;
        totals.skipped += missing.length;
        await record(missing.map(entry => ({ ...entry, status: 'skipped', reason: 'no_longer_eligible' })));
        break;
      }
      cursor = candidates.at(-1);
    }
    return totals;
  } finally {
    await checkpoint.close();
  }
}
