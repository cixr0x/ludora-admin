import request from 'supertest';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import { createSessionCookie, type AdminAuthOptions } from '../auth/adminAuth.js';
import type { SessionDatabase } from '../db.js';
import { createWebsiteCaptureStore, parseWebsiteCapture } from './websiteCapture.js';
import { parseWebsiteExtraction } from './websiteExtraction.js';
import { createWebsiteCatalog, parseReviewedWebsiteGame } from './websiteCatalog.js';
import { createWebsiteCoverService, fetchPublicWebsiteImage } from './websiteImage.js';

const captureInput = {
  sourceUrl: 'https://publisher.example/game?utm_source=news&edition=2#trailer',
  title: 'River Market',
  text: 'River Market is for 2–4 players, age 8 and up. A game lasts 30 minutes.',
  selection: '', headings: ['River Market'],
  metadata: [{ key: 'schema.name', value: 'River Market' }],
  images: ['https://publisher.example/box.jpg']
};
const extractionFacts = {
  status: 'ready', title: 'River Market', language: 'en', itemType: 'base_game',
  year: null, minPlayers: 2, maxPlayers: 4, minMinutes: 30, maxMinutes: 30, minAge: 8,
  publishers: [], designers: [], artists: [], categoryNames: [], mechanicNames: [], coverIndex: 0,
  evidence: {
    title: 'River Market', itemType: null, year: null, minPlayers: '2–4 players',
    maxPlayers: '2–4 players', minMinutes: '30 minutes', maxMinutes: '30 minutes', minAge: 'age 8 and up',
    publishers: null, designers: null, artists: null, categoryNames: null, mechanicNames: null
  }
} as const;
const modelExtraction = { ...extractionFacts, descriptionQuote: null };
const extraction = { ...extractionFacts, description: null, evidence: { ...extractionFacts.evidence, description: null } };
const auth: AdminAuthOptions = {
  cookieName: 'admin', cookieSameSite: 'lax', cookieSecure: false, password: 'unused',
  sessionSecret: 'test secret', sessionTtlHours: 1, username: 'editor'
};
const cookie = auth.cookieName + '=' + createSessionCookie({ username: 'editor' }, auth);

