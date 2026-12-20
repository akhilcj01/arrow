/**
 * Inventory router.
 *
 * This module used to be a simulator. It is now a dispatcher that asks the best source
 * that can actually answer for a given store and product, and falls back to the same
 * deterministic model as before when nothing real can.
 *
 *   Kroger banner + KROGER_CLIENT_ID/SECRET  → live per-store price, and a REAL AISLE
 *                                              off Kroger's planogram feed
 *   Best Buy      + BESTBUY_API_KEY          → live per-store price and stock,
 *                                              modelled position
 *   anything else                            → the model, labelled 'estimated'
 *
 * The one rule that matters: the row's `source` always describes where the row came
 * from. A live lookup that fails, times out, matches nothing, or cannot prove which
 * building it is looking at returns null, and the caller gets the modelled row WITH the
 * modelled SourceRef attached. There is no path that downgrades the data without
 * downgrading the label.
 */
import { getFloorplan, shelvesFor } from './floorplans';
import { RETAILERS } from './retailers';
import { bestBuyCanAnswer, bestBuyConfigured, bestBuyInventory } from './sources/bestbuy';
import { krogerCanAnswer, krogerConfigured, krogerInventory } from './sources/kroger';
import type { Inventory, Product, ShelfHeight, SourceRef, StockLevel, Store } from './types';

/**
 * Where an item sits on our floorplan. The model always produces one; a live source
 * borrows it for the fields that source does not publish — Kroger names the aisle but
 * not its geometry, Best Buy names neither — so the in-store walk always has somewhere
 * to walk to. `Inventory.aisleIsReal` is what says which half you are looking at.
 */
export type Placement = {
  aisle: string;
  fixtureId: string;
  bay: number;
  side: 'left' | 'right';
  shelf: ShelfHeight;
};

/** The label every modelled row carries. Never attached to a number read off an API. */
export const MODEL_SOURCE: SourceRef = {
  id: 'model',
  label: 'Estimated',
  provenance: 'estimated',
};

// ---------------------------------------------------------------------------
// The model. Unchanged arithmetic: same store + product still yields the same row.
// ---------------------------------------------------------------------------

/** FNV-1a. Stable across runs, unlike anything involving Math.random. */
function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SHELVES: ShelfHeight[] = ['eye', 'waist', 'top', 'bottom'];

/** Prices end in 9. Retail is retail. */
const retailRound = (cents: number) => Math.max(99, Math.round(cents / 10) * 10 - 1);

/**
 * The deterministic model, exactly as it was, plus its provenance.
 *
 * Every number in here is invented — that is the point of the label. The draw order is
 * load-bearing: change it and every screenshot, golden and cached demo answer moves.
 */
export function modelInventoryFor(store: Store, product: Product): Inventory | null {
  const retailer = RETAILERS[store.retailerId];
  // A chain we have no profile for (a real shop off the map data) is not evidence that
  // it stocks nothing — only a chain we know about can rule the category out.
  if (retailer && !retailer.carries.includes(product.category)) return null;

  const fp = getFloorplan(store.floorplanId);
  if (!fp) return null;
  const shelves = shelvesFor(fp, product.category);
  if (!shelves.length) return null;

  const seed = hash(`${store.id}:${product.id}`);
  const rand = rng(seed);

  const fixture = shelves[Math.floor(rand() * shelves.length)];

  // Stock odds. Everyday items are nearly always there; big-ticket electronics and
  // the things everyone panic-buys are the ones that run out.
  let inStockChance = 0.88;
  if (product.msrpCents > 15000) inStockChance -= 0.22;
  if (product.urgent) inStockChance -= 0.05;
  if (fp.id === 'pharmacy') inStockChance -= 0.1; // less shelf space
  const roll = rand();

  let quantity = 0;
  if (roll < inStockChance) {
    const r = rand();
    quantity = r < 0.1 ? 1 : r < 0.24 ? 2 + Math.floor(rand() * 3) : 6 + Math.floor(rand() * 26);
  }

  const base = product.msrpCents * (retailer?.priceIndex ?? 1);
  const jitter = 0.94 + rand() * 0.14;
  let priceCents = retailRound(base * jitter);
  let wasPriceCents: number | undefined;
  if (rand() < 0.18) {
    wasPriceCents = priceCents;
    priceCents = retailRound(priceCents * (0.72 + rand() * 0.16));
  }

  return {
    storeId: store.id,
    productId: product.id,
    quantity,
    priceCents,
    wasPriceCents,
    aisle: fixture.aisle ?? fixture.label,
    fixtureId: fixture.id,
    bay: 0.12 + rand() * 0.76,
    side: rand() < 0.5 ? 'left' : 'right',
    shelf: SHELVES[Math.floor(rand() * SHELVES.length)],
    checkedMinutesAgo: Math.round(4 + rand() * 236),
    source: MODEL_SOURCE,
    aisleIsReal: false,
  };
}

