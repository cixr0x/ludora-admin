import { createShortDescriptionBackfillClient } from '../descriptionGeneration/shortDescriptionBackfillClient.js';
import { loadConfig } from '../config.js';
import { createDatabase } from '../db.js';
import { parseBackfillArgs, runShortDescriptionBackfill } from './shortDescriptionBackfill.js';
import type { CheckpointEntry } from './shortDescriptionBackfillCheckpoint.js';

const help = `Usage: npm run backfill:short-descriptions -- [--inventory | --preview | --apply] [options]

--inventory        Count empty short descriptions and available sources (default).
--preview          Generate and checkpoint lines for review.
--apply            Save guarded batches after the exact SQL has been approved.
--limit N          Maximum number of items processed. Required with preview/apply.
--checkpoint PATH  JSONL file for staging and resumption. Required with preview/apply.
--scope SCOPE      approved (default) or all. Approved items sort first in both scopes.
--batch-size N     Maximum candidate and update batch size (default 25, maximum 100).
--staged-only      Apply previously reviewed matching checkpoint entries only.
--item-id ID       Restrict processing to this catalog item. Repeat as needed.
--retry-failed     Retry checkpointed generation failures for matching sources.
--help             Show usage.`;

try {
  const options = parseBackfillArgs(process.argv.slice(2));
  if (options.mode === 'help') {
    console.log(help);
  } else {
    const config = loadConfig();
    if (!config.databaseUrl) throw new Error('LUDORA_DATABASE_URL is required');
    const database = createDatabase(config.databaseUrl);
    try {
      const started = Date.now();
      const generator = options.mode === 'inventory' ? undefined : {
        model: config.codexAiModel,
        generate: createShortDescriptionBackfillClient({ baseURL: config.codexApiBaseUrl }, config.codexAiModel),
        onEntry(entry: CheckpointEntry) {
          const detail = entry.status === 'failed' ? ` ${entry.error}` : entry.status === 'skipped' ? ` ${entry.reason}`
            : options.mode === 'preview' && entry.status === 'ready' ? ` ${JSON.stringify(entry.short_description)}` : '';
          console.error(`[${entry.status}] item_id=${entry.item_id}${detail}`);
        }
      };
      const result = await runShortDescriptionBackfill(database, options, generator);
      console.log(JSON.stringify(result, null, 2));
      if (options.mode !== 'inventory') {
        console.error(`Mode ${options.mode} finished in ${Math.round((Date.now() - started) / 1000)} seconds.`);
      }
      if ('failed' in result && result.failed > 0) {
        process.exitCode = 1;
      }
    } finally {
      await database.close?.();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Short-description backfill stopped');
  process.exitCode = 1;
}
