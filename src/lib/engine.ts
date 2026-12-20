/**
 * The engine. One search = one shop-index request, one travel-matrix request, then
 * inventory, then ranking.
 *
 * ASYNC ON PURPOSE. Every fact in a `StoreOption` now comes from somewhere off this
 * machine: the shops from OpenStreetMap, the drive times from OSRM, the prices and
 * aisles from a retailer API when a key is configured. What stays modelled is the indoor
 * walk, and price/stock/aisle for every shop no adapter covers — and each of those says so
 * in its own `SourceRef`.
 *
 * Three rules hold this together:
 *
 *  1. NO N+1. Stores are fetched once for the whole search, travel times for all of
 *     them in a single OSRM table request, inventory in one fan-out that the adapters
 *     rate-limit for themselves. Adding a per-store `await fetch` to this file is the
 *     one change that would make it unusable on a phone in a car park.
 *  2. ONE DEADLINE. `deadlineMs` covers everything that has a modelled fallback. What
 *     has not answered when it expires degrades to the model AND to the model's
 *     `SourceRef` — the number and the label move together, always.
 *  3. THE SHOP INDEX IS NOT OPTIONAL. If OpenStreetMap cannot be reached there are no
 *     shops to rank and the caller gets `StoreIndexUnavailable`, never an empty list
 *     dressed up as "nothing nearby" and never an invented store.
 */
import { resolveProducts } from './catalog';
import { footprint, getFloorplan, nearestEntrance, shelfPoint } from './floorplans';
import { parkingMinutes, type TravelTimes } from './geo';
import { formatClock, isAllDay, isOpen, minutesUntilClose, todayHours } from './hours';
import { confidence, inventoryMatrix, stockLevel } from './inventory';
import { planRoute, type Stop } from './pathfinding';
import { scoreOptions } from './rank';
import { RETAILERS } from './retailers';
import { travelTimes } from './sources/osrm';
import { findStoresNear, OverpassError } from './stores';
import type {
  Coords,
  Fixture,
  InStoreRoute,
  Inventory,
  Product,
  RankMode,
  Store,
  StoreOption,
} from './types';

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

const positiveEnv = (name: string): number | null => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
};

/**
 * The deadline for everything that CAN degrade — road routing and inventory. Past it,
 * the modelled answer shown now beats the measured answer shown late.
 */
export const DEADLINE_MS = positiveEnv('AISLE_DEADLINE_MS') ?? 6_000;

/**
 * The shop index gets its own, longer budget, because it is the one source with no
 * fallback: without it there is no answer at all, only an apology. Measured from this
 * machine a cold Overpass fetch lands between 2.6 s and 9 s and a warm one in 9 ms, so a
 * 6 s cap would fail searches that were about to succeed. Public mirrors now often
 * take longer than that, and a dead first mirror must still leave time for the next
 * one. Raise or lower with AISLE_STORE_DEADLINE_MS.
 */
export const STORE_DEADLINE_MS = positiveEnv('AISLE_STORE_DEADLINE_MS') ?? 24_000;

/** Whatever else happens, a request ends. */
const HARD_CAP_MS = STORE_DEADLINE_MS + DEADLINE_MS;

/**
 * ~2.5 miles. Nobody solving an hour-long problem drives much further, and the radius is
 * the single biggest lever on how long Overpass takes: measured from here, 4 km answers
 * in ~2.4 s and 8 km in ~5.7 s for the same neighbourhood.
 */
const DEFAULT_RADIUS_M = 4_000;

/**
 * How many shops get costed. Every one of them is an A* walk and a column in the OSRM
 * table; past a dozen or so the extra rows are never the answer anyway.
 */
const MAX_CANDIDATES = 14;

/** Grocery ids carry their own barcode, so a cold one is re-fetchable. Briefly. */
const PRODUCT_RESOLVE_MS = 1_500;

