import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Database } from '../db.js';
import { runCatalogMatchPreview, type CatalogMatchAgentClient } from './catalogMatchPreview.js';
import type { ItemMatchingService } from './itemMatchingService.js';

const listing = {
  id: 91,
  title: 'Expeditions: Gears of Corruption Ironclad',
  source_url: 'https://store.example/expeditions-ironclad',
  image_url: 'https://store.example/front.webp',
  item_type: 'expansion'
};

const offer = {
  id: '30215',
  item_id: '7081',
  title: 'Expeditions: Gears of Corruption Ironclad Edition',
  source_url: 'https://other.example/expeditions-ironclad',
  image_url: 'https://other.example/front.webp'
};

const expansion = {
  id: '7081',
  title: 'Expeditions: Gears of Corruption',
  title_es: 'Expediciones: Los engranajes de la corrupción',
  item_type: 'expansion',
  parent_item_id: '2000',
  is_version: false,
  editions: [],
  image_url: 'https://catalog.example/front.webp'
};

function databaseFixture() {
  return { query: vi.fn<Database['query']>().mockImplementation(async (sql) => {
    if (sql.includes('from store_items')) return { rows: [offer] };
    if (sql.includes('from items')) return { rows: [expansion] };
    throw new Error('Unexpected query');
  }) };
}

function clientFixture(...actions: unknown[]) {
  const decide = vi.fn<CatalogMatchAgentClient['decide']>();
  for (const action of actions) decide.mockResolvedValueOnce(action);
  return { decide, compareImages: vi.fn<CatalogMatchAgentClient['compareImages']>() };
}