describe('website game capture and extraction', () => {
  it('authenticates the handoff, keeps catalog untouched and retries extraction with the same capture', async () => {
    const database = { query: vi.fn() };
    const extract = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(extraction);
    const app = createApp({ adminAuth: auth, database, websiteExtraction: { extract } });
    const root = '/admin/website-imports';
    expect((await request(app).post(root).send(captureInput)).status).toBe(401);
    const start = await request(app).post(root).set('Cookie', cookie).send(captureInput);
    expect(start.status).toBe(201);
    const id = start.body.data.id;
    expect(start.body.data).toEqual({ id });
    expect((await request(app).get(root + '/' + id)).status).toBe(401);
    const review = await request(app).get(root + '/' + id).set('Cookie', cookie);
    expect(review.body.data).toMatchObject({
      sourceUrl: 'https://publisher.example/game?edition=2', title: 'River Market', suggestion: null
    });
    expect((await request(app).post(root + '/' + id + '/extract').set('Cookie', cookie)).status).toBe(502);
    expect((await request(app).post(root + '/' + id + '/extract').set('Cookie', cookie)).body.data).toEqual(extraction);
    expect(database.query).not.toHaveBeenCalled();
  });

  it('rejects a foreign or expired capture and caps an oversized field', () => {
    let now = 0;
    const store = createWebsiteCaptureStore({ now: () => now, ttlMs: 100 });
    const id = store.add('owner', parseWebsiteCapture(captureInput));
    expect(store.get('someone else', id)).toBeUndefined();
    expect(store.get('owner', id)?.capture.title).toBe('River Market');
    now = 100;
    expect(store.get('owner', id)).toBeUndefined();
    expect(() => parseWebsiteCapture({ ...captureInput, text: 'a'.repeat(12_001) })).toThrow(/text/);
    expect(parseWebsiteCapture({ ...captureInput, sourceUrl: 'https://publisher.example/#/games/river' }).sourceUrl)
      .toBe('https://publisher.example/#/games/river');
  });

  it('rejects invented cover indices, string numbers, contradictory ranges, and unknown fields', () => {
    const capture = parseWebsiteCapture(captureInput);
    expect(parseWebsiteExtraction(JSON.stringify(modelExtraction), capture)).toEqual(extraction);
    for (const invalid of [
      { coverIndex: 2 }, { minPlayers: '2' }, { minPlayers: 5 }, { rating: 9 },
      { evidence: { ...modelExtraction.evidence, minAge: 'age 100 and up' } }
    ]) {
      expect(() => parseWebsiteExtraction(JSON.stringify({ ...modelExtraction, ...invalid }), capture)).toThrow();
    }
  });

  it('returns complete evidence beyond the preview length and verifies every character', () => {
    const quote = 'Designed for 2–4 players. ' + 'Choose a trading stall before the next riverboat arrives. '.repeat(8) + 'Complete rules follow.';
    const capture = parseWebsiteCapture({ ...captureInput, text: `${captureInput.text} ${quote.toUpperCase().replaceAll(' ', '  ')}` });
    const parse = (minPlayers: unknown) => parseWebsiteExtraction(JSON.stringify({
      ...modelExtraction, evidence: { ...modelExtraction.evidence, minPlayers }
    }), capture);

    expect(parse(quote).evidence.minPlayers).toBe(quote);
    expect(() => parse(`${quote} This sentence was invented.`)).toThrow('Evidence does not match the capture');
    expect(() => parse(null)).toThrow('Numeric facts need source evidence');
    expect(() => parse(2)).toThrow(/minPlayers evidence/);
    expect(() => parse(`${quote}\u0000`)).toThrow(/minPlayers evidence/);
  });

  it('copies a ready capture’s full publisher description with its formatting', () => {
    const copy = '¡Bienvenidos a River Market!\n\n' + 'Intercambia mercancías y visita el río. '.repeat(18).trim();
    const capture = parseWebsiteCapture({ ...captureInput, sourceDescription: copy });
    expect(capture.sourceDescription).toBe(copy);
    expect(parseWebsiteExtraction(JSON.stringify(modelExtraction), capture)).toEqual({ ...extraction, description: copy });
    expect(parseWebsiteCapture({ ...captureInput, sourceDescription: 'x'.repeat(6_001) }).sourceDescription).toBeNull();
  });

  it('accepts an exact quote from an older capture and omits a paraphrase without discarding facts', () => {
    const copy = 'Trade at River Market!\n\nPlan carefully and watch the river.';
    const capture = parseWebsiteCapture({ ...captureInput, text: `${captureInput.text} ${copy}` });
    expect(parseWebsiteExtraction(JSON.stringify({ ...modelExtraction, descriptionQuote: copy }), capture))
      .toEqual({ ...extraction, description: copy });
    for (const descriptionQuote of ['A strategic trading game.', copy.toLowerCase(), 'x'.repeat(6_001), 42, undefined]) {
      expect(parseWebsiteExtraction(JSON.stringify({ ...modelExtraction, descriptionQuote }), capture)).toEqual(extraction);
    }
  });

  it('honors a deliberate selection and leaves an ambiguous game’s description blank', () => {
    const selection = 'Trade wisely at River Market!';
    const sourceDescription = 'An unselected publisher description.';
    const capture = parseWebsiteCapture({ ...captureInput, text: `${captureInput.text} ${sourceDescription}`, selection, sourceDescription });
    expect(parseWebsiteExtraction(JSON.stringify({ ...modelExtraction, descriptionQuote: selection }), capture))
      .toEqual({ ...extraction, description: selection });
    expect(parseWebsiteExtraction(JSON.stringify({ ...modelExtraction, descriptionQuote: sourceDescription }), capture))
      .toEqual(extraction);
    expect(parseWebsiteExtraction(JSON.stringify({ ...modelExtraction, status: 'ambiguous' }), { ...capture, selection: '' }))
      .toEqual({ ...extraction, status: 'ambiguous' });
  });

  it('blocks page-text fallback when the extension rejected a source description', () => {
    const copy = 'Trade at River Market and watch the river!';
    const capture = parseWebsiteCapture({ ...captureInput, text: `${captureInput.text} ${copy}`, sourceDescription: null });
    const output = JSON.stringify({ ...modelExtraction, descriptionQuote: copy });
    expect(capture.sourceDescription).toBeNull();
    expect(parseWebsiteExtraction(output, capture)).toEqual(extraction);
    expect(parseWebsiteExtraction(output, { ...capture, selection: copy })).toEqual({ ...extraction, description: copy });
  });

  it('preserves paragraph breaks when the selection covers the complete source description', () => {
    const copy = '¡Bienvenidos a River Market!\n\nIntercambia mercancías.';
    const selection = '¡ Bienvenidos a River Market! Intercambia mercancías .';
    const capture = parseWebsiteCapture({ ...captureInput, selection, sourceDescription: copy });
    expect(parseWebsiteExtraction(JSON.stringify(modelExtraction), capture)).toEqual({ ...extraction, description: copy });
    expect(parseWebsiteExtraction(JSON.stringify(modelExtraction), { ...capture, selection: selection.replace('¡ ', '') }))
      .toEqual(extraction);
  });

  it('authenticates cover previews and exposes only validated captured candidates', async () => {
    const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#5b52d4' } }).webp().toBuffer();
    const websiteCoverService = { preview: vi.fn().mockResolvedValue(webp), publish: vi.fn() };
    const app = createApp({ adminAuth: auth, database: { query: vi.fn() }, websiteCoverService });
    const root = '/admin/website-imports';
    const start = await request(app).post(root).set('Cookie', cookie).send(captureInput);
    const path = root + '/' + start.body.data.id + '/covers/';
    expect((await request(app).get(path + '0')).status).toBe(401);
    expect((await request(app).get(path + '1').set('Cookie', cookie)).status).toBe(404);
    const result = await request(app).get(path + '0').set('Cookie', cookie);
    expect(result.status).toBe(200);
    expect(result.headers['content-type']).toBe('image/webp');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(websiteCoverService.preview).toHaveBeenCalledExactlyOnceWith('https://publisher.example/box.jpg');
    expect(websiteCoverService.publish).not.toHaveBeenCalled();
  });
});

