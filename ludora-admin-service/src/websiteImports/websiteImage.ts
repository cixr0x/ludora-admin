import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { prepareCatalogImageHash, type CatalogImageHasher } from '../catalogImageHash.js';
import { downloadImageWithLimit, type ExternalCoverImageOptimizerDependencies } from '../externalCoverImageOptimizer.js';
import { isPublicImageHostname, websiteError } from './websiteCapture.js';

type ManagedCoverDependencies = Pick<ExternalCoverImageOptimizerDependencies, 'config' | 'optimizeImage' | 'uploadImage'>;
export type WebsiteCoverService = {
  preview(url: string): Promise<Buffer>;
  publish(image: Buffer): Promise<{ url: string; hash: string | null }>;
};

const maxCoverPixels = 24_000_000;
const rasterFormats = new Set(['jpeg', 'png', 'webp', 'gif', 'heif', 'tiff']);

function downloadPublicWebsiteImage(url: string): Promise<Buffer> {
  return downloadImageWithLimit(url, {
    fetchImage: fetchPublicWebsiteImage, maxDownloadBytes: 8 * 1024 * 1024, timeoutMs: 10_000
  });
}

async function verifyRasterImage(input: Buffer): Promise<void> {
  if (!hasRasterSignature(input)) throw new Error('The candidate is not a supported raster image');
  const metadata = await sharp(input, { limitInputPixels: maxCoverPixels }).metadata();
  if (!metadata.format || !rasterFormats.has(metadata.format) || !metadata.width || !metadata.height ||
      metadata.width * metadata.height > maxCoverPixels) {
    throw new Error('The candidate is not a supported raster image');
  }
}

export async function downloadPublicWebsiteRasterImage(url: string): Promise<Buffer> {
  const image = await downloadPublicWebsiteImage(url);
  await verifyRasterImage(image);
  return image;
}

export function createWebsiteCoverService(
  dependencies: ManagedCoverDependencies,
  hasher?: CatalogImageHasher,
  download = downloadPublicWebsiteImage
): WebsiteCoverService {
  const slots = Array.from({ length: 3 }, () => ({ tail: Promise.resolve(), pending: 0 }));
  return {
    async preview(url) {
      const slot = slots.reduce((lightest, current) => current.pending < lightest.pending ? current : lightest);
      if (slot.pending >= 8) throw websiteError(429, 'Cover previews are busy. Try again shortly.');
      slot.pending++;
      const task = slot.tail.then(async () => {
        try {
          const input = await download(url);
          await verifyRasterImage(input);
          return await dependencies.optimizeImage(input, { maxBytes: 100 * 1024, maxDimension: 800 });
        } catch {
          throw websiteError(422, 'This cover could not be verified. Choose another cover or save without one.');
        }
      });
      slot.tail = task.then(() => undefined, () => undefined).finally(() => { slot.pending--; });
      return task;
    },
    async publish(image) {
      try {
        const contentHash = createHash('sha256').update(image).digest('hex');
        const prefix = dependencies.config.s3Prefix.split('/').filter(Boolean);
        const key = [...prefix, 'website-import', contentHash + '.webp'].join('/');
        const url = dependencies.config.publicBaseUrl.replace(/\/+$/, '') +
          '/' + key.split('/').map(encodeURIComponent).join('/');
        await dependencies.uploadImage(image, {
          bucket: dependencies.config.s3Bucket, cacheControl: 'public, max-age=31536000, immutable', contentType: 'image/webp', key
        });
        const hash = await prepareCatalogImageHash(hasher, image);
        return { url, hash };
      } catch {
        throw websiteError(503, 'The cover could not be stored. Try again or save without a cover.');
      }
    }
  };
}

function hasRasterSignature(input: Buffer): boolean {
  const firstBytes = input.subarray(0, 16);
  const ascii = firstBytes.toString('ascii');
  return firstBytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ||
    firstBytes.subarray(0, 3).toString('hex') === 'ffd8ff' ||
    (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') ||
    ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a') ||
    firstBytes.subarray(0, 4).toString('hex') === '49492a00' ||
    firstBytes.subarray(0, 4).toString('hex') === '4d4d002a' ||
    /^ftyp(?:avif|avis|heic|heix|mif1|msf1)$/.test(ascii.slice(4, 12));
}

export async function fetchPublicWebsiteImage(input: string, options: RequestInit): Promise<Response> {
  let url = new URL(input);
  for (let hop = 0; hop < 4; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.port || !isPublicImageHostname(url.hostname)) {
      throw new Error('The captured cover must be on a public website.');
    }
    options.signal?.throwIfAborted();
    const addresses = await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some(({ address }) => !publicIp(address))) {
      throw new Error('The captured cover does not resolve to a public address.');
    }
    const response = await requestImage(url, addresses[0].address, options);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('The captured cover returned an invalid redirect.');
    url = new URL(location, url);
  }
  throw new Error('The captured cover redirected too many times.');
}

function requestImage(url: URL, address: string, options: RequestInit): Promise<Response> {
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const request = get({
      // Use the checked address directly. The original host still controls TLS identity and HTTP routing.
      hostname: address,
      servername: url.hostname,
      path: url.pathname + url.search,
      headers: { ...Object.fromEntries(new Headers(options.headers)), Host: url.host },
      signal: options.signal ?? undefined
    }, (response) => {
      const status = response.statusCode ?? 500;
      if (status < 200 || status > 599) {
        response.destroy();
        reject(new Error('The captured cover returned an invalid response.'));
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      const stream = [204, 205, 304].includes(status) ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
      if (!stream) response.resume();
      resolve(new Response(stream, { status, headers }));
    });
    request.on('error', reject);
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('The captured cover attempted to upgrade the connection.'));
    });
  });
}

function publicIp(address: string): boolean {
  if (isIP(address) === 4) {
    const [first, second] = address.split('.').map(Number);
    return first > 0 && first < 224 && ![10, 127].includes(first) &&
      !(first === 100 && second >= 64 && second <= 127) &&
      !(first === 169 && second === 254) &&
      !(first === 172 && second >= 16 && second <= 31) &&
      !(first === 192 && [0, 168].includes(second)) &&
      !(first === 198 && [18, 19].includes(second));
  }
  return isIP(address) === 6 && /^[23][\da-f]{3}:/i.test(address) &&
    !/^(?:2001:(?:[0-9a-f]{1,2}|db8):|2002:)/i.test(address);
}
