/**
 * Kroger Public API adapter — https://developer.kroger.com
 *
 * The Kroger Co. runs Kroger, Fred Meyer, QFC, Ralphs, King Soopers, Smith's, Fry's,
 * Dillons, Harris Teeter, Mariano's, Pick 'n Save, Food 4 Less, City Market and more,
 * so one free client id covers a large share of US grocery.
 *
 * This is the only source in the app that returns a REAL AISLE. `data[].aisleLocations[]`
 * is planogram data — the shelf the item is actually on in that specific store. When it
 * is present the row is marked `aisleIsReal: true` and sourced 'live'. When it is absent
 * the aisle falls back to the modelled placement and `aisleIsReal` stays false, even
 * though the price is live.
 *
 * SHAPE VERIFICATION (developer.kroger.com renders client-side and cannot be fetched):
 *   - Verified against a real captured `/v1/products` response committed at
 *     `__fixtures__/kroger-products.json` (source: jtbricker/python-kroger-client,
 *     docs/api_responses/products.json): `data[].aisleLocations[]` with
 *     { bayNumber, description, number, numberOfFacings, sequenceNumber, side,
 *     shelfNumber, shelfPositionInBay } — every one a STRING; `items[].price.{regular,
 *     promo}` as dollar floats with promo === 0 meaning "no promo"; `items[].fulfillment.
 *     {curbside,delivery,inStore,shipToHome}`; `items[].size`; `meta.pagination`.
 *   - Verified against the community OpenAPI document at
 *     jentic-public-apis/apis/openapi/kroger.com/main/1.0.0/openapi.json: the
 *     `items[].inventory.stockLevel` enum HIGH | LOW | TEMPORARILY_OUT_OF_STOCK,
 *     the /products and /locations query parameters, and the token response.
 *   - ASSUMED, because no readable primary doc confirmed it: that `product.compact` is
 *     the exact scope string (every community client uses it), that `side` is "L"/"R",
 *     and that planogram shelves are numbered from the top down (see `shelfHeightFrom`).
 *     None of these can turn a modelled number into a number labelled real — they only
 *     decide whether a real row is described slightly wrong, and each has a fallback.
 */
import type { Category, Inventory, Product, ShelfHeight, SourceRef, Store } from '../types';
import type { Placement } from '../inventory';

export const KROGER_API_BASE = 'https://api.kroger.com/v1';
export const KROGER_TOKEN_URL = `${KROGER_API_BASE}/connect/oauth2/token`;
/** The only scope the free public tier needs; it covers /products and /locations. */
export const KROGER_SCOPE = 'product.compact';

/** How far a Kroger location may sit from our store before we refuse to call it the same shop. */
const LOCATION_MATCH_METERS = 400;
const REQUEST_TIMEOUT_MS = 4500;
/** Prices and planograms move slowly; stock does not. Short enough to stay honest. */
const ROW_TTL_MS = 3 * 60_000;
const LOCATION_TTL_MS = 12 * 60 * 60_000;
const LOCATION_MISS_TTL_MS = 30 * 60_000;

// ---------------------------------------------------------------------------
// Response shapes. Every field optional: this is other people's JSON.
// ---------------------------------------------------------------------------

export type KrogerAisleLocation = {
  bayNumber?: string;
  description?: string;
  /** The aisle as it is signed in the store, e.g. "100". */
  number?: string;
  numberOfFacings?: string;
  sequenceNumber?: string;
  /** "L" or "R". */
  side?: string;
  shelfNumber?: string;
  shelfPositionInBay?: string;
};

export type KrogerPrice = {
  regular?: number;
  promo?: number;
  regularPerUnitEstimate?: number;
  promoPerUnitEstimate?: number;
};

export type KrogerStockLevel = 'HIGH' | 'LOW' | 'TEMPORARILY_OUT_OF_STOCK';

export type KrogerItem = {
  itemId?: string;
  inventory?: { stockLevel?: KrogerStockLevel | string };
  favorite?: boolean;
  fulfillment?: { curbside?: boolean; delivery?: boolean; inStore?: boolean; shipToHome?: boolean };
  price?: KrogerPrice;
  nationalPrice?: KrogerPrice;
  size?: string;
  soldBy?: string;
};

