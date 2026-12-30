import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import type { Database } from '../db.js';
import type { StoreProfileDetectionService } from '../storeProfileDetection/storeProfileDetectionService.js';

describe('stores routes', () => {
  it.each(['create', 'edit'])('keeps one ordered set of ML list URLs on store %s', async (mode) => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: 42 }] }));
    const client = request(createApp({ database: { query } }));
    const first = 'https://meli.la/A#saved';
    const second = 'https://www.mercadolibre.com.mx/social/my.profile/lists/abc-1?tag=a%2Cb#track';
    const response = await (mode === 'create' ? client.post('/stores') : client.patch('/stores/42')).send({
      name: 'ML', platform: ' ML_AFFILIATE ', canonical_domain: 'mercadolibre.com.mx',
      website_url: '  ' + first + ', https://MELI.LA/A#other,  ' + second + '  '
    });
    expect(response.status).toBe(mode === 'create' ? 201 : 200);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]?.[2]).toBe(first + ', ' + second);
  });

  it.each(['', 'https://example.com/list', 'http://meli.la/A', 'https://meli.la/a/b',
    'https://meli.la:443/foo', 'https://www.mercadolibre.com.mx/social/a', 'https://user@meli.la/Q',
    'https://mercadolibre.com.mx/social/../lists/id', 'https://meli.la/ok?x=bad data'
  ])('rejects an invalid second list before saving (%s)', async (bad) => {
    const query = vi.fn();
    const response = await request(createApp({ database: { query } })).patch('/stores/42').send({
      name: 'ML', canonical_domain: 'mercadolibre.com.mx', platform: 'ml_affiliate',
      website_url: 'https://meli.la/first, ' + bad
    });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain('position 2');
    expect(query).not.toHaveBeenCalled();
  });

  it('preserves ordinary URLs with commas and prevents sending joined lists to profile detection', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: 42 }] }));
    const detect = vi.fn();
    const app = createApp({ database: { query }, storeProfileDetectionService: { detect } });
    const website_url = 'https://shop.mx/games?filter=1,2';
    expect((await request(app).post('/stores').send({
      name: 'Shop', website_url, platform: 'shopify', canonical_domain: 'shop.mx'
    })).status).toBe(201);
    expect(query.mock.calls[0][1]?.[2]).toBe(website_url);
    const response = await request(app).post('/admin/store-profile-detections').send({
      website_url: 'https://meli.la/first,https://meli.la/second'
    });
    expect(response.status).toBe(400);
    expect(detect).not.toHaveBeenCalled();
  });

  it('paginates and counts stores without querying store items', async () => {
    const rows = [{ id: 42, name: 'Example' }, { id: 43, name: 'Empty' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: normalizeSql(sql).startsWith('select count(*)') ? [{ total: 2 }] : rows };
      }
    };

    const response = await request(createApp({ database })).get('/stores?page=1&page_size=25');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows, meta: { page: 1, page_size: 25, total: 2 } });
    expect(queries).toHaveLength(2);
    const sql = normalizeSql(queries[0]?.sql ?? '');
    expect(sql).toContain('active, discovery_active, update_active');
    expect(sql).toContain('from stores order by canonical_domain asc');
    for (const query of queries) {
      expect(normalizeSql(query.sql)).not.toMatch(/store_items|store_item_statistics|total_items|boardgame/);
    }
    expect(sql).not.toContain('store_active');
    expect(sql).not.toContain('unlisted');
    expect(queries[0]?.params).toEqual([25, 25]);
  });

  it.each(['active', 'discovery_active', 'update_active'])('filters the stores list by %s', async (flag) => {
    const query = vi.fn<Database['query']>(async () => ({ rows: [] }));
    const response = await request(createApp({ database: { query } })).get('/stores').query({
      page: 0,
      sort: flag,
      [`filter_${flag}`]: 'false'
    });

    expect(response.status).toBe(200);
    const [sql, params] = query.mock.calls[0];
    expect(normalizeSql(sql)).toContain(`where ${flag} = $1::boolean`);
    expect(normalizeSql(sql)).toContain(`order by ${flag} asc`);
    expect(params?.[0]).toBe('false');
  });

  it('ignores obsolete item count sorting and filtering on the stores list', async () => {
    const query = vi.fn<Database['query']>(async () => ({ rows: [] }));
    const response = await request(createApp({ database: { query } })).get('/stores').query({
      page: 0,
      page_size: 25,
      sort: 'total_items',
      sort_direction: 'desc',
      filter_confirmed_boardgame_listed: '11'
    });

    expect(response.status).toBe(200);
    expect(normalizeSql(query.mock.calls[0][0])).toContain('from stores order by canonical_domain asc');
    expect(query.mock.calls[0][1]).toEqual([25, 0]);
    expect(query.mock.calls[1][1]).toEqual([]);
  });

  it('keeps the unpaginated store-options response free of item aggregation', async () => {
    const queries: string[] = [];
    const row = { id: 42, name: 'Example' };
    const database: Database = { query: async (sql) => { queries.push(sql); return { rows: [row] }; } };

    const response = await request(createApp({ database })).get('/stores');

    expect(response.body).toEqual({ data: [row] });
    expect(queries).toHaveLength(1);
    expect(normalizeSql(queries[0])).not.toContain('store_items');
    expect(normalizeSql(queries[0])).not.toContain('total_items');
  });

  it('returns all item statistics for one store with a single read-only aggregate', async () => {
    const statistics = {
      total_items: 31,
      boardgame_true_confirmed_true: 17,
      boardgame_true_confirmed_false: 7,
      boardgame_false_confirmed_true: 2,
      boardgame_false_confirmed_false: 5,
      confirmed_boardgame_listed: 11,
      confirmed_boardgame_pending: 3,
      confirmed_boardgame_rejected: 2
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [statistics] };
      }
    };

    const response = await request(createApp({ database })).get('/stores/42/item-statistics');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: statistics });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.params).toEqual(['42']);
    const sql = normalizeSql(queries[0]?.sql ?? '');
    expect(sql).toMatch(/^select /);
    expect(sql).toContain('count(si.id)::integer as total_items');
    expect(sql).toContain('from stores s left join store_items si on si.store_id = s.id where s.id = $1 group by s.id');
    for (const [boardgame, confirmed, field] of [
      ['true', 'true', 'boardgame_true_confirmed_true'],
      ['true', 'false', 'boardgame_true_confirmed_false'],
      ['false', 'true', 'boardgame_false_confirmed_true'],
      ['false', 'false', 'boardgame_false_confirmed_false']
    ]) {
      expect(sql).toContain(
        `count(si.id) filter (where si.is_boardgame = ${boardgame} and si.is_boardgame_confirmed = ${confirmed})::integer as ${field}`
      );
    }
    for (const status of ['listed', 'pending', 'rejected']) {
      expect(sql).toContain(
        `count(si.id) filter (where si.is_boardgame = true and si.is_boardgame_confirmed = true and si.listing_status = '${status}')::integer as confirmed_boardgame_${status}`
      );
    }
    expect(sql).not.toContain('active');
    expect(sql).not.toContain('unlisted');
  });

  it('returns zero item statistics for an existing store without items', async () => {
    const statistics = {
      total_items: 0,
      boardgame_true_confirmed_true: 0,
      boardgame_true_confirmed_false: 0,
      boardgame_false_confirmed_true: 0,
      boardgame_false_confirmed_false: 0,
      confirmed_boardgame_listed: 0,
      confirmed_boardgame_pending: 0,
      confirmed_boardgame_rejected: 0
    };
    const database: Database = { query: async () => ({ rows: [statistics] }) };

    const response = await request(createApp({ database })).get('/stores/42/item-statistics');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: statistics });
  });

  it('returns 404 instead of zero statistics when the store is missing', async () => {
    const response = await request(createApp({ database: idleDatabase() })).get('/stores/42/item-statistics');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { message: 'Store not found' } });
  });

  it.each(['0', '-1', '1.5', 'abc', '42or1=1', '9223372036854775808'])(
    'rejects invalid statistics store ID %s before querying',
    async (id) => {
      let queried = false;
      const database: Database = { query: async () => { queried = true; return { rows: [] }; } };

      const response = await request(createApp({ database })).get(`/stores/${id}/item-statistics`);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: { message: 'id must be a positive integer' } });
      expect(queried).toBe(false);
    }
  );

  it('reports statistics query failures instead of returning zeros', async () => {
    const database: Database = { query: async () => { throw new Error('unavailable'); } };

    const response = await request(createApp({ database })).get('/stores/42/item-statistics');

    expect(response.status).toBe(500);
    expect(response.body).toHaveProperty('error');
    expect(response.body).not.toHaveProperty('data');
  });

  it('creates a store with independent visibility, discovery, and update settings', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const row = { canonical_domain: 'example.mx', id: 42, name: 'Example Juegos', website_url: 'https://example.mx/' };
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).post('/stores').send({
      active: false,
      canonical_domain: 'www.example.mx',
      city: 'Guadalajara',
      country: 'Mexico',
      discovery_active: false,
      facebook_url: 'https://facebook.com/example',
      instagram_url: 'https://instagram.com/example',
      logo_url: 'https://example.mx/logo.png',
      name: 'Example Juegos',
      platform: 'shopify',
      state: 'Jalisco',
      status: 'active',
      update_active: true,
      website_url: 'https://example.mx/'
    });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: row });
    expect(normalizeSql(queries[0]?.sql ?? '')).toContain('active, discovery_active, update_active, updated_at');
    expect(queries[0]?.params).toEqual([
      'Example Juegos',
      'example.mx',
      'https://example.mx/',
      'shopify',
      'https://instagram.com/example',
      'https://facebook.com/example',
      'Guadalajara',
      'Jalisco',
      'Mexico',
      'https://example.mx/logo.png',
      'active',
      false,
      false,
      true
    ]);
  });

  it('preserves omitted operation settings when saving visibility', async () => {
    const query = vi.fn<Database['query']>(async () => ({ rows: [{ id: 42 }] }));
    const response = await request(createApp({ database: { query } })).patch('/stores/42').send({
      active: false,
      canonical_domain: 'example.mx',
      name: 'Example',
      website_url: 'https://example.mx/'
    });

    expect(response.status).toBe(200);
    const [sql, params] = query.mock.calls[0];
    expect(normalizeSql(sql)).toContain('discovery_active = coalesce($13, discovery_active)');
    expect(normalizeSql(sql)).toContain('update_active = coalesce($14, update_active)');
    expect(params?.slice(11)).toEqual([false, null, null, '42']);
  });

  it.each([undefined, null])('preserves visibility when an update supplies %s for active', async (active) => {
    const query = vi.fn<Database['query']>(async () => ({ rows: [{ id: 42, active: false }] }));
    const response = await request(createApp({ database: { query } })).patch('/stores/42').send({
      active,
      canonical_domain: 'example.mx',
      discovery_active: false,
      name: 'Example',
      website_url: 'https://example.mx/'
    });

    expect(response.status).toBe(200);
    const [sql, params] = query.mock.calls[0];
    expect(normalizeSql(sql)).toContain('active = coalesce($12, active)');
    expect(params?.slice(11)).toEqual([null, false, null, '42']);
  });

  it('returns detected website details from the injected service', async () => {
    const detected = {
      ai_used: true,
      profile: {
        canonical_domain: 'example.mx',
        city: 'Guadalajara',
        country: 'Mexico',
        facebook_url: '',
        instagram_url: '',
        logo_url: '',
        name: 'Example',
        platform: 'shopify',
        state: 'Jalisco',
        website_url: 'https://example.mx/'
      },
      unresolved_fields: ['facebook_url', 'instagram_url', 'logo_url']
    };
    const storeProfileDetectionService: StoreProfileDetectionService = {
      detect: vi.fn(async () => detected)
    };

    const response = await request(createApp({ database: idleDatabase(), storeProfileDetectionService }))
      .post('/admin/store-profile-detections')
      .send({ website_url: 'example.mx' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: detected });
    expect(storeProfileDetectionService.detect).toHaveBeenCalledWith('example.mx');
  });

  it('returns 409 when the canonical domain already exists', async () => {
    const database: Database = {
      query: async () => {
        throw Object.assign(new Error('duplicate'), { code: '23505' });
      }
    };

    const response = await request(createApp({ database })).post('/stores').send({
      canonical_domain: 'example.mx',
      name: 'Example',
      website_url: 'https://example.mx/'
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: { message: 'A store with this canonical domain already exists' } });
  });
});

function idleDatabase(): Database {
  return { query: async () => ({ rows: [] }) };
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim().toLowerCase();
}
