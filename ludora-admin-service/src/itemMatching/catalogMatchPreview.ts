import type { Database } from '../db.js';
import type { ImageSimilarityService } from '../imageSimilarity/imageSimilarityService.js';
import {
  boundedUrl,
  createCatalogMatchTools,
  type CatalogMatchItem,
  type CatalogMatchListing,
  type LinkedCatalogListing
} from './catalogMatchTools.js';
import { localMatchSearchTokens, normalizeTitle, normalizeTitleVariants } from './itemMatcher.js';

type MatchStatus = 'match' | 'needs_review' | 'no_match';

type MatchDecision = {
  status: MatchStatus;
  itemId: number | null;
  edition: string | null;
  listingIds: number[];
  notes: string;
};

type VisionDecision = {
  product: 'consistent' | 'conflict' | 'inconclusive';
  edition: 'same_visible' | 'different_visible' | 'inconclusive';
  editionLabel: string | null;
  notes: string;
};

type ImageEvidence = {
  itemId: number;
  referenceListingId: number | null;
  referenceUrl: string | null;
  sourceUrl: string | null;
  similarity: number | null;
  hashSimilarity: number | null;
  visual: VisionDecision;
};

type ToolAction =
  | { action: 'search_catalog'; query: string }
  | { action: 'search_linked_listings'; query: string; itemId: number | null }
  | { action: 'get_catalog_item'; itemId: number }
  | { action: 'compare_images'; itemId: number; referenceListingId: number | null };

type AgentAction = ToolAction | ({ action: 'finish' } & MatchDecision);
type Observation = { action: string; request?: ToolAction; result: unknown };

export type CatalogMatchAgentClient = {
  decide(listing: CatalogMatchListing, observations: Observation[], signal: AbortSignal): Promise<unknown>;
  compareImages(listingUrl: string, referenceUrl: string, signal: AbortSignal): Promise<unknown>;
};

export type CatalogMatchPreviewResult = {
  listingId: number;
  localMatch: { itemId: number; name: string; score: number } | null;
  linkedListingCandidates: LinkedCatalogListing[];
  agent: MatchDecision & { imageEvidence: ImageEvidence[]; actions: Observation[] };
};

const maxAgentTurns = 8;
const maxImageComparisons = 2;

