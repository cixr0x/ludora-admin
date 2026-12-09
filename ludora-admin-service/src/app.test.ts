import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from './app.js';
import type { CoverFlatteningWorkflow, CoverFlatteningWorkflowManager } from './coverFlatteningWorkflow.js';
import {
  createAmazonTitleExtractionService,
  type AmazonTitleExtractionRequest,
  type AmazonTitleExtractionService
} from './amazonTitleExtraction/amazonTitleExtractionService.js';
import { createOpenAiAmazonTitleExtractionClient } from './amazonTitleExtraction/openAiAmazonTitleExtractionClient.js';
import type { DescriptionGenerationRequest, DescriptionGenerationService } from './descriptionGeneration/descriptionGenerationService.js';
import type { Database } from './db.js';
import { DiscoveryOperationError, type DiscoveryOperationsClient, type StoreDiscoveryRun } from './discoveryOperations.js';
import type { ItemMatchingService } from './itemMatching/itemMatchingService.js';
import { LocalCoverWorkflowError, type LocalCoverWorkflowManager, type LocalCoverWorkflowState } from './localCoverWorkflow.js';
import type { ProductDetailsEnrichmentService } from './productDetailsExtraction/productDetailsExtractionService.js';
import type { TranslationRequest, TranslationService } from './translation/translationService.js';
import type {
  ContinuousItemUpdateWorkerControlStatus,
  ContinuousItemUpdateWorkerManager
} from './continuousItemUpdateWorkerManager.js';
import type { StoreItemUpdateScheduleManager } from './storeItemUpdateScheduleManager.js';
import { StoreItemUpdateScheduleConflictError } from './storeItemUpdateScheduleService.js';

