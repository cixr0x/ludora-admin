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

const barrioListing = {
  ...listing,
  id: 183114,
  title: 'Barrio Juego de cartas y construcción',
  item_type: 'unknown'
};
const barrio = {
  ...expansion,
  id: '3622',
  title: 'Barrio',
  title_es: '',
  item_type: 'base_game',
  parent_item_id: null
};
const sameProduct = {
  product: 'consistent', edition: 'inconclusive', editionLabel: null, notes: 'The two covers visibly identify Barrio.'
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

function barrioDatabase() {
  return { query: vi.fn<Database['query']>().mockImplementation(async (sql) => ({
    rows: sql.includes('from store_items') ? [] : [barrio]
  })) };
}

describe('catalog match preview', () => {
  it('automatically compares Barrio while inspecting it and makes the evidence available to the next agent decision', async () => {
    const client = clientFixture(
      { action: 'search_catalog', query: 'Barrio' },
      { action: 'get_catalog_item', itemId: 3622 }
    );
    client.compareImages.mockResolvedValue(sameProduct);
    const seeEvidence = vi.fn();
    client.decide.mockImplementationOnce(async (_listing, observations) => {
      seeEvidence([...observations]);
      return { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Verified the cover.' };
    });

    const result = await runCatalogMatchPreview(barrioDatabase(), client, barrioListing, null);

    expect(client.compareImages).toHaveBeenCalledExactlyOnceWith(barrioListing.image_url, barrio.image_url, expect.any(AbortSignal));
    expect(seeEvidence.mock.calls[0]?.[0]).toContainEqual(expect.objectContaining({
      action: 'automatic_compare_images',
      result: expect.objectContaining({ itemId: 3622, visual: sameProduct })
    }));
    expect(result.agent).toMatchObject({ status: 'match', itemId: 3622 });
  });

  it('compares an exact-title proposal made without inspection and rejects a conflicting product cover', async () => {
    const client = clientFixture(
      { action: 'search_catalog', query: 'Barrio' },
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Exact title.' }
    );
    client.compareImages.mockResolvedValue({
      product: 'conflict', edition: 'inconclusive', editionLabel: null, notes: 'The incoming cover shows a different product.'
    });

    const result = await runCatalogMatchPreview(barrioDatabase(), client, { ...barrioListing, title: 'Barrio' }, null);

    expect(client.compareImages).toHaveBeenCalledOnce();
    expect(result.agent).toMatchObject({
      status: 'needs_review',
      imageEvidence: [{ itemId: 3622, visual: { product: 'conflict' } }]
    });
  });

  it('keeps an exact-name match when no incoming cover is available and records that check once', async () => {
    const client = clientFixture(
      { action: 'search_catalog', query: 'Barrio' },
      { action: 'get_catalog_item', itemId: 3622 },
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Exact title.' }
    );

    const result = await runCatalogMatchPreview(barrioDatabase(), client, { ...barrioListing, title: 'Barrio', image_url: '' }, null);

    expect(client.compareImages).not.toHaveBeenCalled();
    expect(result.agent).toMatchObject({
      status: 'match', itemId: 3622, edition: null,
      imageEvidence: [{ itemId: 3622, visual: { product: 'inconclusive' } }]
    });
  });

  it.each([null, barrioListing.image_url])('uses a retrieved linked photo when the canonical image is unavailable or identical (%j)', async (cover) => {
    const linked = { ...offer, item_id: '3622', title: barrioListing.title };
    const database = barrioDatabase();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items')
        ? [{ ...offer, id: '404', image_url: 'https://other.example/wrong.webp' }, linked]
        : [{ ...barrio, image_url: cover }]
    }));
    const client = clientFixture(
      { action: 'get_catalog_item', itemId: 3622 },
      { action: 'compare_images', itemId: 3622, referenceListingId: 30215 },
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Verified the linked cover.' }
    );
    client.compareImages.mockResolvedValue(sameProduct);

    const result = await runCatalogMatchPreview(database, client, barrioListing, null);

    expect(client.compareImages).toHaveBeenCalledExactlyOnceWith(barrioListing.image_url, linked.image_url, expect.any(AbortSignal));
    expect(result.agent).toMatchObject({
      status: 'match', itemId: 3622,
      imageEvidence: [{ itemId: 3622, referenceListingId: 30215, visual: sameProduct }]
    });
    expect(result.agent.actions).toContainEqual(expect.objectContaining({
      action: 'automatic_compare_images',
      trigger: 'get_catalog_item',
      result: expect.objectContaining({ referenceListingId: 30215 })
    }));
  });

  it.each([
    { fallbackWorks: true, status: 'match' },
    { fallbackWorks: false, status: 'needs_review' }
  ])('tries one distinct linked photo after a canonical comparison error and records both attempts ($status)', async ({ fallbackWorks, status }) => {
    const linked = { ...offer, item_id: barrio.id, title: barrioListing.title };
    const database = barrioDatabase();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items')
        ? [{ ...linked, id: '2', image_url: barrio.image_url }, linked, { ...linked, id: '3', image_url: 'https://other.example/third.webp' }]
        : [barrio]
    }));
    const client = clientFixture(
      { action: 'get_catalog_item', itemId: 3622 },
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Attempted a cover comparison.' }
    );
    client.compareImages.mockRejectedValueOnce(new Error('Canonical cover could not be downloaded'));
    if (fallbackWorks) client.compareImages.mockResolvedValueOnce(sameProduct);
    else client.compareImages.mockRejectedValueOnce(new Error('Linked cover could not be downloaded'));

    const result = await runCatalogMatchPreview(database, client, barrioListing, null);

    expect(client.compareImages.mock.calls.map(([, url]) => url)).toEqual([barrio.image_url, linked.image_url]);
    expect(result.agent).toMatchObject({
      status,
      imageEvidence: [
        { referenceListingId: null, referenceUrl: barrio.image_url, visionStatus: 'unavailable' },
        { referenceListingId: 30215, referenceUrl: linked.image_url, visionStatus: fallbackWorks ? 'completed' : 'unavailable' }
      ]
    });
    expect(result.agent.actions.filter(({ action }) => action === 'automatic_compare_images')).toHaveLength(2);
  });

  it.each(['inconclusive', 'conflict'] as const)('preserves a completed %s vision result without checking a linked fallback', async (product) => {
    const database = barrioDatabase();
    database.query.mockImplementation(async (sql) => ({
      rows: sql.includes('from store_items') ? [{ ...offer, item_id: barrio.id }] : [barrio]
    }));
    const client = clientFixture(
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Exact title.' }
    );
    client.compareImages.mockResolvedValue({ ...sameProduct, product });

    const result = await runCatalogMatchPreview(database, client, { ...barrioListing, title: 'Barrio' }, null);

    expect(client.compareImages).toHaveBeenCalledExactlyOnceWith(barrioListing.image_url, barrio.image_url, expect.any(AbortSignal));
    expect(result.agent).toMatchObject({
      status: product === 'conflict' ? 'needs_review' : 'match',
      imageEvidence: [{ referenceListingId: null, visionStatus: 'completed', visual: { product } }]
    });
  });

  it('checks another contender and its mandatory fallback after exhausting the optional reference budget', async () => {
    const otherItem = { ...barrio, id: '3623', title: 'Barrio Deluxe', image_url: 'https://catalog.example/other.webp' };
    const references = [1, 2, 3].map((id) => ({
      ...offer, id: String(id), item_id: otherItem.id, image_url: `https://other.example/${id}.webp`
    }));
    const linked = { ...offer, item_id: barrio.id };
    const database = barrioDatabase();
    database.query.mockImplementation(async (sql, params) => {
      if (sql.includes('from store_items')) return { rows: [...references, linked] };
      if (sql.includes('with names')) return { rows: [barrio, otherItem] };
      return { rows: [params?.[0] === 3622 ? barrio : otherItem] };
    });
    const client = clientFixture(
      { action: 'search_catalog', query: 'Barrio' },
      { action: 'get_catalog_item', itemId: 3623 },
      { action: 'compare_images', itemId: 3623, referenceListingId: 1 },
      { action: 'compare_images', itemId: 3623, referenceListingId: 2 },
      { action: 'compare_images', itemId: 3623, referenceListingId: 3 },
      { action: 'compare_images', itemId: 3623, referenceListingId: 1 },
      { action: 'get_catalog_item', itemId: 3622 },
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Compared both contenders.' }
    );
    client.compareImages.mockImplementation(async (_incoming, reference) => {
      if (reference === barrio.image_url) throw new Error('Canonical cover unavailable.');
      return sameProduct;
    });

    const result = await runCatalogMatchPreview(database, client, barrioListing, null);

    expect(client.compareImages.mock.calls.map(([, url]) => url)).toEqual([
      otherItem.image_url, references[0].image_url, references[1].image_url, barrio.image_url, linked.image_url
    ]);
    expect(result.agent).toMatchObject({ status: 'match', itemId: 3622 });
  });

  it('skips automatic checks for retrieved items that conflict with the listing type', async () => {
    const client = clientFixture(
      { action: 'search_catalog', query: 'Barrio' },
      { action: 'get_catalog_item', itemId: 3622 },
      { action: 'finish', status: 'match', itemId: 3622, edition: null, listingIds: [], notes: 'Conflicting type.' }
    );
    const result = await runCatalogMatchPreview(barrioDatabase(), client, { ...barrioListing, item_type: 'expansion' }, null);

    expect(client.compareImages).not.toHaveBeenCalled();
    expect(result.agent.status).toBe('needs_review');
  });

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