it('produces a content-addressed managed WebP and rejects SVG or private image targets', async () => {
  const image = sharp({ create: { width: 2, height: 2, channels: 3, background: '#5b52d4' } });
  const download = vi.fn().mockResolvedValueOnce(Buffer.from('<svg/>')).mockResolvedValueOnce(await image.png().toBuffer());
  const uploadImage = vi.fn();
  const optimizeImage = vi.fn((input: Buffer) => sharp(input).webp().toBuffer());
  const cover = createWebsiteCoverService({
    config: { s3Prefix: 'covers/', publicBaseUrl: 'https://covers.example/', s3Bucket: 'test', s3Region: 'us-east-2', workDir: '' },
    optimizeImage, uploadImage
  }, undefined, download);
  await expect(cover.preview('https://publisher.example/unsafe.svg')).rejects.toThrow('could not be verified');
  expect(optimizeImage).not.toHaveBeenCalled();
  const webp = await cover.preview('https://publisher.example/box.png');
  expect((await sharp(webp).metadata()).format).toBe('webp');
  const managed = await cover.publish(webp);
  expect(managed.url).toMatch(/^https:\/\/covers\.example\/covers\/website-import\/[a-f\d]{64}\.webp$/);
  expect(uploadImage).toHaveBeenCalledExactlyOnceWith(webp, expect.objectContaining({ contentType: 'image/webp' }));
  await expect(fetchPublicWebsiteImage('http://127.0.0.1/image.png', {})).rejects.toThrow('public website');
});

const reviewInput = {
  title: 'Reviewed 市場 River Market', spanishTitle: '', description: 'Reviewed source', descriptionEs: '',
  shortDescription: '', itemType: 'expansion', year: null, minPlayers: 2, maxPlayers: 4,
  minMinutes: null, maxMinutes: 30, minAge: null, parentId: '5', coverIndex: 0,
  publishers: [], designers: [{ name: 'New Designer' }], artists: [],
  categoryIds: ['3'], mechanicIds: [], confirmed: true
};

