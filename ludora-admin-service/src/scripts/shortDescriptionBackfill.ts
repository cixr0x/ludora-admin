import { createHash, randomUUID } from 'node:crypto';
import { appendFile, open, readFile } from 'node:fs/promises';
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
const CATALOG_PAGE_SIZE = 250;
const MAX_CONSECUTIVE_INVALID_RESPONSES = 3;
const INVALID_RESPONSE_STOP_MESSAGE = `CodexAPI returned ${MAX_CONSECUTIVE_INVALID_RESPONSES} consecutive invalid short descriptions`;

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

const CATALOG_PAGE = `
WITH catalog AS (
    SELECT item.id, item.canonical_name, item.canonical_name_es,
           item.description, item.description_es, item.short_description,
           CASE WHEN active.has_approved_listing THEN 0 ELSE 1 END AS priority,
           coalesce(-item.owned, 1) AS owned_order
    FROM public.items AS item
    LEFT JOIN public.active_item AS active ON active.id = item.id
    WHERE (NOT $1::boolean OR active.has_approved_listing)
      AND ($2::bigint[] IS NULL OR item.id = ANY($2::bigint[]))
)
SELECT id::text AS item_id, canonical_name, canonical_name_es,
       description, description_es, short_description, priority, owned_order
FROM catalog
WHERE $5::bigint IS NULL OR (priority, owned_order, id) > ($3::int, $4::int, $5::bigint)
ORDER BY priority, owned_order, catalog.id
LIMIT $6`;

const STORE_DESCRIPTIONS = `
SELECT item_id::text, id::text, description
FROM public.store_items
WHERE item_id = ANY($1::bigint[]) AND listing_status = 'LISTED' AND description IS NOT NULL
ORDER BY store_items.item_id, store_items.id`;

type ItemRow = {
  item_id: string;
  canonical_name: string;
  canonical_name_es: string;
  description: string | null;
  description_es: string | null;
  short_description: string | null;
  priority: number;
  owned_order: number;
};

type StoreRow = { item_id: string; id: string; description: string };
type StoreSource = { kind: 'listed_store'; text: string; storeItemId: string; storeDescriptions: Record<string, string> };
type DescriptionSource = { kind: 'item_es' | 'item_original'; text: string } | StoreSource;

function itemDescription(item: ItemRow): DescriptionSource | undefined {
  const spanish = item.description_es?.trim();
  if (spanish) return { kind: 'item_es', text: spanish };
  const original = item.description?.trim();
  if (original) return { kind: 'item_original', text: original };
}

async function* scanBlankItems(database: Database, approved = false, itemIds: string[] | null = null) {
  const seen = new Set<string>();
  let cursor: ItemRow | undefined;
  while (true) {
    const result = await database.query(CATALOG_PAGE, [
      approved, itemIds, cursor?.priority ?? null, cursor?.owned_order ?? null, cursor?.item_id ?? null, CATALOG_PAGE_SIZE
    ]);
    const rows = result.rows as ItemRow[];
    const items = rows.filter(item => !seen.has(item.item_id) && !item.short_description?.trim())
      .map(item => ({ item, source: itemDescription(item) }));
    const fallbackIds = items.filter(({ source }) => !source).map(({ item }) => item.item_id);
    const storeSources = new Map<string, StoreSource>();
    if (fallbackIds.length) {
      const { rows: storeRows } = await database.query(STORE_DESCRIPTIONS, [fallbackIds]) as { rows: StoreRow[] };
      const descriptions = new Map<string, Record<string, string>>();
      for (const row of storeRows) {
        if (storeSources.has(row.item_id)) continue;
        const prefix = descriptions.get(row.item_id) ?? {};
        prefix[row.id] = row.description;
        descriptions.set(row.item_id, prefix);
        const text = row.description.trim();
        if (text) {
          storeSources.set(row.item_id, { kind: 'listed_store', text, storeItemId: row.id, storeDescriptions: prefix });
        }
      }
    }
    for (const { item, source } of items) {
      seen.add(item.item_id);
      yield { item, source: source ?? storeSources.get(item.item_id) };
    }
    if (rows.length < CATALOG_PAGE_SIZE) return;
    cursor = rows.at(-1);
  }
}

async function inventory(database: Database) {
  const counts = {
    empty_all: 0, empty_approved: 0,
    item_es_all: 0, item_es_approved: 0,
    item_original_all: 0, item_original_approved: 0,
    listed_store_all: 0, listed_store_approved: 0,
    without_source_all: 0, without_source_approved: 0
  };
  for await (const { item, source } of scanBlankItems(database)) {
    const kind = source?.kind ?? 'without_source';
    counts.empty_all++;
    counts[`${kind}_all`]++;
    if (item.priority === 0) {
      counts.empty_approved++;
      counts[`${kind}_approved`]++;
    }
  }
  return counts;
}

type Candidate = Omit<CheckpointSource, 'model' | 'prompt_version'> & { source_text: string };