export async function runCatalogMatchPreview(
  database: Database,
  client: CatalogMatchAgentClient,
  listing: CatalogMatchListing,
  localMatch: CatalogMatchPreviewResult['localMatch'],
  imageSimilarity?: Pick<ImageSimilarityService, 'estimate'>
): Promise<CatalogMatchPreviewResult> {
  const tools = createCatalogMatchTools(database, listing);
  const signal = AbortSignal.timeout(150_000);
  const observations: Observation[] = [];
  const images: ImageEvidence[] = [];
  const seenItems = new Set<number>();
  const seenOffers = new Map<number, LinkedCatalogListing>();
  const details = new Map<number, CatalogMatchItem>();
  const usedActions = new Set<string>();
  let linkedListingCandidates: LinkedCatalogListing[] = [];

  function rememberOffers(offers: LinkedCatalogListing[]): void {
    for (const offer of offers) {
      seenItems.add(offer.item_id);
      seenOffers.set(offer.id, offer);
    }
  }

  async function loadDetails(id: number): Promise<CatalogMatchItem | null> {
    const item = details.get(id) ?? await waitFor(tools.getCatalogItem(id), signal);
    if (item) details.set(id, item);
    return item;
  }

  function result(decision: MatchDecision): CatalogMatchPreviewResult {
    return {
      listingId: Number(listing.id),
      localMatch,
      linkedListingCandidates,
      agent: { ...decision, imageEvidence: images, actions: observations }
    };
  }

  try {
    linkedListingCandidates = await waitFor(tools.searchLinkedListings(listing.title), signal);
    rememberOffers(linkedListingCandidates);
    observations.push({ action: 'initial_linked_listing_search', result: linkedListingCandidates });
    if (localMatch) {
      seenItems.add(localMatch.itemId);
      observations.push({ action: 'local_match', result: localMatch });
    }

    for (let turn = 0; turn < maxAgentTurns; turn++) {
      const turnSignal = providerSignal(signal);
      const raw = await waitFor(client.decide(modelListing(listing), observations, turnSignal), turnSignal);
      const step = parseAction(raw);
      if (step.action === 'finish') {
        if (step.status !== 'match') {
          return result({ status: step.status, itemId: null, edition: null, listingIds: [], notes: step.notes });
        }
        const item = step.itemId !== null && seenItems.has(step.itemId) ? await loadDetails(step.itemId) : null;
        return result(validateDecision(step, listing, item, seenOffers, images, localMatch?.itemId));
      }

      const key = actionKey(step);
      if (usedActions.has(key)) return result(review('The agent repeated the same catalog action.'));
      usedActions.add(key);
      let observation: unknown;
      switch (step.action) {
        case 'search_catalog': {
          const hits = await waitFor(tools.searchCatalog(step.query), signal);
          for (const hit of hits) seenItems.add(hit.id);
          observation = hits;
          break;
        }
        case 'search_linked_listings': {
          const hits = await waitFor(tools.searchLinkedListings(step.query, step.itemId), signal);
          rememberOffers(hits);
          observation = hits;
          break;
        }
        case 'get_catalog_item': {
          const item = seenItems.has(step.itemId) ? await loadDetails(step.itemId) : null;
          if (item) {
            for (const edition of item.editions) seenItems.add(edition.id);
            if (item.parent_item_id) seenItems.add(item.parent_item_id);
            if (item.edition_of_item_id) seenItems.add(item.edition_of_item_id);
          }
          observation = item;
          break;
        }
        case 'compare_images': {
          if (images.length >= maxImageComparisons) return result(review('The image comparison limit was reached.'));
          const item = seenItems.has(step.itemId) ? await loadDetails(step.itemId) : null;
          const offer = step.referenceListingId !== null ? seenOffers.get(step.referenceListingId) : undefined;
          if (!item || (step.referenceListingId !== null && offer?.item_id !== step.itemId)) {
            return result(review('The image reference was outside the retrieved catalog evidence.'));
          }
          const image = await collectImageEvidence(listing, item, offer, client, signal, imageSimilarity);
          images.push(image);
          observation = image;
          break;
        }
      }
      observations.push({ action: step.action, request: step, result: observation });
    }
    return result(review('The catalog action limit was reached.'));
  } catch {
    return result(review('The catalog preview could not complete a tool or model request.'));
  }
}

function providerSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
}

async function collectImageEvidence(
  listing: CatalogMatchListing,
  item: CatalogMatchItem,
  offer: LinkedCatalogListing | undefined,
  client: CatalogMatchAgentClient,
  signal: AbortSignal,
  imageSimilarity: Pick<ImageSimilarityService, 'estimate'> | undefined
): Promise<ImageEvidence> {
  const listingUrl = boundedUrl(listing.image_url);
  const referenceUrl = offer ? offer.image_url : (listing.language === 'es' ? item.image_url_es || item.image_url : item.image_url || item.image_url_es);
  const image: ImageEvidence = {
    itemId: item.id,
    referenceListingId: offer?.id ?? null,
    referenceUrl,
    sourceUrl: offer?.source_url || null,
    similarity: null,
    hashSimilarity: null,
    visual: { product: 'inconclusive', edition: 'inconclusive', editionLabel: null, notes: 'One or both images are unavailable.' }
  };
  if (!listingUrl || !referenceUrl) return image;
  if (listingUrl === referenceUrl) {
    return { ...image, visual: { ...image.visual, notes: 'Both records reference the same image; this does not identify an edition.' } };
  }

  const modelSignal = providerSignal(signal);
  const [comparison, vision] = await Promise.allSettled([
    imageSimilarity ? waitFor(imageSimilarity.estimate(referenceUrl, listingUrl, { includeHashSimilarity: true }), modelSignal) : undefined,
    waitFor(client.compareImages(listingUrl, referenceUrl, modelSignal), modelSignal).then(parseVision)
  ]);
  if (comparison.status === 'fulfilled' && comparison.value) {
    const result = comparison.value;
    image.similarity = result.score;
    image.hashSimilarity = result.hash_similarity?.status === 'ready' ? result.hash_similarity.score : null;
  }
  image.visual = vision.status === 'fulfilled' ? vision.value : { ...image.visual, notes: 'The visual comparison was unavailable.' };
  return image;
}

