/**
 * Best Buy Developer API adapter — https://developer.bestbuy.com
 *
 * Covers the half of this app's job that a supermarket cannot: chargers, cables, HDMI,
 * batteries, the thing that died in the car. A free key, no OAuth — the key rides along
 * as a query parameter.
 *
 * Best Buy publishes price and per-store availability but NOT a planogram, so a Best Buy
 * row always carries `aisleIsReal: false`: the price and the "is it on the shelf" are
 * real, the position inside the store is modelled. Those are different claims and the
 * type keeps them apart.
 *
 * SHAPE VERIFICATION — read off the static documentation at
 * https://bestbuyapis.github.io/api-documentation/ (developer.bestbuy.com itself renders
 * client-side):
 *   - Products search `GET /v1/products(search=a&search=b)?format=json&show=…&apiKey=`,
 *     enveloped as { from, to, total, currentPage, totalPages, queryTime, totalTime,
 *     partial, canonicalUrl, products: [...] }. Keyword search covers name, manufacturer,
 *     shortDescription, longDescription, features.feature and details.value; multiple
 *     terms are ANDed with "&", ORed with "|".
 *   - Product attributes `sku`, `name`, `salePrice`, `regularPrice`, `onSale`,
 *     `inStoreAvailability`, `inStoreAvailabilityUpdateDate`, `inStorePickup`, `upc`,
 *     `manufacturer`, `modelNumber`, `categoryPath`.
 *   - Stores `GET /v1/stores(area(lat,lng,miles))?format=json&show=storeId,name,lat,lng…`
 *     with attributes storeId, storeType, name, longName, lat, lng, postalCode, distance.
 *   - In-store availability `GET /v1/products/{sku}/stores.json?postalCode=55423&apiKey=`
 *     → { ispuEligible, stores: [{ storeID, name, address, city, state, postalCode,
 *     storeType, minPickupHours, lowStock, distance }] }. Note `storeID` here against
 *     `storeId` on the Stores API — the docs spell it both ways and so does the payload.
 *     The docs are explicit that "Stores not returned do not have that product in stock",
 *     which is what lets an absence be reported as a live "out" rather than a shrug.
 *   - ASSUMED: that the same endpoint accepts `storeId=` as well as `postalCode=` (the
 *     docs say you may search "either on postalCode or based on storeId" but only show
 *     the postalCode example). `bestBuyAvailability` sends whichever it was given, and a
 *     rejected request falls back to the modelled row like any other failure.
 */
import type { Category, Inventory, Product, SourceRef, Store } from '../types';
import type { Placement } from '../inventory';

export const BESTBUY_API_BASE = 'https://api.bestbuy.com/v1';

/** How far a Best Buy store may sit from ours before we refuse to call it the same shop. */
const STORE_MATCH_METERS = 400;
const REQUEST_TIMEOUT_MS = 4500;
const ROW_TTL_MS = 3 * 60_000;
const STORE_TTL_MS = 12 * 60 * 60_000;
const STORE_MISS_TTL_MS = 30 * 60_000;

/** Attributes worth asking for. `show` keeps the payload small and the quota happy. */
const PRODUCT_FIELDS = [
  'sku', 'name', 'manufacturer', 'modelNumber', 'upc', 'salePrice', 'regularPrice',
  'onSale', 'inStoreAvailability', 'inStoreAvailabilityUpdateDate', 'inStorePickup', 'url',
].join(',');

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

export type BestBuyProduct = {
  sku?: number;
  name?: string;
  manufacturer?: string;
  modelNumber?: string;
  upc?: string;
  salePrice?: number;
  regularPrice?: number;
  onSale?: boolean;
  inStoreAvailability?: boolean;
  /** ISO-ish timestamp of the last availability refresh, e.g. "2026-09-10T12:04:00". */
  inStoreAvailabilityUpdateDate?: string;
  inStorePickup?: boolean;
  url?: string;
};

export type BestBuyProductsResponse = {
  from?: number;
  to?: number;
  total?: number;
  currentPage?: number;
  totalPages?: number;
  partial?: boolean;
  products?: BestBuyProduct[];
};

export type BestBuyStore = {
  storeId?: number;
  storeType?: string;
  name?: string;
  longName?: string;
  lat?: number;
  lng?: number;
  postalCode?: string;
  distance?: number;
};

export type BestBuyStoresResponse = { total?: number; stores?: BestBuyStore[] };

