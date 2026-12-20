/**
 * OpenStreetMap, via the Overpass API — the real shop index behind Arrow.
 *
 * Free, no key, community-maintained. Everything this module returns is `reported`
 * provenance: the shop is real and someone surveyed it, but the tags may be years old
 * and are never per-store-live. Nothing here is ever `live`.
 *
 * Overpass is donated infrastructure and bans abusive clients, so this module is
 * deliberately frugal:
 *   - one request per search, never one per store
 *   - a descriptive User-Agent
 *   - an aggressive cache keyed on a centre rounded to ~100 m, so GPS drift is a hit
 *   - concurrent identical searches share one in-flight request
 *   - mirrors are tried in order on 429/502/503/504, and if all of them fail we THROW.
 *     Regional extracts are only asked for a point they actually cover: an empty
 *     answer from the wrong continent is "we could not look", not "there is nothing".
 *
 * Failing loudly is the point. A search that quietly invented stores would put someone
 * in a car for nothing.
 *
 * DEPLOYMENT NOTE: the cache below is per-process and in-memory, which on serverless
 * means one cache per instance. A real deployment wants a shared cache (Redis/KV) in
 * front of this, or a nightly bulk import of the shop layer into its own database.
 */

import type { Coords } from '../types';

export type OsmElementType = 'node' | 'way' | 'relation';

export type OsmPlace = {
  /** "node/1934511929" — stable, and what OSM itself calls this feature. */
  ref: string;
  type: OsmElementType;
  osmId: number;
  lat: number;
  lng: number;
  tags: Readonly<Record<string, string>>;
  /** The page a sceptical user can open to check us. */
  url: string;
};

export type OsmSearchResult = {
  places: OsmPlace[];
  /** ISO timestamp of the network fetch these places came from. */
  fetchedAt: string;
  /** Which mirror answered. */
  endpoint: string;
  /** True when this came from cache and touched no network. */
  cached: boolean;
  /** True when the cache entry is past its TTL and was served because the network failed. */
  stale?: boolean;
  /** The rounded centre and bucketed radius actually asked for. */
  center: Coords;
  radiusMeters: number;
};

type Attempt = { endpoint: string; status?: number; problem: string };

/** Every mirror refused or failed. Callers must surface this, never paper over it. */
export class OverpassError extends Error {
  readonly attempts: Attempt[];
  constructor(message: string, attempts: Attempt[]) {
    super(message);
    this.name = 'OverpassError';
    this.attempts = attempts;
  }
}

// ---------------------------------------------------------------------------
// Endpoints and etiquette
// ---------------------------------------------------------------------------

/**
 * Global Overpass instances, tried after a regional extract when one covers the
 * search. Order is measured: mail.ru and VK currently answer a 4 km shop query;
 * overpass-api.de is often queued; kumi / private.coffee currently return an
 * Overpass HTML error page with HTTP 200.
 */
const GLOBAL_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://maps.vk.com/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const DRESEL = 'https://ovp.dresel.systems';

const inBox = (lat: number, lng: number, south: number, north: number, west: number, east: number) =>
  lat >= south && lat <= north && lng >= west && lng <= east;

/**
 * Continent extract for a point, or null when the point sits on a boundary or
 * outside every extract. A miss falls through to the global mirrors; a wrong
 * extract would return zero shops and look like an empty neighbourhood.
 */
