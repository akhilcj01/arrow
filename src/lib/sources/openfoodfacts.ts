import type { Category, Product, SourceRef } from '../types';

/**
 * Open Food Facts — the grocery half of the catalog.
 *
 * Free, no key, ODbL. It covers PACKAGED FOOD AND DRINK and almost nothing else. There
 * are no chargers, no light bulbs and no poster board in this database, so everything
 * non-grocery has to keep coming from the curated catalog in `catalog.ts`. That boundary
 * is real; do not paper over it.
 *
 * What OFF gives us that a hand-written catalog never could: real brands, real pack
 * sizes, real barcodes, and a real product photograph — which is what finally replaces
 * an emoji standing in for product imagery.
 *
 * What it does NOT give us is a price. OFF has no price field (Open Prices is a separate
 * and much sparser dataset), so `msrpCents` on anything from here is MODELLED, and says
 * so in `msrpSource`. A modelled number never gets to look like an observed one.
 *
 * Endpoints, in the order this module tries them:
 *   1. https://search.openfoodfacts.org/search               — Search-a-licious, current
 *   2. https://world.openfoodfacts.org/cgi/search.pl         — v1 search, still documented
 *   3. https://world.openfoodfacts.org/api/v2/product/{code} — exact barcode
 *
 * Measured 2026-09-10 from this machine: (1) answered every query in ~0.4s; (2) returned
 * 503 with an HTML "temporarily unavailable" page for every search, which is why it is
 * the fallback and not the primary. Neither is guaranteed, so every path in here fails
 * soft: on a timeout, a 503, an HTML body or a parse error the answer is an empty list
 * and the caller carries on with local results.
 */

export const OFF_ID = 'openfoodfacts';
const OFF_LABEL = 'Open Food Facts';

/** Product ids from this source are prefixed so `catalog.ts` can route them back here. */
export const OFF_ID_PREFIX = 'off:';

export const isOffId = (id: string): boolean => id.startsWith(OFF_ID_PREFIX);

export const offIdFor = (barcode: string): string => `${OFF_ID_PREFIX}${barcode}`;

/** The barcode inside an `off:` id, or null if this isn't one of ours. */
export function barcodeFromId(id: string): string | null {
  if (!isOffId(id)) return null;
  const code = id.slice(OFF_ID_PREFIX.length);
  return /^[0-9]{4,14}$/.test(code) ? code : null;
}

/** The page a sceptical user can open to check us. */
export const offProductUrl = (barcode: string): string =>
  `https://world.openfoodfacts.org/product/${barcode}`;

/**
 * OFF is real data about a real product, but it is community-maintained and not
 * per-store, so it is 'reported' — never 'live'.
 */
export function offSource(barcode?: string, fetchedAt?: string): SourceRef {
  return {
    id: OFF_ID,
    label: OFF_LABEL,
    provenance: 'reported',
    fetchedAt: fetchedAt ?? new Date().toISOString(),
    url: barcode ? offProductUrl(barcode) : 'https://world.openfoodfacts.org',
  };
}

/** The price on an OFF product is ours, not theirs. Say so. */
export const MODELLED_PRICE: SourceRef = {
  id: 'model',
  label: 'Estimated',
  provenance: 'estimated',
};

/**
 * OFF's usage policy requires a descriptive User-Agent and blocks generic ones.
 * Override with OFF_USER_AGENT when running this somewhere with a contact address.
 */
const USER_AGENT =
  process.env.OFF_USER_AGENT ??
  'Arrow/0.1 (in-store product availability app; https://github.com/topics/openfoodfacts)';

const SEARCH_HOST = 'https://search.openfoodfacts.org';
const WORLD_HOST = 'https://world.openfoodfacts.org';

/** Fields we ask for. Asking for fewer fields is the difference between 0.4s and 4s. */
const V1_FIELDS =
  'code,product_name,brands,quantity,product_quantity,product_quantity_unit,'
  + 'categories_tags,countries_tags,image_front_small_url';
const SEARCH_FIELDS =
  'code,product_name,brands,quantity,product_quantity,product_quantity_unit,'
  + 'categories_tags,countries_tags,image_url';