export type BestBuyAvailabilityStore = {
  /** Capitalised differently from the Stores API. Both spellings are read. */
  storeID?: string | number;
  storeId?: string | number;
  name?: string;
  address?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  storeType?: string;
  minPickupHours?: number | null;
  lowStock?: boolean;
  distance?: number;
};

export type BestBuyAvailabilityResponse = {
  ispuEligible?: boolean;
  stores?: BestBuyAvailabilityStore[];
};

// ---------------------------------------------------------------------------
// Which shops this adapter is allowed to speak for
// ---------------------------------------------------------------------------

const normalizeBrand = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export function isBestBuyBanner(name: string | undefined): boolean {
  if (!name) return false;
  return normalizeBrand(name).startsWith('bestbuy');
}

/** What a Best Buy actually shelves, in our category vocabulary. */
const BESTBUY_CARRIES: Category[] = [
  'electronics', 'electronics-accessories', 'office', 'toys', 'household',
];

const env = (key: string): string | undefined => {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const value = process.env[key];
  return value && value.trim() ? value.trim() : undefined;
};

export const bestBuyApiKey = (): string | null => env('BESTBUY_API_KEY') ?? null;

export const bestBuyConfigured = (): boolean => bestBuyApiKey() !== null;

/** Decided without touching the network. */
export function bestBuyCanAnswer(store: Store, product: Product): boolean {
  if (!bestBuyConfigured()) return false;
  if (!BESTBUY_CARRIES.includes(product.category)) return false;
  return isBestBuyBanner(store.brand)
    || isBestBuyBanner(store.name)
    || isBestBuyBanner(store.retailerId);
}

const BESTBUY_SOURCE: Omit<SourceRef, 'provenance'> = {
  id: 'bestbuy',
  label: 'Best Buy',
  url: 'https://developer.bestbuy.com',
};

// ---------------------------------------------------------------------------
// Pure mapping
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'with', 'for', 'in', 'ct', 'pack']);

const tokenize = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));

/** A catalog placeholder, not a manufacturer Best Buy indexes. */
const GENERIC_BRANDS = new Set(['store brand', 'generic', 'store', 'any']);

export const brandIsSpecific = (brand: string): boolean => {
  const value = brand.trim().toLowerCase();
  return value.length > 0 && !GENERIC_BRANDS.has(value);
};

/**
 * Keyword search terms, ANDed. Best Buy treats a space inside one term as an OR, so a
 * phrase has to arrive as separate `search=` parameters.
 */
export function bestBuySearchTerms(product: Product): string[] {
  const head = product.name.split(',')[0];
  const brand = brandIsSpecific(product.brand) ? product.brand : '';
  const words = tokenize(`${brand} ${head}`);
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const word of words) {
    if (seen.has(word)) continue;
    seen.add(word);
    terms.push(word);
    if (terms.length === 6) break; // long AND chains find nothing
  }
  return terms;
}

/** Bonuses may separate two plausible matches; they may not rescue an implausible one. */
const MIN_TOKEN_OVERLAP = 0.6;

/** 0-1, same strictness as the Kroger matcher and for the same reason. */
export function scoreBestBuyMatch(candidate: BestBuyProduct, product: Product): number {
  const name = candidate.name ?? '';
  if (!name) return 0;
  const haystack = new Set(tokenize(`${candidate.manufacturer ?? ''} ${name}`));
  if (!haystack.size) return 0;

  const wanted = tokenize(product.name.split(',')[0]);
  if (!wanted.length) return 0;
  const hits = wanted.filter((word) => haystack.has(word)).length;
  const overlap = hits / wanted.length;
  if (overlap < MIN_TOKEN_OVERLAP) return 0;
  let score = overlap;

  if (brandIsSpecific(product.brand) && tokenize(product.brand).every((w) => haystack.has(w))) {
    score += 0.15;
  }
  if (product.size && tokenize(product.size).every((word) => haystack.has(word))) score += 0.1;
  return Math.min(1, score);
}

export function pickBestBuyMatch(
  candidates: BestBuyProduct[],
  product: Product,
  minScore = 0.6,
): BestBuyProduct | null {
  let best: BestBuyProduct | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const price = candidate.salePrice ?? candidate.regularPrice ?? 0;
    if (!(price > 0)) continue;
    const score = scoreBestBuyMatch(candidate, product);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return bestScore >= minScore ? best : null;
}

const idsMatch = (a: string | number | undefined, b: string | number | null): boolean =>
  a !== undefined && b !== null && String(a).trim() === String(b).trim();

