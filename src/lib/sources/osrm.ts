/**
 * OSRM — real road routing, free, no API key.
 *
 * This replaces the straight-line drive-time model for the number a person actually
 * decides on. It is built around the **table service**: one request scores every
 * candidate store at once. There is no per-store loop anywhere in this file, and there
 * must never be one — a 14-store search would become 14 round trips on the critical path.
 *
 * PRODUCTION NOTE: `router.project-osrm.org` is a *demo* server run as a courtesy by the
 * OSRM project. No uptime guarantee, no SLA, no rate-limit documentation, and it can and
 * does go away. Anything shipping for real should self-host OSRM (the container is small
 * and a metro extract fits in RAM) or pay a provider (Mapbox / HERE / Google), and should
 * additionally want live traffic — see the accuracy note on `OSRM_TRAVEL_SOURCE` below.
 * The graceful degradation in `travelTimes()` is what makes depending on the demo server
 * survivable in the meantime: when it is down, the app still answers, and it says so.
 */
import { MODEL_TRAVEL_SOURCE, modelledTravel, type TravelTimes } from '../geo';
import type { Coords, SourceRef } from '../types';

const OSRM_BASE = 'https://router.project-osrm.org';

/**
 * The user is standing in a parking lot deciding where to drive. Five seconds is already
 * generous; past that the modelled answer shown now beats the measured answer shown late.
 */
const TIMEOUT_MS = 5_000;

/**
 * The demo server's table size cap is 100 coordinates and a request over it is rejected
 * outright (`code: "TooBig"`). One of our coordinates is always the origin, so 90
 * destinations per request leaves headroom without wasting round trips.
 */
const MAX_DESTINATIONS_PER_REQUEST = 90;

/** Road geometry doesn't change during a session, and the demo profile has no traffic. */
const CACHE_TTL_MS = 10 * 60_000;

/** Negative cache. Without it a dead server costs every request the full 5s timeout. */
const FAILURE_TTL_MS = 60_000;

const MAX_CACHE_ENTRIES = 64;

/**
 * Descriptive, per the demo server's usage expectations — an unattributed scraper is the
 * thing that gets a shared free service switched off for everyone.
 * (Browsers forbid setting User-Agent and drop it silently; this module is meant to run
 * server-side, where it is honoured.)
 */
const USER_AGENT = 'Arrow/0.1 (in-store availability app; low volume; OSRM demo server)';

/**
 * A coordinate snapped this far from the road network isn't the store we asked about —
 * it's whatever OSRM could reach. Treat those as unmeasured rather than reporting a
 * confidently wrong number.
 */
const MAX_SNAP_METERS = 2_000;

/** Measured on the real road network. */
export const OSRM_TRAVEL_SOURCE: SourceRef = {
  id: 'osrm',
  label: 'Road routing',
  provenance: 'live',
  url: 'https://project-osrm.org/',
};

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

type OsrmWaypoint = {
  location?: [number, number];
  /** Metres from the coordinate we asked for to the road OSRM snapped it to. */
  distance?: number;
  name?: string;
};

type OsrmTableResponse = {
  code: string;
  message?: string;
  durations?: (number | null)[][];
  distances?: (number | null)[][];
  destinations?: OsrmWaypoint[];
};

type OsrmRouteResponse = {
  code: string;
  message?: string;
  routes?: { duration: number; distance: number; geometry?: unknown }[];
};

/**
 * OSRM takes **LNG,LAT** — the reverse of `{ lat, lng }` and of almost every other API
 * in this codebase. Swapping them does not error: `47.61,-122.33` is a valid coordinate
 * in the Indian Ocean, so OSRM answers `code: "Ok"` with either nonsense distances or a
 * silent fallback, and the bug ships. Everything that builds an OSRM path goes through
 * this function so the order is written down exactly once.
 */