export type KrogerProduct = {
  productId?: string;
  upc?: string;
  aisleLocations?: KrogerAisleLocation[];
  brand?: string;
  categories?: string[];
  description?: string;
  items?: KrogerItem[];
};

export type KrogerProductsResponse = {
  data?: KrogerProduct[];
  meta?: { pagination?: { start?: number; limit?: number; total?: number } };
};

export type KrogerLocation = {
  locationId?: string;
  chain?: string;
  name?: string;
  address?: { addressLine1?: string; city?: string; state?: string; zipCode?: string };
  geolocation?: { latitude?: number; longitude?: number; latLng?: string };
  phone?: string;
};

export type KrogerLocationsResponse = { data?: KrogerLocation[] };

export type KrogerTokenResponse = {
  access_token?: string;
  expires_in?: number;
  token_type?: string;
};

// ---------------------------------------------------------------------------
// Which shops this adapter is allowed to speak for
// ---------------------------------------------------------------------------

/**
 * Kroger Co. banners, normalized. Written out in full where a short prefix would
 * collide with an unrelated chain — "payless" alone would swallow PayLess ShoeSource.
 */
const KROGER_BANNERS = [
  'kroger', 'fredmeyer', 'qfc', 'qualityfoodcenters', 'ralphs', 'kingsoopers',
  'smithsfoodanddrug', 'smiths', 'frysfoodanddrug', 'frysfood', 'dillons',
  'harristeeter', 'marianos', 'picknsave', 'metromarket', 'food4less', 'foodsco',
  'citymarket', 'gerbes', 'bakers', 'jayc', 'paylesssupermarket', 'rulerfoods', 'owens',
];

const normalizeBrand = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

/** True when this name is a Kroger Co. banner. Conservative: unknown names are not Kroger. */
export function isKrogerBanner(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = normalizeBrand(name);
  if (!normalized) return false;
  return KROGER_BANNERS.some((banner) => normalized.startsWith(normalizeBrand(banner)));
}

/** Things a supermarket does not shelve. Skipping them saves a request that would miss. */
const KROGER_WONT_HAVE: Category[] = ['electronics', 'hardware', 'auto', 'apparel', 'sporting'];

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const env = (key: string): string | undefined => {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const value = process.env[key];
  return value && value.trim() ? value.trim() : undefined;
};

export type KrogerCredentials = { clientId: string; clientSecret: string };

export function krogerCredentials(): KrogerCredentials | null {
  const clientId = env('KROGER_CLIENT_ID');
  const clientSecret = env('KROGER_CLIENT_SECRET');
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export const krogerConfigured = (): boolean => krogerCredentials() !== null;

/** No key, wrong chain or wrong aisle of the world — decided without touching the network. */
export function krogerCanAnswer(store: Store, product: Product): boolean {
  if (!krogerConfigured()) return false;
  if (KROGER_WONT_HAVE.includes(product.category)) return false;
  return isKrogerBanner(store.brand)
    || isKrogerBanner(store.name)
    || isKrogerBanner(store.retailerId);
}

export const KROGER_SOURCE: SourceRef = {
  id: 'kroger',
  label: 'Kroger',
  provenance: 'live',
  url: 'https://developer.kroger.com',
};

// ---------------------------------------------------------------------------
// Pure mapping. Everything below the HTTP layer is testable with no network.
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'with', 'for', 'in', 'ct', 'pack']);

const tokenize = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));

/** A catalog placeholder, not something a retailer's search index has ever heard of. */
const GENERIC_BRANDS = new Set(['store brand', 'generic', 'store', 'any']);

export const brandIsSpecific = (brand: string): boolean => {
  const value = brand.trim().toLowerCase();
  return value.length > 0 && !GENERIC_BRANDS.has(value);
};

/**
 * What to type into `filter.term`. The size qualifier after the comma ("…, 6 ft") is
 * noise to a grocery search, and a real brand is worth more than it. "Store Brand" is
 * not a brand — sending it would search for the words.
 */
export function krogerSearchTerm(product: Product): string {
  const head = product.name.split(',')[0].trim();
  const brand = product.brand.trim();
  const useBrand = brandIsSpecific(brand) && !head.toLowerCase().includes(brand.toLowerCase());
  const term = useBrand ? `${brand} ${head}` : head;
  return term.replace(/\s+/g, ' ').trim().slice(0, 64);
}

