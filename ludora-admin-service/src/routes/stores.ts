import { Router } from 'express';

import type { Database } from '../db.js';
import { storeItemStatisticsAggregateSql } from '../storeItemStatistics.js';
import type { StoreProfileDetectionService } from '../storeProfileDetection/storeProfileDetectionService.js';

type StoreInput = {
  active: boolean;
  canonical_domain: string;
  city: string;
  country: string;
  discovery_active: boolean;
  facebook_url: string;
  instagram_url: string;
  logo_url: string;
  name: string;
  platform: string;
  state: string;
  status: string;
  update_active: boolean;
  website_url: string;
};

export const storeSelect = `
  id, name, canonical_domain, website_url, platform, instagram_url,
  facebook_url, city, state, country, logo_url, status, active, discovery_active, update_active,
  created_at, updated_at
`;

export function createStoresRouter(
  database: Database,
  storeProfileDetectionService?: StoreProfileDetectionService
): Router {
  const router = Router();

  router.get('/stores/:id/item-statistics', async (request, response, next) => {
    try {
      const id = request.params.id;
      if (!/^[1-9]\d*$/.test(id) || id.length > 19 || BigInt(id) > 9223372036854775807n) {
        throw httpError(400, 'id must be a positive integer');
      }
      const result = await database.query(
        `
        select
          ${storeItemStatisticsAggregateSql}
        from stores s
        left join store_items si on si.store_id = s.id
        where s.id = $1
        group by s.id
        `,
        [id]
      );
      if (!result.rows[0]) {
        throw httpError(404, 'Store not found');
      }
      response.json({ data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/admin/store-profile-detections', async (request, response, next) => {
    try {
      if (!storeProfileDetectionService) {
        throw httpError(503, 'Store profile detection service is not configured');
      }
      const websiteUrl = stringField((request.body ?? {}) as Record<string, unknown>, 'website_url');
      if (!websiteUrl) {
        throw httpError(400, 'website_url is required');
      }
      if (/,\s*https?:\/\//i.test(websiteUrl)) {
        throw httpError(400, 'Store detection takes a single website. Enter affiliate lists manually.');
      }
      response.json({ data: await storeProfileDetectionService.detect(websiteUrl) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/stores', async (request, response, next) => {
    try {
      const input = parseStoreInput(request.body);
      const result = await database.query(
        `
        insert into stores (
          name,
          canonical_domain,
          website_url,
          platform,
          instagram_url,
          facebook_url,
          city,
          state,
          country,
          logo_url,
          status,
          active,
          discovery_active,
          update_active,
          updated_at
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())
        returning ${storeSelect}
        `,
        storeParams(input)
      );
      response.status(201).json({ data: result.rows[0] });
    } catch (error) {
      if (isUniqueViolation(error)) {
        next(httpError(409, 'A store with this canonical domain already exists'));
        return;
      }
      next(error);
    }
  });

  return router;
}

// The discovery reader uses the same separators and ignores fragments when
// identifying requests. Keep the first supplied link intact for attribution.
export function storeWebsiteUrl(platform: string, value: string): string {
  if (platform.toLowerCase() !== 'ml_affiliate') {
    if (/,\s*https?:\/\//i.test(value)) {
      throw httpError(400, 'Multiple website URLs require the ml_affiliate platform.');
    }
    return value;
  }
  const lists = new Map<string, string>();
  for (const [index, entry] of value.split(',').entries()) {
    const url = entry.trim();
    const match = /^https:\/\/(meli\.la|(?:www\.)?mercadolibre\.com\.mx)(\/[^?#]*)(?:\?([^#]*))?(?:#.*)?$/i.exec(url);
    const host = match?.[1].toLowerCase();
    const path = match?.[2] ?? '';
    const validPath = host === 'meli.la'
      ? /^\/[A-Za-z0-9_-]+\/?$/.test(path)
      : /^\/social\/(?!\.{1,2}\/)[\p{L}\p{N}_.-]+\/lists\/[\p{L}\p{N}_-]+\/?$/u.test(path);
    if (!match || !validPath || /[\\\s\p{Cc}]/u.test(url)) {
      throw httpError(400, 'Invalid Mercado Libre list URL at position ' + (index + 1) +
        '. Use an HTTPS meli.la share link or a full Mercado Libre México list URL.');
    }
    const identity = host + path + '?' + (match[3] ?? '');
    if (!lists.has(identity)) lists.set(identity, url);
  }
  return Array.from(lists.values()).join(', ');
}

function parseStoreInput(body: unknown): StoreInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const input: StoreInput = {
    active: booleanField(value, 'active', true),
    canonical_domain: stringField(value, 'canonical_domain').toLowerCase().replace(/^www\./, ''),
    city: stringField(value, 'city'),
    country: stringField(value, 'country') || 'Mexico',
    discovery_active: booleanField(value, 'discovery_active', true),
    facebook_url: stringField(value, 'facebook_url'),
    instagram_url: stringField(value, 'instagram_url'),
    logo_url: stringField(value, 'logo_url'),
    name: stringField(value, 'name'),
    platform: stringField(value, 'platform'),
    state: stringField(value, 'state'),
    status: stringField(value, 'status') || 'active',
    update_active: booleanField(value, 'update_active', true),
    website_url: stringField(value, 'website_url')
  };
  if (!input.name || !input.canonical_domain || !input.website_url) {
    throw httpError(400, 'name, canonical_domain, and website_url are required');
  }
  input.website_url = storeWebsiteUrl(input.platform, input.website_url);
  return input;
}

function storeParams(input: StoreInput): unknown[] {
  return [
    input.name,
    input.canonical_domain,
    input.website_url,
    input.platform,
    input.instagram_url,
    input.facebook_url,
    input.city,
    input.state,
    input.country,
    input.logo_url,
    input.status,
    input.active,
    input.discovery_active,
    input.update_active
  ];
}

function booleanField(value: Record<string, unknown>, key: string, defaultValue: boolean): boolean {
  const field = value[key];
  if (typeof field === 'boolean') {
    return field;
  }
  if (typeof field === 'number') {
    return field !== 0;
  }
  if (typeof field === 'string') {
    const normalized = field.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes';
  }
  return defaultValue;
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  return typeof field === 'string' || typeof field === 'number' ? String(field).trim() : '';
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: string }).code === '23505');
}

function httpError(status: number, message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}