function coordPath(coords: Coords[]): string {
  return coords.map((c) => `${c.lng.toFixed(6)},${c.lat.toFixed(6)}`).join(';');
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

type CacheEntry = { expires: number; value: TravelTimes | null };

const cache = new Map<string, CacheEntry>();

/**
 * Rounded to ~11 m. Someone shifting a few metres in a parking lot is the same query;
 * the full destination list is part of the key because the table result is only valid
 * for the exact set it was asked about.
 */
const round = (n: number) => n.toFixed(4);

function cacheKey(origin: Coords, destinations: Coords[]): string {
  const dest = destinations.map((d) => `${round(d.lat)},${round(d.lng)}`).join(';');
  return `${round(origin.lat)},${round(origin.lng)}|${dest}`;
}

function cacheGet(key: string): CacheEntry | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expires <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  // Re-insert so Map iteration order is least-recently-used first.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: TravelTimes | null, ttl: number): void {
  cache.set(key, { expires: Date.now() + ttl, value });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/** Test/dev hook. Nothing in the request path should call this. */
export function clearTravelCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The 5s deadline, optionally chained to a caller's signal.
 *
 * Deliberately not `AbortSignal.any()`: this runs before the try block, and a runtime that
 * lacks it would throw out of a function whose entire contract is that it never throws.
 */
function withDeadline(caller?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, TIMEOUT_MS);
  if (caller?.aborted) abort();
  else caller?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      caller?.removeEventListener('abort', abort);
    },
  };
}

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    signal,
    cache: 'no-store',
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * One table request: one origin, up to `MAX_DESTINATIONS_PER_REQUEST` destinations.
 * `sources=0` makes OSRM compute a single row instead of the full N×N matrix, which is
 * the difference between a fast answer and a rejected one.
 */
