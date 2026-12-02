import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createShortDescriptionBackfillClient } from '../descriptionGeneration/shortDescriptionBackfillClient.js';
import { parseBackfillArgs, runShortDescriptionBackfill } from './shortDescriptionBackfill.js';

const createResponse = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({
  default: class { responses = { create: createResponse }; }
}));

const source = {
  title: 'Coffee Rush', source_text: 'Serve drinks quickly.'
};
const item = {
  item_id: '17', canonical_name: 'Coffee Rush', canonical_name_es: '\uFEFF\u00A0',
  description_es: '\t', description: '\nServe drinks quickly.\u2009', short_description: ' \u2028',
  priority: 0, owned_order: -25
};
const fallbackItem = {
  ...item, item_id: '19', canonical_name: 'Tokyo', description_es: null, description: '\u202F',
  short_description: null, owned_order: -10
};
const storeRows = [
  { item_id: '19', id: '70', description: '\u3000\t' },
  { item_id: '19', id: '73', description: '\nBuild train lines.\u00A0' },
  { item_id: '19', id: '75', description: 'Expand the metro.' }
];

function catalogPage() {
  return vi.fn().mockResolvedValueOnce({ rows: [item, fallbackItem] }).mockResolvedValueOnce({ rows: storeRows });
}

describe('short-description backfill', () => {
  let directory: string;
  let checkpoint: string;
  const model = 'test-model';

  beforeEach(async () => {
    createResponse.mockReset();
    directory = await mkdtemp(join(tmpdir(), 'ludora-short-descriptions-'));
    checkpoint = join(directory, 'pilot.jsonl');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function options(mode: '--preview' | '--apply', ...flags: string[]) {
    return parseBackfillArgs([mode, '--limit', '2', '--checkpoint', checkpoint, ...flags]);
  }

  async function entries(): Promise<Record<string, unknown>[]> {
    return (await readFile(checkpoint, 'utf8')).trim().split('\n').slice(1).map(line => JSON.parse(line));
  }

  async function events(): Promise<Record<string, unknown>[]> {
    return (await readFile(`${checkpoint}.runs.jsonl`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  }

  it('counts blank descriptions and their highest-priority usable sources without opening a checkpoint', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [
        item,
        { ...item, item_id: '18', description_es: '\u00A0Sirve bebidas.\n' },
        fallbackItem,
        { ...fallbackItem, item_id: '20', priority: 1 },
        { ...item, item_id: '21', priority: 1, short_description: '\u00A0Existing copy.\t' }
      ] })
      .mockResolvedValueOnce({ rows: storeRows });
    const result = await runShortDescriptionBackfill({ query }, parseBackfillArgs([]));

    expect(result).toEqual({
      empty_all: 4, empty_approved: 3,
      item_es_all: 1, item_es_approved: 1,
      item_original_all: 1, item_original_approved: 1,
      listed_store_all: 1, listed_store_approved: 1,
      without_source_all: 1, without_source_approved: 0
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls.every(([sql]) => /^\s*(SELECT|WITH)\b/i.test(sql) && !/\bUPDATE\b/i.test(sql))).toBe(true);
    expect(query.mock.calls[1]?.[1]).toEqual([['19', '20']]);
    await expect(readFile(checkpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(`${checkpoint}.runs.jsonl`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires an explicit limit and checkpoint for writes', () => {
    expect(() => parseBackfillArgs(['--apply'])).toThrow(/limit/i);
    expect(() => parseBackfillArgs(['--apply', '--limit', '5'])).toThrow(/checkpoint/i);
    expect(() => options('--preview', '--staged-only')).toThrow(/apply/i);
    expect(() => options('--preview', '--item-id', '9223372036854775808')).toThrow(/item-id/i);
  });

  it('continues the catalog scan after a full page of items with existing copy', async () => {
    const query = vi.fn()
      .mockImplementationOnce(async (_sql, parameters) => ({
        rows: Array.from({ length: parameters.at(-1) }, (_, index) => ({
          ...item, item_id: String(index + 1), short_description: 'Existing copy.'
        }))
      }))
      .mockResolvedValueOnce({ rows: [{ ...item, item_id: '901', owned_order: -24 }] });
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');

    const result = await runShortDescriptionBackfill({ query }, options('--preview', '--limit', '1'), { model, generate });

    expect(result).toMatchObject({ selected: 1, generated: 1 });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[1]).toEqual([true, null, 0, -25, String(query.mock.calls[0]?.[1].at(-1)), expect.any(Number)]);
    expect(await entries()).toMatchObject([{ item_id: '901', status: 'ready' }]);
  });

  it('preserves an unrelated file passed by mistake as a checkpoint', async () => {
    const query = vi.fn();
    await writeFile(checkpoint, 'important unrelated data');
    await expect(runShortDescriptionBackfill({ query }, options('--preview'), { model, generate: vi.fn() }))
      .rejects.toThrow(/checkpoint header/i);
    expect(await readFile(checkpoint, 'utf8')).toBe('important unrelated data');
    expect(query).toHaveBeenCalledTimes(0);
  });

  it('refuses to recover a checkpoint another run has locked', async () => {
    const query = vi.fn();
    await writeFile(`${checkpoint}.lock`, 'other process');
    await expect(runShortDescriptionBackfill({ query }, options('--preview'), { model, generate: vi.fn() }))
      .rejects.toThrow(/checkpoint is locked/i);
    expect(query).toHaveBeenCalledTimes(0);
    expect(await readFile(`${checkpoint}.lock`, 'utf8')).toBe('other process');
  });

  it('stages each validated response without writes and recovers an interrupted final JSONL record', async () => {
    const query = catalogPage();
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate });
    expect(query).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls).toEqual([
      [expect.objectContaining(source)],
      [expect.objectContaining({ title: 'Tokyo', source_text: 'Build train lines.' })]
    ]);
    expect(await entries()).toEqual([
      expect.objectContaining({ status: 'ready', item_id: '17', source_kind: 'item_original', source_fingerprint: 'cfc0add1b37a4f4d5d8442f6fa2e1f8b6f5ee469fe829161dd6678aebc85e05b', model, prompt_version: 'short-description-backfill-v1', short_description: 'Prepara bebidas contra reloj.' }),
      expect.objectContaining({ status: 'ready', item_id: '19', source_store_item_id: '73', source_fingerprint: '641a05db884f62386c948e0cb0886aa4ef259b802ef078015b980183b9698b0a' })
    ]);

    const [header] = (await readFile(checkpoint, 'utf8')).split('\n');
    const legacyEntries = (await entries()).map(({ run_id, timestamp, ...entry }) => JSON.stringify(entry));
    await writeFile(checkpoint, [header, ...legacyEntries, '{"item_id":'].join('\n'));
    generate.mockClear();
    const resumed = await runShortDescriptionBackfill({ query: catalogPage() }, options('--preview'), { model, generate });
    expect(resumed).toMatchObject({ reused: 2, generated: 0 });
    expect(generate).toHaveBeenCalledTimes(0);
    expect(await entries()).toHaveLength(2);
  });

  it('writes staged rows in one guarded batch and records each returned or skipped ID', async () => {
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    await runShortDescriptionBackfill({ query: catalogPage() }, options('--preview'), { model, generate });
    generate.mockClear();
    const freshItem = { ...item, short_description: '\uFEFF', description: '\tServe drinks quickly.\u2029' };
    const freshStoreRow = { ...storeRows[1], description: '\tBuild train lines.\u2009' };
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [freshItem, fallbackItem] })
      .mockResolvedValueOnce({ rows: [storeRows[0], freshStoreRow, storeRows[2]] })
      .mockResolvedValueOnce({ rows: [{ id: '17' }] });

    const result = await runShortDescriptionBackfill({ query }, options('--apply', '--staged-only'), { model, generate });

    expect(result).toMatchObject({ written: 1, skipped: 1, reused: 2, generated: 0 });
    expect(generate).toHaveBeenCalledTimes(0);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2]?.[0]).toMatch(/update public\.items/i);
    expect(query.mock.calls[2]?.[1][1]).toBe(true);
    expect(JSON.parse(query.mock.calls[2]?.[1][0])).toEqual([
      {
        item_id: '17', expected_short_description: '\uFEFF', canonical_name: 'Coffee Rush', canonical_name_es: '\uFEFF\u00A0',
        description: '\tServe drinks quickly.\u2029', description_es: '\t', source_store_item_id: null, store_descriptions: null,
        short_description: 'Prepara bebidas contra reloj.'
      },
      {
        item_id: '19', expected_short_description: null, canonical_name: 'Tokyo', canonical_name_es: '\uFEFF\u00A0',
        description: '\u202F', description_es: null, source_store_item_id: '73',
        store_descriptions: { '70': '\u3000\t', '73': '\tBuild train lines.\u2009' },
        short_description: 'Prepara bebidas contra reloj.'
      }
    ]);
    expect(await entries()).toMatchObject([
      { status: 'ready' }, { status: 'ready' }, { status: 'written', item_id: '17' }, { status: 'skipped', item_id: '19' }
    ]);

    const runEvents = await events();
    expect(runEvents).toMatchObject([
      { event: 'run_started', mode: 'preview', pid: process.pid, scope: 'approved', limit: 2, model,
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), run_id: expect.any(String) },
      { event: 'run_finished', run_id: runEvents[0].run_id, elapsed_ms: expect.any(Number), totals: { generated: 2, written: 0 } },
      { event: 'run_started', mode: 'apply', staged_only: true, batch_size: 25, run_id: expect.any(String) },
      { event: 'batch_completed', run_id: runEvents[2].run_id, batch: 1, attempted: 2, written: 1, skipped: 1, totals: result },
      { event: 'run_finished', run_id: runEvents[2].run_id, totals: result }
    ]);
    expect(runEvents[0].run_id).not.toBe(runEvents[2].run_id);
    expect(await readFile(`${checkpoint}.runs.jsonl`, 'utf8')).not.toContain('Prepara bebidas contra reloj.');
  });

  it('stages newly generated lines before ordinary apply sends the guarded update', async () => {
    const query = catalogPage()
      .mockImplementationOnce(async () => {
        expect(await entries()).toMatchObject([{ status: 'ready' }, { status: 'ready' }]);
        return { rows: [{ id: '17' }, { id: '19' }] };
      });
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    const result = await runShortDescriptionBackfill({ query }, options('--apply'), { model, generate });
    expect(result).toMatchObject({ generated: 2, reused: 0, written: 2, skipped: 0 });
    expect(query).toHaveBeenCalledTimes(3);
    expect(await entries()).toMatchObject([{ status: 'ready' }, { status: 'ready' }, { status: 'written' }, { status: 'written' }]);
  });

  it('keeps a reviewed line reusable if an apply scope excludes it', async () => {
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [item] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [item] })
      .mockResolvedValueOnce({ rows: [{ id: '17' }] });
    await runShortDescriptionBackfill({ query }, options('--preview', '--scope', 'all'), { model, generate });
    expect(await runShortDescriptionBackfill({ query }, options('--apply', '--staged-only'), { model, generate }))
      .toMatchObject({ reused: 0, written: 0, skipped: 1 });
    expect(await runShortDescriptionBackfill({ query }, options('--apply', '--staged-only', '--scope', 'all'), { model, generate }))
      .toMatchObject({ reused: 1, written: 1, skipped: 0 });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('regenerates when the source or model changes', async () => {
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    await runShortDescriptionBackfill({ query: catalogPage() }, options('--preview'), { model, generate });
    generate.mockClear();
    const changed = { ...item, canonical_name_es: ' \u00A0Café Rush ', description_es: '\uFEFFSirve bebidas.\t' };
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [changed, fallbackItem] })
      .mockResolvedValueOnce({ rows: storeRows });
    await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate });
    expect(generate.mock.calls).toEqual([[expect.objectContaining({ title: ' \u00A0Café Rush ', source_text: 'Sirve bebidas.' })]]);

    generate.mockClear();
    await runShortDescriptionBackfill({ query: catalogPage() }, options('--preview'), { model: 'different-model', generate });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('stages validation errors and halts immediately on CodexAPI transport errors', async () => {
    const query = catalogPage();
    const generate = createShortDescriptionBackfillClient({ baseURL: 'http://127.0.0.1:3001/v1' }, model);
    createResponse.mockResolvedValueOnce({ output_text: '{"short_description":"Broken\nline"}' });
    createResponse.mockRejectedValueOnce(Object.assign(new Error('https://user:secret@example.com/'), { status: 503 }));

    await expect(runShortDescriptionBackfill({ query }, options('--apply'), { model, generate }))
      .rejects.toThrow(/CodexAPI/i);

    expect(query).toHaveBeenCalledTimes(2);
    expect(await entries()).toMatchObject([
      { status: 'failed', item_id: '17', error: 'invalid_response' },
      { status: 'failed', item_id: '19', error: 'codexapi_request' }
    ]);
    const runEvents = await events();
    expect(runEvents).toMatchObject([
      { event: 'run_started', mode: 'apply' },
      { event: 'run_stopped', run_id: runEvents[0].run_id, totals: { selected: 2, failed: 2, written: 0 },
        error: { code: 'codexapi_request', status: 503, message: 'CodexAPI request failed (HTTP 503)' } }
    ]);
    expect(await readFile(`${checkpoint}.runs.jsonl`, 'utf8')).not.toContain('secret');
  });

  it('starts a fresh log line after an interrupted append', async () => {
    const logPath = `${checkpoint}.runs.jsonl`;
    await writeFile(logPath, '{"event":"run_stopped"');
    const query = vi.fn().mockResolvedValue({ rows: [] });

    await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate: vi.fn() });

    const [partial, started, finished] = (await readFile(logPath, 'utf8')).split('\n');
    expect(partial).toBe('{"event":"run_stopped"');
    expect(JSON.parse(started)).toMatchObject({ event: 'run_started', mode: 'preview' });
    expect(JSON.parse(finished)).toMatchObject({ event: 'run_finished', totals: { selected: 0 } });
  });

  it('keeps the completed batch totals when a later guarded update fails', async () => {
    const error = Object.assign(new Error('database detail with private copy'), { code: '40001' });
    const query = catalogPage()
      .mockResolvedValueOnce({ rows: [{ id: '17' }] })
      .mockRejectedValueOnce(error);
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');

    await expect(runShortDescriptionBackfill({ query }, options('--apply', '--batch-size', '1'), { model, generate }))
      .rejects.toBe(error);

    const runEvents = await events();
    expect(runEvents).toMatchObject([
      { event: 'run_started', mode: 'apply', batch_size: 1 },
      { event: 'batch_completed', batch: 1, attempted: 1, written: 1, skipped: 0, totals: { selected: 1, written: 1 } },
      { event: 'run_stopped', totals: { selected: 2, written: 1 }, error: { code: '40001', message: 'Short-description backfill failed during guarded update' } }
    ]);
    const attribution = { run_id: runEvents[0].run_id, timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) };
    expect(await entries()).toMatchObject([
      { item_id: '17', status: 'ready', ...attribution },
      { item_id: '17', status: 'written', ...attribution },
      { item_id: '19', status: 'ready', ...attribution }
    ]);
    expect(await readFile(`${checkpoint}.runs.jsonl`, 'utf8')).not.toContain('private copy');
  });

  it('preserves the stopping error when it cannot append the stop event', async () => {
    const logPath = `${checkpoint}.runs.jsonl`;
    const originalError = new Error('Catalog scan failed');
    const query = vi.fn(async () => {
      await rm(logPath);
      await mkdir(logPath);
      throw originalError;
    });

    await expect(runShortDescriptionBackfill({ query }, options('--preview'), { model, generate: vi.fn() }))
      .rejects.toBe(originalError);
    await expect(readFile(`${checkpoint}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requests only the one-liner and treats title and description as JSON-encoded data', async () => {
    const generate = createShortDescriptionBackfillClient({ baseURL: 'http://127.0.0.1:3001/v1' }, model);
    createResponse.mockResolvedValueOnce({ output_text: '{"short_description":"  Prepara bebidas contra reloj.  "}' });

    await expect(generate(source)).resolves.toBe('Prepara bebidas contra reloj.');
    expect(createResponse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model,
      input: [
        { role: 'system', content: expect.stringMatching(/one sentence in Mexican Spanish/) },
        { role: 'user', content: '{"title":"Coffee Rush","description":"Serve drinks quickly."}' }
      ],
      text: { format: expect.objectContaining({ strict: true, schema: {
        type: 'object', additionalProperties: false,
        properties: { short_description: { type: 'string' } }, required: ['short_description']
      } }) }
    }));
  });

  it.each(['...', '🎲', 'Lanza el dado. Después roba una carta.', '**Roba una carta.**'])
    ('rejects content outside plain, single-sentence copy (%s)', async line => {
      const generate = createShortDescriptionBackfillClient({ baseURL: 'http://127.0.0.1:3001/v1' }, model);
      createResponse.mockResolvedValueOnce({ output_text: JSON.stringify({ short_description: line }) });
      await expect(generate(source)).rejects.toMatchObject({ code: 'invalid_response' });
    });
});
