import { mkdir, open, realpath, rm, stat, truncate } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { normalizeBackfillShortDescription } from '../descriptionGeneration/shortDescriptionBackfillClient.js';

export const SOURCE_KINDS = ['item_es', 'item_original', 'listed_store'] as const;
const CHECKPOINT_HEADER = JSON.stringify({ kind: 'ludora-short-description-backfill', version: 1 });

export type CheckpointSource = {
  item_id: string;
  title: string;
  source_kind: typeof SOURCE_KINDS[number];
  source_store_item_id: string | null;
  source_fingerprint: string;
  model: string;
  prompt_version: string;
};

export type CheckpointEntry = CheckpointSource & { duration_ms?: number; run_id?: string; timestamp?: string } & (
  | { status: 'ready'; short_description: string }
  | { status: 'written'; short_description: string }
  | { status: 'skipped'; short_description: string; reason: 'source_changed' | 'guard_mismatch' | 'no_longer_eligible' }
  | { status: 'failed'; error: 'invalid_response' | 'codexapi_request' }
);

export function isCatalogId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

function parseEntry(line: string, lineNumber: number): CheckpointEntry {
  try {
    const entry = JSON.parse(line) as CheckpointEntry;
    if (entry && isCatalogId(entry.item_id) && typeof entry.title === 'string'
        && SOURCE_KINDS.includes(entry.source_kind)
        && (entry.source_kind === 'listed_store' ? isCatalogId(entry.source_store_item_id) : entry.source_store_item_id === null)
        && typeof entry.source_fingerprint === 'string' && /^[\da-f]{64}$/.test(entry.source_fingerprint)
        && typeof entry.model === 'string' && entry.model
        && typeof entry.prompt_version === 'string' && entry.prompt_version
        && (entry.run_id === undefined || typeof entry.run_id === 'string')
        && (entry.timestamp === undefined || typeof entry.timestamp === 'string')
        && (entry.duration_ms === undefined || (Number.isSafeInteger(entry.duration_ms) && entry.duration_ms >= 0))) {
      if (entry.status === 'failed' && (entry.error === 'invalid_response' || entry.error === 'codexapi_request')) {
        return entry;
      }
      if ((entry.status === 'ready' || entry.status === 'written' || (entry.status === 'skipped'
          && ['source_changed', 'guard_mismatch', 'no_longer_eligible'].includes(entry.reason)))
          && typeof entry.short_description === 'string'
          && normalizeBackfillShortDescription(entry.short_description) === entry.short_description) {
        return entry;
      }
    }
  } catch {
    // Report the record location without echoing its contents.
  }
  throw new Error(`Invalid backfill checkpoint record on line ${lineNumber}`);
}

export async function openBackfillCheckpoint(path: string, requireExisting = false) {
  await mkdir(dirname(path), { recursive: true });
  const checkpointPath = await realpath(path).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return join(await realpath(dirname(path)), basename(path));
  });
  const lockPath = `${checkpointPath}.lock`;
  try {
    const lock = await open(lockPath, 'wx', 0o600);
    await lock.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Checkpoint is locked at ${lockPath}. Confirm the previous process has exited before removing the lock.`);
    }
    throw error;
  }
  let file: Awaited<ReturnType<typeof open>> | undefined;
  async function close() {
    try {
      await file?.close();
    } finally {
      await rm(lockPath);
    }
  }
  try {
    if (requireExisting) await stat(checkpointPath);
    const checkpoint = file = await open(checkpointPath, 'a+', 0o600);
    const data = await checkpoint.readFile();
    let completeEnd = data.lastIndexOf(0x0a) + 1;
    const records = new Map<string, CheckpointEntry>();
    if (data.length === 0 || (data.length >= 10 && completeEnd === 0 && CHECKPOINT_HEADER.startsWith(data.toString('utf8')))) {
      if (data.length > 0) await truncate(checkpointPath, 0);
      await checkpoint.appendFile(`${CHECKPOINT_HEADER}\n`);
      await checkpoint.sync();
      completeEnd = 0;
    } else if (completeEnd === 0 || data.subarray(0, data.indexOf(0x0a)).toString('utf8').trimEnd() !== CHECKPOINT_HEADER) {
      throw new Error('The specified file is missing the short-description backfill checkpoint header');
    }
    const lines = data.subarray(0, completeEnd).toString('utf8').split('\n');
    lines.shift();
    lines.pop();
    for (const [index, line] of lines.entries()) {
      if (line.trim()) {
        const entry = parseEntry(line, index + 2);
        records.set(entry.item_id, entry);
      }
    }

    if (completeEnd > 0 && completeEnd < data.length) {
      // A complete JSON record may have been saved without its newline.
      const tail = data.subarray(completeEnd).toString('utf8');
      let complete = true;
      try {
        JSON.parse(tail);
      } catch {
        // The final append stopped mid-record. The previous complete lines are durable.
        await truncate(checkpointPath, completeEnd);
        await checkpoint.sync();
        complete = false;
      }
      if (complete) {
        const entry = parseEntry(tail, lines.length + 2);
        await checkpoint.appendFile('\n');
        await checkpoint.sync();
        records.set(entry.item_id, entry);
      }
    }

    return {
      path: checkpointPath,
      records,
      async append(entries: CheckpointEntry[]): Promise<void> {
        if (entries.length) {
          await checkpoint.appendFile(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
          await checkpoint.sync();
          for (const entry of entries) {
            records.set(entry.item_id, entry);
          }
        }
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