type BackfillDependencies = {
  model: string;
  generate: (source: Candidate) => Promise<string>;
  onEntry?: (entry: CheckpointEntry) => void;
};

type ReviewedEntry = Extract<CheckpointEntry, { status: 'ready' | 'skipped' }>;

function isReviewed(entry: CheckpointEntry | undefined): entry is ReviewedEntry {
  return entry?.status === 'ready' || entry?.status === 'skipped';
}

async function appendAtRunLogLineBoundary(path: string, line: string): Promise<void> {
  const file = await open(path, 'a+', 0o600);
  try {
    const { size } = await file.stat();
    const lastByte = Buffer.alloc(1, 0x0a);
    if (size) await file.read(lastByte, 0, 1, size - 1);
    // Keep an interrupted append on its own line so new events remain readable.
    await file.appendFile(`${lastByte[0] === 0x0a ? '' : '\n'}${line}`);
    await file.sync();
  } finally {
    await file.close();
  }
}

function describeStoppingError(error: unknown, phase: string, consecutiveInvalid: number) {
  if (error instanceof ShortDescriptionGenerationError) {
    const { code, status } = error;
    if (code === 'invalid_response') return { code, message: 'CodexAPI returned an invalid short description' };
    if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599) {
      return { code, status, message: `CodexAPI request failed (HTTP ${status})` };
    }
    return { code, message: 'CodexAPI request failed' };
  }
  if (consecutiveInvalid === MAX_CONSECUTIVE_INVALID_RESPONSES) {
    return { code: 'consecutive_invalid_responses', message: INVALID_RESPONSE_STOP_MESSAGE };
  }
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const safeCode = typeof code === 'string' && /^(?:[A-Z0-9]{5}|E[A-Z]{2,20}|LUDORA_DB_BUSY)$/.test(code) ? code : 'backfill_error';
  return { code: safeCode, message: `Short-description backfill failed during ${phase}` };
}

