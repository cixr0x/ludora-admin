import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

const patchUrl = new URL('../../database/patches/20261217_001_repair_devir_pending_covers.sql', import.meta.url);
const adminUrl = 'http://127.0.0.1:4001';
const matchRequestTimeoutMs = 180_000;
const maxMatchAttempts = 4;
const retryDelayMs = 2_500;
const interruptedListingId = '186500';

const replayStateQuery = `
  select listing.processed_at is not null as processed,
         listing.processing_error,
         listing.auto_list_result ->> 'status' as auto_list_status,
         listing.listing_status,
         listing.match_source,
         (
           listing.auto_list_result is null
           and coalesce(item.description_es, '') ~ '[^[:space:]]'
         ) as missing_auto_list,
         (
           listing.listing_status = 'PENDING'
           and listing.item_id is null
           and not listing.is_boardgame_confirmed
           and listing.match_source = ''
           and listing.matched_at is null
           and listing.auto_list_result is null
           and listing.processed_at is null
           and listing.processing_error = ''
           and not exists (
               select 1
               from public.store_item_additional_items as association
               where association.store_item_id = listing.id
           )
         ) as ready
  from public.store_items as listing
  join public.stores as store on store.id = listing.store_id
  left join public.items as item on item.id = listing.item_id
  where listing.id = $1
    and store.id = 111
    and store.canonical_domain = 'devir.mx'
    and listing.source_url = $2
    and listing.image_url = $3
    and listing.store_active
    and listing.is_boardgame
`;

function devirPath(value, prefix) {
  if (typeof value !== 'string') return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.origin !== 'https://devir.mx' || url.username || url.password || url.search || url.hash) return '';
  return url.pathname.startsWith(prefix) ? url.pathname : '';
}

function parseManifest(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('The repair manifest must be a nonempty JSON array');

  const ids = new Set();
  for (const [index, row] of rows.entries()) {
    const productPath = devirPath(row?.source_url, '/producto/');
    const oldPath = devirPath(row?.old_image_url, '/wp-content/uploads/');
    const newPath = devirPath(row?.new_image_url, '/wp-content/uploads/');
    if (
      typeof row?.id !== 'string' || !/^[1-9]\d*$/.test(row.id) || !Number.isSafeInteger(Number(row.id)) || ids.has(row.id)
      || !/^\/producto\/[^/]+\/?$/.test(productPath)
      || !/-300x300\.(?:avif|gif|jpe?g|png|webp)$/i.test(oldPath)
      || !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(newPath)
      || /-300x300\.(?:avif|gif|jpe?g|png|webp)$/i.test(newPath)
      || oldPath === newPath
      || typeof row.last_updated !== 'string' || !Number.isFinite(Date.parse(row.last_updated))
      || typeof row.store_active !== 'boolean'
      || (!row.store_active && row.id !== interruptedListingId)
    ) {
      throw new Error(`Invalid or duplicate repair entry at position ${index + 1}`);
    }
    ids.add(row.id);
  }
  return rows;
}

async function applyCovers(client, rows, manifest) {
  const sql = await readFile(patchUrl, 'utf8');
  await client.query('begin');
  try {
    const result = await client.query(sql, [manifest]);
    if (result.rowCount !== rows.length) {
      const updated = new Set(result.rows.map(row => row.id));
      const missing = rows.filter(row => !updated.has(row.id)).map(row => row.id);
      throw new Error(`Expected to repair ${rows.length} rows, matched ${result.rowCount}. Check IDs ${missing.join(', ')}`);
    }
    await client.query('commit');
    console.log(JSON.stringify({ phase: 'apply', repaired: result.rowCount, recovered: rows.filter(row => !row.store_active).map(row => row.id) }));
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}

function replayRequestId(row) {
  // Each reviewed row gets a stable request ID across retries and process restarts.
  const hex = createHash('sha256').update(`devir-cover-repair:${row.id}:${row.last_updated}:${row.new_image_url}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function matcherAuthHeaders() {
  const token = process.env.LUDORA_INTERNAL_API_TOKEN?.trim();
  if (token) return { 'X-Ludora-Internal-Token': token };

  const username = process.env.ADMIN_USERNAME?.trim();
  const password = process.env.ADMIN_PASSWORD?.trim();
  if (!username || !password) throw new Error('ADMIN_USERNAME and ADMIN_PASSWORD are required for session authentication');

  const login = await fetch(`${adminUrl}/admin/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
    redirect: 'error',
    body: JSON.stringify({ username, password })
  });
  const setCookie = login.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';', 1)[0];
  await login.body?.cancel();
  if (!login.ok) throw new Error(`Admin session login failed with HTTP ${login.status}`);
  if (!cookie || !/;\s*secure/i.test(setCookie) || !/;\s*httponly/i.test(setCookie)) {
    throw new Error('Admin session login did not return the expected secure session cookie');
  }
  return { cookie };
}