function dreselEndpoint(center: Coords): string | null {
  const { lat, lng } = center;

  // North America interiors. Mexico stays north of the Central America extract.
  if (
    inBox(lat, lng, 24.6, 49.4, -124.8, -66.9) // contiguous US
    || inBox(lat, lng, 49.0, 71.5, -141.0, -52.6) // Canada
    || inBox(lat, lng, 51.2, 71.5, -168.0, -141.0) // Alaska
    || inBox(lat, lng, 18.9, 22.3, -160.3, -154.7) // Hawaii
    || inBox(lat, lng, 14.6, 32.6, -117.2, -86.8) // Mexico
  ) {
    return `${DRESEL}/api-na/interpreter`;
  }

  if (inBox(lat, lng, 7.2, 18.5, -92.3, -77.2)) return `${DRESEL}/api-ca/interpreter`;
  if (inBox(lat, lng, -55.8, 12.4, -81.3, -34.8)) return `${DRESEL}/api-sa/interpreter`;
  if (inBox(lat, lng, 36.0, 71.2, -10.5, 31.5)) return `${DRESEL}/api/interpreter`;
  if (inBox(lat, lng, -34.8, 37.3, -17.5, 51.4)) return `${DRESEL}/api-af/interpreter`;
  if (inBox(lat, lng, -10.5, 55.0, 60.0, 146.0)) return `${DRESEL}/api-as/interpreter`;
  if (
    inBox(lat, lng, -47.3, -10.0, 112.9, 154.0) // Australia
    || inBox(lat, lng, -47.3, -34.0, 166.3, 178.6) // New Zealand
  ) {
    return `${DRESEL}/api-oc/interpreter`;
  }

  return null;
}

function endpointsFor(center: Coords): string[] {
  const regional = dreselEndpoint(center);
  return regional ? [regional, ...GLOBAL_ENDPOINTS] : [...GLOBAL_ENDPOINTS];
}

/** Overpass asks clients to identify themselves. Set AISLE_CONTACT in a deployment. */
const CONTACT = process.env.AISLE_CONTACT?.trim();
const USER_AGENT = `Arrow/0.1 (in-store availability app; ${
  CONTACT ? `contact ${CONTACT}` : 'set AISLE_CONTACT to identify this deployment'
})`;

/** Server is busy or timed out — another mirror is worth a try. A 400 is our bug. */
const RETRYABLE = new Set([429, 502, 503, 504]);

/** Server-side query budget, and the client-side abort that backs it up. */
const QUERY_TIMEOUT_S = 25;
/**
 * One mirror's share of the budget.
 *
 * Deliberately shorter than a request deadline: failing over to a second mirror is only
 * useful if the failover fits inside the time the caller is willing to wait. A 22 s
 * per-attempt timeout meant the first mirror's outage consumed the entire request and
 * the other two were never really tried — the retry logic looked like resilience and
 * behaved like a stall.
 *
 * Public instances currently answer a 4 km shop query in about 4–15 s, so 8 s aborted
 * mirrors that were about to succeed.
 */
const ATTEMPT_TIMEOUT_MS = 16_000;
/**
 * Total time a search may spend failing over, when the caller does not say. Someone is
 * standing in a car park; unreachable mirrors must not add up to a minute of spinner.
 * Callers with their own deadline pass it in and it wins.
 */
const TOTAL_BUDGET_MS = 24_000;

/**
 * The shop types Arrow can actually answer for. `shop=pharmacy` is not canonical OSM but
 * is common in the wild (plenty of Walgreens carry it), so it is matched too.
 */
const SHOP_TYPES = [
  'supermarket',
  'department_store',
  'convenience',
  'chemist',
  'pharmacy',
  'hardware',
  'doityourself',
  'electronics',
  'variety_store',
  'greengrocer',
];

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

/** ~100 m. Small enough that a different block refetches, big enough to absorb GPS jitter. */
const COORD_PRECISION = 3;
/** Radius is bucketed up so 4.2 km and 4.4 km share one fetch; callers filter after. */
const RADIUS_BUCKET_M = 500;
const MIN_RADIUS_M = 500;
const MAX_RADIUS_M = 25_000;

const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // OSM shop tags do not change in an afternoon.
const CACHE_MAX_ENTRIES = 32;

type CacheEntry = { at: number; value: OsmSearchResult };

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<OsmSearchResult>>();

const roundCoord = (n: number) => Math.round(n * 10 ** COORD_PRECISION) / 10 ** COORD_PRECISION;

const bucketRadius = (m: number) =>
  Math.min(MAX_RADIUS_M, Math.max(MIN_RADIUS_M, Math.ceil(m / RADIUS_BUCKET_M) * RADIUS_BUCKET_M));

