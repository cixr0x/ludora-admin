import express, { type Response } from 'express';
import type { Database } from '../db.js';
import { createWebsiteCaptureStore, boundedText, parseWebsiteCapture, websiteError, type WebsiteCapture } from '../websiteImports/websiteCapture.js';
import { createWebsiteCatalog, parseReviewedWebsiteGame, parseWebsiteTitles } from '../websiteImports/websiteCatalog.js';
import type { WebsiteExtraction, WebsiteSuggestion } from '../websiteImports/websiteExtraction.js';
import type { WebsiteCoverService } from '../websiteImports/websiteImage.js';

export const websiteImportsPath = '/admin/website-imports';

export function createWebsiteImportsRouter(database: Database, extraction?: WebsiteExtraction, covers?: WebsiteCoverService) {
  const router = express.Router();
  const captures = createWebsiteCaptureStore<WebsiteSuggestion>();
  const catalog = createWebsiteCatalog(database);
  const previews = new WeakMap<WebsiteCapture, Map<number, Promise<Buffer>>>();
  let pendingExtractions = 0;

  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    const owner = response.locals.admin?.username;
    if (!owner || owner === 'internal-service') return next(websiteError(401, 'Sign in to Ludora Admin.'));
    next();
  });
  router.use(express.json({ limit: '128kb' }));

  function ownedCapture(response: Response, id: string) {
    const entry = captures.get(response.locals.admin.username, id);
    if (!entry) throw websiteError(404, 'This website capture is unavailable or expired. Return to the game page and click the extension again.');
    return entry;
  }

  function coverPreview(capture: WebsiteCapture, index: number): Promise<Buffer> {
    const url = capture.images[index];
    if (!url) throw websiteError(404, 'This cover candidate is unavailable.');
    if (!covers) throw websiteError(503, 'Cover storage is unavailable. Try again or choose No cover.');
    const existing = previews.get(capture) ?? new Map<number, Promise<Buffer>>();
    previews.set(capture, existing);
    let image = existing.get(index);
    if (!image) {
      image = covers.preview(url).catch((error) => {
        existing.delete(index);
        throw error;
      });
      existing.set(index, image);
    }
    return image;
  }

  router.post('/', (request, response) => {
    const capture = parseWebsiteCapture(request.body);
    const id = captures.add(response.locals.admin.username, capture);
    response.status(201).json({ data: { id } });
  });

  router.get('/:id', (request, response) => {
    const { capture, expiresAt, suggestion } = ownedCapture(response, request.params.id);
    response.json({ data: { ...capture, expiresAt: new Date(expiresAt).toISOString(), suggestion: suggestion ?? null } });
  });

  router.post('/:id/extract', async (request, response) => {
    const entry = ownedCapture(response, request.params.id);
    if (!entry.suggestion) {
      if (!extraction) throw websiteError(503, 'Website extraction is unavailable. You can enter the draft manually.');
      if (!entry.pending) {
        if (pendingExtractions >= 2) throw websiteError(429, 'Website extraction is busy. Try again shortly.');
        pendingExtractions++;
        entry.pending = Promise.resolve().then(() => extraction.extract(entry.capture)).then((suggestion) => {
          entry.suggestion = suggestion;
          return suggestion;
        }).finally(() => {
          entry.pending = undefined;
          pendingExtractions--;
        });
      }
      try {
        await entry.pending;
      } catch {
        throw websiteError(502, 'Website extraction failed. Retry the extraction or enter the draft manually.');
      }
    }
    ownedCapture(response, request.params.id);
    response.json({ data: entry.suggestion });
  });

  router.post('/:id/duplicates', async (request, response) => {
    const { capture } = ownedCapture(response, request.params.id);
    const matches = await catalog.duplicates(capture.sourceUrl, parseWebsiteTitles(request.body)).catch(catalogError);
    response.json({ data: matches });
  });

  router.get('/:id/options', async (request, response) => {
    ownedCapture(response, request.params.id);
    const kind = boundedText(request.query.kind, 20, 'Lookup type');
    const query = boundedText(request.query.q, 140, 'Lookup search');
    const data = query ? await catalog.options(kind, query) : [];
    response.json({ data });
  });

  router.get('/:id/covers/:index', async (request, response) => {
    const { capture } = ownedCapture(response, request.params.id);
    if (!/^\d$/.test(request.params.index)) throw websiteError(404, 'This cover candidate is unavailable.');
    const image = await coverPreview(capture, Number(request.params.index));
    ownedCapture(response, request.params.id);
    response.type('image/webp').set({
      'Cross-Origin-Resource-Policy': 'same-site',
      'X-Content-Type-Options': 'nosniff'
    }).send(image);
  });

  router.post('/:id/save', async (request, response) => {
    const { capture } = ownedCapture(response, request.params.id);
    const result = await catalog.save(capture, parseReviewedWebsiteGame(request.body, capture), covers ? async (index) => {
      const image = await coverPreview(capture, index);
      ownedCapture(response, request.params.id);
      return covers.publish(image);
    } : undefined).catch(catalogError);
    if (result.conflict) {
      response.status(409).json({ error: { message: 'An item with this source URL and title already exists.', itemId: result.id } });
      return;
    }
    response.status(201).json({ data: { id: result.id } });
  });

  return router;
}

function catalogError(error: unknown): never {
  const code = (error as { code?: string })?.code;
  if (code === '42703' || code === '42P10') {
    throw websiteError(503, 'The website import catalog patch is required for duplicate checks and saving.');
  }
  if (code === '23503') throw websiteError(400, 'A reviewed catalog entry is no longer available. Review the links and try again.');
  throw error;
}