/** The modelled shelf position, on its own, for a live source to build on. */
export const placementOf = (row: Inventory): Placement => ({
  aisle: row.aisle,
  fixtureId: row.fixtureId,
  bay: row.bay,
  side: row.side,
  shelf: row.shelf,
});

// ---------------------------------------------------------------------------
// The router
// ---------------------------------------------------------------------------

/**
 * One search asks about a dozen shops at once and these are free tiers with per-second
 * limits. Six in flight keeps a search fast without earning a 429 that would drop every
 * row back to the model.
 */
const MAX_CONCURRENT_LOOKUPS = 6;

let inFlight = 0;
const waiting: (() => void)[] = [];

async function withLookupSlot<T>(run: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_CONCURRENT_LOOKUPS) {
    await new Promise<void>((release) => waiting.push(release));
  }
  inFlight++;
  try {
    return await run();
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}

/**
 * The best answer available for this store and product.
 *
 * Async because the honest answer sometimes lives behind a retailer's API. With no keys
 * configured nothing here touches the network: every adapter refuses in a synchronous
 * check and the modelled row is returned on the first tick.
 */
export async function inventoryFor(store: Store, product: Product): Promise<Inventory | null> {
  const model = modelInventoryFor(store, product);
  // Without a modelled placement there is no fixture to route to, so a live price would
  // have nowhere to land on the map. Nothing to answer with.
  if (!model) return null;

  // Ask the adapters, without spending a request or a queue slot, whether either of them
  // could possibly be right about this shop. With no keys configured both say no here and
  // the function has already returned by the time anything could reach the network.
  if (!krogerCanAnswer(store, product) && !bestBuyCanAnswer(store, product)) return model;

  const placement = placementOf(model);

  // One store belongs to one chain, so the chain's own API is the only live source that
  // could possibly be right about it. Each adapter checks that for itself and declines
  // without a request; this is identity, not a preference order.
  const live = await withLookupSlot(async () =>
    (await krogerInventory(store, product, placement))
    ?? (await bestBuyInventory(store, product, placement)));

  return live ?? model;
}

/** Several products at one store, in parallel. Same guarantees, one round trip's worth of wait. */
export function inventoryForAll(
  store: Store,
  products: Product[],
): Promise<(Inventory | null)[]> {
  return Promise.all(products.map((product) => inventoryFor(store, product)));
}

export type MatrixOptions = {
  /**
   * How long a live lookup may take before this row falls back to the model. Per cell,
   * not per matrix: one slow chain does not cost every other shop its live price.
   */
  deadlineMs?: number;
};

/**
 * Every store x product for one search, in a single fan-out.
 *
 * This is the shape the engine actually needs and the only one it should use: a loop of
 * awaited `inventoryFor()` calls across stores would serialise a dozen round trips.
 *
 * The deadline degrades a CELL, never the matrix, and it degrades it to exactly what
 * `modelInventoryFor` would have produced — same row, same MODEL_SOURCE, same
 * `aisleIsReal: false`. A late live answer is discarded rather than shown under a label
 * that has already been rendered.
 */
export function inventoryMatrix(
  stores: Store[],
  products: Product[],
  opts: MatrixOptions = {},
): Promise<(Inventory | null)[][]> {
  const ms = opts.deadlineMs;
  return Promise.all(
    stores.map((store) =>
      Promise.all(
        products.map((product) => {
          const live = inventoryFor(store, product);
          if (ms === undefined) return live;
          return raceModel(live, ms, () => modelInventoryFor(store, product));
        }),
      ),
    ),
  );
}