function modelListing(listing: CatalogMatchListing): CatalogMatchListing {
  return {
    id: listing.id,
    title: listing.title.slice(0, 240),
    publisher: listing.publisher?.slice(0, 120),
    item_type: listing.item_type?.slice(0, 32),
    language: listing.language?.slice(0, 32),
    image_url: boundedUrl(listing.image_url)
  };
}

function validateDecision(
  decision: MatchDecision,
  listing: CatalogMatchListing,
  item: CatalogMatchItem | null,
  offers: Map<number, LinkedCatalogListing>,
  images: ImageEvidence[],
  localItemId?: number
): MatchDecision {
  if (!item) return review('The proposed catalog item was not verified by the catalog tools.');
  if (listing.item_type && listing.item_type !== 'unknown' && item.item_type !== listing.item_type) {
    return review('The incoming listing type conflicts with the proposed catalog item.');
  }
  const citedOffers = decision.listingIds.map((id) => offers.get(id));
  if (citedOffers.some((offer) => offer?.item_id !== item.id)) {
    return review('A cited store listing was not retrieved for the proposed catalog item.');
  }
  const imageEvidence = images.filter((image) => image.itemId === item.id);
  if (imageEvidence.some((image) => image.visual.product === 'conflict')) {
    return review('The incoming cover conflicts with a retrieved product cover.');
  }
  const visibleLabels = imageEvidence.flatMap(({ visual }) =>
    visual.product === 'consistent' && visual.edition === 'same_visible'
      ? [normalizeEditionLabel(visual.editionLabel)].filter(Boolean)
      : []
  );
  const requestedEdition = normalizeEditionLabel(decision.edition);
  const conflictingLabels = Boolean(requestedEdition) && visibleLabels.some((label) => label !== requestedEdition);
  if (item.is_version && (
    imageEvidence.some(({ visual }) => visual.edition === 'different_visible')
    || conflictingLabels || new Set(visibleLabels).size > 1
  )) {
    return review('The incoming cover conflicts with the proposed catalog edition.');
  }
  const exactTitle = isExactTitle(listing.title, item);
  const localOrPartialTitle = item.item_type !== 'base_game' && (item.id === localItemId
    || [item.title, item.title_es].some((title) =>
      localMatchSearchTokens({ title }).length >= 2 && includesPhrase(listing.title, normalizeTitle(title))
    ));
  const relevantOffer = citedOffers.some((offer) => offer && matchingListingTitles(listing.title, offer.title));
  const consistentCover = imageEvidence.some((image) => image.visual.product === 'consistent');
  if (!localOrPartialTitle && !exactTitle && !relevantOffer && !consistentCover) {
    return review('The retrieved item lacks corroborating title, listing, or cover evidence.');
  }

  const differentEditionReferences = new Set(imageEvidence
    .filter(({ visual }) => visual.edition === 'different_visible')
    .map(({ referenceListingId }) => referenceListingId));
  const editionOffers = citedOffers.filter((offer) => offer && !differentEditionReferences.has(offer.id));
  const edition = conflictingLabels ? null : supportedEdition(decision.edition, listing, item, editionOffers, visibleLabels);
  if (item.is_version && !edition && !exactTitle) {
    return review('The evidence does not distinguish the proposed catalog edition.');
  }
  return {
    status: decision.status,
    itemId: item.id,
    edition,
    listingIds: [...new Set(decision.listingIds)],
    notes: decision.edition && !edition ? 'The evidence supports the catalog item and leaves its edition uncertain.' : decision.notes
  };
}