export async function runShortDescriptionBackfill(database: Database, options: BackfillOptions, generator?: BackfillDependencies) {
  if (options.mode === 'help') throw new Error('Specify inventory, preview, or apply');
  if (options.mode === 'inventory') return inventory(database);
  if (!generator) throw new Error('A configured CodexAPI client is required for preview or apply');

  const client = generator;
  const { retryFailed, stagedOnly } = options;
  const update = options.mode === 'apply' ? await readFile(UPDATE_FILE, 'utf8') : undefined;
  const checkpoint = await openBackfillCheckpoint(options.checkpoint, stagedOnly);
  const runLogPath = `${checkpoint.path}.runs.jsonl`;
  const runId = randomUUID();
  const startedAt = performance.now();
  const totals = { selected: 0, generated: 0, reused: 0, failed: 0, previouslyFailed: 0, written: 0, skipped: 0 };
  const ready: { entry: ReviewedEntry; item: ItemRow; storeSource?: StoreSource }[] = [];
  const approved = options.scope === 'approved';
  const promptVersion = SHORT_DESCRIPTION_BACKFILL_PROMPT_VERSION;
  const matchesGenerator = (entry: CheckpointEntry) => entry.model === client.model && entry.prompt_version === promptVersion;
  const requestedIds = new Set(options.itemIds);
  const reviewed = new Map<string, ReviewedEntry>();
  if (stagedOnly) {
    for (const [id, entry] of checkpoint.records) {
      if (isReviewed(entry) && matchesGenerator(entry) && (!requestedIds.size || requestedIds.has(id))) {
        reviewed.set(id, entry);
      }
    }
  }
  const itemIds = stagedOnly ? [...reviewed.keys()] : options.itemIds.length ? options.itemIds : null;
  let consecutiveInvalid = 0;
  let runStarted = false;
  let runFailed = false;
  let batch = 0;
  let phase = 'run log';

  async function log(event: 'run_started' | 'batch_completed' | 'run_finished' | 'run_stopped', fields: Record<string, unknown>) {
    const line = `${JSON.stringify({ event, timestamp: new Date().toISOString(), run_id: runId, ...fields })}\n`;
    if (event === 'run_started' || event === 'run_stopped') {
      await appendAtRunLogLineBoundary(runLogPath, line);
    } else {
      await appendFile(runLogPath, line, { mode: 0o600, flush: true });
    }
  }

  const elapsedMs = () => Math.round(performance.now() - startedAt);

  async function record(entries: CheckpointEntry[]): Promise<void> {
    const metadata = { run_id: runId, timestamp: new Date().toISOString() };
    const records = entries.map(entry => ({ ...entry, ...metadata }));
    await checkpoint.append(records);
    records.forEach(entry => client.onEntry?.(entry));
  }

  async function applyBatch() {
    if (!update || !ready.length) return;
    phase = 'guarded update';
    const attempted = ready.length;
    const payload = ready.map(({ entry, item, storeSource }) => ({
      item_id: item.item_id,
      expected_short_description: item.short_description,
      canonical_name: item.canonical_name,
      canonical_name_es: item.canonical_name_es,
      description: item.description,
      description_es: item.description_es,
      source_store_item_id: storeSource?.storeItemId ?? null,
      store_descriptions: storeSource?.storeDescriptions ?? null,
      short_description: entry.short_description
    }));
    const result = await database.query(update, [JSON.stringify(payload), approved]);
    const written = new Set((result.rows as { id: string }[]).map(row => row.id));
    const skipped = attempted - written.size;
    totals.written += written.size;
    totals.skipped += skipped;
    phase = 'checkpoint receipts';
    await record(ready.map(({ entry }) => written.has(entry.item_id)
      ? { ...entry, status: 'written' }
      : { ...entry, status: 'skipped', reason: 'guard_mismatch' }));
    ready.length = 0;
    phase = 'run log';
    await log('batch_completed', { batch: ++batch, attempted, written: written.size, skipped, totals });
    phase = 'catalog processing';
  }

  async function stage(item: ItemRow, description: DescriptionSource) {
    const { item_id } = item;
    const title = item.canonical_name_es?.trim() ? item.canonical_name_es : item.canonical_name;
    const source_kind = description.kind;
    const storeSource = description.kind === 'listed_store' ? description : undefined;
    const source_store_item_id = storeSource?.storeItemId ?? null;
    const source_text = description.text;
    // Retain PostgreSQL's JSONB array spacing so existing checkpoints still match.
    const input = [title, source_kind, source_store_item_id, source_text].map(value => JSON.stringify(value)).join(', ');
    const source_fingerprint = createHash('sha256').update(`[${input}]`).digest('hex');
    const source = { item_id, title, source_kind, source_store_item_id, source_fingerprint,
      model: client.model, prompt_version: promptVersion };
    const prior = checkpoint.records.get(item_id);
    const matches = prior && matchesGenerator(prior) && prior.source_fingerprint === source_fingerprint
      && prior.source_kind === source_kind && prior.source_store_item_id === source_store_item_id && prior.title === title;
    reviewed.delete(item_id);

    if (matches && prior.status === 'failed' && !retryFailed) {
      totals.previouslyFailed++;
      return;
    }

    totals.selected++;
    if (matches && isReviewed(prior)) {
      totals.reused++;
      if (update) ready.push({ entry: prior, item, storeSource });
      if (options.mode === 'preview') client.onEntry?.({ ...prior, status: 'ready' });
      return;
    }
    if (stagedOnly && isReviewed(prior)) {
      totals.skipped++;
      await record([{ ...prior, status: 'skipped', reason: 'source_changed' }]);
      return;
    }

    let line: string | undefined;
    const started = Date.now();
    try {
      line = normalizeBackfillShortDescription(await client.generate({
        item_id, title, source_kind, source_store_item_id, source_fingerprint, source_text
      }));
      if (!line) throw new ShortDescriptionGenerationError('invalid_response');
    } catch (error) {
      totals.failed++;
      const code = error instanceof ShortDescriptionGenerationError ? error.code : 'codexapi_request';
      await record([{ ...source, status: 'failed', error: code, duration_ms: Date.now() - started }]);
      if (code === 'codexapi_request') throw error;
      if (++consecutiveInvalid === MAX_CONSECUTIVE_INVALID_RESPONSES) {
        throw new Error(INVALID_RESPONSE_STOP_MESSAGE);
      }
      return;
    }
    consecutiveInvalid = 0;
    const entry = { ...source, status: 'ready' as const, short_description: line, duration_ms: Date.now() - started };
    await record([entry]);
    totals.generated++;
    if (update) ready.push({ entry, item, storeSource });
  }

  try {
    await log('run_started', {
      pid: process.pid, mode: options.mode, scope: options.scope, limit: options.limit,
      model: client.model, prompt_version: promptVersion, batch_size: options.batchSize,
      staged_only: stagedOnly, retry_failed: retryFailed, item_ids: options.itemIds
    });
    runStarted = true;
    phase = 'catalog processing';
    if (itemIds?.length !== 0) {
      for await (const { item, source } of scanBlankItems(database, approved, itemIds)) {
        if (!source) continue;
        await stage(item, source);
        if (ready.length && totals.selected % options.batchSize === 0) await applyBatch();
        if (totals.selected >= options.limit) break;
      }
      await applyBatch();

      const missing = [...reviewed.values()].slice(0, options.limit - totals.selected);
      totals.selected += missing.length;
      totals.skipped += missing.length;
      if (missing.length) await record(missing.map(entry => ({ ...entry, status: 'skipped', reason: 'no_longer_eligible' })));
    }
    phase = 'run log';
    await log('run_finished', { elapsed_ms: elapsedMs(), totals });
    return totals;
  } catch (error) {
    runFailed = true;
    if (runStarted) {
      await log('run_stopped', { elapsed_ms: elapsedMs(), totals, error: describeStoppingError(error, phase, consecutiveInvalid) })
        .catch(() => {});
    }
    throw error;
  } finally {
    await checkpoint.close().catch(error => {
      if (!runFailed) throw error;
    });
  }
}