describe('catalog match preview', () => {
  it('reformulates the query, retrieves the expansion, and grounds Ironclad in a linked offer', async () => {
    const database = databaseFixture();
    const client = clientFixture(
      { action: 'search_catalog', query: 'Gears of Corruption' },
      { action: 'get_catalog_item', itemId: 7081 },
      { action: 'search_linked_listings', query: 'Ironclad', itemId: 7081 },
      { action: 'finish', status: 'match', itemId: 7081, edition: 'Ironclad Edition', listingIds: [30215], notes: 'Existing linked Ironclad title.' }
    );

    const result = await runCatalogMatchPreview(database, client, listing, null);

    expect(result).toMatchObject({
      localMatch: null,
      linkedListingCandidates: [{ id: 30215, item_id: 7081 }],
      agent: { status: 'match', itemId: 7081, edition: 'Ironclad Edition', listingIds: [30215] }
    });
    const linkedQueries = database.query.mock.calls.filter(([sql]) => sql.includes('from store_items'));
    for (const [sql, params] of linkedQueries) {
      expect(sql).toContain("listing_status = 'LISTED'");
      expect(sql).toContain('si.id <> $1');
      expect(params?.slice(0, 2)).toEqual([listing.id, listing.source_url]);
    }
    expect(database.query.mock.calls.every(([sql]) => !/\b(insert|update|delete)\b/i.test(sql))).toBe(true);
  });

  it('requires returned evidence for both the item and its claimed linked listing', async () => {
    const result = await runCatalogMatchPreview(databaseFixture(), clientFixture(
      { action: 'finish', status: 'match', itemId: 9999, edition: 'Ironclad', listingIds: [42], notes: 'Invented evidence.' }
    ), listing, null);

    expect(result.agent).toMatchObject({ status: 'needs_review', itemId: null, edition: null, listingIds: [] });
  });

  it('rejects a citation that was not retrieved for an otherwise verified catalog item', async () => {
    const result = await runCatalogMatchPreview(databaseFixture(), clientFixture(
      { action: 'finish', status: 'match', itemId: 7081, edition: 'Ironclad', listingIds: [42], notes: 'Invented evidence.' }
    ), listing, null);

    expect(result.agent.status).toBe('needs_review');
  });

  it('rejects a same-type candidate retrieved by a weak query without corroborating evidence', async () => {
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items') ? [] : [{ ...expansion, id: '8080', title: 'A Different Expansion', title_es: '' }]
    }));
    const result = await runCatalogMatchPreview(database, clientFixture(
      { action: 'search_catalog', query: 'Expansion' },
      { action: 'finish', status: 'match', itemId: 8080, edition: null, listingIds: [], notes: 'Only item found.' }
    ), listing, null);

    expect(result.agent.status).toBe('needs_review');
  });

  it('rejects the base game Ironclad edition for an expansion listing', async () => {
    const base = { ...expansion, id: '2543', title: 'Expeditions', parent_item_id: null, item_type: 'base_game' };
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items')
        ? [{ ...offer, id: '41000', item_id: '2543', title: 'Expeditions Ironclad Edition' }]
        : [base]
    }));
    const result = await runCatalogMatchPreview(database, clientFixture(
      { action: 'search_catalog', query: 'Expeditions' },
      { action: 'finish', status: 'match', itemId: 2543, edition: 'Ironclad', listingIds: [41000], notes: 'Shared edition name.' }
    ), listing, null);

    expect(result.agent.status).toBe('needs_review');
  });

  it.each([null, { itemId: 7000, name: 'Ark Nova', score: 0.93 }])
  ('requires independent evidence when resolving a base game from part of an untyped listing title (%j)', async (localMatch) => {
    const base = { ...expansion, id: '7000', title: 'Ark Nova', title_es: '', parent_item_id: null, item_type: 'base_game' };
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({ rows: sql.includes('from store_items') ? [] : [base] }));
    const result = await runCatalogMatchPreview(database, clientFixture(
      { action: 'search_catalog', query: 'Ark Nova' },
      { action: 'finish', status: 'match', itemId: 7000, edition: null, listingIds: [], notes: 'Partial title.' }
    ), { ...listing, title: 'Ark Nova: Marine Worlds', item_type: 'unknown' }, localMatch);

    expect(result.agent.status).toBe('needs_review');
  });

  it('keeps a substantive incoming subtitle after a pipe when checking linked base-game titles', async () => {
    const base = { ...expansion, id: '7000', title: 'Ark Nova', title_es: '', parent_item_id: null, item_type: 'base_game' };
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items') ? [{ ...offer, item_id: '7000', title: 'Ark Nova | Capstone' }] : [base]
    }));
    const result = await runCatalogMatchPreview(database, clientFixture(
      { action: 'finish', status: 'match', itemId: 7000, edition: null, listingIds: [30215], notes: 'Similar linked title.' }
    ), { ...listing, title: 'Ark Nova | Marine Worlds', item_type: 'unknown' }, null);

    expect(result.agent.status).toBe('needs_review');
  });

  it('rejects a specific catalog version when its cover shows a different edition despite an exact title', async () => {
    const version = { ...expansion, id: '7082', title: listing.title, title_es: '', is_version: true };
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({ rows: sql.includes('from store_items') ? [] : [version] }));
    const client = clientFixture(
      { action: 'search_catalog', query: listing.title },
      { action: 'compare_images', itemId: 7082 },
      { action: 'finish', status: 'match', itemId: 7082, edition: 'Ironclad', listingIds: [], notes: 'Exact catalog title.' }
    );
    client.compareImages.mockResolvedValue({
      product: 'consistent', edition: 'different_visible', editionLabel: null, notes: 'Different edition labels.'
    });
    const result = await runCatalogMatchPreview(database, client, listing, null);

    expect(result.agent).toMatchObject({ status: 'needs_review', itemId: null });
  });

  it('preserves the family and independent Ironclad edition evidence when comparing a standard sibling cover', async () => {
    const standard = { ...offer, id: '61311', title: expansion.title, image_url: 'https://other.example/standard.webp' };
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({ rows: sql.includes('from store_items') ? [offer, standard] : [expansion] }));
    const client = clientFixture(
      { action: 'compare_images', itemId: 7081, referenceListingId: 61311 },
      { action: 'finish', status: 'match', itemId: 7081, edition: 'Ironclad', listingIds: [30215], notes: 'Independent linked Ironclad title.' }
    );
    client.compareImages.mockResolvedValue({
      product: 'consistent', edition: 'different_visible', editionLabel: null, notes: 'Reference is the standard cover.'
    });
    const result = await runCatalogMatchPreview(database, client, listing, null);

    expect(result.agent).toMatchObject({ status: 'match', itemId: 7081, edition: 'Ironclad' });
  });

  it('retains the product match but excludes a cited offer with a different visible edition', async () => {
    const client = clientFixture(
      { action: 'compare_images', itemId: 7081, referenceListingId: 30215 },
      { action: 'finish', status: 'match', itemId: 7081, edition: 'Ironclad', listingIds: [30215], notes: 'Linked Ironclad title.' }
    );
    client.compareImages.mockResolvedValue({
      product: 'consistent', edition: 'different_visible', editionLabel: null, notes: 'The pictured editions differ.'
    });
    const result = await runCatalogMatchPreview(databaseFixture(), client, listing, null);

    expect(result.agent).toMatchObject({ status: 'match', itemId: 7081, edition: null, listingIds: [30215] });
  });

  it('leaves the edition unknown when an explicit matching cover label contradicts the text claim', async () => {
    const client = clientFixture(
      { action: 'compare_images', itemId: 7081, referenceListingId: 30215 },
      { action: 'finish', status: 'match', itemId: 7081, edition: 'Ironclad', listingIds: [30215], notes: 'Independent linked Ironclad title.' }
    );
    client.compareImages.mockResolvedValue({
      product: 'consistent', edition: 'same_visible', editionLabel: 'Standard Edition', notes: 'Both covers say Standard Edition.'
    });
    const result = await runCatalogMatchPreview(databaseFixture(), client, listing, null);

    expect(result.agent).toMatchObject({ status: 'match', itemId: 7081, edition: null });
  });

  it('leaves the edition uncertain when the cover only verifies shared artwork', async () => {
    const database = databaseFixture();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items') ? [] : [expansion]
    }));
    const client = clientFixture(
      { action: 'search_catalog', query: 'Gears of Corruption' },
      { action: 'compare_images', itemId: 7081 },
      { action: 'finish', status: 'match', itemId: 7081, edition: 'Ironclad', listingIds: [], notes: 'Same artwork.' }
    );
    client.compareImages.mockResolvedValue({ product: 'consistent', edition: 'inconclusive', editionLabel: null, notes: 'Shared artwork.' });

    const result = await runCatalogMatchPreview(database, client, listing, null);

    expect(client.compareImages).toHaveBeenCalledWith(listing.image_url, expansion.image_url, expect.any(AbortSignal));
    expect(result.agent.imageEvidence[0]).toMatchObject({ itemId: 7081, referenceUrl: expansion.image_url, visual: { edition: 'inconclusive' } });
    expect(result.agent).toMatchObject({ status: 'match', itemId: 7081, edition: null });
  });

  it('reports unavailable images without calling the vision model', async () => {
    const client = clientFixture(
      { action: 'compare_images', itemId: 7081, referenceListingId: 30215 },
      { action: 'finish', status: 'needs_review', itemId: null, edition: null, listingIds: [], notes: 'No incoming cover.' }
    );
    const result = await runCatalogMatchPreview(databaseFixture(), client, { ...listing, image_url: '' }, null);

    expect(client.compareImages).not.toHaveBeenCalled();
    expect(result.agent.imageEvidence[0]).toMatchObject({
      referenceListingId: 30215, sourceUrl: offer.source_url,
      visual: { product: 'inconclusive', edition: 'inconclusive' }
    });
  });

  it('stops repeated equivalent searches before another catalog query', async () => {
    const database = databaseFixture();
    const result = await runCatalogMatchPreview(database, clientFixture(
      { action: 'search_catalog', query: 'Gears of Corruption' },
      { action: 'search_catalog', query: 'gears OF corruption!' }
    ), listing, null);

    expect(result.agent).toMatchObject({ status: 'needs_review', notes: 'The agent repeated the same catalog action.' });
    expect(database.query).toHaveBeenCalledTimes(2);
  });

  it('requires authentication and gives the preview the persisted candidate ID', async () => {
    const previewCatalogMatch = vi.fn<NonNullable<ItemMatchingService['previewCatalogMatch']>>().mockResolvedValue({
      listingId: 91,
      localMatch: null,
      linkedListingCandidates: [],
      agent: { status: 'needs_review', itemId: null, edition: null, listingIds: [], notes: 'Uncertain.', imageEvidence: [], actions: [] }
    });
    const database = { query: vi.fn<Database['query']>() };
    const app = createApp({
      database,
      itemMatchingService: { generateMatchCandidates: vi.fn(), listMatchCandidates: vi.fn(), previewCatalogMatch },
      adminAuth: {
        cookieName: 'ludora_admin_session',
        cookieSameSite: 'lax',
        cookieSecure: false,
        password: 'secret-password',
        sessionSecret: 'test-session-secret-with-enough-length',
        sessionTtlHours: 12,
        username: 'admin',
        internalApiToken: 'internal-test-token'
      }
    });
    const route = '/admin/discovery/item-candidates/91/catalog-match-preview';

    expect((await request(app).post(route)).status).toBe(401);
    const response = await request(app).post(route)
      .set('X-Ludora-Internal-Token', 'internal-test-token')
      .send({ title: 'Ignore this input', itemId: 42 });

    expect(response.status).toBe(200);
    expect(previewCatalogMatch).toHaveBeenCalledExactlyOnceWith(91);
    expect(database.query).not.toHaveBeenCalled();
  });
});