function supportedEdition(
  label: string | null,
  listing: CatalogMatchListing,
  item: CatalogMatchItem,
  offers: Array<LinkedCatalogListing | undefined>,
  visibleLabels: string[]
): string | null {
  const normalized = normalizeEditionLabel(label);
  if (!normalized) return null;
  if (visibleLabels.includes(normalized)) return label;
  if (!includesPhrase(listing.title, normalized)) return null;
  const supported = offers.some((offer) => offer && includesPhrase(offer.title, normalized))
    || (item.is_version && (includesPhrase(item.title, normalized) || includesPhrase(item.title_es, normalized)));
  return supported ? label : null;
}

function isExactTitle(title: string, item: CatalogMatchItem): boolean {
  const variants = normalizeTitleVariants(title);
  return [item.title, item.title_es].some((name) => normalizeTitleVariants(name).some((variant) => variants.includes(variant)));
}

function matchingListingTitles(title: string, offerTitle: string): boolean {
  const comparable = (value: string) => normalizeTitleVariants(value)
    .map((variant) => variant.replace(/ (?:edition|edicion)$/, ''));
  const incoming = comparable(title);
  return comparable(offerTitle).some((variant) => incoming.includes(variant));
}

function normalizeEditionLabel(label: string | null): string {
  return normalizeTitle(label ?? '').replace(/^(?:edition|edicion) | (?:edition|edicion)$/g, '');
}

function includesPhrase(title: string, phrase: string): boolean {
  return ` ${normalizeTitle(title)} `.includes(` ${phrase} `);
}

function review(notes: string): MatchDecision {
  return { status: 'needs_review', itemId: null, edition: null, listingIds: [], notes };
}

function actionKey(action: ToolAction): string {
  switch (action.action) {
    case 'search_catalog': return `${action.action}:${normalizeTitle(action.query)}`;
    case 'search_linked_listings': return `${action.action}:${action.itemId}:${normalizeTitle(action.query)}`;
    case 'get_catalog_item': return `${action.action}:${action.itemId}`;
    case 'compare_images': return `${action.action}:${action.itemId}:${action.referenceListingId}`;
  }
}

function parseAction(value: unknown): AgentAction {
  const data = record(value);
  switch (data.action) {
    case 'search_catalog':
      return { action: 'search_catalog', query: queryField(data.query) };
    case 'search_linked_listings':
      return { action: 'search_linked_listings', query: queryField(data.query), itemId: optionalId(data.itemId) };
    case 'get_catalog_item':
      return { action: 'get_catalog_item', itemId: requiredId(data.itemId) };
    case 'compare_images':
      return { action: 'compare_images', itemId: requiredId(data.itemId), referenceListingId: optionalId(data.referenceListingId) };
    case 'finish': {
      const { status, listingIds } = data;
      if (status !== 'match' && status !== 'needs_review' && status !== 'no_match') break;
      if (!Array.isArray(listingIds) || listingIds.length > 6) break;
      return { action: 'finish', status, itemId: optionalId(data.itemId), edition: optionalText(data.edition, 120),
        listingIds: listingIds.map(requiredId), notes: requiredText(data.notes, 800) };
    }
  }
  throw new Error('Invalid catalog agent action');
}

function parseVision(value: unknown): VisionDecision {
  const { product, edition, editionLabel, notes } = record(value);
  if ((product !== 'consistent' && product !== 'conflict' && product !== 'inconclusive')
    || (edition !== 'same_visible' && edition !== 'different_visible' && edition !== 'inconclusive')) {
    throw new Error('Invalid visual verdict');
  }
  const label = optionalText(editionLabel, 120);
  if (edition === 'same_visible' && (!label || product !== 'consistent')) throw new Error('Inconsistent visual evidence');
  return { product, edition, editionLabel: label, notes: requiredText(notes, 500) };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected model JSON object');
  return value as Record<string, unknown>;
}

function queryField(value: unknown): string {
  const query = requiredText(value, 240);
  if (!normalizeTitle(query)) throw new Error('Empty catalog search');
  return query;
}

function requiredText(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid text field');
  return value.trim();
}

function optionalText(value: unknown, max: number): string | null {
  return value == null ? null : requiredText(value, max);
}

function requiredId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid evidence ID');
  return value;
}

function optionalId(value: unknown): number | null {
  return value == null ? null : requiredId(value);
}

async function waitFor<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