async function requestMatch(row, authHeaders) {
  const requestId = replayRequestId(row);
  const url = `${adminUrl}/discovery/listings/${row.id}/confirm-boardgame`;
  for (let attempt = 1; attempt <= maxMatchAttempts; attempt++) {
    let retryable;
    let message;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Ludora-Match-Request-Id': requestId,
          ...authHeaders
        },
        body: JSON.stringify({ confirmation_source: 'automated' }),
        redirect: 'error',
        signal: AbortSignal.timeout(matchRequestTimeoutMs)
      });
      const payload = await response.json();
      if (response.ok) return payload.data;
      retryable = response.status === 503 && payload.error?.message === 'Database temporarily unavailable';
      message = `Matcher HTTP ${response.status}: ${payload.error?.message ?? 'request failed'}`;
    } catch (error) {
      retryable = error.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code);
      message = error.message;
    }
    if (!retryable || attempt === maxMatchAttempts) throw new Error(message);
    console.log(JSON.stringify({ id: row.id, outcome: 'retry', attempt, message }));
    await delay(retryDelayMs);
  }
}

async function replayCovers(client, rows, authHeaders) {
  const summary = { replayed: 0, listed: 0, alreadyProcessed: 0, failed: 0 };
  for (const row of rows) {
    try {
      const replayParams = [row.id, row.source_url, row.new_image_url];
      const { rows: [state] } = await client.query(replayStateQuery, replayParams);
      if (state?.processed) {
        if (state.processing_error || state.auto_list_status === 'ERROR') {
          throw new Error(state.processing_error || 'Prior auto-list evaluation failed');
        }
        if (state.missing_auto_list) throw new Error('Prior match has no auto-list result for its translated catalog item');
        summary.alreadyProcessed++;
        console.log(JSON.stringify({ id: row.id, outcome: 'already_processed', state }));
        continue;
      }
      if (!state?.ready) throw new Error('Listing is no longer in the expected repaired state');

      const result = await requestMatch(row, authHeaders);
      if (result?.processing_error) throw new Error(result.processing_error);
      if (!result?.processed_at) throw new Error('Matcher returned without recording a result');
      if (result.auto_list_result?.status === 'ERROR') throw new Error('Auto-list evaluation failed');
      if (result.item_id && !result.auto_list_result) {
        const { rows: [verified] } = await client.query(replayStateQuery, replayParams);
        if (!verified?.processed) throw new Error('The repaired match could not be verified');
        if (verified.missing_auto_list) throw new Error('Auto-list recorded no result for the translated catalog item');
      }
      summary.replayed++;
      if (result.listing_status === 'LISTED') summary.listed++;
      console.log(JSON.stringify({
        id: row.id,
        outcome: 'replayed',
        listingStatus: result.listing_status,
        matchSource: result.match_source,
        autoListStatus: result.auto_list_result?.status ?? null
      }));
    } catch (error) {
      summary.failed++;
      console.error(JSON.stringify({ id: row.id, outcome: 'failed', error: error.message }));
    }
  }
  console.log(JSON.stringify({ phase: 'replay', ...summary }));
  if (summary.failed) process.exitCode = 1;
}

async function main() {
  const [phase, manifestPath, ...extra] = process.argv.slice(2);
  if (!['validate', 'apply', 'replay'].includes(phase) || !manifestPath || extra.length) {
    throw new Error('Usage: node repair-devir-pending-covers.mjs <validate|apply|replay> <manifest.json>');
  }

  const manifest = await readFile(manifestPath, 'utf8');
  const rows = parseManifest(manifest);
  console.log(JSON.stringify({ phase, manifestSha256: createHash('sha256').update(manifest).digest('hex'), rows: rows.length }));
  if (phase === 'validate') return;

  dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });
  const databaseUrl = process.env.LUDORA_DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('LUDORA_DATABASE_URL is required');
  const authHeaders = phase === 'replay' ? await matcherAuthHeaders() : undefined;

  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    ssl: process.env.PGSSLMODE === 'no-verify' ? { rejectUnauthorized: false } : undefined,
    options: phase === 'replay' ? '-c default_transaction_read_only=on' : undefined
  });
  await client.connect();
  try {
    if (phase === 'apply') await applyCovers(client, rows, manifest);
    else await replayCovers(client, rows, authHeaders);
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