/**
 * Every word of the product's name has to be most of the way there before a brand or
 * keyword bonus is allowed to count. Without this gate "AA Batteries" scores a pass
 * against "AAA Batteries" on the strength of the brand alone, and someone drives to a
 * shop for the wrong cell.
 */
const MIN_TOKEN_OVERLAP = 0.6;

/**
 * How well a Kroger catalog entry matches the thing we were asked about, 0-1.
 * Deliberately strict: quoting the wrong item's price and aisle to someone standing
 * in a parking lot is worse than saying "estimated".
 */
export function scoreKrogerMatch(candidate: KrogerProduct, product: Product): number {
  const description = candidate.description ?? '';
  if (!description) return 0;
  const haystack = new Set(tokenize(`${candidate.brand ?? ''} ${description}`));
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
  if (product.keywords.some((keyword) => tokenize(keyword).every((word) => haystack.has(word)))) {
    score += 0.1;
  }
  return Math.min(1, score);
}

/** Best candidate, or null when nothing clears the bar. First hit wins a tie, so this is stable. */
export function pickKrogerMatch(
  candidates: KrogerProduct[],
  product: Product,
  minScore = 0.6,
): KrogerProduct | null {
  let best: KrogerProduct | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    if (!candidate.items?.length) continue;
    const score = scoreKrogerMatch(candidate, product);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return bestScore >= minScore ? best : null;
}

/** "L" → left, "R" → right. Anything else is not a side and does not get invented. */
export function sideFrom(raw: string | undefined): 'left' | 'right' | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'l' || value === 'left') return 'left';
  if (value === 'r' || value === 'right') return 'right';
  return null;
}

/**
 * Kroger's `shelfNumber` is a planogram row index. Planogram software numbers rows the
 * way you read a shelf — top down — so 1 is the top shelf. Four rows is the useful
 * resolution for "reach up / bend down", so anything past 4 is the bottom shelf.
 * If this assumption is backwards it mislabels a shelf height; it cannot mislabel an aisle.
 */
export function shelfHeightFrom(raw: string | undefined): ShelfHeight | null {
  const n = Number.parseInt((raw ?? '').trim(), 10);
  if (!Number.isFinite(n) || n < 1) return null;
  if (n === 1) return 'top';
  if (n === 2) return 'eye';
  if (n === 3) return 'waist';
  return 'bottom';
}

/**
 * An item can be planogrammed into several bays. The one with the most facings is its
 * home; the others are secondary displays. Ties keep the first, so this is deterministic.
 */
export function primaryAisleLocation(
  locations: KrogerAisleLocation[] | undefined,
): KrogerAisleLocation | null {
  if (!locations?.length) return null;
  let best: KrogerAisleLocation | null = null;
  let bestFacings = -1;
  for (const location of locations) {
    if (!location) continue;
    const facings = Number.parseInt(location.numberOfFacings ?? '', 10);
    const value = Number.isFinite(facings) ? facings : 0;
    if (value > bestFacings) {
      best = location;
      bestFacings = value;
    }
  }
  return best;
}

/** The item on a product that actually carries a price; falls back to the first one. */
export function pricedItem(product: KrogerProduct): KrogerItem | null {
  const items = product.items ?? [];
  return items.find((item) => (item.price?.regular ?? 0) > 0 || (item.price?.promo ?? 0) > 0)
    ?? items[0]
    ?? null;
}

const dollarsToCents = (dollars: number) => Math.round(dollars * 100);

/**
 * Stock level → a quantity our `stockLevel()` buckets back into the same word.
 * These are BUCKET PROXIES, not counts: Kroger does not publish unit counts and this
 * number must never be rendered as one.
 */
export function quantityFrom(item: KrogerItem): number {
  const level = (item.inventory?.stockLevel ?? '').toUpperCase();
  if (level === 'HIGH') return 14;
  if (level === 'LOW') return 3;
  if (level === 'TEMPORARILY_OUT_OF_STOCK') return 0;
  // No inventory block on the compact tier. `fulfillment.inStore` is scoped to the
  // location we filtered by, so it is the next best per-store signal.
  if (item.fulfillment?.inStore === true) return 10;
  if (item.fulfillment?.inStore === false) return 0;
  return 0;
}