async function tableChunk(
  origin: Coords,
  destinations: Coords[],
  signal: AbortSignal,
): Promise<{ seconds: (number | null)[]; meters: (number | null)[] }> {
  const path = coordPath([origin, ...destinations]);
  const url = `${OSRM_BASE}/table/v1/driving/${path}?sources=0&annotations=duration,distance`;

  const body = await getJson<OsrmTableResponse>(url, signal);
  if (body.code !== 'Ok') throw new Error(`OSRM ${body.code}${body.message ? `: ${body.message}` : ''}`);

  const durations = body.durations?.[0];
  const distances = body.distances?.[0];
  if (!durations || !distances) throw new Error('OSRM table missing durations/distances');
  // Row 0 is origin→[origin, ...destinations], so destination i lives at index i + 1.
  if (durations.length !== destinations.length + 1) {
    throw new Error(`OSRM table width ${durations.length}, expected ${destinations.length + 1}`);
  }

  const seconds: (number | null)[] = [];
  const meters: (number | null)[] = [];
  for (let i = 0; i < destinations.length; i++) {
    const snap = body.destinations?.[i + 1]?.distance;
    const tooFarFromAnyRoad = typeof snap === 'number' && snap > MAX_SNAP_METERS;
    const d = durations[i + 1];
    const m = distances[i + 1];
    const usable =
      !tooFarFromAnyRoad && typeof d === 'number' && Number.isFinite(d) && typeof m === 'number' && Number.isFinite(m);
    seconds.push(usable ? d : null);
    meters.push(usable ? m : null);
  }
  return { seconds, meters };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type TravelOptions = {
  /** Local time, for the modelled fallback's rush-hour curve. */
  now?: Date;
  /** Skip the network entirely — used by the probe script to print the model side by side. */
  forceModel?: boolean;
  /** Caller-side cancellation, on top of the internal 5s deadline. */
  signal?: AbortSignal;
};

/**
 * Road drive times to every candidate store, in ONE request (or one per 90 destinations).
 *
 * Degrades on purpose. If OSRM is slow, down, rate-limiting, or can't reach a particular
 * coordinate, the affected entries fall back to the haversine + detour + time-of-day model
 * in `geo.ts` and their `SourceRef` changes from
 *   { id: 'osrm',  label: 'Road routing',            provenance: 'live'      }
 * to
 *   { id: 'model', label: 'Estimated from distance', provenance: 'estimated' }.
 * That swap is the whole contract — the UI renders it, and a modelled number must never
 * arrive wearing the measured label.
 *
 * Never throws. Worst case it returns the model.
 */
export async function travelTimes(
  origin: Coords,
  destinations: Coords[],
  opts: TravelOptions = {},
): Promise<TravelTimes> {
  const now = opts.now ?? new Date();
  const modelled = modelledTravel(origin, destinations, now);
  if (!destinations.length || opts.forceModel) return modelled;

  const key = cacheKey(origin, destinations);
  const hit = cacheGet(key);
  // A cached `null` is a remembered failure: the server was down a moment ago, so don't
  // spend another 5s of the user's time finding that out again.
  if (hit) return hit.value ?? modelled;

  const deadline = withDeadline(opts.signal);

  try {
    const batches = chunk(destinations, MAX_DESTINATIONS_PER_REQUEST);
    // Chunks share one deadline and go out together — the cap is a server limit, not a
    // reason to serialise.
    const results = await Promise.all(
      batches.map((batch) => tableChunk(origin, batch, deadline.signal)),
    );

    const seconds = results.flatMap((r) => r.seconds);
    const meters = results.flatMap((r) => r.meters);

    const out: TravelTimes = { minutes: [], meters: [], source: OSRM_TRAVEL_SOURCE, sources: [] };
    let measuredAll = true;

    for (let i = 0; i < destinations.length; i++) {
      const s = seconds[i];
      const m = meters[i];
      if (s === null || m === null) {
        // This one store degraded; the rest of the batch is still measured.
        measuredAll = false;
        out.minutes.push(modelled.minutes[i]);
        out.meters.push(modelled.meters[i]);
        out.sources.push(MODEL_TRAVEL_SOURCE);
        continue;
      }
      out.minutes.push(s / 60);
      out.meters.push(m);
      out.sources.push(OSRM_TRAVEL_SOURCE);
    }

    // The batch-level ref is what a list header gets labelled with, so it can only claim
    // 'live' when there is nothing modelled hiding in the rows.
    out.source = measuredAll
      ? { ...OSRM_TRAVEL_SOURCE, fetchedAt: new Date().toISOString() }
      : MODEL_TRAVEL_SOURCE;

    cacheSet(key, out, CACHE_TTL_MS);
    return out;
  } catch {
    // Timeout, offline, 429, malformed body, TooBig — all the same answer to the user:
    // give them the model, labelled as the model.
    cacheSet(key, null, FAILURE_TTL_MS);
    return modelled;
  } finally {
    deadline.done();
  }
}

export type RoadRoute = {
  minutes: number;
  meters: number;
  /** GeoJSON LineString geometry, when the server returned one. */
  geometry: unknown;
  source: SourceRef;
};

/**
 * Single origin → destination, with geometry. Only for drawing one chosen route on a map:
 * scoring a list of stores is `travelTimes()`, which does it in one request.
 */
export async function roadRoute(
  origin: Coords,
  dest: Coords,
  opts: TravelOptions = {},
): Promise<RoadRoute> {
  const now = opts.now ?? new Date();
  const fallback = (): RoadRoute => {
    const m = modelledTravel(origin, [dest], now);
    return { minutes: m.minutes[0], meters: m.meters[0], geometry: null, source: MODEL_TRAVEL_SOURCE };
  };
  if (opts.forceModel) return fallback();

  const deadline = withDeadline(opts.signal);

  try {
    // LNG,LAT again — see coordPath.
    const url = `${OSRM_BASE}/route/v1/driving/${coordPath([origin, dest])}?overview=full&geometries=geojson`;
    const body = await getJson<OsrmRouteResponse>(url, deadline.signal);
    const route = body.code === 'Ok' ? body.routes?.[0] : undefined;
    if (!route || !Number.isFinite(route.duration) || !Number.isFinite(route.distance)) return fallback();
    return {
      minutes: route.duration / 60,
      meters: route.distance,
      geometry: route.geometry ?? null,
      source: { ...OSRM_TRAVEL_SOURCE, fetchedAt: new Date().toISOString() },
    };
  } catch {
    return fallback();
  } finally {
    deadline.done();
  }
}
