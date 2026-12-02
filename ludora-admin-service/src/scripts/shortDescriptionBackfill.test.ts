import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  item_id: '17', title: 'Coffee Rush', source_kind: 'item_original', source_store_item_id: null,
  source_text: 'Serve drinks quickly.', source_fingerprint: 'a'.repeat(64), priority: 0, owned_order: -25
};
const fallback = {
  ...source, item_id: '19', title: 'Tokyo', source_kind: 'listed_store', source_store_item_id: '73',
  source_text: 'Build train lines.', source_fingerprint: 'b'.repeat(64), owned_order: -10
};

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

  it('defaults to one read-only inventory query and leaves the checkpoint unopened', async () => {
    const query = vi.fn(async () => ({ rows: [{ empty_all: 3, empty_approved: 2, without_source_all: 1 }] }));
    const result = await runShortDescriptionBackfill({ query }, parseBackfillArgs([]));

    expect(result).toEqual({ empty_all: 3, empty_approved: 2, without_source_all: 1 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toMatch(/select/i);
    await expect(readFile(checkpoint)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires an explicit limit and checkpoint for writes', () => {
    expect(() => parseBackfillArgs(['--apply'])).toThrow(/limit/i);
    expect(() => parseBackfillArgs(['--apply', '--limit', '5'])).toThrow(/checkpoint/i);
    expect(() => options('--preview', '--staged-only')).toThrow(/apply/i);
    expect(() => options('--preview', '--item-id', '9223372036854775808')).toThrow(/item-id/i);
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
    const query = vi.fn(async () => ({ rows: [source, fallback] }));
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate });
    expect(query).toHaveBeenCalledTimes(1);
    expect(await entries()).toEqual([
      expect.objectContaining({ status: 'ready', item_id: '17', source_kind: 'item_original', source_fingerprint: 'a'.repeat(64), model, prompt_version: 'short-description-backfill-v1', short_description: 'Prepara bebidas contra reloj.' }),
      expect.objectContaining({ status: 'ready', item_id: '19', source_store_item_id: '73' })
    ]);

    await writeFile(checkpoint, '{"item_id":', { flag: 'a' });
    generate.mockClear();
    const resumed = await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate });
    expect(resumed).toMatchObject({ reused: 2, generated: 0 });
    expect(generate).toHaveBeenCalledTimes(0);
    expect(await entries()).toHaveLength(2);
  });

  it('writes staged rows in one guarded batch and records each returned or skipped ID', async () => {
    const previewQuery = vi.fn(async () => ({ rows: [source, fallback] }));
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    await runShortDescriptionBackfill({ query: previewQuery }, options('--preview'), { model, generate });
    generate.mockClear();
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [source, fallback] })
      .mockResolvedValueOnce({ rows: [{ id: '17' }] });

    const result = await runShortDescriptionBackfill({ query }, options('--apply', '--staged-only'), { model, generate });

    expect(result).toMatchObject({ written: 1, skipped: 1, reused: 2, generated: 0 });
    expect(generate).toHaveBeenCalledTimes(0);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toMatch(/update public\.items/i);
    expect(JSON.parse(query.mock.calls[1]?.[1][0])).toEqual([
      { item_id: '17', source_store_item_id: null, source_fingerprint: 'a'.repeat(64), short_description: 'Prepara bebidas contra reloj.' },
      { item_id: '19', source_store_item_id: '73', source_fingerprint: 'b'.repeat(64), short_description: 'Prepara bebidas contra reloj.' }
    ]);
    expect(await entries()).toMatchObject([
      { status: 'ready' }, { status: 'ready' }, { status: 'written', item_id: '17' }, { status: 'skipped', item_id: '19' }
    ]);
  });

  it('stages newly generated lines before ordinary apply sends the guarded update', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [source, fallback] })
      .mockImplementationOnce(async () => {
        expect(await entries()).toMatchObject([{ status: 'ready' }, { status: 'ready' }]);
        return { rows: [{ id: '17' }, { id: '19' }] };
      });
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    const result = await runShortDescriptionBackfill({ query }, options('--apply'), { model, generate });
    expect(result).toMatchObject({ generated: 2, reused: 0, written: 2, skipped: 0 });
    expect(query).toHaveBeenCalledTimes(2);
    expect(await entries()).toMatchObject([{ status: 'ready' }, { status: 'ready' }, { status: 'written' }, { status: 'written' }]);
  });

  it('keeps a reviewed line reusable if an apply scope excludes it', async () => {
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [source] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [source] })
      .mockResolvedValueOnce({ rows: [{ id: '17' }] });
    await runShortDescriptionBackfill({ query }, options('--preview', '--scope', 'all'), { model, generate });
    expect(await runShortDescriptionBackfill({ query }, options('--apply', '--staged-only'), { model, generate }))
      .toMatchObject({ reused: 0, written: 0, skipped: 1 });
    expect(await runShortDescriptionBackfill({ query }, options('--apply', '--staged-only', '--scope', 'all'), { model, generate }))
      .toMatchObject({ reused: 1, written: 1, skipped: 0 });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('regenerates when the source or model changes', async () => {
    const query = vi.fn(async () => ({ rows: [source, fallback] }));
    const generate = vi.fn(async () => 'Prepara bebidas contra reloj.');
    await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate });
    generate.mockClear();
    const changed = { ...source, source_fingerprint: 'c'.repeat(64) };
    query.mockResolvedValueOnce({ rows: [changed, fallback] });
    await runShortDescriptionBackfill({ query }, options('--preview'), { model, generate });
    expect(generate.mock.calls).toEqual([[changed]]);

    generate.mockClear();
    await runShortDescriptionBackfill({ query }, options('--preview'), { model: 'different-model', generate });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('stages validation errors and halts immediately on CodexAPI transport errors', async () => {
    const query = vi.fn(async () => ({ rows: [source, fallback] }));
    const generate = createShortDescriptionBackfillClient({ baseURL: 'http://127.0.0.1:3001/v1' }, model);
    createResponse.mockResolvedValueOnce({ output_text: '{"short_description":"Broken\nline"}' });
    createResponse.mockRejectedValueOnce(new Error('Transport unavailable'));

    await expect(runShortDescriptionBackfill({ query }, options('--apply'), { model, generate }))
      .rejects.toThrow(/CodexAPI/i);

    expect(query).toHaveBeenCalledTimes(1);
    expect(await entries()).toMatchObject([
      { status: 'failed', item_id: '17', error: 'invalid_response' },
      { status: 'failed', item_id: '19', error: 'codexapi_request' }
    ]);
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