export type KrogerRowInput = {
  store: Store;
  product: Product;
  match: KrogerProduct;
  locationId: string;
  /** Modelled shelf position. Fills the fields Kroger does not publish, and only those. */
  placement: Placement;
  fetchedAt: string;
};

/**
 * Kroger product → one Inventory row. Pure: no clock, no network, no randomness.
 *
 * Returns null when the payload carries no price. A row with a live aisle and a guessed
 * price would have to lie in one direction or the other about its provenance, and the
 * modelled row is a better answer than a half-true one.
 */
export function krogerRowFrom(input: KrogerRowInput): Inventory | null {
  const { store, product, match, locationId, placement, fetchedAt } = input;

  const item = pricedItem(match);
  if (!item) return null;

  const regular = item.price?.regular;
  const promo = item.price?.promo;
  const hasRegular = typeof regular === 'number' && Number.isFinite(regular) && regular > 0;
  const hasPromo = typeof promo === 'number' && Number.isFinite(promo) && promo > 0;
  if (!hasRegular && !hasPromo) return null;

  const onSale = hasPromo && (!hasRegular || (promo as number) < (regular as number));
  const priceCents = dollarsToCents(onSale ? (promo as number) : (regular as number));
  const wasPriceCents = onSale && hasRegular ? dollarsToCents(regular as number) : undefined;
  if (priceCents <= 0) return null;

  const aisleLocation = primaryAisleLocation(match.aisleLocations);
  const aisleCode = (aisleLocation?.number ?? '').trim() || (aisleLocation?.description ?? '').trim();
  const aisleIsReal = Boolean(aisleLocation && aisleCode);

  // The pack size Kroger priced. It belongs to the row rather than to the catalog
  // record: the shop may shelve the 12-count where we hold the 8, and the size next to
  // a live price has to be the size that price is for.
  const size = (item.size ?? '').trim();

  return {
    storeId: store.id,
    productId: product.id,
    quantity: quantityFrom(item),
    priceCents,
    wasPriceCents,
    size: size && size.length <= 24 ? size : undefined,
    aisle: aisleIsReal ? aisleCode : placement.aisle,
    // Routing still walks our floorplan: Kroger publishes which aisle, not its geometry.
    fixtureId: placement.fixtureId,
    bay: placement.bay,
    side: sideFrom(aisleLocation?.side) ?? placement.side,
    shelf: shelfHeightFrom(aisleLocation?.shelfNumber) ?? placement.shelf,
    checkedMinutesAgo: 0,
    source: {
      ...KROGER_SOURCE,
      label: store.brand?.trim() || KROGER_SOURCE.label,
      fetchedAt,
      url: `https://www.kroger.com/search?query=${encodeURIComponent(match.description ?? product.name)}&searchType=natural&fulfillment=ais&storeId=${encodeURIComponent(locationId)}`,
    },
    aisleIsReal,
  };
}

/** Meters between two points. Local copy so the adapter has no reason to import the engine. */
function metersBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/**
 * The Kroger location that IS this store, or null. Never "close enough": attaching one
 * shop's planogram to another shop's row is the worst bug this file could have.
 */
export function nearestKrogerLocation(
  locations: KrogerLocation[],
  store: { lat: number; lng: number },
  toleranceMeters = LOCATION_MATCH_METERS,
): KrogerLocation | null {
  let best: KrogerLocation | null = null;
  let bestMeters = Infinity;
  for (const location of locations) {
    const lat = location.geolocation?.latitude;
    const lng = location.geolocation?.longitude;
    if (!location.locationId || typeof lat !== 'number' || typeof lng !== 'number') continue;
    const meters = metersBetween(store, { lat, lng });
    if (meters < bestMeters) {
      best = location;
      bestMeters = meters;
    }
  }
  return best && bestMeters <= toleranceMeters ? best : null;
}

// ---------------------------------------------------------------------------
// HTTP. Thin on purpose — every decision above this line is already tested.
// ---------------------------------------------------------------------------

/** HTTP Basic credentials. `btoa` is global in every runtime this ships to. */
const basicAuth = (id: string, secret: string): string => btoa(`${id}:${secret}`);

let tokenCache: { value: string; expiresAt: number } | null = null;
let tokenInFlight: Promise<string | null> | null = null;