/**
 * The shop index would not answer.
 *
 * Callers must surface this. `/api/ask` turns it into a 503 naming the source, the
 * iMessage bridge says it in a sentence. Nothing may catch it and return `[]`: "no shop
 * near you has that" and "we could not look" are different answers and only one of them
 * should send somebody to bed without their batteries.
 */
export class StoreIndexUnavailable extends Error {
  /** What to name to a person. */
  readonly source = 'OpenStreetMap';
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'StoreIndexUnavailable';
    this.cause = cause;
  }
}

/** An abort that fires when the budget runs out, so a fetch stops rather than lingers. */
function deadlineSignal(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, ms));
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

// ---------------------------------------------------------------------------
// Modelled bits of a trip that no free source publishes
// ---------------------------------------------------------------------------

/** Register queues by hour. Nobody models this and everybody suffers for it. */
function checkoutMinutes(store: Store, now: Date): number {
  const hour = now.getHours();
  const weekend = now.getDay() === 0 || now.getDay() === 6;
  const big = getFloorplan(store.floorplanId).width > 80;
  let base = big ? 4 : 2.5;
  if (hour >= 16 && hour < 20) base *= 1.6; // after-work crush
  if (weekend && hour >= 11 && hour < 18) base *= 1.5;
  if (hour >= 21) base *= 0.7;
  return Math.round(base * 10) / 10;
}

function fixtureFor(store: Store, fixtureId: string): Fixture | undefined {
  return getFloorplan(store.floorplanId).fixtures.find((f) => f.id === fixtureId);
}

/** The in-store walk for one store, given the rows we already have. */
function planFor(
  store: Store,
  picks: { product: Product; inventory: Inventory }[],
  entranceId?: string,
): InStoreRoute | null {
  const fp = getFloorplan(store.floorplanId);
  if (!fp) return null;

  const stops: Stop[] = [];
  for (const { product, inventory } of picks) {
    const fixture = fixtureFor(store, inventory.fixtureId);
    if (!fixture) continue;
    stops.push({
      point: shelfPoint(fp, fixture, inventory.bay),
      label: product.name,
      productId: product.id,
      aisle: inventory.aisle,
      side: inventory.side,
      shelf: inventory.shelf,
    });
  }
  if (!stops.length) return null;

  const entrance =
    fp.entrances.find((e) => e.id === entranceId) ?? nearestEntrance(fp, stops[0].point);
  return planRoute(fp, store.id, entrance, stops, { endAtCheckout: true });
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export type SearchOptions = {
  /** Total budget for the degradable sources. Defaults to `DEADLINE_MS`. */
  deadlineMs?: number;
  /** Budget for the shop index, which cannot degrade. Defaults to `STORE_DEADLINE_MS`. */
  storeDeadlineMs?: number;
  /** Skip the network for travel — the probe scripts use this to show the model. */
  forceModelTravel?: boolean;
};

/**
 * The shops. One request, cached in `sources/osm.ts`, and a hard failure when the
 * index is unreachable.
 */
async function candidateStores(
  origin: Coords,
  radiusMeters: number,
  now: Date,
  budgetMs: number,
): Promise<Store[]> {
  const timedOut = Symbol('timeout');
  // The budget goes INTO the fetch as well as around it. The race below stops us
  // waiting; this stops the request itself outliving the person who asked for it, and
  // every later search for the same place from joining a corpse.
  const search = findStoresNear(origin, {
    radiusMeters,
    limit: MAX_CANDIDATES,
    now,
    deadlineMs: budgetMs,
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    search.catch((error: unknown) => error as Error),
    new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), budgetMs);
    }),
  // A pending timer keeps Node's event loop alive, which would leave every script that
  // finishes a search sitting there for the rest of the budget doing nothing.
  ]).finally(() => clearTimeout(timer));

  if (result === timedOut) {
    // The underlying fetch keeps going and populates the module cache, so a retry a
    // moment later is usually instant. Say that rather than blaming the user's signal.
    throw new StoreIndexUnavailable(
      `OpenStreetMap did not answer within ${Math.round(budgetMs / 1000)}s. It is still `
      + 'loading — try that again in a moment.',
    );
  }
  if (result instanceof OverpassError) {
    throw new StoreIndexUnavailable(result.message, result);
  }
  if (result instanceof Error) {
    throw new StoreIndexUnavailable(`OpenStreetMap could not be read (${result.message})`, result);
  }
  return result;
}