function cacheKey(center: Coords, radiusMeters: number): string {
  return `${center.lat.toFixed(COORD_PRECISION)},${center.lng.toFixed(COORD_PRECISION)}/${radiusMeters}`;
}

function readCache(key: string, { allowStale = false } = {}): OsmSearchResult | null {
  const hit = cache.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.at;
  if (age > CACHE_TTL_MS && !allowStale) {
    cache.delete(key);
    return null;
  }
  // Touch for LRU ordering — Map iterates in insertion order.
  cache.delete(key);
  cache.set(key, hit);
  return { ...hit.value, cached: true, stale: age > CACHE_TTL_MS };
}

// ---------------------------------------------------------------------------
// Disk cache
//
// Overpass is donated infrastructure: it rate-limits, and it goes down. In-memory
// caching alone means a dev restart or a serverless cold start puts the app back at its
// mercy, and the store index is the one layer with no model to fall back on — no shops
// means no answer at all.
//
// So every successful fetch is also written to disk, and a total network failure serves
// the newest thing on disk however old it is. Shop locations and opening hours are not
// perishable; yesterday's copy of "there is a QFC on Broadway" is still true, and the
// SourceRef carries the original fetch time so the UI can say how old it is.
// ---------------------------------------------------------------------------

const DISK_DIR = '.cache/osm';
const canUseDisk = typeof window === 'undefined' && process.env.AISLE_DISK_CACHE !== 'off';

const diskFile = (key: string) => {
  // FNV-1a over the key: filesystem-safe and stable across runs.
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${DISK_DIR}/${(h >>> 0).toString(16)}.json`;
};

async function readDisk(key: string): Promise<{ at: number; value: OsmSearchResult } | null> {
  if (!canUseDisk) return null;
  try {
    const fs = await import('node:fs/promises');
    const raw = await fs.readFile(diskFile(key), 'utf8');
    const parsed = JSON.parse(raw) as { at: number; key: string; value: OsmSearchResult };
    // Guard against an FNV collision handing back somebody else's neighbourhood.
    return parsed.key === key ? { at: parsed.at, value: parsed.value } : null;
  } catch {
    return null;
  }
}

async function writeDisk(key: string, value: OsmSearchResult): Promise<void> {
  if (!canUseDisk) return;
  try {
    const fs = await import('node:fs/promises');
    await fs.mkdir(DISK_DIR, { recursive: true });
    await fs.writeFile(diskFile(key), JSON.stringify({ at: Date.now(), key, value }), 'utf8');
  } catch {
    // A cache that cannot write is still a working app.
  }
}

function writeCache(key: string, value: OsmSearchResult): void {
  cache.set(key, { at: Date.now(), value });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/** For probes and tests. Never call this on a request path. */
export function clearOsmCache(): void {
  cache.clear();
  inFlight.clear();
}

export function osmCacheSize(): number {
  return cache.size;
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

export function buildShopQuery(center: Coords, radiusMeters: number): string {
  const around = `${radiusMeters},${center.lat},${center.lng}`;
  return [
    `[out:json][timeout:${QUERY_TIMEOUT_S}];`,
    '(',
    `  nwr["shop"~"^(${SHOP_TYPES.join('|')})$"](around:${around});`,
    `  nwr["amenity"="pharmacy"](around:${around});`,
    ');',
    'out center tags;',
  ].join('\n');
}

type OverpassElement = {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
};

type OverpassResponse = { elements?: OverpassElement[]; remark?: string };

const isElementType = (t: string | undefined): t is OsmElementType =>
  t === 'node' || t === 'way' || t === 'relation';

function toPlace(el: OverpassElement): OsmPlace | null {
  if (!isElementType(el.type) || typeof el.id !== 'number' || !el.tags) return null;
  // Ways and relations are building polygons; `out center` gives them a usable point.
  const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
  const lng = typeof el.lon === 'number' ? el.lon : el.center?.lon;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  const ref = `${el.type}/${el.id}`;
  return {
    ref,
    type: el.type,
    osmId: el.id,
    lat,
    lng,
    tags: el.tags,
    url: `https://www.openstreetmap.org/${ref}`,
  };
}