/** Cached client-credentials token, refreshed a minute before Kroger expires it. */
export async function krogerAccessToken(now = Date.now()): Promise<string | null> {
  if (tokenCache && tokenCache.expiresAt > now) return tokenCache.value;
  if (tokenInFlight) return tokenInFlight;

  const credentials = krogerCredentials();
  if (!credentials) return null;

  tokenInFlight = (async () => {
    try {
      const response = await fetch(KROGER_TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth(credentials.clientId, credentials.clientSecret)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: KROGER_SCOPE }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as KrogerTokenResponse;
      if (!body.access_token) return null;
      const lifetime = (body.expires_in ?? 1800) * 1000;
      tokenCache = { value: body.access_token, expiresAt: Date.now() + lifetime - 60_000 };
      return tokenCache.value;
    } catch {
      return null;
    } finally {
      tokenInFlight = null;
    }
  })();

  return tokenInFlight;
}

async function krogerGet<T>(path: string, params: Record<string, string>): Promise<T | null> {
  const token = await krogerAccessToken();
  if (!token) return null;
  const url = new URL(`${KROGER_API_BASE}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      // A 401 usually means the cached token was revoked early. Drop it and let the
      // next call mint a new one rather than failing forever.
      if (response.status === 401) tokenCache = null;
      return null;
    }
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export async function krogerLocationsNear(
  coords: { lat: number; lng: number },
  radiusInMiles = 1,
  limit = 20,
): Promise<KrogerLocation[]> {
  const body = await krogerGet<KrogerLocationsResponse>('/locations', {
    'filter.lat.near': coords.lat.toFixed(6),
    'filter.lon.near': coords.lng.toFixed(6),
    'filter.radiusInMiles': String(radiusInMiles),
    'filter.limit': String(limit),
  });
  return body?.data ?? [];
}

export async function krogerSearchProducts(
  term: string,
  locationId: string,
  limit = 12,
): Promise<KrogerProduct[]> {
  const body = await krogerGet<KrogerProductsResponse>('/products', {
    'filter.term': term,
    'filter.locationId': locationId,
    'filter.limit': String(limit),
  });
  return body?.data ?? [];
}

const locationCache = new Map<string, { value: string | null; expiresAt: number }>();

/** Store → Kroger locationId, cached. Null means "we could not prove it is this shop". */
export async function krogerLocationIdFor(store: Store): Promise<string | null> {
  const cached = locationCache.get(store.id);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const locations = await krogerLocationsNear(store, 1, 20);
  const match = nearestKrogerLocation(locations, store);
  const value = match?.locationId ?? null;
  locationCache.set(store.id, {
    value,
    expiresAt: Date.now() + (value ? LOCATION_TTL_MS : LOCATION_MISS_TTL_MS),
  });
  return value;
}

const rowCache = new Map<string, { row: Inventory; fetchedAtMs: number }>();
const rowInFlight = new Map<string, Promise<Inventory | null>>();

/**
 * One live row, or null if this adapter cannot answer for this store and product —
 * in which case the caller falls back to the model AND to the model's SourceRef.
 */
export async function krogerInventory(
  store: Store,
  product: Product,
  placement: Placement,
): Promise<Inventory | null> {
  if (!krogerCanAnswer(store, product)) return null;

  const key = `${store.id}:${product.id}`;
  const cached = rowCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < ROW_TTL_MS) {
    // Report the row's real age rather than pretending it was just fetched.
    return { ...cached.row, checkedMinutesAgo: Math.round((Date.now() - cached.fetchedAtMs) / 60_000) };
  }

  const pending = rowInFlight.get(key);
  if (pending) return pending;

  const request = (async (): Promise<Inventory | null> => {
    try {
      const locationId = await krogerLocationIdFor(store);
      if (!locationId) return null;

      const candidates = await krogerSearchProducts(krogerSearchTerm(product), locationId);
      const match = pickKrogerMatch(candidates, product);
      if (!match) return null;

      const row = krogerRowFrom({
        store,
        product,
        match,
        locationId,
        placement,
        fetchedAt: new Date().toISOString(),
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

/** Drops every cache. For the probe script and tests; nothing in the app calls it. */
export function resetKrogerCaches(): void {
  tokenCache = null;
  tokenInFlight = null;
  locationCache.clear();
  rowCache.clear();
  rowInFlight.clear();
}