// ---------------------------------------------------------------------------
// findStores
// ---------------------------------------------------------------------------

export type FindOptions = SearchOptions & {
  origin: Coords;
  productIds: string[];
  now?: Date;
  mode?: RankMode;
  /** Ignore stores past this radius. Also the radius the shop index is asked for. */
  maxMeters?: number;
  limit?: number;
  /** Drop stores that don't have every requested item. */
  requireComplete?: boolean;
};

/**
 * Rank the shops near `origin` that can actually answer for `productIds`.
 *
 * Throws `StoreIndexUnavailable` and nothing else. Everything past the shop index
 * degrades in place, carrying the degraded label with it.
 */
export async function findStores(opts: FindOptions): Promise<StoreOption[]> {
  const started = Date.now();
  const endBy = started + Math.min(HARD_CAP_MS, (opts.storeDeadlineMs ?? STORE_DEADLINE_MS)
    + (opts.deadlineMs ?? DEADLINE_MS));
  const left = () => Math.max(0, endBy - Date.now());

  const now = opts.now ?? new Date();
  const mode = opts.mode ?? 'fastest';
  const maxMeters = opts.maxMeters ?? DEFAULT_RADIUS_M;

  // The shop index does not depend on which products these are, so it goes out at the
  // same moment as the product lookup rather than after it. On a cold cache that is the
  // difference between two waits and one.
  const [products, stores] = await Promise.all([
    resolveProducts(opts.productIds, { timeoutMs: PRODUCT_RESOLVE_MS }),
    candidateStores(
      opts.origin,
      maxMeters,
      now,
      Math.min(opts.storeDeadlineMs ?? STORE_DEADLINE_MS, left()),
    ),
  ]);
  if (!products.length || !stores.length) return [];

  // Everything below shares one budget and one fallback: the model, correctly labelled.
  const budget = Math.min(opts.deadlineMs ?? DEADLINE_MS, left());
  const clock = deadlineSignal(budget);

  let travel: TravelTimes;
  let rows: (Inventory | null)[][];
  try {
    // Both legs go out together. Inventory does not depend on drive time and waiting
    // for one before starting the other would spend the budget twice.
    [travel, rows] = await Promise.all([
      travelTimes(opts.origin, stores, {
        now,
        signal: clock.signal,
        forceModel: opts.forceModelTravel,
      }),
      inventoryMatrix(stores, products, { deadlineMs: budget }),
    ]);
  } finally {
    clock.done();
  }

  const options: StoreOption[] = [];

  for (let i = 0; i < stores.length; i++) {
    const store = stores[i];
    const retailer = RETAILERS[store.retailerId];
    const items = products.map((product, j) => {
      const inventory = rows[i][j] ?? null;
      return {
        product,
        inventory,
        stock: stockLevel(inventory),
        confidence: confidence(inventory),
      };
    });

    // A store that carries none of it is not an option, it's noise.
    const available = items.filter((i2) => i2.inventory && i2.stock !== 'out');
    if (!available.length) continue;

    const complete = items.every((i2) => i2.stock !== 'out');
    if (opts.requireComplete && !complete) continue;

    // Walk the actual floor to get the in-store time, including finding a register.
    const route = planFor(
      store,
      available.map((i2) => ({ product: i2.product, inventory: i2.inventory! })),
    );
    if (!route) continue;

    const drive = travel.minutes[i];
    const meters = travel.meters[i];
    const park = parkingMinutes(footprint(getFloorplan(store.floorplanId)));
    const inStore = route.seconds / 60;
    const checkout = checkoutMinutes(store, now);
    const totalMinutes = drive + park + inStore + checkout;

    options.push({
      store,
      retailer,
      items,
      complete,
      subtotalCents: items.reduce(
        (sum, i2) => sum + (i2.inventory && i2.stock !== 'out' ? i2.inventory.priceCents : 0),
        0,
      ),
      meters,
      driveMinutes: drive,
      parkMinutes: park,
      inStoreMinutes: inStore,
      checkoutMinutes: checkout,
      totalMinutes,
      travelSource: travel.sources[i],
      closingBufferMinutes: minutesUntilClose(store, now) - totalMinutes,
      openNow: isOpen(store, now),
      closesAt: formatClock(todayHours(store, now).close),
      allDay: isAllDay(todayHours(store, now)),
      runScore: 0,
      reasons: [],
    });
  }

  return scoreOptions(options, mode).slice(0, opts.limit ?? 8);
}

