import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

export type WebsiteCapture = {
  sourceUrl: string;
  title: string;
  text: string;
  selection: string;
  sourceDescription?: string | null;
  headings: string[];
  metadata: { key: string; value: string }[];
  images: string[];
};

export function websiteError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

export function objectValue(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw websiteError(400, field + ' must be an object.');
  return value as Record<string, unknown>;
}

export function boundedText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\u0000')) {
    throw websiteError(400, field + ' must be text of at most ' + max + ' characters.');
  }
  return value.trim();
}

export function boundedList<T>(value: unknown, max: number, field: string, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) throw websiteError(400, field + ' must contain at most ' + max + ' entries.');
  return value.map(parse);
}

export function readSourceDescription(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 6_000 || value.includes('\u0000')) return undefined;
  return value.trim() || undefined;
}

export function parseWebsiteCapture(input: unknown): WebsiteCapture {
  const body = objectValue(input, 'Capture');
  const url = webUrl(body.sourceUrl, 'sourceUrl');
  if (!/^#!?\//.test(url.hash)) url.hash = '';
  const discardedParams = [...url.searchParams.keys()].filter((key) =>
    /^(utm_.+|fbclid|gclid|gclsrc|msclkid|mc_[ce]id|_ga|igshid)$/i.test(key)
  );
  for (const key of discardedParams) url.searchParams.delete(key);
  if (discardedParams.length) url.searchParams.sort();
  const sourceUrl = boundedText(url.href, 1_500, 'sourceUrl');
  const images = boundedList(body.images, 10, 'images', (value) => {
    const image = webUrl(value, 'Image URL');
    image.hash = '';
    if (image.port || !isPublicImageHostname(image.hostname)) return null;
    return boundedText(image.href, 1_500, 'Image URL');
  }).filter((image): image is string => image !== null);
  const metadata = boundedList(body.metadata, 16, 'metadata', (value) => {
    const entry = objectValue(value, 'Metadata entry');
    const key = boundedText(entry.key, 60, 'Metadata key');
    if (!/^(?:schema\.|og:|twitter:)[\w:.]+$|^(?:html\.lang|description)$/.test(key)) {
      throw websiteError(400, 'Unsupported metadata key.');
    }
    return { key, value: boundedText(entry.value, 500, 'Metadata value') };
  });
  const sourceDescription = body.sourceDescription === undefined ? undefined : readSourceDescription(body.sourceDescription) ?? null;
  return {
    sourceUrl,
    title: boundedText(body.title, 250, 'title'),
    text: boundedText(body.text, 12_000, 'text'),
    selection: boundedText(body.selection, 4_000, 'selection'),
    ...(sourceDescription !== undefined ? { sourceDescription } : {}),
    headings: boundedList(body.headings, 12, 'headings', (value) => boundedText(value, 200, 'Heading')),
    metadata,
    images: [...new Set(images)]
  };
}

function webUrl(value: unknown, field: string): URL {
  const input = boundedText(value, 1_500, field);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw websiteError(400, field + ' must be a valid website URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw websiteError(400, field + ' must be an HTTP or HTTPS URL without credentials.');
  }
  return url;
}

export function isPublicImageHostname(value: string): boolean {
  const hostname = value.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return !isIP(hostname) && hostname.includes('.') && !/\.(?:localhost|local|internal|lan|home|onion)$/.test(hostname);
}

type CaptureEntry<Suggestion> = {
  owner: string;
  expiresAt: number;
  capture: WebsiteCapture;
  suggestion?: Suggestion;
  pending?: Promise<Suggestion>;
};

export function createWebsiteCaptureStore<Suggestion>({
  now = Date.now, ttlMs = 30 * 60_000, capacity = 32
} = {}) {
  const captures = new Map<string, CaptureEntry<Suggestion>>();
  function removeExpired() {
    const timestamp = now();
    for (const [id, entry] of captures) {
      if (entry.expiresAt <= timestamp) captures.delete(id);
    }
  }
  return {
    add(owner: string, capture: WebsiteCapture) {
      removeExpired();
      if (captures.size >= capacity) throw websiteError(429, 'Website import is busy. Try capturing the page again shortly.');
      const id = randomUUID();
      captures.set(id, { owner, capture, expiresAt: now() + ttlMs });
      return id;
    },
    get(owner: string, id: string) {
      removeExpired();
      const entry = captures.get(id);
      return entry?.owner === owner ? entry : undefined;
    }
  };
}