/** Results are ranked with this country first. The rest of the app is US retail. */
const DEFAULT_COUNTRY = 'en:united-states';

// ---------------------------------------------------------------------------
// Cache. Keyed by query and by barcode, with negative entries so a miss doesn't
// re-hit a struggling third party once a second.
// ---------------------------------------------------------------------------

type Entry<T> = { value: T; expires: number };

const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const BARCODE_TTL_MS = 24 * 60 * 60 * 1000;
/** A miss is cheap to retry but expensive to retry often. */
const MISS_TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 256;

const searchCache = new Map<string, Entry<Product[]>>();
const barcodeCache = new Map<string, Entry<Product | null>>();
/** Two components asking for "tortilla chips" at once is one request. */
const inflight = new Map<string, Promise<Product[]>>();

function put<T>(cache: Map<string, Entry<T>>, key: string, value: T, ttl: number): T {
  if (cache.size >= MAX_ENTRIES) {
    // Map iterates in insertion order, so the first key is the oldest write.
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, { value, expires: Date.now() + ttl });
  return value;
}

function get<T>(cache: Map<string, Entry<T>>, key: string): Entry<T> | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit;
}

export function clearOffCache(): void {
  searchCache.clear();
  barcodeCache.clear();
  inflight.clear();
  recentSearches.length = 0;
  breakerUntil = 0;
}

// ---------------------------------------------------------------------------
// Politeness. OFF publishes 10 searches/min and 100 product reads/min per IP.
// Going over gets you 503s, which is exactly what we saw while building this.
// ---------------------------------------------------------------------------

const SEARCH_LIMIT = 8;
const SEARCH_WINDOW_MS = 60_000;
const recentSearches: number[] = [];

/** Consecutive failures put the source to sleep rather than spending the request budget. */
const BREAKER_FAILURES = 3;
const BREAKER_MS = 60_000;
let consecutiveFailures = 0;
let breakerUntil = 0;

function budgetAvailable(): boolean {
  const now = Date.now();
  if (now < breakerUntil) return false;
  while (recentSearches.length && now - recentSearches[0] > SEARCH_WINDOW_MS) recentSearches.shift();
  return recentSearches.length < SEARCH_LIMIT;
}

function noteFailure(): void {
  consecutiveFailures++;
  if (consecutiveFailures >= BREAKER_FAILURES) {
    breakerUntil = Date.now() + BREAKER_MS;
    consecutiveFailures = 0;
  }
}