/** Resolve to the modelled row at the deadline. Never rejects: a source's bug is not the user's. */
function raceModel(
  work: Promise<Inventory | null>,
  ms: number,
  model: () => Inventory | null,
): Promise<Inventory | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: Inventory | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(model()), Math.max(0, ms));
    work.then(finish, () => finish(model()));
  });
}

// ---------------------------------------------------------------------------
// What a person, or the probe script, needs to know about the sources
// ---------------------------------------------------------------------------

export type SourceStatus = {
  id: string;
  label: string;
  configured: boolean;
  envKeys: string[];
  /** What the row's provenance becomes when this source answers. */
  provenance: SourceRef['provenance'];
  /** Where to get the key. */
  signup: string;
  covers: string;
};

export function inventorySourceStatus(): SourceStatus[] {
  return [
    {
      id: 'kroger',
      label: 'Kroger',
      configured: krogerConfigured(),
      envKeys: ['KROGER_CLIENT_ID', 'KROGER_CLIENT_SECRET'],
      provenance: 'live',
      signup: 'https://developer.kroger.com',
      covers:
        'Kroger, Fred Meyer, QFC, Ralphs, King Soopers, Smith’s, Fry’s, Dillons, '
        + 'Harris Teeter, Mariano’s, Pick ’n Save, Food 4 Less, City Market. '
        + 'Per-store price and real aisle locations.',
    },
    {
      id: 'bestbuy',
      label: 'Best Buy',
      configured: bestBuyConfigured(),
      envKeys: ['BESTBUY_API_KEY'],
      provenance: 'live',
      signup: 'https://developer.bestbuy.com',
      covers: 'Best Buy. Per-store price and stock. No aisle data is published.',
    },
    {
      id: 'model',
      label: 'Estimated',
      configured: true,
      envKeys: [],
      provenance: 'estimated',
      signup: '',
      covers: 'Every other shop. Deterministic model, always labelled.',
    },
  ];
}

export const liveInventoryConfigured = (): boolean => krogerConfigured() || bestBuyConfigured();

// ---------------------------------------------------------------------------
// Reading a row
// ---------------------------------------------------------------------------

export function stockLevel(inv: Inventory | null): StockLevel {
  if (!inv || inv.quantity <= 0) return 'out';
  if (inv.quantity === 1) return 'last-one';
  if (inv.quantity <= 5) return 'low';
  return 'high';
}

/**
 * How much to trust this row, 0-1. Two things degrade it: age of the count, and a
 * count near zero (where a single other shopper flips the answer).
 *
 * The curve is unchanged; what provenance sets is the ceiling. A live count from the
 * retailer's own feed is allowed to be nearly certain. A real number that is not scoped
 * to this building never is, however fresh it looks. And a modelled row sits below both,
 * because it is a guess wearing a number's clothes.
 */
export function confidence(inv: Inventory | null): number {
  if (!inv) return 0;
  const freshness = Math.exp(-inv.checkedMinutesAgo / 150); // ~2.5 hr half-life
  const depth = Math.min(1, inv.quantity / 8);
  const ceiling = CONFIDENCE_CEILING[inv.source.provenance];
  return Math.round(Math.min(ceiling, 0.25 + 0.45 * freshness + 0.4 * depth) * 100) / 100;
}

/**
 * Ceilings must be monotonic in trust: live > reported > estimated.
 *
 * They were not — `estimated` sat at 0.97 against `reported` at 0.85, so a modelled
 * guess could score MORE trustworthy than a real number that merely wasn't scoped to
 * this building. In an app whose whole premise is that provenance is part of the domain,
 * that inversion is the one bug you cannot ship.
 */
const CONFIDENCE_CEILING: Record<SourceRef['provenance'], number> = {
  live: 0.99,
  reported: 0.85,
  estimated: 0.70,
};

export const STOCK_LABEL: Record<StockLevel, string> = {
  high: 'In stock',
  low: 'Only a few left',
  'last-one': 'Last one',
  out: 'Out of stock',
};