describe('ludora admin service', () => {
  it.each([
    ['57014', 'canceling statement due to statement timeout'],
    ['55P03', 'canceling statement due to lock timeout'],
    ['25P03', 'terminating connection due to idle-in-transaction timeout'],
    ['LUDORA_DB_BUSY', 'database pool is busy'],
    [undefined, 'timeout exceeded when trying to connect'],
    [undefined, 'Connection terminated due to connection timeout']
  ])('returns 503 for a database timeout or overload (%s, %s)', async (code, message) => {
    const database: Database = {
      query: async () => { throw Object.assign(new Error(message), { code }); }
    };

    const response = await request(createApp({ database })).get('/stores');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { message: 'Database temporarily unavailable' } });
  });

  it.each([
    ['23505', 'store_items_active_target_uidx', 'Another active record already represents this target URL in this store. Disable it before activating this record.'],
  ])('reports discovery identity conflict %s %s clearly', async (code, constraint, message) => {
    const database: Database = {
      query: async () => { throw Object.assign(new Error('database conflict'), { code, constraint }); }
    };
    const response = await request(createApp({ database })).get('/discovery/listings');
    expect(response.status).toBe(409);
    expect(response.body.error.message).toBe(message);
  });

  it('keeps unrelated database uniqueness errors as server errors', async () => {
    const database: Database = {
      query: async () => { throw Object.assign(new Error('unrelated conflict'), { code: '23505', constraint: 'other_index' }); }
    };
    const response = await request(createApp({ database })).get('/discovery/listings');
    expect(response.status).toBe(500);
    expect(response.body.error.message).toBe('unrelated conflict');
  });

  const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim().toLowerCase();
  const authOptions = {
    cookieName: 'ludora_admin_session',
    cookieSameSite: 'lax' as const,
    cookieSecure: false,
    password: 'secret-password',
    sessionSecret: 'test-session-secret-with-enough-length',
    sessionTtlHours: 12,
    username: 'admin'
  };

  it('returns health status', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database })).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'ok',
      service: 'ludora-admin-service'
    });
  });

  it('returns CORS headers for configured local UI origins', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };
    const app = createApp({
      database,
      corsOrigin: ['http://localhost:5173', 'http://127.0.0.1:5173']
    });

    const localhostResponse = await request(app).get('/health').set('Origin', 'http://localhost:5173');
    const loopbackResponse = await request(app).get('/health').set('Origin', 'http://127.0.0.1:5173');

    expect(localhostResponse.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(loopbackResponse.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
  });

  it('requires authentication for admin data routes', async () => {
    const response = await request(createApp({ database: idleDatabase(), adminAuth: authOptions })).get('/stores');

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: { message: 'Authentication required' } });
  });

  it('accepts the configured internal token for protected admin routes', async () => {
    const app = createApp({
      database: idleDatabase(),
      adminAuth: { ...authOptions, internalApiToken: 'internal-test-token' }
    });

    const response = await request(app).get('/stores').set('X-Ludora-Internal-Token', 'internal-test-token');

    expect(response.status).toBe(200);
  });

  it('requires an admin session for feedback even if an internal token is configured', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const database: Database = { query };
    const app = createApp({ database, adminAuth: { ...authOptions, internalApiToken: 'internal-test-token' } });

    await request(createApp({ database })).get('/admin/feedback').expect(404);
    await request(app).get('/admin/feedback').expect(401);
    await request(app).get('/admin/feedback').set('X-Ludora-Internal-Token', 'internal-test-token').expect(401);
    expect(query).not.toHaveBeenCalled();
  });

  it('lists complete feedback in bounded newest-first pages with a numeric ID tie-breaker', async () => {
    const newest = {
      id: '9007199254740995', created_at: '2026-11-20T12:00:00.000Z', name: 'Visitor',
      email: 'visitor@example.com', message: 'First line\n\nComplete <strong>second line</strong>.'
    };
    const tied = { ...newest, id: '9007199254740994', message: 'Same timestamp, smaller ID.' };
    const older = { ...newest, id: '9007199254740993', created_at: '2026-11-19T12:00:00.000Z', message: 'Older.' };
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (normalizeSql(sql).startsWith('select count(*)')) return { rows: [{ total: 3 }] };
      if (params?.[1] === 0) return { rows: [newest, tied] };
      return { rows: params?.[1] === 2 ? [older] : [] };
    });
    const agent = request.agent(createApp({ database: { query }, adminAuth: authOptions }));
    await agent.post('/admin/auth/login').send({ username: 'admin', password: 'secret-password' }).expect(200);

    const first = await agent.get('/admin/feedback?page=0&page_size=2').expect('Cache-Control', 'no-store').expect(200);
    const next = await agent.get('/admin/feedback?page=1&page_size=2').expect(200);
    const capped = await agent.get('/admin/feedback?page=500000&page_size=5000').expect(200);
    expect(first.body).toEqual({ data: [newest, tied], meta: { page: 0, page_size: 2, total: 3 } });
    expect(next.body).toEqual({ data: [older], meta: { page: 1, page_size: 2, total: 3 } });
    expect(capped.body).toEqual({ data: [], meta: { page: 100000, page_size: 200, total: 3 } });
    const selectionCalls = query.mock.calls.filter(([sql]) => !normalizeSql(sql).startsWith('select count(*)'));
    expect(selectionCalls.map(([, params]) => params)).toEqual([[2, 0], [2, 2], [200, 20000000]]);
    for (const [sql] of selectionCalls) {
      expect(normalizeSql(sql)).toMatch(/^select submission\.id::text as id, submission\.created_at, submission\.name, submission\.email, submission\.message from contact_form_submissions as submission order by submission\.created_at desc, submission\.id desc limit \$1 offset \$2$/);
    }
  });

  it('sets an HttpOnly session cookie after a successful login', async () => {
    const app = createApp({ database: idleDatabase(), adminAuth: authOptions });

    const loginResponse = await request(app).post('/admin/auth/login').send({
      password: 'secret-password',
      username: 'admin'
    });

    expect(loginResponse.status).toBe(200);
    expect(loginResponse.body).toEqual({ data: { username: 'admin' } });
    expect(loginResponse.headers['set-cookie']?.[0]).toContain('ludora_admin_session=');
    expect(loginResponse.headers['set-cookie']?.[0]).toContain('HttpOnly');

    const protectedResponse = await request(app).get('/stores').set('Cookie', loginResponse.headers['set-cookie']);

    expect(protectedResponse.status).toBe(200);
  });

  it('rejects missing and wrong login credentials', async () => {
    const app = createApp({ database: idleDatabase(), adminAuth: authOptions });

    const missingResponse = await request(app).post('/admin/auth/login').send({ username: 'admin' });
    const wrongResponse = await request(app).post('/admin/auth/login').send({
      password: 'wrong-password',
      username: 'admin'
    });

    expect(missingResponse.status).toBe(400);
    expect(missingResponse.body).toEqual({ error: { message: 'username and password are required' } });
    expect(wrongResponse.status).toBe(401);
    expect(wrongResponse.body).toEqual({ error: { message: 'Invalid username or password' } });
  });

  it('rejects tampered admin session cookies', async () => {
    const app = createApp({ database: idleDatabase(), adminAuth: authOptions });
    const loginResponse = await request(app).post('/admin/auth/login').send({
      password: 'secret-password',
      username: 'admin'
    });
    const originalCookie = loginResponse.headers['set-cookie'][0] as string;
    const tamperedCookie = originalCookie.replace('ludora_admin_session=', 'ludora_admin_session=x');

    const response = await request(app).get('/stores').set('Cookie', tamperedCookie);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: { message: 'Authentication required' } });
  });

  it('clears admin session cookies on logout', async () => {
    const app = createApp({ database: idleDatabase(), adminAuth: authOptions });
    const loginResponse = await request(app).post('/admin/auth/login').send({
      password: 'secret-password',
      username: 'admin'
    });

    const logoutResponse = await request(app).post('/admin/auth/logout').set('Cookie', loginResponse.headers['set-cookie']);

    expect(logoutResponse.status).toBe(200);
    expect(logoutResponse.body).toEqual({ data: { ok: true } });
    expect(logoutResponse.headers['set-cookie'][0]).toContain('Max-Age=0');
  });

  it('returns discovery stores from the injected database query', async () => {
    const rows = [
      { id: 'store-1', name: 'Downtown Games' },
      { id: 'store-2', name: 'Tabletop Hub' }
    ];
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        queries.push(sql);
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/discovery/stores');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0] ?? '');
    expect(sql).toContain(
      'select id, store_name, canonical_domain, website_url, instagram_url, facebook_url, city, state, country, store_logo, status, confidence, source_queries, evidence, first_seen_at, last_seen_at'
    );
    expect(sql).not.toContain('accepted');
    expect(sql).toContain('from discovery_store_candidates');
    expect(sql).toContain('order by last_seen_at desc');
    expect(sql).toContain('limit 200');
    expect(sql).not.toContain('select *');
  });

  it('returns clean stores from the injected database query', async () => {
    const rows = [
      { canonical_domain: 'example.mx', id: 12, name: 'Example Juegos', website_url: 'https://example.mx/' }
    ];
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        queries.push(sql);
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/stores');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0] ?? '');
    expect(sql).toContain(
      'select id, name, canonical_domain, website_url, platform, instagram_url, facebook_url, city, state, country, logo_url, status, active, discovery_active, update_active, created_at, updated_at'
    );
    expect(sql).toContain('from stores');
    expect(sql).toContain('order by canonical_domain asc');
    expect(sql).toContain('limit 200');
    expect(sql).not.toContain('discovery_store_candidates');
  });

  it('filters and paginates clean stores in the database query', async () => {
    const rows = [{ canonical_domain: 'caravanagameshop.com', id: 12, name: 'Caravana Game Shop' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/stores?page=0&page_size=25&sort=canonical_domain&sort_direction=asc&filter_canonical_domain=caravana'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, name'));
    const countQuery = queries.find((query) => normalizeSql(query.sql).includes('count(*)'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((canonical_domain)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by canonical_domain asc');
    expect(rowQuery?.params).toEqual(['%caravana%', 25, 0]);
    expect(countQuery?.params).toEqual(['%caravana%']);
  });

  it('updates clean stores', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const row = {
      canonical_domain: 'example.mx',
      id: 12,
      name: 'Example Updated',
      platform: 'shopify',
      website_url: 'https://example.mx/'
    };
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).patch('/stores/12').send({
      active: false,
      canonical_domain: 'example.mx',
      city: 'Ciudad de Mexico',
      country: 'Mexico',
      discovery_active: true,
      facebook_url: 'https://facebook.com/example',
      instagram_url: 'https://instagram.com/example',
      logo_url: 'https://example.mx/logo.png',
      name: 'Example Updated',
      platform: 'shopify',
      state: 'CDMX',
      status: 'active',
      update_active: false,
      website_url: 'https://example.mx/'
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('update stores');
    expect(sql).toContain('active = coalesce($12, active)');
    expect(sql).toContain('where id = $15');
    expect(query.params).toEqual([
      'Example Updated',
      'example.mx',
      'https://example.mx/',
      'shopify',
      'https://instagram.com/example',
      'https://facebook.com/example',
      'Ciudad de Mexico',
      'CDMX',
      'Mexico',
      'https://example.mx/logo.png',
      'active',
      false,
      true,
      false,
      '12'
    ]);
  });

  it('filters and paginates front page categories in the database query', async () => {
    const rows = [
      {
        category_id: 5,
        category_name: 'Party Game',
        category_name_es: 'Juego de fiesta',
        category_type: 'category',
        id: 1,
        order: 10,
        title: 'Need a laugh?'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/front-page-categories?page=0&page_size=25&sort=category_name&sort_direction=asc&filter_title=laugh'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select fpc.id'));
    const sql = normalizeSql(rowQuery?.sql ?? '');
    expect(sql).toContain('select fpc.id, fpc.category_type, fpc.category_id, fpc.title, fpc."order"');
    expect(sql).toContain('from front_page_categories fpc');
    expect(sql).toContain("left join boardgame_categories bc on fpc.category_type = 'category' and bc.id = fpc.category_id");
    expect(sql).toContain("left join boardgame_families bf on fpc.category_type = 'family' and bf.id = fpc.category_id");
    expect(sql).toContain("left join boardgame_mechanics bm on fpc.category_type = 'mechanic' and bm.id = fpc.category_id");
    expect(sql).toContain("where coalesce((fpc.title)::text, '') ilike $1 escape '\\'");
    expect(sql).toContain("order by coalesce(bc.name, bf.name, bm.name, '') asc");
    expect(rowQuery?.params).toEqual(['%laugh%', 25, 0]);
  });

  it('creates front page categories', async () => {
    const row = { category_id: 5, category_type: 'category', id: 1, order: 10, title: 'Need a laugh?' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).post('/front-page-categories').send({
      category_id: '5',
      category_type: 'category',
      order: '10',
      title: 'Need a laugh?'
    });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: row });
    expect(normalizeSql(queries[0].sql)).toContain('insert into front_page_categories');
    expect(queries[0].params).toEqual(['category', 5, 'Need a laugh?', 10]);
  });

  it('updates front page categories', async () => {
    const row = { category_id: 8, category_type: 'mechanic', id: 1, order: 20, title: 'Big table energy' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).patch('/front-page-categories/1').send({
      category_id: 8,
      category_type: 'mechanic',
      order: 20,
      title: 'Big table energy'
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    expect(normalizeSql(queries[0].sql)).toContain('update front_page_categories');
    expect(normalizeSql(queries[0].sql)).toContain('where id = $5');
    expect(queries[0].params).toEqual(['mechanic', 8, 'Big table energy', 20, '1']);
  });

  it('deletes front page categories', async () => {
    const row = { category_id: 5, category_type: 'category', id: 1, order: 10, title: 'Need a laugh?' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).delete('/front-page-categories/1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('delete from front_page_categories');
    expect(sql).toContain('where id = $1');
    expect(sql).toContain('returning');
    expect(queries[0].params).toEqual(['1']);
  });

  it('rejects invalid front page category types', async () => {
    const response = await request(createApp({ database: idleDatabase() })).post('/front-page-categories').send({
      category_id: '5',
      category_type: 'publisher',
      title: 'Need a laugh?'
    });

    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe('category_type must be category, family, or mechanic');
  });

  it('lists taxonomy rows available for front page categories', async () => {
    const rows = [
      {
        bgg_id: 1021,
        category_id: 5,
        category_type: 'category',
        front_page_category_id: 12,
        game_count: 42,
        name: 'Party Game',
        name_es: 'Juego de fiesta'
      },
      {
        bgg_id: 2023,
        category_id: 8,
        category_type: 'mechanic',
        front_page_category_id: null,
        game_count: 17,
        name: 'Hand Management',
        name_es: 'Gestión de mano'
      },
      {
        bgg_id: 3001,
        category_id: 2,
        category_type: 'family',
        front_page_category_id: null,
        game_count: 9,
        name: 'Food & Drink',
        name_es: 'Comida y bebida'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/front-page-category-options');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('from boardgame_categories');
    expect(sql).toContain('from boardgame_mechanics');
    expect(sql).toContain('from boardgame_families');
    expect(sql).toContain('from front_page_categories');
    expect(sql).toContain('from item_categories');
    expect(sql).toContain('from item_mechanics');
    expect(sql).toContain('from item_families');
    expect(sql).toContain('from active_item ai');
    expect(sql).toContain('select ai.id as item_id');
    expect(sql).toContain('ai.has_approved_listing = true');
    expect(sql).toContain('ai.is_expansion = false');
    expect(sql).toContain('game_count');
    expect(sql).toContain("where category_type = 'category'");
    expect(sql).toContain("where category_type = 'mechanic'");
    expect(sql).toContain("where category_type = 'family'");
    expect(sql).toContain('order by category_type asc, name asc');
  });

  it('can count only games not already covered by a front page category taxonomy', async () => {
    const rows = [
      {
        bgg_id: 1021,
        category_id: 5,
        category_type: 'category',
        front_page_category_id: null,
        game_count: 7,
        name: 'Party Game',
        name_es: 'Juego de fiesta'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/front-page-category-options?only_unlinked_games=true');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('countable_items as');
    expect(sql).toContain('from active_item ai');
    expect(sql).toContain('ai.has_approved_listing = true');
    expect(sql).toContain('ai.is_expansion = false');
    expect(sql).toContain('from qualified_items qi');
    expect(sql).toContain('from item_categories existing_ic');
    expect(sql).toContain("existing_category_fpc.category_type = 'category'");
    expect(sql).toContain('existing_category_fpc.category_id = existing_ic.category_id');
    expect(sql).toContain('existing_ic.item_id = qi.item_id');
    expect(sql).toContain('from item_families existing_ifa');
    expect(sql).toContain("existing_family_fpc.category_type = 'family'");
    expect(sql).toContain('existing_family_fpc.category_id = existing_ifa.family_id');
    expect(sql).toContain('existing_ifa.item_id = qi.item_id');
    expect(sql).toContain('from item_mechanics existing_im');
    expect(sql).toContain("existing_mechanic_fpc.category_type = 'mechanic'");
    expect(sql).toContain('existing_mechanic_fpc.category_id = existing_im.mechanic_id');
    expect(sql).toContain('existing_im.item_id = qi.item_id');
    expect(sql).toContain('join countable_items ci on ci.item_id = ic.item_id');
    expect(sql).toContain('join countable_items ci on ci.item_id = ifa.item_id');
    expect(sql).toContain('join countable_items ci on ci.item_id = im.item_id');
  });

  it('lists products linked to a front page category option', async () => {
    const rows = [
      {
        canonical_name: 'Coffee Rush',
        canonical_name_es: 'Cafeteria',
        id: 77,
        image_url: 'https://cdn.example/coffee.jpg',
        image_url_es: 'https://cdn.example/cafe.jpg',
        item_type: 'base_game',
        year_published: 2023
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/front-page-category-options/category/5/products');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('with qualified_items as');
    expect(sql).toContain('from active_item ai');
    expect(sql).toContain('select ai.id as item_id');
    expect(sql).toContain('ai.has_approved_listing = true');
    expect(sql).toContain('ai.is_expansion = false');
    expect(sql).toContain('from item_categories ic');
    expect(sql).toContain('join qualified_items qi on qi.item_id = ic.item_id');
    expect(sql).toContain('join items i on i.id = ic.item_id');
    expect(sql).toContain('where ic.category_id = $1');
    expect(sql).toContain('order by i.canonical_name asc');
    expect(queries[0].params).toEqual([5]);
  });

  it('uses the matching taxonomy relation table for front page category option products', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [] };
      }
    };
    const app = createApp({ database });

    await request(app).get('/front-page-category-options/mechanic/8/products');
    await request(app).get('/front-page-category-options/family/2/products');

    expect(normalizeSql(queries[0].sql)).toContain('from item_mechanics im');
    expect(normalizeSql(queries[0].sql)).toContain('where im.mechanic_id = $1');
    expect(queries[0].params).toEqual([8]);
    expect(normalizeSql(queries[1].sql)).toContain('from item_families ifa');
    expect(normalizeSql(queries[1].sql)).toContain('where ifa.family_id = $1');
    expect(queries[1].params).toEqual([2]);
  });

  it('randomly assigns active items through thirty-two category cycles without reusing games', async () => {
    const rows = [{ assigned_count: 32, skipped_count: 10 }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).post('/front-page-categories/random-item-assignments');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows[0] });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('from front_page_category_items');
    expect(sql).toContain('from front_page_categories fpc');
    expect(sql).toContain('generate_series(1, 32) as cycle_number');
    expect(sql).toContain('row_number() over (order by cycle_number asc, category_position asc)');
    expect(sql).toContain('from active_item ai');
    expect(sql).toContain('ai.has_approved_listing = true');
    expect(sql).toContain('ai.is_expansion = false');
    expect(sql).toContain('from item_categories ic');
    expect(sql).toContain('from item_families ifa');
    expect(sql).toContain('from item_mechanics im');
    expect(sql).toContain('order by random()');
    expect(sql).toContain('not (ai.id = any(previous.assigned_item_ids))');
    expect(sql).toContain('insert into front_page_category_items (front_page_category_id, item_id, item_order)');
    expect(sql).toContain('on conflict (item_id) do update');
    expect(sql).toContain('delete from front_page_category_items fpci');
    expect(sql).toContain('cycle_number as item_order');
    expect(sql).toContain('where item_id is not null');
    expect(queries[0].params).toBeUndefined();
  });

  it('assigns randomly ordered active items to the least-covered matching front page category', async () => {
    const rows = [{ assigned_count: 3, skipped_count: 1, replaced_count: 4, removed_count: 1 }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).post(
      '/front-page-categories/balanced-random-item-assignments'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows[0] });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('from front_page_category_items');
    expect(sql).toContain('eligible_items as');
    expect(sql).toContain('row_number() over (order by random()) as position');
    expect(sql).toContain('from active_item ai');
    expect(sql).toContain('ai.has_approved_listing = true');
    expect(sql).toContain('ai.is_expansion = false');
    expect(sql).toContain('from front_page_categories fpc');
    expect(sql).toContain('from item_categories ic');
    expect(sql).toContain('from item_families ifa');
    expect(sql).toContain('from item_mechanics im');
    expect(sql).toContain('remaining.position >= mc.position');
    expect(sql).toContain('remaining_unassigned_count');
    expect(sql).toContain(
      'row_number() over (partition by mc.item_id order by count(remaining.item_id) asc, random()) as category_rank'
    );
    expect(sql).toContain('where category_rank = 1');
    expect(sql).toContain(
      'row_number() over (partition by front_page_category_id order by position asc)::int as item_order'
    );
    expect(sql).toContain('insert into front_page_category_items (front_page_category_id, item_id, item_order)');
    expect(sql).toContain('on conflict (item_id) do update');
    expect(sql).toContain('delete from front_page_category_items fpci');
    expect(sql).not.toContain('generate_series(1, 32) as cycle_number');
    expect(queries[0].params).toBeUndefined();
  });

  it('lists front page preview rows with assigned active products', async () => {
    const rows = [
      {
        category_id: 5,
        category_name: 'Party Game',
        category_type: 'category',
        id: 1,
        order: 10,
        products: [
          {
            canonical_name: 'Coffee Rush',
            canonical_name_es: 'Cafeteria',
            id: 77,
            image_url: 'https://cdn.example/coffee.jpg',
            image_url_es: 'https://cdn.example/cafe.jpg',
            item_type: 'base_game',
            year_published: 2023
          }
        ],
        title: 'Party Game',
        title_display: 'Para empezar la noche'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/front-page-preview');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('from front_page_categories fpc');
    expect(sql).toContain('fpc.title_display');
    expect(sql).toContain('left join front_page_category_items fpci on fpci.front_page_category_id = fpc.id');
    expect(sql).toContain('left join active_item i on i.id = fpci.item_id');
    expect(sql).toContain('jsonb_agg');
    expect(sql).toContain('jsonb_build_object');
    expect(sql).toContain('filter (where i.id is not null)');
    expect(sql).toContain('group by fpc.id');
    expect(sql).toContain('order by i.rating desc nulls last, fpci.item_order asc, i.canonical_name asc, i.id asc');
    expect(sql).toContain('order by fpc."order" asc, fpc.id asc');
    expect(queries[0].params).toBeUndefined();
  });

  it('filters and paginates catalog items in the database query', async () => {
    const rows = [{ canonical_name: 'Coffee Rush', id: 377061, item_type: 'base_game' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/items?page=0&page_size=25&sort=canonical_name&sort_direction=asc&filter_canonical_name=coffee'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, canonical_name'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('from items');
    expect(normalizeSql(rowQuery?.sql ?? '')).not.toContain('from active_item');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((canonical_name)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by canonical_name asc, id asc limit');
    expect(rowQuery?.params).toEqual(['%coffee%', 25, 0]);
  });

  it('searches catalog items across canonical and Spanish names', async () => {
    const rows = [{ canonical_name: 'Eternal', canonical_name_es: 'Aeterna', id: 77, is_rpg: true }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/items?page=0&page_size=8&sort=canonical_name&sort_direction=asc&filter_name=aeterna'
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(rows);
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, canonical_name'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('is_rpg');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain(
      "where coalesce((concat_ws(' ', canonical_name, canonical_name_es, normalized_name, normalized_name_es))::text, '') ilike $1 escape '\\'"
    );
    expect(rowQuery?.params).toEqual(['%aeterna%', 8, 0]);
  });

  it('normalizes accents when searching catalog item names', async () => {
    const rows = [{ canonical_name: 'Domino Doble 6', id: 78 }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/items?page=0&page_size=20&filter_name=Domin%C3%B3'
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(rows);
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, canonical_name'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('normalized_name');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('normalized_name_es');
    expect(rowQuery?.params).toEqual(['%domino%', 20, 0]);
  });

  it('filters and sorts catalog items by id in the database query', async () => {
    const rows = [{ canonical_name: 'Coffee Rush', id: 377061, item_type: 'base_game' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/items?page=0&page_size=25&sort=id&sort_direction=desc&filter_id=377061'
    );

    expect(response.status).toBe(200);
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, canonical_name'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((id)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by id desc');
    expect(rowQuery?.params).toEqual(['%377061%', 25, 0]);
  });

  it('lists catalog items from all items when no table query is provided', async () => {
    const rows = [{ canonical_name: 'Coffee Rush', id: 377061, is_rpg: false, item_type: 'base_game' }];
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        queries.push(sql);
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/items');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0] ?? '');
    expect(sql).toContain('from items');
    expect(sql).toContain('is_rpg');
    expect(sql).not.toContain('from active_item');
    expect(sql).toContain('order by canonical_name asc');
    expect(sql).toContain('limit 200');
  });

  it('imports a catalog item directly from a BGG ID', async () => {
    const row = {
      bgg_id: 377061,
      bgg_thing_parsed_json: { alternateNames: ['Cafe Barista'] },
      bgg_thing_raw_xml: '',
      canonical_name: 'Coffee Rush',
      id: 77,
      is_accessory: true,
      is_rpg: false,
      item_type: 'base_game'
    };
    const importedBggIds: number[] = [];
    const bggItemImporter = {
      importBggId: async (bggId: number) => {
        importedBggIds.push(bggId);
        return 77;
      }
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ bggItemImporter, database }))
      .post('/items/import-from-bgg')
      .send({ bgg_id: '377061' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      data: {
        bgg_alternate_names: ['Cafe Barista'],
        bgg_id: 377061,
        canonical_name: 'Coffee Rush',
        id: 77,
        is_accessory: true,
        is_rpg: false,
        item_type: 'base_game'
      }
    });
    expect(importedBggIds).toEqual([377061]);
    expect(queries).toHaveLength(1);
    expect(normalizeSql(queries[0].sql)).toContain('is_rpg');
    expect(normalizeSql(queries[0].sql)).toContain('where id = $1');
    expect(queries[0].params).toEqual([77]);
  });

  it('rejects direct BGG imports when the importer is not configured', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database }))
      .post('/items/import-from-bgg')
      .send({ bgg_id: '377061' });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { message: 'BGG item importer is not configured' } });
  });

  it('returns a catalog item by id', async () => {
    const row = {
      bgg_id: 377061,
      bgg_thing_parsed_json: {},
      bgg_thing_raw_xml: `
        <items>
          <item type="boardgame" id="377061">
            <name type="primary" value="Coffee Rush" />
            <name type="alternate" value="Cafe Barista" />
            <name type="alternate" value="Coffee Rush: El juego" />
          </item>
        </items>
      `,
      canonical_name: 'Coffee Rush',
      id: 77,
      item_type: 'base_game'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).get('/items/77');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        bgg_alternate_names: ['Cafe Barista', 'Coffee Rush: El juego'],
        bgg_id: 377061,
        canonical_name: 'Coffee Rush',
        id: 77,
        item_type: 'base_game'
      }
    });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('from items');
    expect(sql).toContain('canonical_name_es');
    expect(sql).toContain('normalized_name_es');
    expect(sql).toContain('description_es');
    expect(sql).toContain('image_url_es');
    expect(sql).toContain('is_accessory');
    expect(sql).toContain('is_rpg');
    expect(sql).toContain('where id = $1');
    expect(sql).toContain('left join lateral ( select raw_xml, parsed_json from bgg_thing_cache');
    expect(sql).toContain("array_position(array['boardgame,boardgameexpansion,boardgameaccessory,rpgitem', 'boardgame,boardgameexpansion,boardgameaccessory', 'boardgame,boardgameexpansion'], request_type)");
    expect(sql).toContain('limit 1 ) thing_cache on true');
    expect(sql).toContain('thing_cache.raw_xml as bgg_thing_raw_xml');
    expect(sql).toContain('thing_cache.parsed_json as bgg_thing_parsed_json');
    expect(query.params).toEqual(['77']);
  });

  it('returns the next item for TikTok tutorial curation', async () => {
    const row = {
      canonical_name: 'Coffee Rush',
      canonical_name_es: 'Coffee Rush',
      description: 'Serve customers and make coffee under pressure.',
      description_es: 'Atiende clientes y prepara cafe bajo presion.',
      id: 77,
      image_url: 'https://example.com/coffee-rush.jpg',
      image_url_es: 'https://example.com/coffee-rush-es.jpg',
      item_type: 'base_game'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).get('/admin/tutorial-curation/next');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('from active_item i');
    expect(sql).toContain('i.is_expansion = false');
    expect(sql).toContain('i.has_approved_listing = true');
    expect(sql).toContain('i.description');
    expect(sql).toContain('i.description_es');
    expect(sql).toContain('i.image_url');
    expect(sql).toContain('i.image_url_es');
    expect(sql).toContain('not exists');
    expect(sql).toContain('from tutorial_links tl');
    expect(sql).toContain('tl.item_id = i.id');
    expect(sql).toContain('tl.source = $1');
    expect(sql).toContain('i.id <> all($2::bigint[])');
    expect(sql).toContain("tl.status in ('candidate', 'published')");
    expect(sql).toContain('limit 1');
    expect(query.params).toEqual(['tiktok', []]);
  });

  it('excludes locally skipped items from TikTok tutorial curation', async () => {
    const row = {
      canonical_name: 'Azul',
      canonical_name_es: 'Azul',
      id: 88,
      item_type: 'base_game'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).get(
      '/admin/tutorial-curation/next?exclude_item_ids=77,99'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    expect(normalizeSql(query.sql)).toContain('from active_item i');
    expect(normalizeSql(query.sql)).toContain('i.is_expansion = false');
    expect(normalizeSql(query.sql)).toContain('i.id <> all($2::bigint[])');
    expect(query.params).toEqual(['tiktok', [77, 99]]);
  });

  it('returns null when no TikTok tutorial curation item is available', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database })).get('/admin/tutorial-curation/next');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: null });
  });

  it('creates a published TikTok tutorial link for an item', async () => {
    const savedRow = {
      id: 123,
      item_id: 77,
      language: 'es',
      source: 'tiktok',
      status: 'published',
      title: 'Como jugar Coffee Rush',
      url: 'https://www.tiktok.com/@creator/video/7552741217180716308'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        const normalized = normalizeSql(sql);
        if (normalized.includes('from items')) {
          return { rows: [{ id: 77 }] };
        }
        if (normalized.includes('from tutorial_links') && normalized.includes('limit 1')) {
          return { rows: [] };
        }
        return { rows: [savedRow] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/admin/tutorial-curation/items/77/tutorial-links')
      .send({
        title: 'Como jugar Coffee Rush',
        url: 'https://www.tiktok.com/@creator/video/7552741217180716308'
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: savedRow });
    expect(queries).toHaveLength(3);
    expect(normalizeSql(queries[0].sql)).toContain('from items');
    expect(queries[0].params).toEqual([77]);
    expect(normalizeSql(queries[1].sql)).toContain('from tutorial_links');
    expect(queries[1].params).toEqual([77, 'https://www.tiktok.com/@creator/video/7552741217180716308']);
    const insertQuery = queries[2];
    expect(normalizeSql(insertQuery.sql)).toContain('insert into tutorial_links');
    expect(normalizeSql(insertQuery.sql)).toContain('returning id, item_id, url, title, language, source, status, created_at');
    expect(insertQuery.params).toEqual([
      77,
      'https://www.tiktok.com/@creator/video/7552741217180716308',
      'Como jugar Coffee Rush',
      'es',
      'tiktok',
      'published'
    ]);
  });

  it('updates an existing TikTok tutorial link as published for an item url', async () => {
    const savedRow = {
      id: 123,
      item_id: 77,
      language: 'es',
      source: 'tiktok',
      status: 'published',
      title: 'Coffee Rush overview',
      url: 'https://www.tiktok.com/@creator/video/7552741217180716308'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        const normalized = normalizeSql(sql);
        if (normalized.includes('from items')) {
          return { rows: [{ id: 77 }] };
        }
        if (normalized.includes('from tutorial_links') && normalized.includes('limit 1')) {
          return { rows: [{ id: 123 }] };
        }
        return { rows: [savedRow] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/admin/tutorial-curation/items/77/tutorial-links')
      .send({
        title: 'Coffee Rush overview',
        url: 'https://www.tiktok.com/@creator/video/7552741217180716308'
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: savedRow });
    const updateQuery = queries[2];
    expect(normalizeSql(updateQuery.sql)).toContain('update tutorial_links');
    expect(normalizeSql(updateQuery.sql)).toContain('where id = $5');
    expect(updateQuery.params).toEqual(['Coffee Rush overview', 'es', 'tiktok', 'published', 123]);
  });

  it('rejects non-TikTok tutorial curation urls', async () => {
    const database: Database = {
      query: async () => {
        throw new Error('should not query database');
      }
    };

    const response = await request(createApp({ database }))
      .post('/admin/tutorial-curation/items/77/tutorial-links')
      .send({ url: 'https://example.com/not-tiktok' });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: { message: 'url must be a TikTok video URL' } });
  });

  it('returns discovery item candidates linked to a catalog item', async () => {
    const rows = [
      {
        availability: 'in_stock',
        id: 3365,
        item_id: 77,
        store_domain: 'caravanagameshop.com',
        store_name: 'Caravana Game Shop',
        title: 'Coffee Rush'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/items/77/candidates');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('from store_items dic');
    expect(sql).toContain('left join stores s on s.id = dic.store_id');
    expect(sql).toContain('where dic.item_id = $1');
    expect(sql).toContain('order by dic.last_updated desc');
    expect(query.params).toEqual(['77']);
  });

  it('returns store items linked to a catalog item', async () => {
    const rows = [
      {
        availability: 'in_stock',
        id: 3365,
        image_url: 'https://store.mx/coffee-rush-box.jpg',
        item_id: 77,
        price: '799.00',
        title: 'Coffee Rush',
        store_domain: 'caravanagameshop.com',
        store_name: 'Caravana Game Shop'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/items/77/store-items');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('dic.image_url');
    expect(sql).toContain('from store_items dic');
    expect(sql).toContain('left join stores s on s.id = dic.store_id');
    expect(sql).toContain('where dic.item_id = $1');
    expect(sql).toContain('order by dic.last_seen_at desc');
    expect(query.params).toEqual(['77']);
  });

  it('returns the additional catalog items linked to a store item', async () => {
    const rows = [
      {
        canonical_name: 'Coffee Rush: Piece of Cake',
        canonical_name_es: 'Coffee Rush: Piece of Cake',
        id: 88,
        item_type: 'expansion'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/discovery/listings/3365/additional-items');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('from store_item_additional_items siai');
    expect(sql).toContain('join items on items.id = siai.item_id');
    expect(sql).toContain('where siai.store_item_id = $1');
    expect(queries[0].params).toEqual([3365]);
  });

  it('returns taxonomy metadata linked to a catalog item', async () => {
    const categories = [{ bgg_id: 1021, id: 1, value: 'Economic', value_es: 'Economico' }];
    const mechanics = [{ bgg_id: 2912, id: 2, value: 'Contracts', value_es: 'Contratos' }];
    const families = [{ bgg_id: 46953, id: 3, value: 'Food & Drink: Coffee', value_es: 'Cafe' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        const normalized = normalizeSql(sql);
        if (normalized.includes('from item_categories')) {
          return { rows: categories };
        }
        if (normalized.includes('from item_mechanics')) {
          return { rows: mechanics };
        }
        if (normalized.includes('from item_families')) {
          return { rows: families };
        }
        return { rows: [] };
      }
    };

    const response = await request(createApp({ database })).get('/items/77/taxonomy');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        categories,
        families,
        mechanics
      }
    });
    expect(queries).toHaveLength(3);
    expect(queries.map((query) => query.params)).toEqual([['77'], ['77'], ['77']]);
    expect(normalizeSql(queries[0].sql)).toContain('join boardgame_categories bc on bc.id = ic.category_id');
    expect(normalizeSql(queries[1].sql)).toContain('join boardgame_mechanics bm on bm.id = im.mechanic_id');
    expect(normalizeSql(queries[2].sql)).toContain('join boardgame_families bf on bf.id = ifa.family_id');
  });

  it('returns relationships linked to a catalog item', async () => {
    const rows = [
      {
        direction: 'outgoing',
        id: 12,
        item_a_id: 77,
        item_b_id: 88,
        link_type: 'implementation',
        related_item_id: 88,
        related_item_name: 'Coffee Rush Original'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/items/77/relationships');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('from item_relationships ir');
    expect(sql).toContain('join items related_item');
    expect(sql).toContain('ir.item_a_id = $1::bigint or ir.item_b_id = $1::bigint');
    expect(sql).toContain("then 'outgoing'");
    expect(sql).toContain("else 'incoming'");
    expect(sql).toContain('order by ir.link_type asc, related_item.canonical_name asc, ir.id asc');
    expect(query.params).toEqual(['77']);
  });

  it('creates a relationship from a catalog item to another item', async () => {
    const row = {
      direction: 'outgoing',
      id: 12,
      item_a_id: 77,
      item_b_id: 88,
      link_type: 'implementation',
      related_item_id: 88,
      related_item_name: 'Coffee Rush Original',
      source: 'admin',
      source_ref: 'manual'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/items/77/relationships')
      .send({
        direction: 'outgoing',
        link_type: 'implementation',
        related_item_id: '88',
        source: 'admin',
        source_ref: 'manual'
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('insert into item_relationships');
    expect(sql).toContain('on conflict (item_a_id, link_type, item_b_id) do update');
    expect(sql).toContain('returning *');
    expect(sql).toContain('join items current_item');
    expect(sql).toContain('join items target_item');
    expect(query.params).toEqual(['77', 88, 'implementation', 'admin', 'manual', 'outgoing']);
  });

  it('copies base taxonomy links when creating an implementation relationship from a catalog item', async () => {
    const row = {
      direction: 'outgoing',
      id: 12,
      item_a_id: 77,
      item_b_id: 88,
      link_type: 'implementation',
      related_item_id: 88,
      related_item_name: 'Coffee Rush Original',
      source: 'admin',
      source_ref: 'manual'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/items/77/relationships')
      .send({
        direction: 'outgoing',
        link_type: 'implementation',
        related_item_id: '88',
        source: 'admin',
        source_ref: 'manual'
      });

    expect(response.status).toBe(201);
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('copied_base_categories as');
    expect(sql).toContain('insert into item_categories (item_id, category_id)');
    expect(sql).toContain('select saved.item_a_id, base_categories.category_id');
    expect(sql).toContain('join item_categories base_categories on base_categories.item_id = saved.item_b_id');
    expect(sql).toContain('copied_base_families as');
    expect(sql).toContain('insert into item_families (item_id, family_id)');
    expect(sql).toContain('select saved.item_a_id, base_families.family_id');
    expect(sql).toContain('join item_families base_families on base_families.item_id = saved.item_b_id');
    expect(sql).toContain('copied_base_mechanics as');
    expect(sql).toContain('insert into item_mechanics (item_id, mechanic_id)');
    expect(sql).toContain('select saved.item_a_id, base_mechanics.mechanic_id');
    expect(sql).toContain('join item_mechanics base_mechanics on base_mechanics.item_id = saved.item_b_id');
    expect(sql).toContain("where saved.link_type = 'implementation'");
    expect(sql).toContain('on conflict do nothing');
    expect(queries[0].params).toEqual(['77', 88, 'implementation', 'admin', 'manual', 'outgoing']);
  });

  it('removes reciprocal implementation relationships before saving a catalog item relationship', async () => {
    const row = {
      direction: 'outgoing',
      id: 12,
      item_a_id: 77,
      item_b_id: 88,
      link_type: 'implementation',
      related_item_id: 88,
      related_item_name: 'Coffee Rush Original',
      source: 'admin',
      source_ref: 'manual'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/items/77/relationships')
      .send({
        direction: 'outgoing',
        link_type: 'implementation',
        related_item_id: '88',
        source: 'admin',
        source_ref: 'manual'
      });

    expect(response.status).toBe(201);
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('removed_inverse_relationship as');
    expect(sql).toContain('delete from item_relationships inverse_relationship');
    expect(sql).toContain('using resolved');
    expect(sql).toContain("resolved.link_type in ('extension', 'implementation')");
    expect(sql).toContain('inverse_relationship.link_type = resolved.link_type');
    expect(sql).toContain('inverse_relationship.item_a_id = resolved.item_b_id');
    expect(sql).toContain('inverse_relationship.item_b_id = resolved.item_a_id');
    expect(sql).toContain('cross join (select count(*) as deleted_count from removed_inverse_relationship) inverse_cleanup');
    expect(queries[0].params).toEqual(['77', 88, 'implementation', 'admin', 'manual', 'outgoing']);
  });

  it('removes reciprocal extension relationships before saving a catalog item relationship', async () => {
    const row = {
      direction: 'outgoing',
      id: 12,
      item_a_id: 77,
      item_b_id: 88,
      link_type: 'extension',
      related_item_id: 88,
      related_item_name: 'Coffee Rush',
      source: 'admin',
      source_ref: 'manual'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/items/77/relationships')
      .send({
        direction: 'outgoing',
        link_type: 'extension',
        related_item_id: '88',
        source: 'admin',
        source_ref: 'manual'
      });

    expect(response.status).toBe(201);
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('removed_inverse_relationship as');
    expect(sql).toContain('delete from item_relationships inverse_relationship');
    expect(sql).toContain("resolved.link_type in ('extension', 'implementation')");
    expect(sql).toContain('inverse_relationship.link_type = resolved.link_type');
    expect(sql).toContain('inverse_relationship.item_a_id = resolved.item_b_id');
    expect(sql).toContain('inverse_relationship.item_b_id = resolved.item_a_id');
    expect(queries[0].params).toEqual(['77', 88, 'extension', 'admin', 'manual', 'outgoing']);
  });

  it('deletes a relationship linked to a catalog item', async () => {
    const row = {
      direction: 'outgoing',
      id: 12,
      item_a_id: 77,
      item_b_id: 88,
      link_type: 'extension',
      related_item_id: 88,
      related_item_name: 'Coffee Rush Expansion',
      source: 'admin',
      source_ref: 'manual'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).delete('/items/77/relationships/12');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('delete from item_relationships');
    expect(sql).toContain('where ir.id = $2::bigint');
    expect(sql).toContain('and (ir.item_a_id = $1::bigint or ir.item_b_id = $1::bigint)');
    expect(sql).toContain('returning *');
    expect(query.params).toEqual(['77', '12']);
  });

  it('deletes a catalog item after unlinking and resetting all associated store items', async () => {
    const row = {
      canonical_name: 'Coffee Rush',
      deleted_additional_link_count: 1,
      id: 77,
      reset_store_item_count: 2
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).delete('/items/77');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    expect(queries).toHaveLength(1);
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('associated_store_items as materialized');
    expect(sql).toContain('join target_item on target_item.id = store_item.item_id');
    expect(sql).toContain('select additional_item.store_item_id');
    expect(sql).toContain('join target_item on target_item.id = additional_item.item_id');
    expect(sql).toContain('update store_items store_item');
    expect(sql).toContain('when store_item.item_id = $1 then null');
    expect(sql).toContain("listing_status = 'pending'");
    expect(sql).toContain('last_updated = now()');
    expect(sql).toContain('delete from store_item_additional_items additional_item');
    expect(sql).toContain('delete from items');
    expect(sql).toContain('reset_store_item_count');
    expect(sql).toContain('deleted_additional_link_count');
    expect(sql).not.toContain('delete from store_items');
    expect(query.params).toEqual([77]);
  });

  it('unlinks all store items in one statement scoped to the exact catalog item ID', async () => {
    const itemId = '9007199254740993';
    const row = { id: itemId, reset_store_item_count: 2, deleted_additional_link_count: 1 };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).delete(`/items/${itemId}/store-items`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    expect(queries).toHaveLength(1);
    expect(queries[0].params).toEqual([itemId]);
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('from items where id = $1');
    expect(sql).toContain('join target_item on target_item.id = store_item.item_id union');
    expect(sql).toContain('join target_item on target_item.id = additional_item.item_id');
    expect(sql).toContain('update store_items store_item');
    expect(sql).toContain('when store_item.item_id = $1 then null else store_item.item_id end');
    expect(sql).toContain("auto_list_result = null, listing_status = 'pending'");
    expect(sql).toContain('where store_item.id in ( select associated_store_items.store_item_id');
    expect(sql).toContain(
      'and ( store_item.item_id = $1 or exists ( select 1 from store_item_additional_items additional_item ' +
      'where additional_item.store_item_id = store_item.id and additional_item.item_id = $1 ) ) returning store_item.id'
    );
    expect(sql).toContain('delete from store_item_additional_items additional_item using target_item where additional_item.item_id = target_item.id');
    expect(sql).not.toMatch(/(?:delete from|update) (?:items|item_relationships)\b|delete from store_items\b/);
  });

  it('distinguishes an item without store links from a missing item', async () => {
    const row = { id: '77', reset_store_item_count: 0, deleted_additional_link_count: 0 };
    const database: Database = {
      query: async (_sql, params) => ({ rows: params?.[0] === '77' ? [row] : [] })
    };
    const app = createApp({ database });

    const existing = await request(app).delete('/items/77/store-items');
    expect(existing.status).toBe(200);
    expect(existing.body).toEqual({ data: row });

    const missing = await request(app).delete('/items/88/store-items');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: { message: 'Item not found' } });
  });

  it.each(['0', '1e3', '9223372036854775808'])('rejects invalid unlink item ID %s before querying', async (id) => {
    const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [] });
    const response = await request(createApp({ database: { query } })).delete(`/items/${id}/store-items`);

    expect(response.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('unlinks one primary store item and resets its listing for review', async () => {
    const itemId = '9007199254740993';
    const storeItemId = '9223372036854775807';
    const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [] });

    const response = await request(createApp({ database: { query } }))
      .delete(`/items/${itemId}/store-items/${storeItemId}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { id: storeItemId } });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([itemId, storeItemId]);
    const sql = normalizeSql(query.mock.calls[0][0]);
    expect(sql).toContain(
      "update store_items store_item set item_id = null, auto_list_result = null, listing_status = 'pending', last_updated = now() " +
      'where store_item.item_id = $1 and store_item.id = $2 returning store_item.id'
    );
    expect(sql).toContain(
      'delete from store_item_additional_items additional_item using unlinked_store_item ' +
      'where additional_item.item_id = $1 and additional_item.store_item_id = unlinked_store_item.id'
    );
  });

  it('accepts repeated unlink requests when the primary link is already absent', async () => {
    const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [] });
    const app = createApp({ database: { query } });
    const first = await request(app).delete('/items/77/store-items/3365');
    const retry = await request(app).delete('/items/77/store-items/3365');

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(first.body).toEqual({ data: { id: '3365' } });
    expect(retry.body).toEqual(first.body);
    expect(query.mock.calls.map(([, params]) => params)).toEqual([['77', '3365'], ['77', '3365']]);
  });

  it.each([
    ['0', '3365'],
    ['9223372036854775808', '3365'],
    ['77', '1e3'],
    ['77', '9223372036854775808']
  ])('rejects invalid single unlink IDs %s and %s before querying', async (itemId, storeItemId) => {
    const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [] });
    const response = await request(createApp({ database: { query } }))
      .delete(`/items/${itemId}/store-items/${storeItemId}`);

    expect(response.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('returns 404 when deleting an unknown catalog item', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database })).delete('/items/77');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { message: 'Item not found' } });
  });

  it('rejects self-referencing catalog item relationships', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database }))
      .post('/items/77/relationships')
      .send({
        link_type: 'implementation',
        related_item_id: '77'
      });

    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe('related_item_id must be different from the current item id');
  });

  it('updates catalog items', async () => {
    const updatedRow = {
      bgg_id: 377061,
      bgg_thing_parsed_json: { alternateNames: ['Cafe Barista Actualizado'] },
      bgg_thing_raw_xml: '<malformed>',
      canonical_name: 'Coffee Rush Updated',
      id: '377061',
      item_type: 'base_game'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [updatedRow] };
      }
    };

    const response = await request(createApp({ database }))
      .patch('/items/377061')
      .send({
        bgg_id: '377061',
        bgg_url: 'https://boardgamegeek.com/boardgame/377061/coffee-rush',
        canonical_name: 'Coffee Rush Updated',
        canonical_name_es: 'Cafe Barista Actualizado',
        complexity: '1.75',
        description: 'Updated description',
        description_es: 'Descripcion actualizada',
        image_url: 'https://cf.geekdo-images.com/coffee.jpg',
        image_url_es: 'https://cf.geekdo-images.com/coffee-es.jpg',
        item_type: 'base_game',
        max_minutes: '45',
        max_players: '4',
        min_age: '8',
        min_minutes: '30',
        min_players: '2',
        normalized_name: '',
        normalized_name_es: '',
        parent_item_id: '',
        rating: '7.48',
        status: 'active',
        weight: '1.92',
        year_published: '2023'
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        bgg_alternate_names: ['Cafe Barista Actualizado'],
        bgg_id: 377061,
        canonical_name: 'Coffee Rush Updated',
        id: '377061',
        item_type: 'base_game'
      }
    });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('update items');
    expect(sql).toContain('updated_at = now()');
    expect(sql).toContain('canonical_name_es = $3');
    expect(sql).toContain('normalized_name_es = $4');
    expect(sql).toContain('description_es = $11');
    expect(sql).toContain('rating = $17');
    expect(sql).toContain('weight = $18');
    expect(sql).toContain('image_url_es = $21');
    expect(sql).toContain('where id = $23');
    expect(sql).toContain('returning id, canonical_name, normalized_name, canonical_name_es, normalized_name_es');
    expect(sql).toContain('is_rpg');
    expect(sql).toContain('left join lateral ( select raw_xml, parsed_json from bgg_thing_cache');
    expect(sql).toContain('short_description = case when $26 then $27');
    expect(query.params).toEqual([
      'Coffee Rush Updated',
      'coffee rush updated',
      'Cafe Barista Actualizado',
      'cafe barista actualizado',
      'base_game',
      null,
      377061,
      'https://boardgamegeek.com/boardgame/377061/coffee-rush',
      2023,
      'Updated description',
      'Descripcion actualizada',
      2,
      4,
      30,
      45,
      1.75,
      7.48,
      1.92,
      8,
      'https://cf.geekdo-images.com/coffee.jpg',
      'https://cf.geekdo-images.com/coffee-es.jpg',
      'active',
      '377061',
      null,
      null,
      false,
      null,
      null
    ]);
  });

  it('saves and clears the item one-liner without accepting a multiline description', async () => {
    const writes: unknown[][] = [];
    const database: Database = {
      query: async (sql, params = []) => {
        const normalized = normalizeSql(sql);
        writes.push(params);
        expect(normalized).toContain('owned = case when not is_version and bgg_id is distinct from $7 then null else owned end');
        expect(normalized).toContain('language_dependence = case when not is_version and bgg_id is distinct from $7 then null else language_dependence end');
        return { rows: [{ id: 12, short_description: params[26] }] };
      }
    };
    const app = createApp({ database });
    const saved = await request(app).patch('/items/12').send({
      canonical_name: 'Game',
      bgg_id: 777,
      short_description: '  A one-line description.  '
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.short_description).toBe('A one-line description.');
    expect(writes[0].slice(-3)).toEqual([true, 'A one-line description.', null]);

    const cleared = await request(app).patch('/items/12').send({ canonical_name: 'Game', bgg_id: 777, short_description: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.short_description).toBeNull();
    expect(writes[1].slice(-3)).toEqual([true, null, null]);

    const invalid = await request(app).patch('/items/12').send({ canonical_name: 'Game', short_description: 'First\nSecond' });
    expect(invalid.status).toBe(400);
    expect(writes).toHaveLength(2);
  });

  it('sends generated one-liners to the fill-only item update and validates them before writing', async () => {
    const writes: unknown[][] = [];
    const database: Database = {
      query: async (sql, params = []) => {
        writes.push(params);
        expect(normalizeSql(sql)).toContain(
          "short_description = case when $26 then $27 when $28::text is not null and (short_description is null or short_description ~ '^[[:space:]]*$') then $28 else short_description end"
        );
        return { rows: [{ id: 12 }] };
      }
    };
    const app = createApp({ database });

    const generated = await request(app).patch('/items/12').send({
      canonical_name: 'Game',
      description_es: 'Prepara los pedidos de tus clientes.',
      generated_short_description: '  Prepara bebidas contra reloj.  '
    });
    expect(generated.status).toBe(200);
    expect(writes[0].slice(-3)).toEqual([false, null, 'Prepara bebidas contra reloj.']);

    const invalid = await request(app).patch('/items/12').send({ canonical_name: 'Game', generated_short_description: 'Primera\u2028Segunda' });
    expect(invalid.status).toBe(400);
    expect(writes).toHaveLength(1);
  });

  it('creates discovery store candidates', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const row = {
      canonical_domain: 'newstore.mx',
      id: 42,
      store_name: 'New Store',
      website_url: 'https://newstore.mx/'
    };
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/discovery/stores')
      .send({
        canonical_domain: 'newstore.mx',
        city: 'Ciudad de Mexico',
        confidence: 0.75,
        country: 'Mexico',
        evidence: ['manual'],
        facebook_url: '',
        instagram_url: '',
        state: 'CDMX',
        store_logo: '',
        store_name: 'New Store',
        website_url: 'https://newstore.mx/'
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    expect(normalizeSql(query.sql)).toContain('insert into discovery_store_candidates');
    expect(normalizeSql(query.sql)).toContain('returning');
    expect(query.params).toEqual([
      'New Store',
      'newstore.mx',
      'https://newstore.mx/',
      '',
      '',
      'Ciudad de Mexico',
      'CDMX',
      'Mexico',
      '',
      0.75,
      JSON.stringify(['manual'])
    ]);
  });

  it('updates discovery store candidates', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const row = {
      canonical_domain: 'example.mx',
      id: 7,
      store_name: 'Updated Store',
      website_url: 'https://example.mx/'
    };
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .patch('/discovery/stores/7')
      .send({
        canonical_domain: 'example.mx',
        city: 'Guadalajara',
        confidence: 0.8,
        country: 'Mexico',
        evidence: ['manual', 'verified'],
        facebook_url: 'https://facebook.com/example',
        instagram_url: 'https://instagram.com/example',
        state: 'Jalisco',
        store_logo: 'https://example.mx/logo.png',
        store_name: 'Updated Store',
        website_url: 'https://example.mx/'
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    expect(normalizeSql(query.sql)).toContain('update discovery_store_candidates');
    expect(normalizeSql(query.sql)).toContain('where id = $12');
    expect(query.params).toEqual([
      'Updated Store',
      'example.mx',
      'https://example.mx/',
      'https://instagram.com/example',
      'https://facebook.com/example',
      'Guadalajara',
      'Jalisco',
      'Mexico',
      'https://example.mx/logo.png',
      0.8,
      JSON.stringify(['manual', 'verified']),
      '7'
    ]);
  });

  it('rejects store candidate writes without required fields', async () => {
    const response = await request(createApp({ database: idleDatabase() })).post('/discovery/stores').send({
      store_name: 'Missing fields'
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        message: 'store_name, canonical_domain, and website_url are required'
      }
    });
  });

  it('defaults new store candidates to pending status', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [{ id: 9, status: 'PENDING' }] };
      }
    };

    const response = await request(createApp({ database })).post('/discovery/stores').send({
      canonical_domain: 'pending.mx',
      store_name: 'Pending Store',
      website_url: 'https://pending.mx/'
    });

    expect(response.status).toBe(201);
    expect(queries[0].params).toEqual([
      'Pending Store',
      'pending.mx',
      'https://pending.mx/',
      '',
      '',
      '',
      '',
      'Mexico',
      '',
      0,
      JSON.stringify([])
    ]);
  });

  it('filters and paginates discovery store candidates in the database query', async () => {
    const rows = [{ canonical_domain: 'caravanagameshop.com', id: 7, store_name: 'Caravana Game Shop' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/discovery/stores?page=0&page_size=25&sort=canonical_domain&sort_direction=asc&filter_canonical_domain=caravana'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, store_name'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('from discovery_store_candidates');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((canonical_domain)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by canonical_domain asc');
    expect(rowQuery?.params).toEqual(['%caravana%', 25, 0]);
  });

  it('approves pending store candidates into curated stores', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const row = {
      canonical_domain: 'example.mx',
      id: 7,
      status: 'ACCEPTED',
      store_name: 'Example Juegos',
      website_url: 'https://example.mx/'
    };
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).post('/discovery/stores/7/approve');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('insert into stores');
    expect(sql).toContain('on conflict (canonical_domain) do update');
    expect(sql).toContain("status = 'accepted'");
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain('update discovery_store_candidates');
    expect(query.params).toEqual(['7']);
  });

  it('rejects pending store candidates without creating curated stores', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const row = {
      canonical_domain: 'example.mx',
      id: 7,
      status: 'REJECTED',
      store_name: 'Example Juegos',
      website_url: 'https://example.mx/'
    };
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).post('/discovery/stores/7/reject');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain("status = 'rejected'");
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain('update discovery_store_candidates');
    expect(sql).not.toContain('insert into stores');
    expect(query.params).toEqual(['7']);
  });

  it('returns 404 when approving a non-pending store candidate', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database })).post('/discovery/stores/7/approve');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        message: 'Pending store candidate not found'
      }
    });
  });

  it('queries discovery item candidates by title', async () => {
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        queries.push(sql);
        return { rows: [] };
      }
    };

    const response = await request(createApp({ database })).get('/discovery/listings');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [] });
    const sql = normalizeSql(queries[0] ?? '');
    expect(sql).toContain('from store_items');
    expect(sql).toContain('source_listing_url');
    expect(sql).toContain('original_title');
    expect(sql).toContain('image_url');
    expect(sql).toContain('listing_status');
    expect(sql).toContain('item_type');
    expect(sql).toContain('min_minutes');
    expect(sql).toContain('max_minutes');
    expect(sql).toContain('min_age');
    expect(sql).not.toContain('candidate_category');
    expect(sql).toContain('is_boardgame');
    expect(sql).toContain('is_boardgame_confirmed');
    expect(sql).toContain('category_confidence');
    expect(sql).toContain('classification_reasons');
    expect(sql).toContain('language_source');
    expect(sql).toContain('language_evidence');
    expect(sql).toContain('price_source');
    expect(sql).toContain('currency');
    expect(sql).toContain('availability_source');
    expect(sql).toContain('store_sku');
    expect(sql).toContain('raw_payload');
    expect(sql).not.toContain('offer_id');
    expect(sql).toContain('match_source');
    expect(sql).not.toContain('match_item_id');
    expect(sql).toContain('matched_bgg_id');
    expect(sql).toContain('matched_name');
    expect(sql).toContain('match_score');
    expect(sql).toContain('match_reasons');
    expect(sql).toContain('match_payload');
    expect(sql).toContain('auto_list_result');
    expect(sql).toContain('matched_at');
    expect(sql).toContain('processed_at');
    expect(sql).toContain('processing_error');
    expect(sql).toContain('last_seen_at');
    expect(sql).toContain('refreshed_date');
    expect(sql).toContain('order by title asc');
    expect(sql).toContain('limit 200');
  });

  it('paginates discovery item candidates', async () => {
    const rows = [{ id: 'item-candidate-51', title: 'Second page item' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 73 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/discovery/listings?page=2&page_size=25');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 2,
        page_size: 25,
        total: 73
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).includes('from store_items'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by title asc');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('limit $1 offset $2');
    expect(rowQuery?.params).toEqual([25, 50]);
  });

  it('filters and sorts discovery item candidates before pagination', async () => {
    const rows = [{ id: 'item-candidate-3365', title: 'Kitchen Rush' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/discovery/listings?page=0&page_size=25&sort=title&sort_direction=asc&filter_title=kitchen'
    );

    expect(response.status).toBe(200);
    expect(response.body.meta).toEqual({
      page: 0,
      page_size: 25,
      total: 1
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select id, store_id'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((title)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by title asc');
    expect(rowQuery?.params).toEqual(['%kitchen%', 25, 0]);
  });

  it.each([
    ['vIsIbLe', 'true'],
    ['HIDDEN', 'false'],
    ['true', 'true'],
    ['false', 'false']
  ])('filters discovery item candidates by public visibility %s', async (filter, expected) => {
    const query = vi.fn(async () => ({ rows: [] }));
    const response = await request(createApp({ database: { query } })).get(
      `/discovery/listings?page=0&page_size=25&sort=store_active&filter_store_active=${filter}`
    );

    expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("where coalesce((store_active)::text, '') ilike $1"),
      [`%${expected}%`, 25, 0]
    );
  });

  it('returns a discovery item candidate by id', async () => {
    const row = { id: '920', listing_status: 'PENDING', title: 'Cafe Barista' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).get('/discovery/listings/920');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    expect(normalizeSql(query.sql)).toContain('from store_items');
    expect(normalizeSql(query.sql)).toContain('source_url_origin, store_active');
    expect(normalizeSql(query.sql)).toContain('where id = $1');
    expect(query.params).toEqual(['920']);
  });

  it('deletes a store item and its click stats without deleting the linked catalog item', async () => {
    const row = { id: 920, item_id: 77, title: 'Cafe Barista' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).delete('/discovery/listings/920');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('delete from store_items');
    expect(sql).toContain('delete from store_item_click_stats');
    expect(sql).toContain('where id = $1');
    expect(sql).not.toContain('delete from items');
    expect(query.params).toEqual([920]);
  });

  it('returns 404 when deleting an unknown store item', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database })).delete('/discovery/listings/920');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { message: 'Store item not found' } });
  });

  it('updates a discovery item candidate listing status only', async () => {
    const row = { id: '920', listing_status: 'LISTED', title: 'Cafe Barista' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .patch('/discovery/listings/920/listing-status')
      .send({ listing_status: 'LISTED' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const mutation = queries[0];
    const sql = normalizeSql(mutation.sql);
    expect(sql).toContain('update store_items');
    expect(sql).toContain('set listing_status = $1');
    expect(sql).toContain('last_updated = now()');
    expect(sql).toContain('where id = $2');
    expect(sql).toContain('returning');
    expect(sql).not.toContain('title =');
    expect(mutation.params).toEqual(['LISTED', '920']);
  });

  it('rejects unsupported discovery item candidate listing status updates', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [] };
      }
    };

    const response = await request(createApp({ database }))
      .patch('/discovery/listings/920/listing-status')
      .send({ listing_status: 'ARCHIVED' });

    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe('listing_status must be PENDING, LISTED, UNLISTED, or REJECTED');
    expect(queries).toEqual([]);
  });

  it('starts a store item translate-and-approve job without waiting for description generation', async () => {
    let resolveGeneration!: (result: {
      descriptionEs: string;
      shortDescription: string;
      metadata: Record<string, unknown>;
      model: string;
      promptVersion: string;
    }) => void;
    const generation = new Promise<{
      descriptionEs: string;
      shortDescription: string;
      metadata: Record<string, unknown>;
      model: string;
      promptVersion: string;
    }>((resolve) => {
      resolveGeneration = resolve;
    });
    const descriptionGenerationService: DescriptionGenerationService = {
      generate: async () => generation
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (queries.length === 1) {
          return {
            rows: [
              {
                boardgame_name: 'Coffee Rush',
                description_es: '',
                item_description: 'Complete customer orders.',
                item_id: 77,
                listing_status: 'PENDING',
                store_item_description: 'Run a busy coffee shop.'
              }
            ]
          };
        }
        return { rows: [{ id: 920 }] };
      }
    };

    const response = await request(createApp({ database, descriptionGenerationService })).post(
      '/discovery/listings/920/translate-and-approve'
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      data: {
        candidate_id: 920,
        status: 'PROCESSING'
      }
    });
    expect(queries).toHaveLength(1);

    resolveGeneration({
      descriptionEs: 'Completa pedidos en una cafeteria concurrida.',
      shortDescription: 'Prepara bebidas contra reloj.',
      metadata: {},
      model: 'test-model',
      promptVersion: 'test-prompt'
    });
    await vi.waitFor(() => expect(queries).toHaveLength(2));
  });

  it('returns 503 when translate-and-approve is not configured', async () => {
    const response = await request(createApp({ database: idleDatabase() })).post(
      '/discovery/listings/920/translate-and-approve'
    );

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        message: 'Description generation service is not configured'
      }
    });
  });

  it('creates a curated item and lists the store item from a discovery item candidate', async () => {
    const candidate = {
      availability: 'available',
      description: 'A local game description.',
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: null,
      item_type: 'unknown',
      language: 'es',
      max_minutes: 45,
      max_players: 4,
      min_age: 8,
      min_minutes: 30,
      min_players: 2,
      price: '899.00',
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Café Barista'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 77,
      listing_status: 'PENDING'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ database })).post('/discovery/listings/920/create-item');

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    expect(queries[0].params).toEqual(['920']);
    const mutation = queries[1];
    const sql = normalizeSql(mutation.sql);
    expect(sql).toContain('insert into items');
    expect(sql).toContain('rating');
    expect(sql).toContain('select candidate.title, $2, $3, $9::bigint, null, \'\', null, null');
    expect(sql).toContain('insert into publishers');
    expect(sql).toContain('insert into item_publishers');
    expect(sql).not.toContain('insert into offers');
    expect(sql).toContain('update store_items');
    expect(sql).toContain('set item_id = created_item.id');
    expect(sql).toContain('is_boardgame = true');
    expect(sql).toContain('is_boardgame_confirmed = true');
    expect(sql).not.toContain('offer_id');
    expect(sql).not.toContain('match_item_id');
    expect(sql).not.toContain("status = 'listed'");
    expect(sql).not.toContain('listing_status =');
    expect(mutation.params).toEqual([
      '920',
      'cafe barista',
      'base_game',
      'local publisher',
      JSON.stringify(['Manual item creation from admin candidate form']),
      JSON.stringify({ source: 'admin_manual_create_item' }),
      null,
      null,
      null,
      null,
      false,
      'https://store.mx/cafe-barista.jpg',
      null
    ]);
  });

  it('enriches missing product details when creating a curated item from a candidate', async () => {
    const candidate = {
      availability: 'available',
      description: 'Juego para 2-4 jugadores, 30-45 minutos, edad 8+.',
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: null,
      item_type: 'unknown',
      language: 'es',
      max_minutes: null,
      max_players: null,
      min_age: null,
      min_minutes: null,
      min_players: null,
      price: '899.00',
      publisher: 'Local Publisher',
      raw_payload: { specs: '2-4 jugadores | 30-45 min | 8+' },
      source_url: 'https://store.mx/products/cafe-barista',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'Cafe Barista'
    };
    const enrichedCandidate = {
      ...candidate,
      max_minutes: 45,
      max_players: 4,
      min_age: 8,
      min_minutes: 30,
      min_players: 2
    };
    const updatedCandidate = {
      ...enrichedCandidate,
      item_id: 77,
      listing_status: 'PENDING'
    };
    const enrichmentCalls: Array<{ id: number; options?: { updateLinkedItem?: boolean } }> = [];
    const productDetailsEnrichmentService: ProductDetailsEnrichmentService = {
      enrichCandidate: async (id, options) => {
        enrichmentCalls.push({ id, options });
        return {
          candidate: enrichedCandidate,
          extraction: {
            details: {
              maxMinutes: 45,
              maxPlayers: 4,
              minAge: 8,
              minMinutes: 30,
              minPlayers: 2
            },
            extractedDetails: {
              maxMinutes: 45,
              maxPlayers: 4,
              minAge: 8,
              minMinutes: 30,
              minPlayers: 2
            },
            metadata: {
              confidence: 0.9,
              evidence: ['2-4 jugadores'],
              warnings: []
            },
            model: 'gpt-5.4-nano',
            promptVersion: 'product-details-v1',
            skipped: false
          }
        };
      }
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ database, productDetailsEnrichmentService })).post(
      '/discovery/listings/920/create-item'
    );

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    expect(enrichmentCalls).toEqual([{ id: 920, options: { updateLinkedItem: false } }]);
    expect(normalizeSql(queries[1].sql)).toContain('insert into items');
  });

  it('does not enrich product details during item creation when all details already exist', async () => {
    const candidate = {
      description: 'Already enriched.',
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: null,
      item_type: 'base_game',
      max_minutes: 45,
      max_players: 4,
      min_age: 8,
      min_minutes: 30,
      min_players: 2,
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista',
      store_id: 42,
      title: 'Cafe Barista'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 77,
      listing_status: 'PENDING'
    };
    const productDetailsEnrichmentService: ProductDetailsEnrichmentService = {
      enrichCandidate: async () => {
        throw new Error('should not enrich complete details');
      }
    };
    const database: Database = {
      query: async (sql) => {
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ database, productDetailsEnrichmentService })).post(
      '/discovery/listings/920/create-item'
    );

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
  });

  it('creates a curated item with an implementation relationship to a BGG item', async () => {
    const candidate = {
      description: 'A local edition that BGG tracks as an alternate name.',
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: null,
      item_type: 'base_game',
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista',
      store_id: 42,
      title: 'Cafe Barista Mexico'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 77,
      match_source: 'MANUAL',
      listing_status: 'PENDING'
    };
    const importedBggIds: number[] = [];
    const bggItemImporter = {
      importBggId: async (bggId: number) => {
        importedBggIds.push(bggId);
        return 44;
      }
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ bggItemImporter, database }))
      .post('/discovery/listings/920/create-item')
      .send({ bgg_id: '377061', implements: true, override_description: true });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    expect(importedBggIds).toEqual([377061]);
    const mutation = queries[1];
    const sql = normalizeSql(mutation.sql);
    expect(sql).toContain('insert into item_relationships');
    expect(sql).toContain("'implementation'");
    expect(sql).toContain("'admin'");
    expect(sql).toContain('when $11::boolean');
    expect(sql).toContain('select implemented_item.description');
    expect(sql).toContain('where implemented_item.id = $7::bigint');
    expect(mutation.params).toEqual([
      '920',
      'cafe barista mexico',
      'base_game',
      'local publisher',
      JSON.stringify(['Manual item creation from admin candidate form']),
      JSON.stringify({
        bgg_id: 377061,
        implements: true,
        override_description: true,
        source: 'admin_manual_create_item'
      }),
      44,
      '377061',
      null,
      null,
      true,
      'https://store.mx/cafe-barista.jpg',
      null
    ]);
  });

  it('rejects a description override without an implementation relationship', async () => {
    const response = await request(createApp({ database: idleDatabase() }))
      .post('/discovery/listings/920/create-item')
      .send({ override_description: true });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        message: 'override_description requires implements'
      }
    });
  });

  it('creates a curated item with an extension relationship to an existing item', async () => {
    const candidate = {
      description: 'An expansion for an existing game.',
      id: '922',
      image_url: 'https://store.mx/cafe-barista-expansion.jpg',
      item_id: null,
      item_type: 'expansion',
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista-expansion',
      store_id: 42,
      title: 'Cafe Barista Expansion'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 79,
      match_source: 'MANUAL',
      listing_status: 'PENDING'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/discovery/listings/922/create-item')
      .send({ extends: true, extends_item_id: '55' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    const mutation = queries[1];
    const sql = normalizeSql(mutation.sql);
    expect(sql).toContain('extension_relationship as');
    expect(sql).toContain("'extension'");
    expect(sql).toContain("'admin'");
    expect(sql).toContain('candidate.title, $2, $3, $9::bigint');
    expect(mutation.params).toEqual([
      '922',
      'cafe barista expansion',
      'expansion',
      'local publisher',
      JSON.stringify(['Manual item creation from admin candidate form']),
      JSON.stringify({ extends: true, extends_item_id: 55, source: 'admin_manual_create_item' }),
      null,
      null,
      55,
      '55',
      false,
      'https://store.mx/cafe-barista-expansion.jpg',
      null
    ]);
  });

  it('copies parent taxonomy links when creating an implementation item from a candidate', async () => {
    const candidate = {
      description: 'A local implementation of an existing game.',
      id: '921',
      image_url: 'https://store.mx/cafe-barista-dice.jpg',
      item_id: null,
      item_type: 'base_game',
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista-dice',
      store_id: 42,
      title: 'Cafe Barista Dice'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 78,
      match_source: 'MANUAL',
      listing_status: 'PENDING'
    };
    const bggItemImporter = {
      importBggId: async () => 44
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ bggItemImporter, database }))
      .post('/discovery/listings/921/create-item')
      .send({ bgg_id: '377061', implements: true });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    const sql = normalizeSql(queries[1].sql);
    expect(sql).toContain('taxonomy_parent_items as');
    expect(sql).toContain('select $7::bigint as item_id');
    expect(sql).toContain('insert into item_categories (item_id, category_id)');
    expect(sql).toContain('select created_item.id, parent_categories.category_id');
    expect(sql).toContain('join item_categories parent_categories on parent_categories.item_id = taxonomy_parent_items.item_id');
    expect(sql).toContain('insert into item_families (item_id, family_id)');
    expect(sql).toContain('select created_item.id, parent_families.family_id');
    expect(sql).toContain('join item_families parent_families on parent_families.item_id = taxonomy_parent_items.item_id');
    expect(sql).toContain('insert into item_mechanics (item_id, mechanic_id)');
    expect(sql).toContain('select created_item.id, parent_mechanics.mechanic_id');
    expect(sql).toContain('join item_mechanics parent_mechanics on parent_mechanics.item_id = taxonomy_parent_items.item_id');
    expect(sql).toContain('on conflict do nothing');
    expect(queries[1].params?.[6]).toBe(44);
  });

  it('copies parent taxonomy links when creating an extension item from a candidate', async () => {
    const candidate = {
      description: 'An expansion of an existing game.',
      id: '923',
      image_url: 'https://store.mx/cafe-barista-expansion.jpg',
      item_id: null,
      item_type: 'expansion',
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista-expansion',
      store_id: 42,
      title: 'Cafe Barista Expansion'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 80,
      match_source: 'MANUAL',
      listing_status: 'PENDING'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/discovery/listings/923/create-item')
      .send({ extends: true, extends_item_id: '55' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    const sql = normalizeSql(queries[1].sql);
    expect(sql).toContain('taxonomy_parent_items as');
    expect(sql).toContain('select $9::bigint as item_id');
    expect(sql).toContain('join item_categories parent_categories on parent_categories.item_id = taxonomy_parent_items.item_id');
    expect(sql).toContain('join item_families parent_families on parent_families.item_id = taxonomy_parent_items.item_id');
    expect(sql).toContain('join item_mechanics parent_mechanics on parent_mechanics.item_id = taxonomy_parent_items.item_id');
    expect(queries[1].params?.[8]).toBe(55);
  });

  it('imports a BGG item and links it to a discovery item candidate', async () => {
    const candidate = {
      availability: 'available',
      description: 'A local game description.',
      id: '920',
      image_url: 'https://store.mx/cafe-barista.jpg',
      item_id: 12,
      item_type: 'unknown',
      language: 'es',
      price: '899.00',
      publisher: 'Local Publisher',
      source_url: 'https://store.mx/products/cafe-barista',
      listing_status: 'PENDING',
      store_id: 42,
      title: 'CafÃ© Barista'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 77,
      matched_bgg_id: 377061,
      listing_status: 'PENDING'
    };
    const importedBggIds: number[] = [];
    const bggItemImporter = {
      importBggId: async (bggId: number) => {
        importedBggIds.push(bggId);
        return 77;
      }
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ bggItemImporter, database }))
      .post('/discovery/listings/920/create-item-from-bgg')
      .send({ bgg_id: '377061' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    expect(importedBggIds).toEqual([377061]);
    const mutation = queries[1];
    const sql = normalizeSql(mutation.sql);
    expect(sql).not.toContain('insert into offers');
    expect(sql).toContain('update store_items');
    expect(sql).toContain('set item_id = linked_item.id');
    expect(sql).toContain('is_boardgame = true');
    expect(sql).toContain('is_boardgame_confirmed = true');
    expect(sql).not.toContain('offer_id');
    expect(sql).not.toContain("status = 'listed'");
    expect(sql).not.toContain('listing_status =');
    expect(sql).toContain("match_source = 'bgg_manual'");
    expect(mutation.params).toEqual([
      '920',
      77,
      377061,
      JSON.stringify(['Manual BGG ID import from admin candidate form']),
      JSON.stringify({ bgg_id: 377061, source: 'admin_bgg_id_import' })
    ]);
  });

  it('rejects importing a BGG item when the importer is not configured', async () => {
    const database: Database = {
      query: async () => ({ rows: [{ id: '920', item_id: null, store_id: 42, title: 'Cafe Barista' }] })
    };

    const response = await request(createApp({ database }))
      .post('/discovery/listings/920/create-item-from-bgg')
      .send({ bgg_id: '377061' });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        message: 'BGG item importer is not configured'
      }
    });
  });

  it('creates a replacement curated item when the candidate already has an item', async () => {
    const candidate = {
      id: '920',
      item_id: 77,
      source_url: 'https://store.mx/products/cafe-barista',
      store_id: 42,
      title: 'Cafe Barista'
    };
    const updatedCandidate = {
      ...candidate,
      item_id: 88,
      match_source: 'MANUAL',
      listing_status: 'PENDING'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).startsWith('select')) {
          return { rows: [candidate] };
        }
        return { rows: [updatedCandidate] };
      }
    };

    const response = await request(createApp({ database })).post('/discovery/listings/920/create-item');

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: updatedCandidate });
    const mutation = queries[1];
    expect(normalizeSql(mutation.sql)).toContain('set item_id = created_item.id');
  });

  it('updates discovery item candidates', async () => {
    const updatedRow = { id: '3365', listing_status: 'UNLISTED', title: 'Kitchen Rush Updated' };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [updatedRow] };
      }
    };

    const response = await request(createApp({ database }))
      .patch('/discovery/listings/3365')
      .send({
        availability: 'available',
        availability_source: 'manual',
        category_confidence: '0.92',
        classification_reasons: '["manual review"]',
        currency: 'MXN',
        description: 'Updated description',
        image_url: 'https://store.mx/kitchen-rush.jpg',
        is_boardgame: true,
        is_boardgame_confirmed: false,
        item_id: '',
        item_type: 'base_game',
        language: 'es',
        language_evidence: 'Manual review',
        language_source: 'manual',
        match_payload: '{"reviewed":true}',
        match_reasons: '["admin checked"]',
        match_score: '',
        match_source: 'MANUAL',
        matched_bgg_id: '223953',
        matched_name: 'Kitchen Rush',
        max_minutes: '45',
        max_players: '4',
        min_age: '8',
        min_minutes: '30',
        min_players: '2',
        original_title: 'Kitchen Rush Original',
        price: '899.00',
        price_source: 'manual',
        processing_error: '',
        publisher: 'Artipia Games',
        raw_payload: '{"sku":"KR-EN"}',
        raw_price: '$899.00',
        source_listing_url: 'https://store.mx/collections/boardgames',
        source_url: 'https://store.mx/products/kitchen-rush',
        listing_status: 'UNLISTED',
        store_id: '42',
        store_sku: 'KR-EN',
        title: 'Kitchen Rush Updated'
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: updatedRow });
    const query = queries[0];
    const sql = normalizeSql(query.sql);
    expect(sql).toContain('update store_items');
    expect(sql).toContain('last_updated = now()');
    expect(sql).not.toMatch(/(?:set|,) store_active =/);
    expect(sql).toContain('source_url_origin is null');
    expect(sql).toContain('where id = $39');
    expect(sql).toContain('returning id, store_id, source_url, source_listing_url');
    expect(sql).toContain('delete from store_item_additional_items siai');
    expect(sql).toContain('siai.item_id = updated_candidate.item_id');
    expect(query.params).toEqual([
      42,
      'https://store.mx/products/kitchen-rush',
      'https://store.mx/collections/boardgames',
      'Kitchen Rush Updated',
      'Kitchen Rush Original',
      'Artipia Games',
      'Updated description',
      null,
      'base_game',
      2,
      4,
      30,
      45,
      8,
      'es',
      'manual',
      'Manual review',
      'https://store.mx/kitchen-rush.jpg',
      'UNLISTED',
      '$899.00',
      899,
      'manual',
      'MXN',
      'available',
      'manual',
      'KR-EN',
      JSON.stringify({ sku: 'KR-EN' }),
      true,
      false,
      0.92,
      JSON.stringify(['manual review']),
      'MANUAL',
      223953,
      'Kitchen Rush',
      null,
      JSON.stringify(['admin checked']),
      JSON.stringify({ reviewed: true }),
      '',
      '3365'
    ]);
  });

  it('rejects redirect-pair identity edits while allowing metadata edits', async () => {
    const origin = 'https://store.mx/old-path';
    const target = 'https://store.mx/products/kitchen-rush';
    const existing = { id: 3365, source_url_origin: origin, source_url: target, store_id: 42, store_active: true };
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (normalizeSql(sql).startsWith('select source_url_origin')) return { rows: [existing] };
        if (params?.[0] === 42 && params?.[1] === target) return { rows: [{ ...existing, title: 'Edited' }] };
        return { rows: [] };
      }
    };
    const app = createApp({ database });
    const metadata = await request(app).patch('/discovery/listings/3365').send({
      store_id: 42, source_url: target, title: 'Edited', listing_status: 'LISTED'
    });
    expect(metadata.status).toBe(200);
    const identity = await request(app).patch('/discovery/listings/3365').send({
      store_id: 42, source_url: 'https://store.mx/products/other', title: 'Edited', listing_status: 'LISTED'
    });
    expect(identity.status).toBe(409);
    expect(identity.body.error.message).toContain('Discovery URL-pair identity cannot be edited');
    expect(normalizeSql(queries[0].sql)).toContain('(source_url_origin is null and store_active = true) or (store_id is not distinct from $1 and source_url = $2)');
  });

  it('protects hidden direct row identity while allowing metadata edits', async () => {
    const target = 'https://store.mx/products/kitchen-rush';
    const hiddenDirect = { id: 3366, source_url_origin: null, source_url: target, store_id: 42, store_active: false };
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (normalizeSql(sql).startsWith('select source_url_origin')) return { rows: [hiddenDirect] };
        if (params?.[0] === 42 && params?.[1] === target) return { rows: [{ ...hiddenDirect, title: 'Edited' }] };
        return { rows: [] };
      }
    };
    const app = createApp({ database });
    const body = { store_id: 42, source_url: target, title: 'Edited', listing_status: 'LISTED' };
    const metadata = await request(app).patch('/discovery/listings/3366').send(body);
    expect(metadata.status).toBe(200);
    for (const changed of [
      { ...body, source_url: 'https://store.mx/products/other' },
      { ...body, store_id: 43 }
    ]) {
      const response = await request(app).patch('/discovery/listings/3366').send(changed);
      expect(response.status).toBe(409);
      expect(response.body.error.message).toContain('Discovery URL-pair identity cannot be edited');
    }
    expect(normalizeSql(queries[0].sql)).toContain('(source_url_origin is null and store_active = true) or (store_id is not distinct from $1 and source_url = $2)');
  });

  it('skips hidden items when selecting the next pending review with server exclusions', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [{ id: '9223372036854775807' }] };
      }
    };

    const response = await request(createApp({ database })).get(
      '/admin/discovery/offer-reviews/next?exclude_ids=920%2C921%2C9007199254740993'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { candidate_id: '9223372036854775807' } });
    expect(queries).toHaveLength(1);
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toMatch(/^select dic\.id from store_items dic where /);
    expect(sql).toContain('is_boardgame = true');
    expect(sql).toContain('is_boardgame_confirmed = true');
    expect(sql).toContain('store_active is not false');
    expect(sql).toContain("listing_status = 'pending'");
    expect(sql).toContain('not (dic.id = any($1::bigint[]))');
    expect(sql).toContain('order by dic.title asc, dic.id asc limit 1');
    expect(sql).not.toMatch(/join|count\(|description|ilike|availability|visibility/);
    expect(queries[0].params).toEqual([['920', '921', '9007199254740993']]);
  });

  it('returns a null next pending review when eligible candidates are exhausted', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }));
    const response = await request(createApp({ database: { query } })).get('/admin/discovery/offer-reviews/next');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { candidate_id: null } });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]).toHaveLength(2);
    expect(query.mock.calls[0]?.[1]).toEqual([[]]);
  });

  it('keeps every next pending review exclusion beyond the generic page size limit', async () => {
    const exclusions = Array.from({ length: 251 }, (_, index) => String(index + 1));
    const queries: Array<unknown[] | undefined> = [];
    const database: Database = { query: async (_sql, params) => { queries.push(params); return { rows: [] }; } };
    const response = await request(createApp({ database })).get(
      `/admin/discovery/offer-reviews/next?exclude_ids=${exclusions.join('%2C')}`
    );
    expect(response.status).toBe(200);
    expect(queries).toEqual([[exclusions]]);
  });

  it.each([
    'exclude_ids=', 'exclude_ids=0', 'exclude_ids=-1', 'exclude_ids=1.5', 'exclude_ids=1e3',
    'exclude_ids=920%2C', 'exclude_ids=920%2Cbad', 'exclude_ids=9223372036854775808',
    'exclude_ids=920%20', 'exclude_ids=920&exclude_ids=921', 'exclude_ids%5B%5D=920',
    'exclude_ids=1%29%3Bdrop%20table%20store_items'
  ])('rejects invalid next pending review exclusions before SQL: %s', async (queryString) => {
    const query = vi.fn(async () => ({ rows: [] }));
    const response = await request(createApp({ database: { query } })).get(
      `/admin/discovery/offer-reviews/next?${queryString}`
    );
    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain('exclude_ids');
    expect(query).not.toHaveBeenCalled();
  });

  it('requires authentication for next pending review selection', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const app = createApp({ database: { query }, adminAuth: authOptions });
    const response = await request(app).get('/admin/discovery/offer-reviews/next');
    expect(response.status).toBe(401);
    expect(query).not.toHaveBeenCalled();
    const login = await request(app).post('/admin/auth/login').send({ username: 'admin', password: 'secret-password' });
    const authenticated = await request(app).get('/admin/discovery/offer-reviews/next').set('Cookie', login.headers['set-cookie']);
    expect(authenticated.status).toBe(200);
    expect(authenticated.body).toEqual({ data: { candidate_id: null } });
  });

  it('queries confirmed boardgame store items with optional item comparison data', async () => {
    const rows = [
      {
        candidate_id: 920,
        candidate_description: 'Serve orders in a busy cafe.',
        candidate_image_url: 'https://store.mx/candidate.jpg',
        candidate_name: 'Cafe Barista',
        item_description: 'Complete customer orders to increase your ratings.',
        item_description_es: '',
        item_id: 377061,
        item_image_url: 'https://bgg.example/coffee.jpg',
        item_image_url_es: 'https://bgg.example/cafe-barista.jpg',
        item_name: 'Coffee Rush',
        item_name_es: 'Cafe Barista',
        store_active: true,
        store_item_id: 920
      }
    ];
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        queries.push(sql);
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get('/admin/discovery/offer-reviews');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    const sql = normalizeSql(queries[0] ?? '');
    expect(sql).toContain('from store_items dic');
    expect(sql).toContain('i.bgg_url as item_bgg_url');
    expect(sql).toContain('left join items i on i.id = dic.item_id');
    expect(sql).toContain('left join stores s on s.id = dic.store_id');
    expect(sql).toContain('dic.is_boardgame = true');
    expect(sql).toContain('dic.is_boardgame_confirmed = true');
    expect(sql).toContain('dic.store_active is not false');
    expect(sql).not.toContain("dic.status = 'listed'");
    expect(sql).not.toContain('dic.item_id is not null');
    expect(sql).toContain('candidate_image_url');
    expect(sql).toContain('candidate_description');
    expect(sql).toContain('item_image_url');
    expect(sql).toContain('i.description as item_description');
    expect(sql).toContain('i.description_es as item_description_es');
    expect(sql).toContain('i.canonical_name_es as item_name_es');
    expect(sql).toContain('i.image_url_es as item_image_url_es');
    expect(sql).toContain('dic.store_active');
    expect(sql).toContain('dic.listing_status as store_item_listing_status');
    expect(sql).toContain('order by dic.last_updated desc');
  });

  it('filters and paginates store item reviews before returning comparison rows', async () => {
    const rows = [{ candidate_id: 3365, candidate_name: 'Kitchen Rush', item_name: 'Kitchen Rush', store_active: null }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/admin/discovery/offer-reviews?page=0&page_size=25&sort=item_name&sort_direction=asc&filter_item_name=kitchen&filter_store_active=unknown'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select dic.id as candidate_id'));
    const countQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select count(*)'));
    const sql = normalizeSql(rowQuery?.sql ?? '');
    expect(sql).toContain('left join items i on i.id = dic.item_id');
    expect(sql).toContain('dic.is_boardgame = true');
    expect(sql).toContain('dic.is_boardgame_confirmed = true');
    expect(sql).toContain('dic.store_active is not false');
    expect(normalizeSql(countQuery?.sql ?? '')).toContain('dic.store_active is not false');
    expect(sql).not.toContain("dic.status = 'listed'");
    expect(sql).not.toContain('dic.item_id is not null');
    expect(sql).toContain("coalesce((concat_ws(' ', i.canonical_name, i.canonical_name_es))::text, '') ilike $1 escape '\\'");
    expect(sql).toContain("case dic.store_active when true then 'visible' when false then 'hidden' else 'unknown' end ilike $2");
    expect(sql).toContain('order by i.canonical_name asc');
    expect(rowQuery?.params).toEqual(['%kitchen%', '%unknown%', 25, 0]);
  });

  it('filters and sorts store item reviews by listing status', async () => {
    const rows = [
      {
        candidate_id: 3365,
        candidate_name: 'Kitchen Rush',
        item_name: 'Kitchen Rush',
        store_item_listing_status: 'LISTED'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/admin/discovery/offer-reviews?page=0&page_size=25&sort=store_item_listing_status&sort_direction=asc&filter_store_item_listing_status=listed'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select dic.id as candidate_id'));
    const sql = normalizeSql(rowQuery?.sql ?? '');
    expect(sql).toContain("coalesce((dic.listing_status)::text, '') ilike $1 escape '\\'");
    expect(sql).toContain('order by dic.listing_status asc');
    expect(rowQuery?.params).toEqual(['%listed%', 25, 0]);
  });

  it('queries admin review tasks by latest update', async () => {
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        queries.push(sql);
        return { rows: [] };
      }
    };

    const response = await request(createApp({ database })).get('/admin/review-tasks');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [] });
    const sql = normalizeSql(queries[0] ?? '');
    expect(sql).toContain('from admin_review_tasks');
    expect(sql).toContain('order by updated_at desc');
    expect(sql).toContain('limit 200');
  });

  it('filters and paginates admin review tasks in the database query', async () => {
    const rows = [{ id: 'task-1', status: 'OPEN', task_type: 'ITEM_MATCH' }];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database })).get(
      '/admin/review-tasks?page=0&page_size=25&sort=updated&sort_direction=desc&filter_status=open'
    );

    expect(response.status).toBe(200);
    expect(response.body.meta).toEqual({
      page: 0,
      page_size: 25,
      total: 1
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select * from admin_review_tasks'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((status)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by updated_at desc');
    expect(rowQuery?.params).toEqual(['%open%', 25, 0]);
  });

  it('generates item match candidates through the item matching service', async () => {
    const rows = [
      {
        bgg_id: 377061,
        discovery_item_candidate_id: 42,
        id: 1,
        matched_name: 'Coffee Rush',
        source: 'BGG',
        status: 'PENDING'
      }
    ];
    const calls: Array<{ id: number; options: unknown }> = [];
    const itemMatchingService: ItemMatchingService = {
      generateMatchCandidates: async (id) => {
        calls.push(id);
        return rows;
      },
      listMatchCandidates: async () => []
    };

    const response = await request(createApp({ database: idleDatabase(), itemMatchingService })).post(
      '/admin/discovery/item-candidates/42/match-candidates'
    );

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ data: rows });
    expect(calls).toEqual([42]);
  });

  it('manually associates a store item with an existing catalog item', async () => {
    const row = {
      id: 42,
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 77,
      match_source: 'MANUAL',
      matched_bgg_id: 377061,
      matched_name: 'Eternal',
      title: 'Aeterna'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/discovery/listings/42/associate-item')
      .send({ item_id: '77' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('select id, case when is_version then null else bgg_id end as bgg_id, canonical_name from items where id = $2');
    expect(sql).toContain('update store_items set item_id = linked_item.id');
    expect(sql).toContain('is_boardgame = true');
    expect(sql).toContain("match_source = 'manual'");
    expect(sql).toContain('matched_bgg_id = linked_item.bgg_id');
    expect(sql).toContain('matched_name = linked_item.canonical_name');
    expect(sql).toContain('delete from store_item_additional_items siai');
    expect(sql).toContain('siai.item_id = updated_candidate.item_id');
    expect(queries[0].params).toEqual([
      42,
      77,
      JSON.stringify(['Manually associated with an existing catalog item from store item review']),
      JSON.stringify({ item_id: 77, source: 'admin_store_item_review' })
    ]);
  });

  it.each(['image_url', 'image_url_es'] as const)(
    'copies a store item cover to the linked catalog item %s field',
    async (targetField) => {
      const row = {
        canonical_name: 'Kitchen Rush',
        id: 77,
        image_url: 'https://catalog.mx/kitchen-rush.jpg',
        image_url_es: targetField === 'image_url_es' ? 'https://store.mx/kitchen-rush.jpg' : '',
        short_description: 'Trabaja en equipo en la cocina.'
      };
      const queries: Array<{ params?: unknown[]; sql: string }> = [];
      const database: Database = {
        query: async (sql, params) => {
          queries.push({ params, sql });
          return { rows: sql.startsWith('select item_id') ? [{ item_id: 77, image_url: 'https://store.mx/kitchen-rush.jpg' }] : [row] };
        }
      };

      const response = await request(createApp({ database }))
        .post('/discovery/listings/42/copy-cover-to-item')
        .send({ target_field: targetField });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ data: row });
      const sql = normalizeSql(queries[1].sql);
      expect(sql).toContain(`set ${targetField} = $2`);
      expect(sql).toContain('from store_items source');
      expect(sql).toContain('source.item_id = i.id');
      expect(sql).toContain("nullif(trim(source.image_url), '') is not null");
      expect(sql).toContain('returning i.id, i.canonical_name');
      expect(sql).toContain('i.is_accessory');
      expect(sql).toContain('i.is_rpg');
      expect(sql).toContain('i.short_description');
      expect(sql).toContain('select updated_item.*, thing_cache.raw_xml as bgg_thing_raw_xml');
      expect(queries[1].params).toEqual([42, 'https://store.mx/kitchen-rush.jpg', null, 77]);
    }
  );

  it('rejects an unsupported linked-item cover destination', async () => {
    const database = idleDatabase();
    const response = await request(createApp({ database }))
      .post('/discovery/listings/42/copy-cover-to-item')
      .send({ target_field: 'thumbnail_url' });

    expect(response.status).toBe(400);
    expect(response.body.error.message).toBe('target_field must be image_url or image_url_es');
  });

  it('adds an additional catalog item to a store item', async () => {
    const row = {
      association_inserted: true,
      canonical_name: 'Coffee Rush: Piece of Cake',
      current_primary_item_id: 77,
      id: 88,
      item_type: 'expansion'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database }))
      .post('/discovery/listings/3365/additional-items')
      .send({ item_id: '88' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      data: {
        canonical_name: 'Coffee Rush: Piece of Cake',
        id: 88,
        item_type: 'expansion'
      }
    });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('insert into store_item_additional_items (store_item_id, item_id)');
    expect(sql).toContain('candidate.item_id is distinct from linked_item.id');
    expect(sql).toContain('on conflict (store_item_id, item_id) do nothing');
    expect(queries[0].params).toEqual([3365, 88]);
  });

  it('rejects adding the primary catalog item as an additional item', async () => {
    const database: Database = {
      query: async () => ({
        rows: [
          {
            association_inserted: false,
            canonical_name: 'Coffee Rush',
            current_primary_item_id: 77,
            id: 77
          }
        ]
      })
    };

    const response = await request(createApp({ database }))
      .post('/discovery/listings/3365/additional-items')
      .send({ item_id: '77' });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: { message: 'The primary catalog item cannot also be an additional item' }
    });
  });

  it('removes an additional catalog item from a store item', async () => {
    const row = { item_id: 88, store_item_id: 3365 };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };

    const response = await request(createApp({ database })).delete('/discovery/listings/3365/additional-items/88');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    const sql = normalizeSql(queries[0].sql);
    expect(sql).toContain('delete from store_item_additional_items');
    expect(sql).toContain('where store_item_id = $1 and item_id = $2');
    expect(queries[0].params).toEqual([3365, 88]);
  });

  it('routes manual boardgame confirmation as an admin action', async () => {
    const row = {
      id: 42,
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 77,
      match_source: 'LOCAL',
      listing_status: 'PENDING',
      title: 'Coffee Rush'
    };
    const calls: Array<{ id: number; options: { confirmationSource?: 'admin' | 'automated' } | undefined }> = [];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows: [row] };
      }
    };
    const itemMatchingService: ItemMatchingService = {
      confirmBoardgameAndMatch: async (id, options) => {
        calls.push({ id, options });
      },
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => []
    };

    const response = await request(createApp({ database, itemMatchingService })).post('/discovery/listings/42/confirm-boardgame');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: row });
    expect(calls).toEqual([{ id: 42, options: { confirmationSource: 'admin' } }]);
    expect(normalizeSql(queries[0].sql)).toContain('from store_items');
    expect(normalizeSql(queries[0].sql)).toContain('where id = $1');
    expect(queries[0].params).toEqual([42]);
  });

  it('passes automated confirmation source to boardgame matching', async () => {
    const row = {
      id: 42,
      is_boardgame: true,
      is_boardgame_confirmed: false,
      item_id: null,
      match_source: 'NONE',
      listing_status: 'PENDING',
      title: 'False Positive'
    };
    const calls: Array<{ id: number; options: { confirmationSource?: 'admin' | 'automated' } | undefined }> = [];
    const database: Database = {
      query: async () => ({ rows: [row] })
    };
    const itemMatchingService: ItemMatchingService = {
      confirmBoardgameAndMatch: async (id, options) => {
        calls.push({ id, options });
      },
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => []
    };

    const response = await request(createApp({ database, itemMatchingService }))
      .post('/discovery/listings/42/confirm-boardgame')
      .send({ confirmation_source: 'automated' });

    expect(response.status).toBe(200);
    expect(calls).toEqual([{ id: 42, options: { confirmationSource: 'automated' } }]);
  });

  it('retrieves the final candidate again after a 503 without repeating a successful automated match', async () => {
    const row = { id: 42, is_boardgame: false, is_boardgame_confirmed: true };
    let candidateReads = 0;
    const database: Database = {
      query: async () => {
        if (++candidateReads === 1) {
          throw Object.assign(new Error('database pool is busy'), { code: 'LUDORA_DB_BUSY' });
        }
        return { rows: [row] };
      }
    };
    const confirmBoardgameAndMatch = vi.fn(async () => {});
    const api = request(createApp({
      database,
      itemMatchingService: {
        confirmBoardgameAndMatch,
        generateMatchCandidates: async () => [],
        listMatchCandidates: async () => []
      }
    }));
    const confirm = () => api.post('/discovery/listings/42/confirm-boardgame')
      .set('X-Ludora-Match-Request-Id', '8fc4f7d5-159c-4009-9170-02f47fdf6b39')
      .send({ confirmation_source: 'automated' });

    const unavailable = await confirm();
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ error: { message: 'Database temporarily unavailable' } });

    const retry = await confirm();
    const afterSuccess = await confirm();
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ data: row });
    expect(afterSuccess.body).toEqual({ data: row });
    expect(candidateReads).toBe(3);
    expect(confirmBoardgameAndMatch).toHaveBeenCalledTimes(1);
  });

  it('shares an in-flight automated match after the original client disconnects', async () => {
    const matchStarted = Promise.withResolvers<void>();
    const finishMatch = Promise.withResolvers<void>();
    const originalResponseClosed = Promise.withResolvers<void>();
    const secondRequestReceived = Promise.withResolvers<void>();
    const row = { id: 42, is_boardgame: true, is_boardgame_confirmed: true };
    const candidateRead = vi.fn(async () => ({ rows: [row] }));
    const database: Database = { query: candidateRead };
    const confirmBoardgameAndMatch = vi.fn(async () => {
      matchStarted.resolve();
      await finishMatch.promise;
    });
    const app = createApp({
      database,
      itemMatchingService: {
        confirmBoardgameAndMatch,
        generateMatchCandidates: async () => [],
        listMatchCandidates: async () => []
      }
    });
    let requests = 0;
    const server = createServer((incoming, response) => {
      app(incoming, response);
      if (++requests === 1) {
        response.once('close', originalResponseClosed.resolve);
      } else {
        incoming.once('end', secondRequestReceived.resolve);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const path = '/discovery/listings/42/confirm-boardgame';
    const requestId = '8fc4f7d5-159c-4009-9170-02f47fdf6b39';
    const payload = { confirmation_source: 'automated' };

    try {
      const first = httpRequest({
        method: 'POST',
        hostname: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path,
        headers: { 'Content-Type': 'application/json', 'X-Ludora-Match-Request-Id': requestId }
      });
      first.on('error', () => undefined);
      first.end(JSON.stringify(payload));
      await matchStarted.promise;
      first.destroy();
      await originalResponseClosed.promise;

      const duplicate = request(server).post(path)
        .set('X-Ludora-Match-Request-Id', requestId)
        .send(payload).then((response) => response);
      await secondRequestReceived.promise;
      // Let JSON parsing dispatch the retry while the first match is pending.
      await new Promise<void>((resolve) => setImmediate(resolve));
      finishMatch.resolve();

      const response = await duplicate;
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ data: row });
      expect(candidateRead).toHaveBeenCalledTimes(1);
      expect(confirmBoardgameAndMatch).toHaveBeenCalledTimes(1);
    } finally {
      finishMatch.resolve();
      server.close();
    }
  });

  it('starts a fresh automated match after the previous match rejected', async () => {
    const row = { id: 42, is_boardgame: true, is_boardgame_confirmed: true };
    const database: Database = { query: async () => ({ rows: [row] }) };
    const confirmBoardgameAndMatch = vi.fn(async () => {})
      .mockRejectedValueOnce(Object.assign(new Error('database pool is busy'), { code: 'LUDORA_DB_BUSY' }));
    const api = request(createApp({
      database,
      itemMatchingService: {
        confirmBoardgameAndMatch,
        generateMatchCandidates: async () => [],
        listMatchCandidates: async () => []
      }
    }));
    const confirm = () => api.post('/discovery/listings/42/confirm-boardgame')
      .set('X-Ludora-Match-Request-Id', '8fc4f7d5-159c-4009-9170-02f47fdf6b39')
      .send({ confirmation_source: 'automated' });

    expect((await confirm()).status).toBe(503);
    const retry = await confirm();
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ data: row });
    expect(confirmBoardgameAndMatch).toHaveBeenCalledTimes(2);
  });

  it('does independent matching for different candidates and different automated request IDs', async () => {
    const database: Database = { query: async (_sql, params) => ({ rows: [{ id: params?.[0] }] }) };
    const confirmBoardgameAndMatch = vi.fn(async () => {});
    const api = request(createApp({
      database,
      itemMatchingService: {
        confirmBoardgameAndMatch,
        generateMatchCandidates: async () => [],
        listMatchCandidates: async () => []
      }
    }));
    const confirm = (candidateId: number, requestId: string) => api.post(`/discovery/listings/${candidateId}/confirm-boardgame`)
      .set('X-Ludora-Match-Request-Id', requestId)
      .send({ confirmation_source: 'automated' });
    const requestId = '8fc4f7d5-159c-4009-9170-02f47fdf6b39';

    expect((await confirm(42, requestId)).status).toBe(200);
    expect((await confirm(43, requestId)).body).toEqual({ data: { id: 43 } });
    expect((await confirm(42, 'be0d2411-d38c-4766-a93b-ce0b18043ead')).status).toBe(200);
    expect(confirmBoardgameAndMatch.mock.calls).toEqual([
      [42, { confirmationSource: 'automated' }],
      [43, { confirmationSource: 'automated' }],
      [42, { confirmationSource: 'automated' }]
    ]);
  });

  it.each([
    ['admin', '8fc4f7d5-159c-4009-9170-02f47fdf6b39'],
    ['automated', undefined]
  ])('keeps %s confirmation independent without an applicable automated request ID', async (source, requestId) => {
    const database: Database = { query: async () => ({ rows: [{ id: 42 }] }) };
    const confirmBoardgameAndMatch = vi.fn(async () => {});
    const api = request(createApp({
      database,
      itemMatchingService: {
        confirmBoardgameAndMatch,
        generateMatchCandidates: async () => [],
        listMatchCandidates: async () => []
      }
    }));
    const confirm = () => {
      const call = api.post('/discovery/listings/42/confirm-boardgame').send({ confirmation_source: source });
      return requestId ? call.set('X-Ludora-Match-Request-Id', requestId) : call;
    };

    expect((await confirm()).status).toBe(200);
    expect((await confirm()).status).toBe(200);
    expect(confirmBoardgameAndMatch.mock.calls).toEqual([
      [42, { confirmationSource: source }],
      [42, { confirmationSource: source }]
    ]);
  });

  it('passes trace logger context from internal matcher headers to boardgame matching', async () => {
    const row = {
      id: 42,
      is_boardgame: true,
      is_boardgame_confirmed: false,
      item_id: null,
      match_source: 'NONE',
      listing_status: 'PENDING',
      title: 'False Positive'
    };
    const calls: Array<{
      id: number;
      options:
        | {
            confirmationSource?: 'admin' | 'automated';
            traceLogger?: { log(event: string, fields?: Record<string, unknown>): void };
          }
        | undefined;
    }> = [];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return normalizeSql(sql).startsWith('insert into store_item_discovery_trace_log') ? { rows: [] } : { rows: [row] };
      }
    };
    const itemMatchingService: ItemMatchingService = {
      confirmBoardgameAndMatch: async (id, options) => {
        calls.push({ id, options });
        options?.traceLogger?.log('item_matcher.test', { candidate_id: id });
      },
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => []
    };

    const response = await request(createApp({ database, itemMatchingService }))
      .post('/discovery/listings/42/confirm-boardgame')
      .set('X-Ludora-Trace-Run-Id', 'run-123')
      .send({ confirmation_source: 'automated' });

    expect(response.status).toBe(200);
    expect(calls[0]).toMatchObject({
      id: 42,
      options: {
        confirmationSource: 'automated',
        traceLogger: expect.objectContaining({ log: expect.any(Function) })
      }
    });
    const traceQuery = queries.find((query) => normalizeSql(query.sql).startsWith('insert into store_item_discovery_trace_log'));
    expect(traceQuery?.params).toEqual(['run-123', 'item_matcher.test', expect.stringContaining('"candidate_id":42')]);
  });

  it('runs manual AI matching and returns the refreshed matched candidate', async () => {
    const row = {
      id: 42,
      is_boardgame: true,
      is_boardgame_confirmed: true,
      item_id: 88,
      match_source: 'BGG',
      matched_bgg_id: 115746,
      matched_name: 'War of the Ring: Second Edition',
      listing_status: 'PENDING',
      title: 'La Guerra del Anillo'
    };
    const calls: Array<{
      id: number;
      options: { traceLogger?: { log(event: string, fields?: Record<string, unknown>): void } } | undefined;
    }> = [];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return normalizeSql(sql).startsWith('insert into store_item_discovery_trace_log') ? { rows: [] } : { rows: [row] };
      }
    };
    const itemMatchingService: ItemMatchingService = {
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => [],
      matchWithAi: async (id, options) => {
        calls.push({ id, options });
        options?.traceLogger?.log('item_matcher.manual_ai.test', { candidate_id: id });
        return {
          status: 'matched',
          itemId: 88,
          bggId: 115746,
          matchedName: 'War of the Ring: Second Edition'
        };
      }
    };

    const response = await request(createApp({ database, itemMatchingService }))
      .post('/discovery/listings/42/match-ai')
      .set('X-Ludora-Trace-Run-Id', 'run-manual-ai');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        candidate: row,
        result: {
          status: 'matched',
          item_id: 88,
          bgg_id: 115746,
          matched_name: 'War of the Ring: Second Edition'
        }
      }
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: 42,
      options: { traceLogger: expect.objectContaining({ log: expect.any(Function) }) }
    });
    const candidateQuery = queries.find((query) => normalizeSql(query.sql).includes('from store_items'));
    expect(candidateQuery?.params).toEqual([42]);
    const traceQuery = queries.find((query) => normalizeSql(query.sql).startsWith('insert into store_item_discovery_trace_log'));
    expect(traceQuery?.params).toEqual([
      'run-manual-ai',
      'item_matcher.manual_ai.test',
      expect.stringContaining('"candidate_id":42')
    ]);
  });

  it('returns a manual AI no-match without replacing the candidate', async () => {
    const row = {
      id: 42,
      item_id: 77,
      match_source: 'LOCAL',
      matched_bgg_id: 377061,
      matched_name: 'Coffee Rush',
      listing_status: 'PENDING',
      title: 'Cafe Barista'
    };
    const database: Database = { query: async () => ({ rows: [row] }) };
    const itemMatchingService: ItemMatchingService = {
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => [],
      matchWithAi: async () => ({ status: 'not_found' })
    };

    const response = await request(createApp({ database, itemMatchingService }))
      .post('/discovery/listings/42/match-ai');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        candidate: row,
        result: { status: 'not_found' }
      }
    });
  });

  it('rejects manual AI matching when the matching operation is unavailable', async () => {
    const database: Database = { query: async () => ({ rows: [] }) };
    const itemMatchingService: ItemMatchingService = {
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => []
    };

    const response = await request(createApp({ database, itemMatchingService }))
      .post('/discovery/listings/42/match-ai');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: { message: 'Manual AI item matching is not configured' }
    });
  });

  it('validates the candidate ID before manual AI matching', async () => {
    const database: Database = { query: async () => ({ rows: [] }) };
    const matchWithAi = vi.fn();
    const itemMatchingService: ItemMatchingService = {
      generateMatchCandidates: async () => [],
      listMatchCandidates: async () => [],
      matchWithAi
    };

    const response = await request(createApp({ database, itemMatchingService }))
      .post('/discovery/listings/not-a-number/match-ai');

    expect(response.status).toBe(400);
    expect(matchWithAi).not.toHaveBeenCalled();
  });

  it('lists item match candidates through the item matching service', async () => {
    const rows = [
      {
        discovery_item_candidate_id: 42,
        id: 1,
        item_id: 7,
        matched_name: 'Catan',
        source: 'LOCAL',
        status: 'PENDING'
      }
    ];
    const calls: number[] = [];
    const itemMatchingService: ItemMatchingService = {
      generateMatchCandidates: async () => [],
      listMatchCandidates: async (id) => {
        calls.push(id);
        return rows;
      }
    };

    const response = await request(createApp({ database: idleDatabase(), itemMatchingService })).get(
      '/admin/discovery/item-candidates/42/match-candidates'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    expect(calls).toEqual([42]);
  });

  it('creates admin translations through the translation service', async () => {
    const calls: TranslationRequest[] = [];
    const translationService: TranslationService = {
      translate: async (request) => {
        calls.push(request);
        return {
          alternates: ['Economic'],
          fromCache: false,
          metadata: { confidence: 0.95 },
          model: 'gpt-5.4-nano',
          promptVersion: 'translation-v1',
          translatedText: 'Economico'
        };
      }
    };

    const response = await request(createApp({ database: idleDatabase(), translationService })).post('/admin/translations').send({
      purpose: 'CATEGORY_NAME',
      source_field: 'name',
      source_id: 1021,
      source_language: 'en',
      source_type: 'boardgame_category',
      target_language: 'es',
      text: 'Economic'
    });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      data: {
        alternates: ['Economic'],
        from_cache: false,
        metadata: { confidence: 0.95 },
        model: 'gpt-5.4-nano',
        prompt_version: 'translation-v1',
        translated_text: 'Economico'
      }
    });
    expect(calls[0]).toEqual({
      purpose: 'CATEGORY_NAME',
      sourceField: 'name',
      sourceId: 1021,
      sourceLanguage: 'en',
      sourceType: 'boardgame_category',
      targetLanguage: 'es',
      text: 'Economic'
    });
  });

  it('returns 503 for admin translations when the translation service is not configured', async () => {
    const response = await request(createApp({ database: idleDatabase() })).post('/admin/translations').send({
      purpose: 'ITEM_DESCRIPTION',
      target_language: 'es',
      text: 'A game about trading.'
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        message: 'Translation service is not configured'
      }
    });
  });

  it('rejects unsupported admin translation purposes', async () => {
    const translationService: TranslationService = {
      translate: async () => {
        throw new Error('should not call translation service');
      }
    };

    const response = await request(createApp({ database: idleDatabase(), translationService })).post('/admin/translations').send({
      purpose: 'UNKNOWN_PURPOSE',
      target_language: 'es',
      text: 'Economic'
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        message: 'purpose must be a supported translation purpose'
      }
    });
  });

  it('creates admin description generations through the description generation service', async () => {
    const calls: DescriptionGenerationRequest[] = [];
    const descriptionGenerationService: DescriptionGenerationService = {
      generate: async (request) => {
        calls.push(request);
        return {
          descriptionEs:
            'En Coffee Rush, cada pedido transforma la cafeteria en una carrera por ingredientes, reputacion y la satisfaccion de servir la bebida perfecta.',
          shortDescription: 'Prepara bebidas contra reloj.',
          metadata: {
            sourceBalance: 'mixed',
            warnings: []
          },
          model: 'gpt-5.4-nano',
          promptVersion: 'description-generator-v1'
        };
      }
    };

    const response = await request(createApp({ database: idleDatabase(), descriptionGenerationService }))
      .post('/admin/description-generations')
      .send({
        boardgame_name: 'Coffee Rush',
        description_1: 'Complete customer orders to increase your ratings.',
        description_2: 'Vive la emocion de una cafeteria llena de pedidos y aromas.'
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      data: {
        description_es:
          'En Coffee Rush, cada pedido transforma la cafeteria en una carrera por ingredientes, reputacion y la satisfaccion de servir la bebida perfecta.',
        short_description: 'Prepara bebidas contra reloj.',
        metadata: {
          sourceBalance: 'mixed',
          warnings: []
        },
        model: 'gpt-5.4-nano',
        prompt_version: 'description-generator-v1'
      }
    });
    expect(calls).toEqual([
      {
        boardgameName: 'Coffee Rush',
        description1: 'Complete customer orders to increase your ratings.',
        description2: 'Vive la emocion de una cafeteria llena de pedidos y aromas.'
      }
    ]);
  });

  it('creates admin description generations with one source description', async () => {
    const calls: DescriptionGenerationRequest[] = [];
    const descriptionGenerationService: DescriptionGenerationService = {
      generate: async (request) => {
        calls.push(request);
        return {
          descriptionEs: 'Una descripcion generada desde una sola fuente.',
          shortDescription: 'Arma tu mazo y disputa el control de la galaxia.',
          metadata: {
            sourceBalance: 'single_source',
            warnings: []
          },
          model: 'gpt-5.4-nano',
          promptVersion: 'description-generator-v1'
        };
      }
    };

    const response = await request(createApp({ database: idleDatabase(), descriptionGenerationService }))
      .post('/admin/description-generations')
      .send({
        boardgame_name: 'Star Wars: Unlimited',
        description_1: 'A tactical card game set in the Star Wars galaxy.'
      });

    expect(response.status).toBe(201);
    expect(calls).toEqual([
      {
        boardgameName: 'Star Wars: Unlimited',
        description1: 'A tactical card game set in the Star Wars galaxy.',
        description2: ''
      }
    ]);
  });

  it('returns 503 for admin description generations when the service is not configured', async () => {
    const response = await request(createApp({ database: idleDatabase() })).post('/admin/description-generations').send({
      boardgame_name: 'Coffee Rush',
      description_1: 'Complete customer orders to increase your ratings.',
      description_2: 'Vive la emocion de una cafeteria llena de pedidos y aromas.'
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        message: 'Description generation service is not configured'
      }
    });
  });

  it('rejects admin description generations without required source text', async () => {
    const descriptionGenerationService: DescriptionGenerationService = {
      generate: async () => {
        throw new Error('should not call description generation service');
      }
    };

    const response = await request(createApp({ database: idleDatabase(), descriptionGenerationService }))
      .post('/admin/description-generations')
      .send({
        boardgame_name: 'Coffee Rush'
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        message: 'boardgame_name and at least one source description are required'
      }
    });
  });

  it('returns JSON errors when database queries fail', async () => {
    const database: Database = {
      query: async () => {
        throw new Error('database unavailable');
      }
    };

    const response = await request(createApp({ database })).get('/discovery/stores');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: {
        message: 'database unavailable'
      }
    });
  });

  it('returns a stable 400 response for malformed JSON bodies', async () => {
    const database: Database = {
      query: async () => ({ rows: [] })
    };

    const response = await request(createApp({ database }))
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: {
        message: 'Invalid JSON body'
      }
    });
  });

  it('starts store discovery runs through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-1',
      result: null,
      started_at: '2026-05-25T20:00:00Z',
      status: 'running',
      type: 'store_discovery'
    };
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => run,
      startItemEmbeddingRun: async () => run,
      startItemUpdateRun: async () => run,
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient })).post(
      '/admin/operations/store-discovery-runs'
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
  });

  it('returns the latest store discovery run through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: '2026-05-25T20:01:00Z',
      error: null,
      id: 'run-1',
      result: {
        accepted_stores: 3,
        candidate_domains: 5,
        searched_queries: 2
      },
      started_at: '2026-05-25T20:00:00Z',
      status: 'completed',
      type: 'store_discovery'
    };
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => run,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => run,
      startItemEmbeddingRun: async () => run,
      startItemUpdateRun: async () => run,
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient })).get(
      '/admin/operations/store-discovery-runs/latest'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: run });
  });

  it('returns 503 when product details extraction is not configured', async () => {
    const response = await request(createApp({ database: idleDatabase() })).post(
      '/admin/discovery/item-candidates/920/product-details'
    );

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        message: 'Product details extraction service is not configured'
      }
    });
  });

  it('extracts Amazon game titles through the configured admin AI service', async () => {
    const calls: AmazonTitleExtractionRequest[] = [];
    const amazonTitleExtractionService: AmazonTitleExtractionService = {
      extract: async (input) => {
        calls.push(input);
        return {
          gameTitle: 'Yokai Pagoda',
          metadata: {
            confidence: 0.96,
            removedNoise: ['La Compania de los Juegos', 'marketing copy'],
            warnings: []
          },
          model: 'gpt-5.4-nano',
          promptVersion: 'amazon-title-v1'
        };
      }
    };

    const response = await request(createApp({ amazonTitleExtractionService, database: idleDatabase() }))
      .post('/admin/ai/amazon-title-extractions')
      .send({
        amazon_title:
          'La Compania de los Juegos | Yokai Pagoda | Juega Cartas para Evitar Recibir Puntos Negativos | Juego en Espanol',
        raw_payload: {
          amazon: {
            asin: 'B0TEST1234'
          }
        },
        source_url: 'https://www.amazon.com.mx/dp/B0TEST1234'
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      data: {
        game_title: 'Yokai Pagoda',
        metadata: {
          confidence: 0.96,
          removedNoise: ['La Compania de los Juegos', 'marketing copy'],
          warnings: []
        },
        model: 'gpt-5.4-nano',
        prompt_version: 'amazon-title-v1'
      }
    });
    expect(calls).toEqual([
      {
        amazonTitle:
          'La Compania de los Juegos | Yokai Pagoda | Juega Cartas para Evitar Recibir Puntos Negativos | Juego en Espanol',
        rawPayload: {
          amazon: {
            asin: 'B0TEST1234'
          }
        },
        sourceUrl: 'https://www.amazon.com.mx/dp/B0TEST1234'
      }
    ]);
  });

  it('closes the CodexAPI request when the Amazon title extraction caller disconnects', async () => {
    const codexServer = createServer((request) => request.resume());
    codexServer.listen(0, '127.0.0.1');
    await once(codexServer, 'listening');
    const codexAddress = codexServer.address() as AddressInfo;
    const amazonTitleExtractionService = createAmazonTitleExtractionService(
      createOpenAiAmazonTitleExtractionClient({ baseURL: `http://127.0.0.1:${codexAddress.port}/v1` })
    );
    const adminServer = createServer(createApp({
      amazonTitleExtractionService,
      database: idleDatabase(),
      adminAuth: { ...authOptions, internalApiToken: 'internal-test-token' }
    }));
    adminServer.listen(0, '127.0.0.1');
    await once(adminServer, 'listening');
    const adminAddress = adminServer.address() as AddressInfo;
    const caller = new AbortController();

    try {
      const upstream = once(codexServer, 'request', { signal: AbortSignal.timeout(2000) });
      const extraction = fetch(`http://127.0.0.1:${adminAddress.port}/admin/ai/amazon-title-extractions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ludora-Internal-Token': 'internal-test-token' },
        body: JSON.stringify({
          amazon_title: 'La Compania de los Juegos | Yokai Pagoda | Juego en Espanol',
          source_url: 'https://www.amazon.com.mx/dp/B0TEST1234'
        }),
        signal: caller.signal
      }).catch((error: unknown) => error);

      const [, codexResponse] = await upstream as [IncomingMessage, ServerResponse];
      const upstreamClosed = once(codexResponse, 'close', { signal: AbortSignal.timeout(2000) });
      caller.abort();
      await expect(extraction).resolves.toMatchObject({ name: 'AbortError' });
      await upstreamClosed;
      expect(codexResponse.writableFinished).toBe(false);
    } finally {
      caller.abort();
      await Promise.all([adminServer, codexServer].map((server) => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      })));
    }
  });

  it('returns 503 when Amazon title extraction is not configured', async () => {
    const response = await request(createApp({ database: idleDatabase() }))
      .post('/admin/ai/amazon-title-extractions')
      .send({
        amazon_title: 'La Compania de los Juegos | Yokai Pagoda | Juego en Espanol',
        source_url: 'https://www.amazon.com.mx/dp/B0TEST1234'
      });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        message: 'Amazon title extraction service is not configured'
      }
    });
  });

  it('enriches product details for an existing linked item candidate', async () => {
    const candidate = {
      id: 920,
      item_id: 77,
      max_minutes: 45,
      max_players: 4,
      min_age: 8,
      min_minutes: 30,
      min_players: 2,
      title: 'Cafe Barista'
    };
    const calls: Array<{ id: number; options?: { updateLinkedItem?: boolean } }> = [];
    const productDetailsEnrichmentService: ProductDetailsEnrichmentService = {
      enrichCandidate: async (id, options) => {
        calls.push({ id, options });
        return {
          candidate,
          extraction: {
            details: {
              maxMinutes: 45,
              maxPlayers: 4,
              minAge: 8,
              minMinutes: 30,
              minPlayers: 2
            },
            extractedDetails: {
              maxMinutes: 45,
              maxPlayers: 4,
              minAge: 8,
              minMinutes: 30,
              minPlayers: 2
            },
            metadata: {
              confidence: 0.91,
              evidence: ['2-4 jugadores', '30-45 minutos'],
              warnings: []
            },
            model: 'gpt-5.4-nano',
            promptVersion: 'product-details-v1',
            skipped: false
          }
        };
      }
    };

    const response = await request(createApp({ database: idleDatabase(), productDetailsEnrichmentService })).post(
      '/admin/discovery/item-candidates/920/product-details'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: candidate,
      extraction: {
        details: {
          max_minutes: 45,
          max_players: 4,
          min_age: 8,
          min_minutes: 30,
          min_players: 2
        },
        extracted_details: {
          max_minutes: 45,
          max_players: 4,
          min_age: 8,
          min_minutes: 30,
          min_players: 2
        },
        metadata: {
          confidence: 0.91,
          evidence: ['2-4 jugadores', '30-45 minutos'],
          warnings: []
        },
        model: 'gpt-5.4-nano',
        prompt_version: 'product-details-v1',
        skipped: false
      }
    });
    expect(calls).toEqual([{ id: 920, options: { updateLinkedItem: true } }]);
  });

  it('cancels running discovery operations through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-1',
      result: null,
      started_at: '2026-06-27T08:00:00Z',
      status: 'cancelling',
      type: 'item_discovery'
    };
    const calls: string[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async (runId) => {
        calls.push(runId);
        return run;
      },
      getLatestStoreDiscoveryRun: async () => run,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => run,
      startItemEmbeddingRun: async () => run,
      startItemUpdateRun: async () => run,
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient })).post(
      '/admin/operations/store-discovery-runs/run-1/cancel'
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual(['run-1']);
  });

  it('preserves discovery API conflicts when store discovery is already running', async () => {
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => {
        throw new DiscoveryOperationError('Store discovery is already running', 409);
      },
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => null,
      startItemDiscoveryRun: async () => {
        throw new DiscoveryOperationError('Store discovery is already running', 409);
      },
      startItemEmbeddingRun: async () => {
        throw new DiscoveryOperationError('Store discovery is already running', 409);
      },
      startItemUpdateRun: async () => {
        throw new DiscoveryOperationError('Store discovery is already running', 409);
      },
      startStoreDiscoveryRun: async () => {
        throw new DiscoveryOperationError('Store discovery is already running', 409);
      }
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient })).post(
      '/admin/operations/store-discovery-runs'
    );

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: {
        message: 'Store discovery is already running'
      }
    });
  });

  it('starts item discovery for a clean store through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-2',
      result: null,
      started_at: '2026-05-25T20:00:00Z',
      status: 'running',
      type: 'item_discovery'
    };
    const calls: Array<{ storeId: number; websiteUrl: string; platform: string; storeName: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        expect(normalizeSql(sql)).toContain('from stores');
        expect(normalizeSql(sql)).toContain('name');
        expect(normalizeSql(sql)).toContain('platform');
        expect(params).toEqual(['12']);
        return { rows: [{ id: 12, name: 'Hasbro Gaming', platform: 'amazon_brand', website_url: 'https://example.mx/' }] };
      }
    };
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async (storeId, websiteUrl, platform, storeName) => {
        calls.push({ storeId, platform, storeName, websiteUrl });
        return run;
      },
      startItemEmbeddingRun: async () => run,
      startItemUpdateRun: async () => run,
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database, operationsClient })).post(
      '/admin/operations/stores/12/item-discovery-runs'
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual([{ storeId: 12, platform: 'amazon_brand', storeName: 'Hasbro Gaming', websiteUrl: 'https://example.mx/' }]);
  });

  it('starts item discovery runs for selected stores through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-discovery-selected',
      result: {
        item_candidates: 5,
        new_items: 5,
        store_id: null,
        stores_scanned: 1,
        website_url: ''
      },
      started_at: '2026-07-05T20:00:00Z',
      status: 'completed',
      type: 'item_discovery'
    };
    const calls: unknown[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async (scope) => {
        calls.push(scope);
        return run;
      },
      startItemEmbeddingRun: async () => run,
      startItemUpdateRun: async () => {
        throw new Error('should not start item update');
      },
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-discovery-runs')
      .send({ store_ids: [12, 34] });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual([{ store_ids: [12, 34] }]);
  });

  it('starts item discovery runs for all stores through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-discovery-all',
      result: {
        item_candidates: 9,
        new_items: 9,
        store_id: null,
        stores_scanned: 3,
        website_url: ''
      },
      started_at: '2026-07-05T20:00:00Z',
      status: 'completed',
      type: 'item_discovery'
    };
    const calls: unknown[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async (scope) => {
        calls.push(scope);
        return run;
      },
      startItemEmbeddingRun: async () => run,
      startItemUpdateRun: async () => {
        throw new Error('should not start item update');
      },
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-discovery-runs')
      .send({ all_stores: true });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual([{ all_stores: true }]);
  });

  it('rejects item discovery requests with invalid selected store ids', async () => {
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      },
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => null,
      startItemDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not call operations client');
      },
      startItemUpdateRun: async () => {
        throw new Error('should not call operations client');
      },
      startStoreDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      }
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-discovery-runs')
      .send({ store_ids: [12, 12] });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: { message: 'store_ids must not contain duplicates' } });
  });

  it('lists store item discovery job logs from the job table', async () => {
    const rows = [
      {
        completed_at: '2026-07-05T20:03:00Z',
        created_at: '2026-07-05T20:00:00Z',
        error: '',
        confirmed_boardgames: 3,
        confirmed_non_boardgames: 2,
        id: 19,
        items_discovered: 9,
        new_items: 7,
        run_id: 'run-discovery-19',
        started_at: '2026-07-05T20:00:00Z',
        status: 'completed',
        store_id: 12,
        store_name: 'Alpha Games',
        unconfirmed_boardgames: 1,
        unconfirmed_non_boardgames: 3,
        updated_at: '2026-07-05T20:03:00Z',
        website_url: 'https://store.example'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database, operationsClient: idleOperationsClient() })).get(
      '/admin/operations/store-item-discovery-jobs?page=0&page_size=25&sort=started_at&sort_direction=desc&filter_store_name=Alpha'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select jobs.id, jobs.run_id'));
    const countQuery = queries.find((query) => normalizeSql(query.sql).includes('count(*)'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('from job_store_item_discovery_log');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('left join stores on stores.id = jobs.store_id');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain(
      'jobs.items_discovered, jobs.confirmed_boardgames, jobs.confirmed_non_boardgames'
    );
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain(
      'jobs.unconfirmed_boardgames, jobs.unconfirmed_non_boardgames'
    );
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((stores.name)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by jobs.started_at desc');
    expect(rowQuery?.params).toEqual(['%Alpha%', 25, 0]);
    expect(countQuery?.params).toEqual(['%Alpha%']);
  });

  it('returns database trace entries for a store item discovery job after a row id', async () => {
    const job = {
      completed_at: '2026-07-11T12:01:00Z',
      id: 19,
      run_id: 'run-batch:12',
      started_at: '2026-07-11T12:00:00Z',
      status: 'completed',
      store_id: 12,
      store_name: 'Alpha Games'
    };
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('from store_item_discovery_trace_log')) {
          return {
            rows: [
              {
                created_at: '2026-07-11T12:01:00Z',
                event: 'item_discovery.run.completed',
                id: 91,
                payload: { elapsed_ms: 1000, new_items: 7 },
                run_id: 'run-batch:12',
                source: 'discovery'
              }
            ]
          };
        }
        return { rows: [job] };
      }
    };

    const app = createApp({ database, operationsClient: idleOperationsClient() });
    const response = await request(app).get('/admin/operations/store-item-discovery-jobs/19/log?after_id=90');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        entries: [
          {
            created_at: '2026-07-11T12:01:00Z',
            event: 'item_discovery.run.completed',
            id: 91,
            payload: { elapsed_ms: 1000, new_items: 7 },
            run_id: 'run-batch:12',
            source: 'discovery'
          }
        ],
        has_more: false,
        job,
        next_cursor: 91
      }
    });
    expect(normalizeSql(queries[0]?.sql ?? '')).toContain(
      'from job_store_item_discovery_log jobs left join stores on stores.id = jobs.store_id where jobs.id = $1'
    );
    expect(queries[0]?.params).toEqual([19]);
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('from store_item_discovery_trace_log');
    expect(queries[1]?.params).toEqual(['run-batch:12', 90, 1001]);
  });

  it('lists store item update job logs from the job table', async () => {
    const rows = [
      {
        completed_at: '2026-07-05T21:04:00Z',
        created_at: '2026-07-05T21:00:00Z',
        error: '',
        id: 27,
        run_id: 'run-update-27',
        scanned_items: 18,
        started_at: '2026-07-05T21:00:00Z',
        status: 'completed',
        store_id: 12,
        store_name: 'Alpha Games',
        updated_at: '2026-07-05T21:04:00Z',
        updated_items: 5
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        if (normalizeSql(sql).includes('count(*)')) {
          return { rows: [{ total: 1 }] };
        }
        return { rows };
      }
    };

    const response = await request(createApp({ database, operationsClient: idleOperationsClient() })).get(
      '/admin/operations/store-item-update-jobs?page=0&page_size=25&sort=scanned_items&sort_direction=desc&filter_store_name=Alpha'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: rows,
      meta: {
        page: 0,
        page_size: 25,
        total: 1
      }
    });
    const rowQuery = queries.find((query) => normalizeSql(query.sql).startsWith('select jobs.id, jobs.run_id'));
    const countQuery = queries.find((query) => normalizeSql(query.sql).includes('count(*)'));
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('from job_store_item_update_log');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('left join stores on stores.id = jobs.store_id');
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain("where coalesce((stores.name)::text, '') ilike $1 escape '\\'");
    expect(normalizeSql(rowQuery?.sql ?? '')).toContain('order by jobs.scanned_items desc');
    expect(rowQuery?.params).toEqual(['%Alpha%', 25, 0]);
    expect(countQuery?.params).toEqual(['%Alpha%']);
  });

  it('runs the same store item scheduler from the admin endpoint', async () => {
    const scheduleManager = idleStoreItemUpdateScheduleManager();
    const app = createApp({
      database: idleDatabase(),
      operationsClient: idleOperationsClient(),
      storeItemUpdateScheduleManager: scheduleManager
    });

    const response = await request(app)
      .post('/admin/operations/store-item-update-schedule/run')
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      trigger: 'MANUAL',
      scheduled_item_count: 100,
      scheduled_store_count: 4,
      status: 'COMPLETED'
    });
    expect(scheduleManager.runManual).toHaveBeenCalledOnce();
  });

  it('returns 409 when a store item update schedule is already running', async () => {
    const scheduleManager = idleStoreItemUpdateScheduleManager();
    vi.mocked(scheduleManager.runManual).mockRejectedValue(new StoreItemUpdateScheduleConflictError());
    const app = createApp({
      database: idleDatabase(),
      operationsClient: idleOperationsClient(),
      storeItemUpdateScheduleManager: scheduleManager
    });

    const response = await request(app).post('/admin/operations/store-item-update-schedule/run').send({});

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: { message: 'A store item update schedule run is already in progress' }
    });
  });

  it('rejects manual store item update scheduling when the scheduler is unavailable', async () => {
    const response = await request(createApp({
      database: idleDatabase(),
      operationsClient: idleOperationsClient()
    })).post('/admin/operations/store-item-update-schedule/run').send({});

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: { message: 'Store item update scheduling is not configured' } });
  });

  it('reports per-store slots and public trigger names in opt-in mode', async () => {
    const queries: string[] = [];
    const database: Database = {
      query: async (sql) => {
        const normalized = normalizeSql(sql);
        queries.push(normalized);
        if (normalized.includes('from store_item_update_store_schedules')) {
          return { rows: [{
            scheduled_items: 8, due_items: 2, next_due_at: '2026-08-05T11:01:00Z'
          }] };
        }
        if (normalized.includes('as latest_schedule_run')) {
          return { rows: [{
            latest_schedule_run: {
              id: 1, trigger: 'STORE_MANUAL', automatic_schedule_date: '2026-08-05', status: 'COMPLETED'
            }
          }] };
        }
        return { rows: [] };
      }
    };

    const response = await request(createApp({
      database,
      operationsClient: idleOperationsClient(),
      perStoreSchedule: true
    })).get('/admin/operations/store-item-update-monitor');

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      schedule_mode: 'per_store',
      latest_schedule_run: { trigger: 'MANUAL', automatic_schedule_date: null },
      summary: null,
      live_queue: {
        due_items: 2, scheduled_items: 8, scheduled_later_items: 6, next_due_at: '2026-08-05T11:01:00Z'
      }
    });
    const summaryQuery = queries.find((query) => query.includes('from store_item_update_store_schedules'));
    expect(summaryQuery).toContain('next_slot_index');
    expect(summaryQuery).not.toContain('where next_update_at <= now()');
  });

  it('returns null schedule runs when the store item update monitor has no run history', async () => {
    const response = await request(createApp({
      database: idleDatabase(),
      operationsClient: idleOperationsClient()
    })).get('/admin/operations/store-item-update-monitor');

    expect(response.status).toBe(200);
    expect(response.body.data).not.toHaveProperty('schedule_mode');
    expect(response.body.data).toMatchObject({
      latest_automatic_schedule_run: null,
      latest_schedule_attempt: null,
      latest_schedule_run: null,
      summary: null,
      report: { status: 'loading', as_of: null, refreshing: true }
    });
  });

  it('serves different filters without waiting for the shared pending update monitor report', async () => {
    let finishQuery!: (result: { rows: unknown[] }) => void;
    const pendingQuery = new Promise<{ rows: unknown[] }>((resolve) => { finishQuery = resolve; });
    const query = vi.fn<Database['query']>((sql) => sql.includes('as staleness_hour')
      ? pendingQuery
      : Promise.resolve({ rows: [] }));
    const app = createApp({ database: { query }, operationsClient: idleOperationsClient() });
    const route = '/admin/operations/store-item-update-monitor';

    try {
      const [original, otherStore, otherRange] = await Promise.all([
        request(app).get(route),
        request(app).get(`${route}?hours=48&histogram_store_id=12`),
        request(app).get(`${route}?hours=72`)
      ]);
      expect([original, otherStore, otherRange].map((response) => response.status)).toEqual([200, 200, 200]);
      expect(original.body.data).toMatchObject({
        summary: null, report: { status: 'loading', as_of: null, refreshing: true }
      });
      expect(otherStore.body.data.histogram_store_id).toBe(12);
      expect(otherRange.body.data.range_hours).toBe(72);
      expect(query.mock.calls.filter(([sql]) => sql.includes('as staleness_hour'))).toHaveLength(1);
    } finally {
      finishQuery({ rows: [] });
    }

    const next = await request(app).get(route);
    expect(next.status).toBe(200);
    expect(next.body.data).toMatchObject({
      report: { status: 'fresh', as_of: expect.any(String), refreshing: false },
      summary: { daily_capacity: 86400, schedule_window_capacity: 82800 }
    });
  });

  it.each([
    ['42P01', 'store_item_update_store_schedules', 'relation "store_item_update_store_schedules" does not exist'],
    ['42501', 'store_item_update_worker_state', 'permission denied for table store_item_update_worker_state']
  ])('returns a generic 503 when the monitor live status read fails with %s', async (code, table, message) => {
    const query = vi.fn<Database['query']>(async (sql) => {
      if (sql.includes(`from ${table}`)) throw Object.assign(new Error(message), { code });
      return { rows: [] };
    });
    const app = createApp({ database: { query }, operationsClient: idleOperationsClient(), perStoreSchedule: true });
    const route = '/admin/operations/store-item-update-monitor';

    const invalid = await request(app).get(`${route}?histogram_store_id=0`);
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ error: { message: 'histogram_store_id must be a positive integer' } });
    expect(query).not.toHaveBeenCalled();

    const unavailable = await request(app).get(route);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ error: { message: 'Update Monitor status is temporarily unavailable' } });
  });

  it('keeps the monitor available after a cold report fails', async () => {
    const reportQuery = vi.fn().mockRejectedValue(new Error('Private database error'));
    const query = vi.fn<Database['query']>((sql) => sql.includes('as staleness_hour')
      ? reportQuery()
      : Promise.resolve({ rows: [] }));
    const app = createApp({ database: { query }, operationsClient: idleOperationsClient() });
    const route = '/admin/operations/store-item-update-monitor';

    expect((await request(app).get(route)).status).toBe(200);
    const failure = await request(app).get(route);
    expect(failure.status).toBe(200);
    expect(failure.body.data).toMatchObject({
      summary: null, report: { status: 'unavailable', as_of: null, refreshing: false }
    });
    expect(failure.text).not.toContain('Private database error');
    expect(reportQuery).toHaveBeenCalledOnce();
  });

  it.each(['FAILED', 'RUNNING'] as const)(
    'keeps the completed manual schedule as the applied window when the latest attempt is %s',
    async (attemptStatus) => {
      const queries: Array<{ params?: unknown[]; sql: string }> = [];
      const completedSchedule = {
        automatic_schedule_date: null,
        completed_at: '2026-08-05T10:00:01.123Z',
        error_detail: '',
        id: 9,
        scheduled_item_count: 100,
        scheduled_store_count: 4,
        started_at: '2026-08-05T10:00:00.123Z',
        status: 'COMPLETED',
        trigger: 'MANUAL',
        window_end: '2026-08-06T06:00:00.123Z',
        window_start: '2026-08-05T10:00:00.123Z'
      };
      const latestAttempt = {
        ...completedSchedule,
        completed_at: attemptStatus === 'FAILED' ? '2026-08-05T11:00:01.456Z' : null,
        error_detail: attemptStatus === 'FAILED' ? 'distribution failed after lock acquisition' : '',
        id: 10,
        scheduled_item_count: 0,
        scheduled_store_count: 0,
        started_at: '2026-08-05T11:00:00.456Z',
        status: attemptStatus,
        window_end: '2026-08-06T07:00:00.456Z',
        window_start: '2026-08-05T11:00:00.456Z'
      };
      const database: Database = {
        query: async (sql, params) => {
          queries.push({ params, sql });
          if (normalizeSql(sql).includes('from store_item_update_schedule_runs')) {
            return {
              rows: [{
                latest_automatic_schedule_run: null,
                latest_schedule_attempt: latestAttempt,
                latest_schedule_run: completedSchedule
              }]
            };
          }
          return { rows: [] };
        }
      };

      const response = await request(createApp({
        database,
        operationsClient: idleOperationsClient()
      })).get('/admin/operations/store-item-update-monitor');

      expect(response.status).toBe(200);
      expect(response.body.data.latest_schedule_run).toMatchObject({
        id: 9,
        status: 'COMPLETED',
        trigger: 'MANUAL'
      });
      expect(response.body.data.latest_schedule_attempt).toMatchObject({
        error_detail: latestAttempt.error_detail,
        id: 10,
        status: attemptStatus
      });
      const scheduleQuery = normalizeSql(queries.find((query) =>
        normalizeSql(query.sql).includes('from store_item_update_schedule_runs')
      )?.sql ?? '');
      expect(scheduleQuery).toContain("where status = 'completed'");
      expect(scheduleQuery).toContain('order by completed_at desc, id desc limit 1');
      expect(scheduleQuery).toContain('as latest_schedule_attempt');
    }
  );

  it('reports a stale continuous worker heartbeat even while its representative item is leased', async () => {
    const database: Database = {
      query: async (sql) => ({
        rows: normalizeSql(sql).includes('from store_item_update_worker_state')
          ? [{
              heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
              current_lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
              poll_seconds: 1,
              status: 'running',
              worker_name: 'continuous'
            }]
          : []
      })
    };

    const response = await request(createApp({
      continuousItemUpdateWorkerManager: idleContinuousItemUpdateWorkerManager('running'),
      database,
      operationsClient: idleOperationsClient()
    })).get('/admin/operations/store-item-update-monitor');

    expect(response.status).toBe(200);
    expect(response.body.data.worker).toMatchObject({ health: 'stale', status: 'running' });
  });

  it('returns continuous update worker health and hourly staleness data for a selected store', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('from store_item_update_worker_state')) {
          return {
            rows: [{
              heartbeat_at: new Date().toISOString(),
              poll_seconds: 5,
              status: 'idle',
              worker_id: 'worker-1',
              worker_name: 'continuous'
            }]
          };
        }
        if (normalizedSql.includes('as staleness_hour')) {
          const alpha = { store_id: 12, store_name: 'Alpha', platform: 'shopify' };
          const beta = { store_id: 13, store_name: 'Beta', platform: 'woocommerce' };
          return { rows: [
            {
              ...alpha, staleness_hour: 0, eligible_items: 9, fresh_items: 9, leased_items: 1,
              due_items: 12, oldest_due_hours: 2.5, unscheduled_items: 4, scheduled_items: 96,
              scheduled_later_items: 84
            },
            { ...alpha, staleness_hour: 1, eligible_items: 41, fresh_items: 41 },
            { ...alpha, staleness_hour: 72, eligible_items: 5, stale_items: 5, oldest_staleness_hours: 72 },
            { ...beta, staleness_hour: 1, eligible_items: 42, fresh_items: 42 },
            { ...beta, staleness_hour: 28, eligible_items: 3, stale_items: 3, oldest_staleness_hours: 28 },
            { store_id: 14, store_name: 'Gamma', platform: 'unknown', staleness_hour: 0, eligible_items: 0 }
          ] };
        }
        if (normalizedSql.includes('group by attempts.store_id')) {
          return { rows: [
            { store_id: 12, attempts: 40, successes: 37, failures: 3, rate_limited: 3 },
            { store_id: 16, attempts: 70, successes: 63, failures: 7, rate_limited: 0 }
          ] };
        }
        if (normalizedSql.includes('from store_item_update_schedule_runs')) {
          return {
            rows: [{
              latest_automatic_schedule_run: {
                automatic_schedule_date: '2026-08-04',
                completed_at: '2026-08-04T03:00:01.000Z',
                error_detail: '',
                id: 8,
                scheduled_item_count: 98,
                scheduled_store_count: 4,
                started_at: '2026-08-04T03:00:00.000Z',
                status: 'COMPLETED',
                trigger: 'AUTOMATIC',
                window_end: '2026-08-04T23:00:00.000Z',
                window_start: '2026-08-04T03:00:00.000Z'
              },
              latest_schedule_attempt: {
                automatic_schedule_date: null,
                completed_at: '2026-08-05T10:00:01.000Z',
                error_detail: '',
                id: 9,
                scheduled_item_count: 100,
                scheduled_store_count: 4,
                started_at: '2026-08-05T10:00:00.000Z',
                status: 'COMPLETED',
                trigger: 'MANUAL',
                window_end: '2026-08-06T06:00:00.000Z',
                window_start: '2026-08-05T10:00:00.000Z'
              },
              latest_schedule_run: {
                automatic_schedule_date: null,
                completed_at: '2026-08-05T10:00:01.000Z',
                error_detail: '',
                id: 9,
                scheduled_item_count: 100,
                scheduled_store_count: 4,
                started_at: '2026-08-05T10:00:00.000Z',
                status: 'COMPLETED',
                trigger: 'MANUAL',
                window_end: '2026-08-06T06:00:00.000Z',
                window_start: '2026-08-05T10:00:00.000Z'
              }
            }]
          };
        }
        if (normalizedSql.includes('from store_item_update_store_cooldown')) {
          return {
            rows: [
              {
                active: null,
                blocked_until: '2026-08-04T19:00:00.000Z',
                consecutive_429s: 2,
                platform: 'woocommerce',
                store_id: '13',
                store_name: 'Beta'
              }
            ]
          };
        }
        return { rows: [{ id: 91, status: 'succeeded', store_item_id: 501, store_name: 'Alpha' }] };
      }
    };

    const workerManager = idleContinuousItemUpdateWorkerManager('running');
    const app = createApp({
      continuousItemUpdateWorkerManager: workerManager,
      database,
      operationsClient: idleOperationsClient()
    });
    const route = '/admin/operations/store-item-update-monitor?hours=72&histogram_store_id=12';
    await request(app).get(route);
    const response = await request(app).get(route);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      control_status: 'running',
      histogram_store_id: 12,
      latest_automatic_schedule_run: {
        automatic_schedule_date: '2026-08-04',
        id: 8,
        status: 'COMPLETED',
        trigger: 'AUTOMATIC'
      },
      latest_schedule_attempt: {
        id: 9,
        status: 'COMPLETED',
        trigger: 'MANUAL'
      },
      latest_schedule_run: {
        automatic_schedule_date: null,
        id: 9,
        status: 'COMPLETED',
        trigger: 'MANUAL'
      },
      store_cooldowns: [
        {
          active: false,
          blocked_until: '2026-08-04T19:00:00.000Z',
          consecutive_429s: 2,
          platform: 'woocommerce',
          store_id: 13,
          store_name: 'Beta'
        }
      ],
      range_hours: 72,
      store_statistics: [
        {
          attempts: 40,
          eligible_items: 55,
          failures: 3,
          platform: 'shopify',
          rate_limited: 3,
          store_id: 12,
          store_name: 'Alpha',
          stale_items: 5,
          success_rate_percent: 92.5,
          successes: 37
        },
        {
          attempts: 0,
          eligible_items: 45,
          failures: 0,
          platform: 'woocommerce',
          rate_limited: 0,
          store_id: 13,
          store_name: 'Beta',
          stale_items: 3,
          success_rate_percent: 0,
          successes: 0
        },
        {
          attempts: 0,
          eligible_items: 0,
          failures: 0,
          platform: 'unknown',
          rate_limited: 0,
          store_id: 14,
          store_name: 'Gamma',
          stale_items: 0,
          success_rate_percent: 0,
          successes: 0
        }
      ],
      summary: {
        daily_capacity: 17280,
        due_items: 12,
        eligible_items: 100,
        failures_24h: 10,
        fresh_percent: 92,
        projected_daily_demand: 100,
        rate_limited_24h: 3,
        scheduled_items: 96,
        scheduled_later_items: 84,
        schedule_utilization_percent: 100 / 165.6,
        schedule_window_capacity: 16560,
        schedule_window_hours: 23,
        unscheduled_items: 4,
        successes_24h: 100
      },
      worker: { health: 'healthy', status: 'idle', worker_id: 'worker-1' }
    });
    expect(response.body.data.histogram).toHaveLength(73);
    expect(response.body.data.histogram[0]).toEqual({ item_count: 9, label: '0h', overflow: false, staleness_hour: 0 });
    expect(response.body.data.histogram[72]).toEqual({ item_count: 5, label: '72h+', overflow: true, staleness_hour: 72 });
    const storeCooldownQuery = normalizeSql(queries.find((query) =>
      normalizeSql(query.sql).includes('from store_item_update_store_cooldown')
    )?.sql ?? '');
    expect(storeCooldownQuery).toContain('join stores on stores.id = cooldown.store_id');
    expect(storeCooldownQuery).toContain("coalesce(nullif(lower(trim(stores.platform)), ''), 'unknown') as platform");
    const listingQueries = queries.filter((query) => normalizeSql(query.sql).includes('as staleness_hour'));
    const attemptQueries = queries.filter((query) => normalizeSql(query.sql).includes('group by attempts.store_id'));
    expect(listingQueries).toHaveLength(1);
    expect(attemptQueries).toHaveLength(1);
    expect(listingQueries[0].params).toEqual([response.body.data.report.as_of]);
    expect(attemptQueries[0].params).toEqual(listingQueries[0].params);
    const listingSql = normalizeSql(listingQueries[0].sql);
    expect(listingSql).toContain("coalesce(nullif(lower(trim(stores.platform)), ''), 'unknown') as platform");
    expect(listingSql).not.toContain('raw_payload');
    expect(listingSql).not.toContain('ilike');
    expect(listingSql).toContain('where stores.update_active = true');
    expect(listingSql).toContain("store_items.refreshed_date < $1::timestamptz - interval '24 hours'");
    expect(listingSql).toContain('left join store_items on store_items.store_id = stores.id');
    expect(listingSql).toContain('store_items.is_boardgame = true');
    expect(listingSql).toContain('store_items.is_boardgame_confirmed = true');
    expect(listingSql).toContain('store_items.item_id is not null');
    expect(listingSql).toContain("store_items.source_url <> ''");
    expect(listingSql).toContain("store_items.listing_status = 'listed'");
    expect(listingSql).toContain('store_items.store_active = true');
    expect(listingSql).toContain("store_items.availability <> 'unavailable'");
    expect(listingSql).toContain('group by stores.id, stores.name, stores.platform, staleness_hour');
    const attemptSql = normalizeSql(attemptQueries[0].sql);
    expect(attemptSql).toContain("attempts.started_at >= $1::timestamptz - interval '24 hours'");
    expect(attemptSql).toContain('order by attempts.completed_at desc');
  });

  it('includes verified sitemap recovery in the shared listing totals', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const database: Database = {
      close: async () => {},
      query: async (sql, params) => {
        queries.push({ sql: normalizeSql(sql), params });
        return { rows: [] };
      }
    };
    const app = createApp({
      database,
      operationsClient: idleOperationsClient(),
      verifiedSitemapStoreIds: ['17']
    });

    const response = await request(app).get('/admin/operations/store-item-update-monitor?hours=72');

    expect(response.status).toBe(200);
    const eligibleQueries = queries.filter(({ sql }) => sql.includes("store_items.availability <> 'unavailable'"));
    expect(eligibleQueries).toHaveLength(1);
    expect(eligibleQueries[0].params).toEqual([expect.any(String), ['17']]);
    expect(eligibleQueries[0].sql).toContain('store_items.store_id = any($2::bigint[])');
  });

  it('pauses and resumes the continuous automatic update worker', async () => {
    const workerManager = idleContinuousItemUpdateWorkerManager('running');
    vi.mocked(workerManager.pause).mockReturnValue('stopping');
    vi.mocked(workerManager.resume).mockReturnValue('running');
    const app = createApp({
      continuousItemUpdateWorkerManager: workerManager,
      database: idleDatabase(),
      operationsClient: idleOperationsClient()
    });

    const pauseResponse = await request(app).post('/admin/operations/store-item-update-worker/pause').send({});
    const resumeResponse = await request(app).post('/admin/operations/store-item-update-worker/resume').send({});

    expect(pauseResponse.status).toBe(200);
    expect(pauseResponse.body).toEqual({ data: { status: 'stopping' } });
    expect(workerManager.pause).toHaveBeenCalledOnce();
    expect(resumeResponse.status).toBe(200);
    expect(resumeResponse.body).toEqual({ data: { status: 'running' } });
    expect(workerManager.resume).toHaveBeenCalledOnce();
  });

  it('rejects automatic update worker controls when the worker is unavailable', async () => {
    const response = await request(createApp({
      database: idleDatabase(),
      operationsClient: idleOperationsClient()
    })).post('/admin/operations/store-item-update-worker/pause').send({});

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: { message: 'Continuous item update worker is not configured' } });
  });

  it('lists failed continuous update attempts for a selected store and platform', async () => {
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const rows = [{
      error: 'HTTP 429: Too Many Requests',
      http_status: 429,
      id: 92,
      platform: 'shopify',
      status: 'failed',
      store_id: 12,
      store_item_id: 502,
      store_item_title: 'Catan Junior',
      store_name: 'Alpha'
    }];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return { rows };
      }
    };

    const response = await request(createApp({ database, operationsClient: idleOperationsClient() })).get(
      '/admin/operations/store-item-update-failures?store_id=12&platform=shopify&hours=24'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: rows });
    expect(queries).toHaveLength(1);
    expect(normalizeSql(queries[0].sql)).toContain("attempts.status in ('failed', 'lease_lost')");
    expect(normalizeSql(queries[0].sql)).toContain('and attempts.platform = $3');
    expect(queries[0].params).toEqual([12, 24, 'shopify']);
  });

  it('lists store item update changes for the store that owns the selected run', async () => {
    const job = {
      completed_at: null,
      id: 27,
      run_id: 'run-update-27',
      started_at: '2026-07-11T20:00:00Z',
      status: 'running',
      store_id: 12,
      store_name: 'Alpha Games'
    };
    const changes = [
      {
        created_at: '2026-07-11T20:01:00Z',
        field_name: 'price',
        id: 91,
        job_id: 27,
        new_value: 799,
        old_value: 899,
        run_id: 'run-update-27',
        source_url: 'https://alpha.example/game',
        store_id: 12,
        store_item_id: 501,
        store_item_title: 'Coffee Rush',
        store_name: 'Alpha Games'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        const normalizedSql = normalizeSql(sql);
        if (normalizedSql.includes('from job_store_item_update_log')) {
          return { rows: [job] };
        }
        if (normalizedSql.startsWith('select count(*)')) {
          return { rows: [{ total: changes.length }] };
        }
        return { rows: changes };
      }
    };

    const response = await request(createApp({ database, operationsClient: idleOperationsClient() })).get(
      '/admin/operations/store-item-update-jobs/run-update-27/changes?filter_field_name=price'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: { changes, job },
      meta: { page: 0, page_size: 25, total: 1 }
    });
    expect(normalizeSql(queries[0]?.sql ?? '')).toContain(
      'from job_store_item_update_log jobs left join stores on stores.id = jobs.store_id where jobs.run_id = $1'
    );
    expect(queries[0]?.params).toEqual(['run-update-27']);
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('from store_item_update_change_log changes');
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('where store_items.store_id = $1');
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain("coalesce((changes.field_name)::text, '') ilike $2 escape '\\'");
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('order by changes.created_at desc, changes.id desc');
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('limit $3 offset $4');
    expect(queries[1]?.params).toEqual([12, '%price%', 25, 0]);
    expect(normalizeSql(queries[2]?.sql ?? '')).toContain('select count(*)::int as total');
    expect(queries[2]?.params).toEqual([12, '%price%']);
  });

  it('streams store item update trace entries after the requested cursor', async () => {
    const job = {
      completed_at: null,
      id: 27,
      run_id: 'run-update-27',
      scanned_items: 3,
      started_at: '2026-07-11T20:00:00Z',
      status: 'running',
      store_id: null,
      store_name: null,
      updated_items: 1
    };
    const traceRows = [
      {
        created_at: '2026-07-11T20:01:00Z',
        event: 'item_update.item.fetch.http_error',
        id: 91,
        job_id: 27,
        payload: {
          attempt: 1,
          message: 'Product detail returned HTTP 429',
          retry_in_seconds: 60,
          store_item_id: 501
        },
        run_id: 'run-update-27',
        source: 'item_update'
      }
    ];
    const queries: Array<{ params?: unknown[]; sql: string }> = [];
    const database: Database = {
      query: async (sql, params) => {
        queries.push({ params, sql });
        return normalizeSql(sql).includes('from store_item_update_trace_log')
          ? { rows: traceRows }
          : { rows: [job] };
      }
    };

    const response = await request(createApp({ database, operationsClient: idleOperationsClient() })).get(
      '/admin/operations/store-item-update-jobs/run-update-27/log?after_id=90'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        entries: traceRows,
        has_more: false,
        job,
        next_cursor: 91
      }
    });
    expect(normalizeSql(queries[0]?.sql ?? '')).toContain(
      'from job_store_item_update_log jobs left join stores on stores.id = jobs.store_id where jobs.run_id = $1'
    );
    expect(queries[0]?.params).toEqual(['run-update-27']);
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('from store_item_update_trace_log');
    expect(normalizeSql(queries[1]?.sql ?? '')).toContain('where job_id = $1 and id > $2');
    expect(queries[1]?.params).toEqual([27, 90, 1001]);
  });

  it('starts item update runs through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-3',
      result: {
        updated_items: 8
      },
      started_at: '2026-06-08T20:00:00Z',
      status: 'completed',
      type: 'item_update'
    };
    const calls: string[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => {
        throw new Error('should not start item discovery');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not start item embeddings');
      },
      startItemUpdateRun: async () => {
        calls.push('item_update');
        return run;
      },
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient })).post(
      '/admin/operations/item-update-runs'
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual(['item_update']);
  });

  it('starts item update runs for selected stores through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-selected',
      result: {
        updated_items: 3
      },
      started_at: '2026-07-05T20:00:00Z',
      status: 'completed',
      type: 'item_update'
    };
    const calls: unknown[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => {
        throw new Error('should not start item discovery');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not start item embeddings');
      },
      startItemUpdateRun: async (scope) => {
        calls.push(scope);
        return run;
      },
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: [12, 34] });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual([{ store_ids: [12, 34] }]);
  });

  it('starts item update runs for all stores through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-all',
      result: {
        updated_items: 8
      },
      started_at: '2026-07-05T20:00:00Z',
      status: 'completed',
      type: 'item_update'
    };
    const calls: unknown[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => {
        throw new Error('should not start item discovery');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not start item embeddings');
      },
      startItemUpdateRun: async (scope) => {
        calls.push(scope);
        return run;
      },
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ all_stores: true });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual([{ all_stores: true }]);
  });

  it('rejects item update requests that combine all stores and selected stores', async () => {
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      },
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => null,
      startItemDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not call operations client');
      },
      startItemUpdateRun: async () => {
        throw new Error('should not call operations client');
      },
      startStoreDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      }
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ all_stores: true, store_ids: [12] });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: { message: 'Specify either all_stores or store_ids, not both' } });
  });

  it('rejects item update requests with invalid selected store ids', async () => {
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      },
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => null,
      startItemDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not call operations client');
      },
      startItemUpdateRun: async () => {
        throw new Error('should not call operations client');
      },
      startStoreDiscoveryRun: async () => {
        throw new Error('should not call operations client');
      }
    };

    const emptyResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: [] });
    const invalidResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: [12, 'nope'] });
    const duplicateResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: [12, 12] });
    const stringNumericResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: ['12'] });
    const booleanResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: [true] });
    const arrayResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_ids: [[12]] });
    const typoResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ store_id: [12] });
    const falseAllStoresResponse = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-update-runs')
      .send({ all_stores: false });

    expect(emptyResponse.status).toBe(400);
    expect(emptyResponse.body).toEqual({ error: { message: 'store_ids must be a non-empty array' } });
    expect(invalidResponse.status).toBe(400);
    expect(invalidResponse.body).toEqual({ error: { message: 'store_ids must contain positive integers' } });
    expect(duplicateResponse.status).toBe(400);
    expect(duplicateResponse.body).toEqual({ error: { message: 'store_ids must not contain duplicates' } });
    expect(stringNumericResponse.status).toBe(400);
    expect(stringNumericResponse.body).toEqual({ error: { message: 'store_ids must contain positive integers' } });
    expect(booleanResponse.status).toBe(400);
    expect(booleanResponse.body).toEqual({ error: { message: 'store_ids must contain positive integers' } });
    expect(arrayResponse.status).toBe(400);
    expect(arrayResponse.body).toEqual({ error: { message: 'store_ids must contain positive integers' } });
    expect(typoResponse.status).toBe(400);
    expect(typoResponse.body).toEqual({ error: { message: 'Item update scope must include all_stores or store_ids' } });
    expect(falseAllStoresResponse.status).toBe(400);
    expect(falseAllStoresResponse.body).toEqual({ error: { message: 'all_stores must be true when provided' } });
  });

  it('starts item embedding runs through the discovery operations client', async () => {
    const run: StoreDiscoveryRun = {
      completed_at: null,
      error: null,
      id: 'run-4',
      result: {
        embedded_items: 8,
        model: 'text-embedding-3-small',
        refresh_mode: 'full',
        selected_items: 8
      },
      started_at: '2026-06-13T20:00:00Z',
      status: 'completed',
      type: 'item_embeddings'
    };
    const calls: string[] = [];
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => run,
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => run,
      startItemDiscoveryRun: async () => {
        throw new Error('should not start item discovery');
      },
      startItemEmbeddingRun: async (refreshMode) => {
        calls.push(refreshMode);
        return run;
      },
      startItemUpdateRun: async () => {
        throw new Error('should not start item update');
      },
      startStoreDiscoveryRun: async () => run
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient }))
      .post('/admin/operations/item-embedding-runs')
      .send({ refresh_mode: 'full' });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: run });
    expect(calls).toEqual(['full']);
  });

  it('starts external cover image optimization asynchronously and exposes its status', async () => {
    const result = {
      failures: [
        {
          error: 'Could not download image: 404 Not Found',
          field: 'image_url_es',
          itemId: 88,
          sourceUrl: 'https://cdn.example/missing.jpg'
        }
      ],
      optimized: [
        {
          applied: true,
          field: 'image_url',
          itemId: 77,
          newName: '77-coffeerush.en.webp',
          optimizedSizeBytes: 84210,
          originalSizeBytes: 180000,
          publicUrl: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/77-coffeerush.en.webp',
          s3Key: 'boardgame/77-coffeerush.en.webp',
          sourceName: 'coffee.jpg',
          sourceUrl: 'https://cf.geekdo-images.com/coffee.jpg'
        }
      ],
      skipped: [],
      summary: {
        downloadedImages: 1,
        failedImages: 1,
        imageFields: 4,
        itemsScanned: 2,
        optimizedImages: 1,
        skippedBlank: 0,
        skippedManaged: 0,
        skippedWithinLimit: 0,
        updatedRows: 1,
        uploadedImages: 1
      }
    };
    let resolveOptimization!: (value: typeof result) => void;
    const optimizationPromise = new Promise<typeof result>((resolve) => {
      resolveOptimization = resolve;
    });
    const externalCoverImageOptimizer = {
      run: vi.fn(() => optimizationPromise)
    };
    const app = createApp({
      database: idleDatabase(),
      externalCoverImageOptimizer,
      operationsClient: idleOperationsClient()
    });

    const response = await request(app).post('/admin/operations/external-cover-image-optimizations');

    expect(response.status).toBe(202);
    expect(response.body.data).toMatchObject({
      completed_at: null,
      error: null,
      result: null,
      status: 'running'
    });
    expect(response.body.data.id).toEqual(expect.any(String));
    expect(response.body.data.started_at).toEqual(expect.any(String));
    expect(externalCoverImageOptimizer.run).toHaveBeenCalledWith({ apply: true });

    const duplicateResponse = await request(app).post('/admin/operations/external-cover-image-optimizations');
    expect(duplicateResponse.status).toBe(409);
    expect(duplicateResponse.body).toEqual({ error: { message: 'Cover image optimization is already running' } });

    const runningResponse = await request(app).get(
      `/admin/operations/external-cover-image-optimizations/${response.body.data.id}`
    );
    expect(runningResponse.status).toBe(200);
    expect(runningResponse.body.data.status).toBe('running');

    resolveOptimization(result);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const completedResponse = await request(app).get('/admin/operations/external-cover-image-optimizations/latest');
    expect(completedResponse.status).toBe(200);
    expect(completedResponse.body.data).toMatchObject({
      error: null,
      id: response.body.data.id,
      result,
      status: 'completed'
    });
    expect(completedResponse.body.data.completed_at).toEqual(expect.any(String));
  });

  it('records an external cover image optimization failure for polling clients', async () => {
    const app = createApp({
      database: idleDatabase(),
      externalCoverImageOptimizer: {
        run: async () => {
          throw new Error('S3 upload failed');
        }
      },
      operationsClient: idleOperationsClient()
    });

    const response = await request(app).post('/admin/operations/external-cover-image-optimizations');
    expect(response.status).toBe(202);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const statusResponse = await request(app).get('/admin/operations/external-cover-image-optimizations/latest');
    expect(statusResponse.status).toBe(200);
    expect(statusResponse.body.data).toMatchObject({
      error: 'S3 upload failed',
      id: response.body.data.id,
      result: null,
      status: 'failed'
    });
    expect(statusResponse.body.data.completed_at).toEqual(expect.any(String));
  });

  it('returns 404 when starting item discovery for a missing clean store', async () => {
    const operationsClient: DiscoveryOperationsClient = {
      cancelStoreDiscoveryRun: async () => {
        throw new Error('should not call discovery API');
      },
      getLatestStoreDiscoveryRun: async () => null,
      getStoreDiscoveryRun: async () => null,
      startItemDiscoveryRun: async () => {
        throw new Error('should not call discovery API');
      },
      startItemEmbeddingRun: async () => {
        throw new Error('should not call discovery API');
      },
      startItemUpdateRun: async () => {
        throw new Error('should not call discovery API');
      },
      startStoreDiscoveryRun: async () => {
        throw new Error('should not call discovery API');
      }
    };

    const response = await request(createApp({ database: idleDatabase(), operationsClient })).post(
      '/admin/operations/stores/12/item-discovery-runs'
    );

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { message: 'Store not found' } });
  });

  it('serves the automatic cover flattening workflow through the injected manager', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-flattening-route-'));
    const candidatePath = path.join(directory, 'candidate.png');
    const sourcePath = path.join(directory, 'source.jpg');
    fs.writeFileSync(candidatePath, Buffer.from('candidate-image'));
    fs.writeFileSync(sourcePath, Buffer.from('source-image'));
    const workflow: CoverFlatteningWorkflow = {
      automatic_error: null,
      candidates: [
        {
          aspect_ratio: 1,
          aspect_ratio_method: 'vanishing_points',
          construction: 'two-face cover',
          height: 500,
          index: 1,
          square_snapped: true,
          vanishing_confidence: 0.96,
          width: 500
        }
      ],
      created_at: '2026-07-11T12:00:00.000Z',
      expires_at: '2026-07-11T12:30:00.000Z',
      item_id: 77,
      perspective: 'two_faces',
      source_field: 'image_url_es',
      store_item_id: null,
      workflow_id: 'flatten-77'
    };
    const manualOnlyWorkflow: CoverFlatteningWorkflow = {
      ...workflow,
      automatic_error: 'Flattening must return one or two cover candidates.',
      candidates: [],
      perspective: null,
      source_field: 'store_item_image',
      store_item_id: 3365,
      workflow_id: 'flatten-manual-only'
    };
    const calls: unknown[] = [];
    const manager: CoverFlatteningWorkflowManager = {
      accept: async (workflowId, candidateIndex, targetField, aspectRatio, trimFraction) => {
        calls.push(['accept', workflowId, candidateIndex, targetField, aspectRatio, trimFraction]);
        return {
          item_id: 77,
          optimized_size_bytes: 88_000,
          output_aspect_ratio: aspectRatio ?? 1,
          public_url: 'https://cdn.example/boardgame/cover.webp',
          s3_key: 'boardgame/cover.webp',
          target_field: targetField,
          trim_fraction: trimFraction ?? 0
        };
      },
      cancel: async (workflowId) => {
        calls.push(['cancel', workflowId]);
      },
      createAiCandidate: async (workflowId) => {
        calls.push(['ai', workflowId]);
        return {
          ...workflow,
          candidates: [
            ...workflow.candidates,
            { ...workflow.candidates[0], index: 4, construction: 'AI-selected corners' }
          ]
        };
      },
      createManualCandidate: async (workflowId, points) => {
        calls.push(['manual', workflowId, points]);
        return {
          ...workflow,
          candidates: [
            ...workflow.candidates,
            {
              aspect_ratio: 1.25,
              aspect_ratio_method: 'edge_average',
              construction: 'manual corner selection',
              height: 400,
              index: 3,
              square_snapped: false,
              vanishing_confidence: 0,
              width: 500
            }
          ]
        };
      },
      getCandidateFile: async (workflowId, candidateIndex) => {
        calls.push(['candidate', workflowId, candidateIndex]);
        return candidatePath;
      },
      getSourceFile: async (workflowId) => {
        calls.push(['source', workflowId]);
        return sourcePath;
      },
      startFromItem: async (itemId, sourceField, options) => {
        calls.push(['item', itemId, sourceField, options]);
        return workflow;
      },
      startFromStoreItem: async (storeItemId) => {
        calls.push(['store-item', storeItemId]);
        return manualOnlyWorkflow;
      }
    };
    const app = createApp({ coverFlatteningWorkflowManager: manager, database: idleDatabase() });

    try {
      const start = await request(app)
        .post('/admin/cover-flattening-workflows/items')
        .send({ item_id: 77, source_field: 'image_url_es' });
      const aiStart = await request(app)
        .post('/admin/cover-flattening-workflows/items')
        .send({ item_id: 77, source_field: 'image_url_es', skip_automatic: true });
      const invalidStart = await request(app)
        .post('/admin/cover-flattening-workflows/store-items')
        .send({ store_item_id: 3365, skip_automatic: 'true' });
      const manualOnlyStart = await request(app)
        .post('/admin/cover-flattening-workflows/store-items')
        .send({ store_item_id: 3365 });
      const source = await request(app).get('/admin/cover-flattening-workflows/flatten-77/source');
      const invalidManual = await request(app)
        .post('/admin/cover-flattening-workflows/flatten-77/manual-candidate')
        .send({ points: [{ x: 0, y: 0 }] });
      const manualPoints = [
        { x: 0.1, y: 0.1 },
        { x: 0.9, y: 0.1 },
        { x: 0.9, y: 0.9 },
        { x: 0.1, y: 0.9 }
      ];
      const manual = await request(app)
        .post('/admin/cover-flattening-workflows/flatten-77/manual-candidate')
        .send({ points: manualPoints });
      const ai = await request(app).post('/admin/cover-flattening-workflows/flatten-77/ai-candidate');
      const candidate = await request(app).get('/admin/cover-flattening-workflows/flatten-77/candidates/1');
      const invalidTrim = await request(app)
        .post('/admin/cover-flattening-workflows/flatten-77/accept')
        .send({ candidate_index: 1, target_field: 'image_url', trim_fraction: 0.5 });
      const accepted = await request(app)
        .post('/admin/cover-flattening-workflows/flatten-77/accept')
        .send({ aspect_ratio: 1, candidate_index: 1, target_field: 'image_url', trim_fraction: 0.001 });
      const cancelled = await request(app).delete('/admin/cover-flattening-workflows/flatten-77');

      expect(start.status).toBe(201);
      expect(start.body).toEqual({ data: workflow });
      expect(aiStart.status).toBe(201);
      expect(invalidStart.status).toBe(400);
      expect(manualOnlyStart.status).toBe(201);
      expect(manualOnlyStart.body).toEqual({ data: manualOnlyWorkflow });
      expect(manualOnlyStart.body.data).toMatchObject({
        automatic_error: 'Flattening must return one or two cover candidates.',
        candidates: [],
        perspective: null
      });
      expect(source.status).toBe(200);
      expect(source.headers['cache-control']).toBe('no-store');
      expect(invalidManual.status).toBe(400);
      expect(manual.status).toBe(201);
      expect(manual.body.data.candidates).toHaveLength(2);
      expect(manual.body.data.candidates[1]).toMatchObject({ index: 3, construction: 'manual corner selection' });
      expect(ai.status).toBe(201);
      expect(ai.body.data.candidates[1]).toMatchObject({ index: 4, construction: 'AI-selected corners' });
      expect(candidate.status).toBe(200);
      expect(candidate.headers['cache-control']).toBe('no-store');
      expect(invalidTrim.status).toBe(400);
      expect(accepted.body.data).toMatchObject({ item_id: 77, target_field: 'image_url', trim_fraction: 0.001 });
      expect(cancelled.body).toEqual({ data: { cancelled: true } });
      expect(calls).toEqual([
        ['item', 77, 'image_url_es', undefined],
        ['item', 77, 'image_url_es', { skipAutomatic: true }],
        ['store-item', 3365],
        ['source', 'flatten-77'],
        ['manual', 'flatten-77', manualPoints],
        ['ai', 'flatten-77'],
        ['candidate', 'flatten-77', 1],
        ['accept', 'flatten-77', 1, 'image_url', 1, 0.001],
        ['cancel', 'flatten-77']
      ]);
    } finally {
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });

  it('starts a local cover workflow through the injected manager', async () => {
    const workflow: LocalCoverWorkflowState = {
      error: null,
      expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\dontgetgot.webp',
      filename: 'dontgetgot.webp',
      item_id: 77,
      public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/dontgetgot.webp',
      source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\dontgetgot.source.jpg',
      status: 'waiting_for_edit',
      store_item_id: 123,
      workflow_id: 'cover-123-77'
    };
    const calls: number[] = [];
    const localCoverWorkflowManager: LocalCoverWorkflowManager = {
      getCurrent: () => workflow,
      start: async (storeItemId) => {
        calls.push(storeItemId);
        return workflow;
      },
      startFromItem: async () => {
        throw new Error('should not start workflow from item');
      },
      waitForIdle: async () => undefined
    };

    const response = await request(createApp({ database: idleDatabase(), localCoverWorkflowManager }))
      .post('/admin/local-cover-workflows')
      .send({ store_item_id: 123 });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: workflow });
    expect(calls).toEqual([123]);
  });

  it('starts a local cover workflow from an item through the injected manager', async () => {
    const workflow: LocalCoverWorkflowState = {
      error: null,
      expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp',
      expected_paths: [
        'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.en.webp',
        'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.es.webp'
      ],
      filename: 'coffeerush.es.webp',
      item_id: 77,
      public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/coffeerush.es.webp',
      source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\coffeerush.source.jpg',
      status: 'waiting_for_edit',
      store_item_id: null,
      target_field: null,
      workflow_id: 'cover-item-77'
    };
    const calls: number[] = [];
    const localCoverWorkflowManager: LocalCoverWorkflowManager = {
      getCurrent: () => workflow,
      start: async () => {
        throw new Error('should not start from store item');
      },
      startFromItem: async (itemId) => {
        calls.push(itemId);
        return workflow;
      },
      waitForIdle: async () => undefined
    };

    const response = await request(createApp({ database: idleDatabase(), localCoverWorkflowManager }))
      .post('/admin/local-cover-workflows/items')
      .send({ item_id: 77 });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: workflow });
    expect(calls).toEqual([77]);
  });

  it('returns the current local cover workflow', async () => {
    const workflow: LocalCoverWorkflowState = {
      error: null,
      expected_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\azul.webp',
      filename: 'azul.webp',
      item_id: 7,
      public_url: 'https://ludora.s3.us-east-2.amazonaws.com/boardgame/azul.webp',
      source_path: 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame\\azul.source.jpg',
      status: 'completed',
      store_item_id: 20,
      workflow_id: 'cover-20-7'
    };
    const localCoverWorkflowManager: LocalCoverWorkflowManager = {
      getCurrent: () => workflow,
      start: async () => workflow,
      startFromItem: async () => workflow,
      waitForIdle: async () => undefined
    };

    const response = await request(createApp({ database: idleDatabase(), localCoverWorkflowManager })).get(
      '/admin/local-cover-workflows/current'
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: workflow });
  });

  it('maps local cover workflow conflicts to 409 responses', async () => {
    const localCoverWorkflowManager: LocalCoverWorkflowManager = {
      getCurrent: () => null,
      start: async () => {
        throw new LocalCoverWorkflowError('A local cover workflow is already active.', 409);
      },
      startFromItem: async () => {
        throw new LocalCoverWorkflowError('A local cover workflow is already active.', 409);
      },
      waitForIdle: async () => undefined
    };

    const response = await request(createApp({ database: idleDatabase(), localCoverWorkflowManager }))
      .post('/admin/local-cover-workflows')
      .send({ store_item_id: 123 });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: { message: 'A local cover workflow is already active.' } });
  });

  it('validates local cover workflow store item ids', async () => {
    const localCoverWorkflowManager: LocalCoverWorkflowManager = {
      getCurrent: () => null,
      start: async () => {
        throw new Error('should not start workflow');
      },
      startFromItem: async () => {
        throw new Error('should not start workflow');
      },
      waitForIdle: async () => undefined
    };

    const response = await request(createApp({ database: idleDatabase(), localCoverWorkflowManager }))
      .post('/admin/local-cover-workflows')
      .send({ store_item_id: '' });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: { message: 'store_item_id must be a positive integer' } });
  });
});

function idleDatabase(): Database {
  return {
    query: async () => ({ rows: [] })
  };
}

function idleContinuousItemUpdateWorkerManager(
  status: ContinuousItemUpdateWorkerControlStatus
): ContinuousItemUpdateWorkerManager {
  return {
    getStatus: vi.fn(() => status),
    pause: vi.fn(() => 'stopping'),
    resume: vi.fn(() => 'running'),
    shutdown: vi.fn(async () => undefined),
    start: vi.fn()
  };
}

function idleStoreItemUpdateScheduleManager(): StoreItemUpdateScheduleManager {
  return {
    runManual: vi.fn(async () => ({
      automatic_schedule_date: null,
      completed_at: '2026-08-05T10:00:01.000Z',
      error_detail: '',
      id: 9,
      scheduled_item_count: 100,
      scheduled_store_count: 4,
      started_at: '2026-08-05T10:00:00.000Z',
      status: 'COMPLETED',
      trigger: 'MANUAL',
      window_end: '2026-08-06T06:00:00.000Z',
      window_start: '2026-08-05T10:00:00.000Z'
    })),
    shutdown: vi.fn(async () => undefined),
    start: vi.fn()
  };
}

function idleOperationsClient(): DiscoveryOperationsClient {
  const run: StoreDiscoveryRun = {
    completed_at: null,
    error: null,
    id: 'idle-run',
    result: null,
    started_at: '2026-07-05T20:00:00Z',
    status: 'completed',
    type: 'store_discovery'
  };

  return {
    cancelStoreDiscoveryRun: async () => run,
    getLatestStoreDiscoveryRun: async () => null,
    getStoreDiscoveryRun: async () => run,
    startItemDiscoveryRun: async () => run,
    startItemEmbeddingRun: async () => run,
    startItemUpdateRun: async () => run,
    startStoreDiscoveryRun: async () => run
  };
}