function noteSuccess(): void {
  consecutiveFailures = 0;
  breakerUntil = 0;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

async function fetchJson(url: string, timeoutMs: number): Promise<unknown | null> {
  if (timeoutMs <= 0) return null;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    // A throttled OFF answers 503 with a full HTML page, so the content type is the
    // only reliable tell. res.json() on that HTML throws, which we'd swallow — but by
    // then we've already downloaded it.
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') ?? '').includes('json')) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Shape normalisation. v1, Search-a-licious and v2 disagree about `brands` (string vs
// array) and about which image field they return, so everything funnels through here.
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;

const asString = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** OFF sends `product_quantity` as a number on one endpoint and a string on the other. */
const asNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(',', '.')) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

type Hit = {
  code: string;
  name: string;
  brand: string;
  /** As a contributor typed it: "144 fl oz", "20 fl. oz (591 mL)", "1,5 L". */
  quantity: string;
  /**
   * OFF's own normalisation of that string — a bare number in `product_quantity_unit`
   * (g or ml). It is the better number to price against, and it is the only pack size
   * some records carry at all, so it stands in when `quantity` is missing.
   */
  quantityValue?: number;
  quantityUnit?: string;
  categoryTags: string[];
  countries: string[];
  imageUrl?: string;
};

function toHit(raw: Raw): Hit | null {
  const code = asString(raw.code);
  const rawName = asString(raw.product_name);
  if (!code || !rawName) return null;

  // OFF names come from contributors: doubled spaces, trailing marketing ("Top quality"),
  // occasional 200-character essays. Anything that won't fit a list row is not usable.
  const name = rawName.replace(/\s+/g, ' ').replace(/[,;-]\s*$/, '');
  if (name.length < 2 || name.length > 64) return null;

  const brandField = raw.brands;
  const brands = Array.isArray(brandField)
    ? asStringArray(brandField)
    : asString(brandField).split(',');
  const brand = (brands.map((b) => b.trim()).find(Boolean) ?? '').slice(0, 32);

  const image = asString(raw.image_front_small_url) || asString(raw.image_url);

  const quantityValue = asNumber(raw.product_quantity);
  const quantityUnit = asString(raw.product_quantity_unit).toLowerCase();

  return {
    code,
    name,
    brand,
    quantity: asString(raw.quantity),
    quantityValue: quantityValue ?? undefined,
    quantityUnit: quantityUnit || undefined,
    categoryTags: asStringArray(raw.categories_tags),
    countries: asStringArray(raw.countries_tags),
    imageUrl: image.startsWith('https://images.openfoodfacts.org/') ? image : undefined,
  };
}

/**
 * Which hits surface first. OFF is a world database and the app is US retail, so a US
 * product beats a French one, and a product with a photograph beats one without —
 * a real photo is most of the point of using this source at all.
 */
function hitRank(hit: Hit, country: string): number {
  let score = 0;
  if (hit.countries.includes(country)) score += 4;
  if (hit.imageUrl) score += 3;
  if (hit.quantity || hit.quantityValue) score += 1;
  if (hit.brand) score += 1;
  // Long contributor-written names are usually the worse record of the same product.
  score -= Math.min(2, Math.floor(hit.name.length / 32));
  return score;
}

// ---------------------------------------------------------------------------
// OFF category tags -> our shelf categories. The tags are a deep tree; we only need
// to know which run of shelving the thing lives on.
// ---------------------------------------------------------------------------

const CATEGORY_RULES: { category: Category; tags: string[] }[] = [
  { category: 'baby', tags: ['baby-foods', 'baby-milks', 'infant', 'baby-drinks'] },
  { category: 'pet', tags: ['pet-food', 'cat-food', 'dog-food'] },
  {
    category: 'dairy-frozen',
    tags: ['dairies', 'milks', 'cheeses', 'yogurts', 'butters', 'creams', 'eggs',
      'frozen-foods', 'ice-creams', 'frozen-desserts'],
  },
  {
    category: 'snacks',
    tags: ['snacks', 'salty-snacks', 'sweet-snacks', 'crisps', 'chips-and-fries',
      'corn-chips', 'biscuits', 'confectioneries', 'candies', 'chocolates', 'nuts'],
  },
  {
    category: 'beverages',
    tags: ['beverages', 'sodas', 'waters', 'juices', 'soft-drinks', 'carbonated-drinks',
      'energy-drinks', 'sports-drinks', 'beers', 'wines', 'iced-teas'],
  },
  { category: 'health', tags: ['dietary-supplements', 'food-supplements', 'medicines'] },
];

/** Last resort when a record has no category tags at all, which happens often. */
const NAME_RULES: { category: Category; re: RegExp }[] = [
  // Oral rehydration is shelved with the pharmacy, not with the sodas — and the curated
  // catalog already files Pedialyte under 'health'. Two tiers, one aisle.
  { category: 'health', re: /\b(electrolytes?|pedialyte|rehydration|oral rehydration)\b/i },
  { category: 'beverages', re: /\b(water|juice|soda|cola|coke|pepsi|drink|seltzer|lemonade|tea|kombucha)\b/i },
  { category: 'dairy-frozen', re: /\b(milk|yogurt|yoghurt|cheese|butter|cream|ice cream|frozen|pizza)\b/i },
  { category: 'snacks', re: /\b(chips|crisps|cookies|candy|chocolate|crackers|popcorn|pretzels|bar)\b/i },
  { category: 'baby', re: /\b(infant|formula|baby)\b/i },
  { category: 'pet', re: /\b(dog|cat|puppy|kitten)\b/i },
];

function categoryFor(hit: Hit): Category {
  const leaves = hit.categoryTags.map((t) => t.replace(/^[a-z]{2}:/, ''));
  for (const rule of CATEGORY_RULES) {
    if (leaves.some((leaf) => rule.tags.includes(leaf))) return rule.category;
  }
  for (const rule of NAME_RULES) {
    if (rule.re.test(hit.name)) return rule.category;
  }
  // Shelf-stable packaged food. Every grocery floorplan has a dry-goods run.
  return 'dry-goods';
}

/**
 * Category glyphs, NOT product imagery — the photograph is `imageUrl`. `emoji` survives
 * on `Product` as a last-resort placeholder for a row that has no image yet.
 */
const GLYPH: Partial<Record<Category, string>> = {
  snacks: '\u{1F37F}',
  beverages: '\u{1F964}',
  'dairy-frozen': '\u{1F9CA}',
  'dry-goods': '\u{1F96B}',
  baby: '\u{1F37C}',
  pet: '\u{1F43E}',
  health: '\u{1F48A}',
};

// ---------------------------------------------------------------------------
// Price model. OFF has no prices. This is a category typical multiplied by how big the
// pack is relative to a typical pack — directionally right, honestly labelled.
// ---------------------------------------------------------------------------

const TYPICAL_CENTS: Partial<Record<Category, number>> = {
  snacks: 449,
  beverages: 399,
  'dairy-frozen': 549,
  'dry-goods': 499,
  baby: 1299,
  pet: 1499,
  // OFF's health rows are rehydration drinks and liquid supplements, not pill bottles.
  health: 799,
};

/** Grams or millilitres in a typical single package of each category. */
const TYPICAL_SIZE: Partial<Record<Category, number>> = {
  snacks: 300,
  beverages: 1000,
  'dairy-frozen': 500,
  'dry-goods': 450,
  baby: 400,
  pet: 1500,
  health: 800,
};

const UNIT_TO_BASE: Record<string, number> = {
  kg: 1000, g: 1, mg: 0.001,
  l: 1000, dl: 100, cl: 10, ml: 1,
  oz: 28.35, lb: 453.6, 'fl oz': 29.57, floz: 29.57, 'fl. oz': 29.57,
};

/** "12 x 330 ml", "144 fl oz", "1,5 L" -> grams-or-millilitres. Null when unparseable. */
export function parseQuantity(quantity: string): number | null {
  const q = quantity.toLowerCase().replace(',', '.');
  const multi = q.match(/(\d+)\s*[x*]\s*([\d.]+)\s*([a-z. ]+)/);
  const single = q.match(/([\d.]+)\s*([a-z. ]+)/);
  const m = multi ?? single;
  if (!m) return null;

  const packs = multi ? Number(m[1]) : 1;
  const value = Number(multi ? m[2] : m[1]);
  const unit = (multi ? m[3] : m[2]).trim().replace(/\.$/, '');
  const factor = UNIT_TO_BASE[unit];
  if (!factor || !Number.isFinite(value) || !Number.isFinite(packs)) return null;

  const total = packs * value * factor;
  return total > 0 && total < 100_000 ? total : null;
}

/** Retail is retail: prices end in 9. */
const round9 = (cents: number) => Math.max(99, Math.round(cents / 10) * 10 - 1);

function estimatePriceCents(category: Category, hit: Hit): number {
  const base = TYPICAL_CENTS[category] ?? 499;
  const reference = TYPICAL_SIZE[category];
  const size = parseQuantity(hit.quantity) ?? normalizedGrams(hit);
  if (!reference || size === null) return round9(base);
  // Damped: a 2x bigger bag is not 2x the price.
  const factor = Math.min(2.6, Math.max(0.55, (size / reference) ** 0.6));
  return round9(base * factor);
}

// ---------------------------------------------------------------------------
// Hit -> Product
// ---------------------------------------------------------------------------

/**
 * `product_quantity` + `product_quantity_unit` as grams-or-millilitres, when OFF
 * normalised the pack for us. Null when it did not, or when the number is nonsense —
 * contributors do type 0 and 999999.
 */
function normalizedGrams(hit: Hit): number | null {
  if (hit.quantityValue === undefined) return null;
  const factor = UNIT_TO_BASE[hit.quantityUnit ?? 'g'] ?? 1;
  const total = hit.quantityValue * factor;
  return total > 0 && total < 100_000 ? total : null;
}

/**
 * OFF quantities are contributor-typed: "20 fl. oz (591 mL)", "1,5 L", "8.25". The
 * parenthetical restatement is noise in a list row, and the row is where this is read.
 *
 * When the typed string is missing or unusable, OFF's own normalised pack size stands in
 * — "500 g" instead of nothing. Both are OFF's numbers, so both carry OFF's provenance;
 * what we never do is make one up.
 */
function tidySize(hit: Hit): string | undefined {
  const tidy = hit.quantity.replace(/\s*\([^)]*\)\s*$/, '').trim();
  // A bare number is not a size. "13" tells a shopper nothing and reads as a bug next to
  // a product name.
  if (tidy.length > 0 && tidy.length <= 24 && /\d/.test(tidy) && /[a-z]/i.test(tidy)) return tidy;

  if (hit.quantityValue === undefined || !hit.quantityUnit) return undefined;
  const value = Math.round(hit.quantityValue * 100) / 100;
  return value > 0 ? `${value} ${hit.quantityUnit}` : undefined;
}