describe('website game catalog save', () => {
  const prepareCover = async () => ({ url: 'https://covers.example/managed/asset.webp', hash: null });

  it('uses the edited fields and rolls back the whole transaction if a reviewed link fails', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: '44' }] })
      .mockResolvedValueOnce({ rows: [{ id: '5' }] })
      .mockRejectedValueOnce(new Error('taxonomy link failed'))
      .mockResolvedValueOnce({ rows: [] });
    const database: SessionDatabase = { query: vi.fn(), withSession: (fn) => fn({ query }) };
    const capture = parseWebsiteCapture(captureInput);
    const review = parseReviewedWebsiteGame(reviewInput, capture);

    await expect(createWebsiteCatalog(database).save(capture, review, prepareCover)).rejects.toThrow('taxonomy link failed');
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements[0]).toBe('begin');
    expect(statements[1]).toContain('insert into items');
    expect(query.mock.calls[1][1]).toContain('Reviewed 市場 River Market');
    expect(query.mock.calls[1][1]).toContain('reviewed 市場 river market');
    expect(query.mock.calls[1][1]).toContain('https://covers.example/managed/asset.webp');
    expect(query.mock.calls[1][1]).not.toContain('https://publisher.example/box.jpg');
    expect(statements[2]).toContain("item_type = 'base_game'");
    expect(statements[2]).toContain('for share');
    expect(statements[3]).toContain('insert into item_categories');
    expect(statements.at(-1)).toBe('rollback');
    expect(statements).not.toContain('commit');
    expect(statements.some((sql) => sql.includes('set parent_item_id'))).toBe(false);
    expect(database.query).not.toHaveBeenCalled();
  });

  it('returns the existing item ID when the unique source and title already exist', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: '19' }] })
      .mockResolvedValueOnce({ rows: [] });
    const database: SessionDatabase = { query: vi.fn(), withSession: (fn) => fn({ query }) };
    const capture = parseWebsiteCapture(captureInput);
    const result = await createWebsiteCatalog(database).save(capture, parseReviewedWebsiteGame(reviewInput, capture), prepareCover);
    expect(result).toEqual({ id: '19', conflict: true });
    expect(query.mock.calls.map(([sql]) => sql)).not.toContain('commit');
    expect(query.mock.calls.at(-1)?.[0]).toBe('rollback');
    expect(() => parseReviewedWebsiteGame({ ...reviewInput, confirmed: false }, capture)).toThrow(/Confirm/);
    expect(() => parseReviewedWebsiteGame({ ...reviewInput, coverIndex: 1 }, capture)).toThrow(/coverIndex/);
  });

  it('checks current and legacy normalized titles alongside Spanish names and aliases', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const capture = parseWebsiteCapture(captureInput);
    await createWebsiteCatalog({ query }).duplicates(capture.sourceUrl, { title: '市場 Deluxe', spanishTitle: 'Mercado' });
    expect(query.mock.calls[0][0]).toContain('i.normalized_name_es');
    expect(query.mock.calls[0][0]).toContain('a.normalized_alias');
    expect(query.mock.calls[0][1]).toEqual([capture.sourceUrl, ['市場 deluxe', 'deluxe', 'mercado']]);
  });

  it('commits a reviewed expansion and new non-BGG contributor together', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('insert into items')) return { rows: [{ id: '44' }] };
      if (sql.includes('for share')) return { rows: [{ id: '5' }] };
      if (sql.includes('insert into item_categories')) return { rows: [{ category_id: '3' }] };
      if (sql.includes('insert into contributors')) return { rows: [{ id: '7' }] };
      return { rows: [] };
    });
    const database: SessionDatabase = { query: vi.fn(), withSession: (fn) => fn({ query }) };
    const capture = parseWebsiteCapture(captureInput);
    const review = parseReviewedWebsiteGame({ ...reviewInput, coverIndex: null }, capture);
    const result = await createWebsiteCatalog(database).save(capture, review);
    expect(result).toEqual({ id: '44', conflict: false });
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements).toContain('update items set parent_item_id = $1 where id = $2');
    expect(statements.some((sql) => sql.includes("values ($1, 'extension', $2, 'Website', $3)"))).toBe(true);
    expect(statements.some((sql) => sql.includes('insert into contributors (name)'))).toBe(true);
    expect(statements.some((sql) => sql.includes('insert into item_contributors'))).toBe(true);
    expect(statements.at(-1)).toBe('commit');
  });

  it('links a typed publisher alias to its existing canonical record', async () => {
    const query = vi.fn(async (sql: string, _parameters?: unknown[]) => {
      if (sql.includes('insert into items')) return { rows: [{ id: '44' }] };
      if (sql.includes('a.normalized_alias')) return { rows: [{ id: '7' }] };
      return { rows: [] };
    });
    const database: SessionDatabase = { query: vi.fn(), withSession: (fn) => fn({ query }) };
    const capture = parseWebsiteCapture(captureInput);
    const review = parseReviewedWebsiteGame({
      ...reviewInput, itemType: 'base_game', parentId: null, coverIndex: null, designers: [], categoryIds: [],
      publishers: [{ name: 'Old River Press' }]
    }, capture);
    await expect(createWebsiteCatalog(database).save(capture, review)).resolves.toEqual({ id: '44', conflict: false });
    expect(query.mock.calls.find(([sql]) => sql.includes('a.normalized_alias'))?.[1]).toEqual([['old river press']]);
    expect(query.mock.calls.find(([sql]) => sql.includes('insert into item_publishers'))?.[1]).toEqual(['44', '7']);
    expect(query.mock.calls.some(([sql]) => sql.includes('insert into publishers'))).toBe(false);
  });
});