// ---------------------------------------------------------------------------
// routeInStore
// ---------------------------------------------------------------------------

export type InStorePlan = {
  route: InStoreRoute;
  store: Store;
  /** The rows the route was planned from — the caller must not look them up again. */
  picks: { product: Product; inventory: Inventory }[];
};

export type RouteOptions = SearchOptions & {
  entranceId?: string;
  now?: Date;
  maxMeters?: number;
};

/**
 * Full walking route inside one store — polyline included, for the map view.
 *
 * Returns the inventory rows it used. A second `inventoryFor()` in the caller could
 * come back from a different source than the one the route was planned against, and
 * then the map pin and the price under it would disagree.
 */
export async function routeInStore(
  origin: Coords,
  storeId: string,
  productIds: string[],
  opts: RouteOptions = {},
): Promise<InStorePlan | null> {
  const now = opts.now ?? new Date();
  const stores = await candidateStores(
    origin,
    opts.maxMeters ?? DEFAULT_RADIUS_M,
    now,
    opts.storeDeadlineMs ?? STORE_DEADLINE_MS,
  );
  const store = stores.find((s) => s.id === storeId);
  if (!store) return null;

  const products = await resolveProducts(productIds, { timeoutMs: PRODUCT_RESOLVE_MS });
  if (!products.length) return null;

  const rows = await inventoryMatrix([store], products, {
    deadlineMs: opts.deadlineMs ?? DEADLINE_MS,
  });

  const picks: { product: Product; inventory: Inventory }[] = [];
  products.forEach((product, j) => {
    const inventory = rows[0][j];
    if (inventory && inventory.quantity > 0) picks.push({ product, inventory });
  });
  if (!picks.length) return null;

  const route = planFor(store, picks, opts.entranceId);
  if (!route) return null;
  return { route, store, picks };
}

/** Handy for callers that already know the id and only want the record. */
export async function storeById(
  origin: Coords,
  storeId: string,
  opts: SearchOptions & { now?: Date; maxMeters?: number } = {},
): Promise<Store | null> {
  const stores = await candidateStores(
    origin,
    opts.maxMeters ?? DEFAULT_RADIUS_M,
    opts.now ?? new Date(),
    opts.storeDeadlineMs ?? STORE_DEADLINE_MS,
  );
  return stores.find((s) => s.id === storeId) ?? null;
}

/**
 * Start the shop-index fetch without waiting for it.
 *
 * `sources/osm.ts` de-duplicates by cache key, so the `findStores()` call that follows
 * joins this exact request instead of making a second one. Callers that do slow work
 * before they know the product ids — parsing a sentence, asking Open Food Facts — use
 * this to overlap the two. Failure is deliberately swallowed: this is a head start, and
 * the real attempt reports the real error.
 */
export function warmStores(origin: Coords, opts: { now?: Date; maxMeters?: number } = {}): void {
  void findStoresNear(origin, {
    radiusMeters: opts.maxMeters ?? DEFAULT_RADIUS_M,
    limit: MAX_CANDIDATES,
    now: opts.now ?? new Date(),
    deadlineMs: STORE_DEADLINE_MS,
  }).catch(() => undefined);
}