function toProduct(hit: Hit): Product {
  const category = categoryFor(hit);
  // The category leaves double as search keywords — someone typing "corn chips" or
  // "sodas" is typing OFF's own vocabulary without knowing it.
  const keywords = Array.from(
    new Set(
      hit.categoryTags
        .map((t) => t.replace(/^[a-z]{2}:/, '').replace(/-/g, ' '))
        .filter((k) => k.length > 2 && k.length < 28)
        .slice(-6)
        .concat(hit.name.toLowerCase()),
    ),
  );

  return {
    id: offIdFor(hit.code),
    name: hit.name,
    brand: hit.brand || 'Unbranded',
    category,
    emoji: GLYPH[category] ?? '\u{1F6D2}',
    keywords,
    msrpCents: estimatePriceCents(category, hit),
    msrpSource: MODELLED_PRICE,
    // The pack size is OFF's, unlike the price — so it keeps the record's own source
    // rather than the modelled one. `sizeSource` defaults to `source`, and this is that
    // case, but saying it explicitly is what stops a later edit from quietly borrowing
    // the wrong ref.
    size: tidySize(hit),
    sizeSource: offSource(hit.code),
    imageUrl: hit.imageUrl,
    source: offSource(hit.code),
  };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export type OffOptions = {
  limit?: number;
  /** Hard ceiling on the whole call, including the fallback endpoint. */
  timeoutMs?: number;
  /** ISO country tag to rank first. */
  country?: string;
};

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_LIMIT = 8;

/** How many raw records to pull before ranking. Cheap; the fields list is tiny. */
const FETCH_SIZE = 24;

const cacheKey = (query: string, country: string) => `${country}|${query.toLowerCase().trim()}`;

/**
 * Whatever is already in memory for this query, with no network and no promise.
 * The synchronous search path uses this so a warmed query stays instant.
 */
export function cachedOpenFoodFacts(query: string, country = DEFAULT_COUNTRY): Product[] | null {
  return get(searchCache, cacheKey(query, country))?.value ?? null;
}

/**
 * Search OFF for a grocery term. Never throws, never blocks past `timeoutMs`, and
 * returns [] when the source is down, throttled or simply has nothing.
 */
export async function searchOpenFoodFacts(
  query: string,
  opts: OffOptions = {},
): Promise<Product[]> {
  const term = query.trim();
  if (term.length < 2) return [];

  const country = opts.country ?? DEFAULT_COUNTRY;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const key = cacheKey(term, country);

  const cached = get(searchCache, key);
  if (cached) return cached.value.slice(0, limit);

  const pending = inflight.get(key);
  if (pending) return (await pending).slice(0, limit);

  if (!budgetAvailable()) return [];

  recentSearches.push(Date.now());
  const run = fetchSearch(term, country, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    .then(({ ok, products }) => {
      if (!ok) {
        // A timeout, a 503 or an abort is not evidence that OFF has nothing. Caching it
        // as an empty answer would blind the next request too — which is exactly what
        // happened the first time this was written.
        noteFailure();
        return products;
      }
      noteSuccess();
      // A genuinely empty answer is a real answer, but it is cheap to re-ask later.
      return put(searchCache, key, products, products.length ? SEARCH_TTL_MS : MISS_TTL_MS);
    })
    .finally(() => inflight.delete(key));

  inflight.set(key, run);
  return (await run).slice(0, limit);
}

/** `ok` separates "OFF answered, with nothing" from "OFF did not answer". */
type SearchOutcome = { ok: boolean; products: Product[] };

async function fetchSearch(
  term: string,
  country: string,
  budgetMs: number,
): Promise<SearchOutcome> {
  const deadline = Date.now() + budgetMs;
  const q = encodeURIComponent(term);

  const searchUrl =
    `${SEARCH_HOST}/search?q=${q}&page_size=${FETCH_SIZE}&fields=${SEARCH_FIELDS}`;
  const primary = await fetchJson(searchUrl, deadline - Date.now());
  const hits = readSearchHits(primary);
  if (hits.length) return { ok: true, products: rank(hits, country) };

  // Search-a-licious is down or knows nothing. Try the v1 endpoint with whatever time is
  // left — usually none, which is the correct outcome for a query nobody is waiting on.
  const v1Url =
    `${WORLD_HOST}/cgi/search.pl?search_terms=${q}&json=1&page_size=${FETCH_SIZE}&fields=${V1_FIELDS}`;
  const fallback = await fetchJson(v1Url, deadline - Date.now());
  return {
    ok: primary !== null || fallback !== null,
    products: rank(readV1Hits(fallback), country),
  };
}

function rank(hits: Hit[], country: string): Product[] {
  const seen = new Set<string>();
  return hits
    .filter((h) => (seen.has(h.code) ? false : (seen.add(h.code), true)))
    .sort((a, b) => hitRank(b, country) - hitRank(a, country))
    .map(toProduct);
}

function readSearchHits(body: unknown): Hit[] {
  if (!body || typeof body !== 'object') return [];
  const hits = (body as Raw).hits;
  if (!Array.isArray(hits)) return [];
  return hits
    .filter((h): h is Raw => Boolean(h) && typeof h === 'object')
    .map(toHit)
    .filter((h): h is Hit => h !== null);
}

function readV1Hits(body: unknown): Hit[] {
  if (!body || typeof body !== 'object') return [];
  const products = (body as Raw).products;
  if (!Array.isArray(products)) return [];
  return products
    .filter((p): p is Raw => Boolean(p) && typeof p === 'object')
    .map(toHit)
    .filter((h): h is Hit => h !== null);
}

// ---------------------------------------------------------------------------
// Barcode
// ---------------------------------------------------------------------------

/**
 * Exact lookup by barcode. This is the path that makes an `off:` product id durable:
 * the id carries the barcode, so a product can always be re-fetched by id even after
 * the process that first searched for it is gone.
 */
export async function openFoodFactsByBarcode(
  barcode: string,
  opts: Pick<OffOptions, 'timeoutMs'> = {},
): Promise<Product | null> {
  if (!/^[0-9]{4,14}$/.test(barcode)) return null;

  const cached = get(barcodeCache, barcode);
  if (cached) return cached.value;
  if (Date.now() < breakerUntil) return null;

  const url = `${WORLD_HOST}/api/v2/product/${barcode}.json?fields=${V1_FIELDS}`;
  const body = await fetchJson(url, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!body || typeof body !== 'object') {
    noteFailure();
    return null;
  }
  noteSuccess();

  const raw = (body as Raw).product;
  const hit = raw && typeof raw === 'object' ? toHit(raw as Raw) : null;
  return put(barcodeCache, barcode, hit ? toProduct(hit) : null, hit ? BARCODE_TTL_MS : MISS_TTL_MS);
}