/** Is our store in the list of stores that hold this SKU? */
export function holdsSku(
  availability: BestBuyAvailabilityResponse,
  storeId: string | number | null,
): BestBuyAvailabilityStore | null {
  if (storeId === null) return null;
  for (const entry of availability.stores ?? []) {
    if (idsMatch(entry.storeID, storeId) || idsMatch(entry.storeId, storeId)) return entry;
  }
  return null;
}

const dollarsToCents = (dollars: number) => Math.round(dollars * 100);

const WEEK_IN_MINUTES = 7 * 24 * 60;

/** Minutes between an availability timestamp and now, clamped to something sayable. */
export function minutesSince(timestamp: string | undefined, nowMs: number): number | null {
  if (!timestamp) return null;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return null;
  const minutes = Math.round((nowMs - parsed) / 60_000);
  if (minutes < 0) return 0;
  return Math.min(minutes, WEEK_IN_MINUTES);
}

export type BestBuyRowInput = {
  store: Store;
  product: Product;
  match: BestBuyProduct;
  /**
   * The per-store availability answer, when we could prove which Best Buy this is.
   * Null means we only have catalog-level truth, and the row says so.
   */
  availability: BestBuyAvailabilityResponse | null;
  storeId: string | number | null;
  placement: Placement;
  fetchedAt: string;
  nowMs: number;
};

/**
 * Best Buy product → one Inventory row. Pure.
 *
 * Two provenances come out of here and they are not interchangeable:
 *   'live'     — we resolved this exact store and asked Best Buy whether that store has
 *                the SKU. An absence from the response is a real "out of stock".
 *   'reported' — real Best Buy price and a real "sold in stores" flag, but not scoped to
 *                this building. Never rendered as if someone checked this shelf.
 * `aisleIsReal` is false either way: Best Buy publishes no planogram.
 */
export function bestBuyRowFrom(input: BestBuyRowInput): Inventory | null {
  const { store, product, match, availability, storeId, placement, fetchedAt, nowMs } = input;

  const sale = match.salePrice;
  const regular = match.regularPrice;
  const priceDollars = typeof sale === 'number' && sale > 0 ? sale : regular;
  if (typeof priceDollars !== 'number' || !(priceDollars > 0)) return null;

  const priceCents = dollarsToCents(priceDollars);
  const wasPriceCents =
    typeof regular === 'number' && regular > priceDollars ? dollarsToCents(regular) : undefined;

  const perStore = availability && storeId !== null;
  const entry = perStore ? holdsSku(availability, storeId) : null;

  // Bucket proxies, not counts — Best Buy publishes "has it" and "running low", never a
  // number. Nothing may render this as a unit count.
  let quantity: number;
  if (perStore) {
    quantity = entry ? (entry.lowStock ? 3 : 12) : 0;
  } else {
    quantity = match.inStoreAvailability === false ? 0 : 8;
  }

  const checkedMinutesAgo = perStore
    ? 0
    : minutesSince(match.inStoreAvailabilityUpdateDate, nowMs) ?? 0;

  return {
    storeId: store.id,
    productId: product.id,
    quantity,
    priceCents,
    wasPriceCents,
    // Best Buy sells no planogram, so the position is the modelled one, and says so.
    aisle: placement.aisle,
    fixtureId: placement.fixtureId,
    bay: placement.bay,
    side: placement.side,
    shelf: placement.shelf,
    checkedMinutesAgo,
    source: {
      ...BESTBUY_SOURCE,
      provenance: perStore ? 'live' : 'reported',
      fetchedAt,
      url: match.url || BESTBUY_SOURCE.url,
    },
    aisleIsReal: false,
  };
}

function metersBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** The Best Buy that IS this store, or null. Same rule as Kroger: prove it or drop it. */
export function nearestBestBuyStore(
  stores: BestBuyStore[],
  store: { lat: number; lng: number },
  toleranceMeters = STORE_MATCH_METERS,
): BestBuyStore | null {
  let best: BestBuyStore | null = null;
  let bestMeters = Infinity;
  for (const candidate of stores) {
    if (candidate.storeId === undefined) continue;
    if (typeof candidate.lat !== 'number' || typeof candidate.lng !== 'number') continue;
    const meters = metersBetween(store, { lat: candidate.lat, lng: candidate.lng });
    if (meters < bestMeters) {
      best = candidate;
      bestMeters = meters;
    }
  }
  return best && bestMeters <= toleranceMeters ? best : null;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function bestBuyGet<T>(path: string, params: Record<string, string>): Promise<T | null> {
  const apiKey = bestBuyApiKey();
  if (!apiKey) return null;
  // The filter lives in the PATH, in parentheses, so this cannot be built with
  // URLSearchParams alone — the query string is only for apiKey/format/show/pageSize.
  const query = new URLSearchParams({ format: 'json', ...params, apiKey });
  try {
    const response = await fetch(`${BESTBUY_API_BASE}${path}?${query.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export async function bestBuySearchProducts(
  terms: string[],
  pageSize = 10,
): Promise<BestBuyProduct[]> {
  if (!terms.length) return [];
  const filter = terms.map((term) => `search=${encodeURIComponent(term)}`).join('&');
  const body = await bestBuyGet<BestBuyProductsResponse>(`/products(${filter})`, {
    show: PRODUCT_FIELDS,
    pageSize: String(pageSize),
  });
  return body?.products ?? [];
}

export async function bestBuyStoresNear(
  coords: { lat: number; lng: number },
  miles = 2,
  pageSize = 25,
): Promise<BestBuyStore[]> {
  const area = `area(${coords.lat.toFixed(6)},${coords.lng.toFixed(6)},${miles})`;
  const body = await bestBuyGet<BestBuyStoresResponse>(`/stores(${area})`, {
    show: 'storeId,storeType,name,longName,lat,lng,postalCode,distance',
    pageSize: String(pageSize),
  });
  return body?.stores ?? [];
}

/** Near-real-time per-store stock for one SKU. */
export async function bestBuyAvailability(
  sku: number | string,
  where: { storeId?: string | number; postalCode?: string },
): Promise<BestBuyAvailabilityResponse | null> {
  const params: Record<string, string> = {};
  if (where.storeId !== undefined) params.storeId = String(where.storeId);
  else if (where.postalCode) params.postalCode = where.postalCode;
  else return null;
  return bestBuyGet<BestBuyAvailabilityResponse>(`/products/${sku}/stores.json`, params);
}

const storeCache = new Map<string, { value: number | null; expiresAt: number }>();

/** Store → Best Buy storeId, cached. Null means we could not prove it is this shop. */
export async function bestBuyStoreIdFor(store: Store): Promise<number | null> {
  const cached = storeCache.get(store.id);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const stores = await bestBuyStoresNear(store, 2, 25);
  const match = nearestBestBuyStore(stores, store);
  const value = match?.storeId ?? null;
  storeCache.set(store.id, {
    value,
    expiresAt: Date.now() + (value !== null ? STORE_TTL_MS : STORE_MISS_TTL_MS),
  });
  return value;
}

const rowCache = new Map<string, { row: Inventory; fetchedAtMs: number }>();
const rowInFlight = new Map<string, Promise<Inventory | null>>();

export async function bestBuyInventory(
  store: Store,
  product: Product,
  placement: Placement,
): Promise<Inventory | null> {
  if (!bestBuyCanAnswer(store, product)) return null;

  const key = `${store.id}:${product.id}`;
  const cached = rowCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < ROW_TTL_MS) {
    const aged = Math.round((Date.now() - cached.fetchedAtMs) / 60_000);
    return { ...cached.row, checkedMinutesAgo: cached.row.checkedMinutesAgo + aged };
  }

  const pending = rowInFlight.get(key);
  if (pending) return pending;

  const request = (async (): Promise<Inventory | null> => {
    try {
      const candidates = await bestBuySearchProducts(bestBuySearchTerms(product));
      const match = pickBestBuyMatch(candidates, product);
      if (!match?.sku) return null;

      const storeId = await bestBuyStoreIdFor(store);
      const availability = storeId === null ? null : await bestBuyAvailability(match.sku, { storeId });

      const row = bestBuyRowFrom({
        store,
        product,
        match,
        availability,
        storeId,
        placement,
        fetchedAt: new Date().toISOString(),
        nowMs: Date.now(),
      });
      if (row) rowCache.set(key, { row, fetchedAtMs: Date.now() });
      return row;
    } catch {
      return null;
    } finally {
      rowInFlight.delete(key);
    }
  })();

  rowInFlight.set(key, request);
  return request;
}

/** Drops every cache. For the probe script and tests. */
export function resetBestBuyCaches(): void {
  storeCache.clear();
  rowCache.clear();
  rowInFlight.clear();
}