async function postQuery(
  endpoint: string,
  query: string,
  timeoutMs: number,
): Promise<OverpassResponse> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    body: new URLSearchParams({ data: query }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  });

  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  // Some mirrors answer HTTP 200 with an Overpass HTML error page. Parsing that as
  // JSON used to surface as "Unexpected token '<'", which hid the actual outage.
  const text = await res.text();
  let json: OverpassResponse;
  try {
    json = JSON.parse(text) as OverpassResponse;
  } catch {
    const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 80);
    throw new Error(`non-JSON response${snippet ? `: ${snippet}` : ''}`);
  }
  // Overpass answers 200 with a `remark` when it runs out of time or memory.
  if (json.remark && !json.elements?.length) throw new Error(`remark: ${json.remark}`);
  return json;
}

/**
 * One Overpass request for every shop Arrow understands within `radiusMeters` of `origin`.
 * Throws `OverpassError` if every mirror fails — there is no fake-store fallback.
 */
export type FetchShopsOptions = {
  /**
   * How long the whole search — every mirror, every retry — may take. Pass the caller's
   * own deadline: an in-flight request that outlives the person waiting on it is a
   * request that will be answered to nobody, and while it lives every other search for
   * the same place joins it.
   */
  deadlineMs?: number;
};

export async function fetchShopsNear(
  origin: Coords,
  radiusMeters: number,
  opts: FetchShopsOptions = {},
): Promise<OsmSearchResult> {
  const center: Coords = { lat: roundCoord(origin.lat), lng: roundCoord(origin.lng) };
  const radius = bucketRadius(radiusMeters);
  const key = cacheKey(center, radius);

  const cached = readCache(key);
  if (cached) return cached;

  const onDisk = await readDisk(key);
  if (onDisk && Date.now() - onDisk.at <= CACHE_TTL_MS) {
    cache.set(key, onDisk);
    return { ...onDisk.value, cached: true, stale: false };
  }

  // Two components asking at once must not become two Overpass requests.
  const pending = inFlight.get(key);
  if (pending) return pending;

  const run = (async (): Promise<OsmSearchResult> => {
    const query = buildShopQuery(center, radius);
    const attempts: Attempt[] = [];
    const deadline = Date.now() + Math.max(1_000, opts.deadlineMs ?? TOTAL_BUDGET_MS);

    for (const endpoint of endpointsFor(center)) {
      const left = deadline - Date.now();
      // Under a second is not enough for a round trip to a busy Overpass instance; say
      // so in the attempt log rather than burning the last of the budget pretending.
      if (left < 1_000) {
        attempts.push({ endpoint, problem: 'skipped, out of time' });
        continue;
      }
      try {
        const json = await postQuery(endpoint, query, Math.min(ATTEMPT_TIMEOUT_MS, left));
        const places = (json.elements ?? [])
          .map(toPlace)
          .filter((p): p is OsmPlace => p !== null);
        const result: OsmSearchResult = {
          places,
          fetchedAt: new Date().toISOString(),
          endpoint,
          cached: false,
          center,
          radiusMeters: radius,
        };
        writeCache(key, result);
        void writeDisk(key, result);
        return result;
      } catch (err) {
        const status = (err as { status?: number }).status;
        attempts.push({
          endpoint,
          status,
          problem: err instanceof Error ? err.message : String(err),
        });
        // A malformed query fails identically everywhere; don't hammer the mirrors.
        if (status !== undefined && !RETRYABLE.has(status)) break;
      }
    }

    // Everything failed. Shops do not move — an old index beats an error page.
    const stale = readCache(key, { allowStale: true }) ?? (onDisk ? { ...onDisk.value, cached: true, stale: true } : null);
    if (stale) {
      if (onDisk) cache.set(key, onDisk);
      return stale;
    }

    throw new OverpassError(
      `Overpass unavailable (${attempts.map((a) => `${new URL(a.endpoint).host}: ${a.problem}`).join('; ')})`,
      attempts,
    );
  })();

  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    inFlight.delete(key);
  }
}
