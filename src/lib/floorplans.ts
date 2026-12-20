import type { Category, Fixture, Floorplan, FloorplanId, NamedPoint, Point, Rect } from './types';

/**
 * Floorplans are declared in whole meters on a grid, x → right, y → down,
 * y = 0 is the back wall and the entrances are along the bottom.
 *
 * The key modelling choice: an **aisle fixture is the walkable corridor**, not the
 * shelving. The shelving on either side is a separate blocked fixture. That means
 * "aisle W9" is somewhere you can stand, pathfinding walks into it for free, and
 * `side: left | right` just picks which shelf face to mention in the last instruction.
 */

const rect = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

type BankOpts = {
  /** Aisle sign prefix as printed in the store: "W" gives W1..Wn, "" gives 1..n. */
  prefix: string;
  /** Unique-per-floorplan id stem, since `prefix` may be empty. */
  idPrefix?: string;
  count: number;
  /** Left edge of the first shelving run. */
  x: number;
  y: number;
  /** Corridor length. */
  height: number;
  /** Category assignment per corridor, index-aligned with the aisle number. */
  categories: Category[][];
  /** Optional per-aisle sign text, e.g. "Health & Medicine". */
  names?: string[];
};

/**
 * Emit alternating shelving / corridor fixtures.
 * Pitch is 5 m: a 2 m shelving run then a 3 m corridor, closed off by a final run.
 */
function bank(o: BankOpts): Fixture[] {
  const stem = o.idPrefix ?? o.prefix ?? 'bank';
  const out: Fixture[] = [];
  for (let i = 0; i < o.count; i++) {
    const sx = o.x + i * 5;
    out.push({
      id: `${stem}-shelf-${i}`,
      label: '',
      kind: 'shelving',
      rect: rect(sx, o.y, 2, o.height),
    });
    const code = `${o.prefix}${i + 1}`;
    out.push({
      id: `aisle-${code}`,
      label: o.names?.[i] ?? code,
      kind: 'aisle',
      aisle: code,
      axis: 'vertical',
      categories: o.categories[i] ?? [],
      rect: rect(sx + 2, o.y, 3, o.height),
    });
  }
  out.push({
    id: `${stem}-shelf-end`,
    label: '',
    kind: 'shelving',
    rect: rect(o.x + o.count * 5, o.y, 2, o.height),
  });
  return out;
}

export const bankWidth = (count: number) => count * 5 + 2;

// ---------------------------------------------------------------------------
// Big box — Target / Walmart. Aisle bank on the west, grocery on the east,
// departments across the back, checkouts and doors at the front.
// ---------------------------------------------------------------------------

const BIGBOX: Floorplan = {
  id: 'bigbox',
  name: 'Supercenter',
  width: 106,
  height: 76,
  fixtures: [
    { id: 'stockroom', label: 'Stockroom', kind: 'wall', rect: rect(0, 0, 106, 5) },

    { id: 'dept-electronics', label: 'Electronics', kind: 'department', categories: ['electronics'], rect: rect(8, 5, 30, 9) },
    { id: 'dept-apparel', label: 'Apparel', kind: 'department', categories: ['apparel'], rect: rect(42, 5, 28, 9) },
    { id: 'dept-toys', label: 'Toys & Seasonal', kind: 'department', categories: ['toys', 'sporting', 'garden', 'auto'], rect: rect(74, 5, 26, 9) },

    { id: 'pharmacy', label: 'Pharmacy', kind: 'counter', rect: rect(2, 20, 12, 10) },
    { id: 'restrooms', label: 'Restrooms', kind: 'restroom', rect: rect(2, 36, 10, 6) },

    ...bank({
      prefix: 'W', count: 10, x: 16, y: 18, height: 34,
      names: ['W1 · Cleaning', 'W2 · Paper', 'W3 · Household & Hardware', 'W4 · Pet', 'W5 · Baby',
              'W6 · Health', 'W7 · Personal Care', 'W8 · Beauty', 'W9 · Phone & Tech', 'W10 · Office & Party'],
      categories: [
        ['cleaning'], ['paper'], ['household', 'hardware'], ['pet'], ['baby'],
        ['health'], ['personal-care'], ['beauty'], ['electronics-accessories'], ['office', 'party'],
      ],
    }),

    ...bank({
      prefix: 'G', count: 5, x: 74, y: 18, height: 34,
      names: ['G1 · Snacks', 'G2 · Beverages', 'G3 · Pantry', 'G4 · Dairy & Frozen', 'G5 · Bakery'],
      categories: [['snacks'], ['beverages'], ['dry-goods'], ['dairy-frozen'], ['dry-goods']],
    }),

    { id: 'guest-services', label: 'Guest Services', kind: 'counter', rect: rect(2, 58, 14, 7) },
    { id: 'reg-1', label: '', kind: 'checkout', rect: rect(22, 58, 4, 7) },
    { id: 'reg-2', label: '', kind: 'checkout', rect: rect(29, 58, 4, 7) },
    { id: 'reg-3', label: '', kind: 'checkout', rect: rect(36, 58, 4, 7) },
    { id: 'reg-4', label: '', kind: 'checkout', rect: rect(43, 58, 4, 7) },
    { id: 'reg-5', label: '', kind: 'checkout', rect: rect(50, 58, 4, 7) },
    { id: 'reg-6', label: '', kind: 'checkout', rect: rect(57, 58, 4, 7) },
    { id: 'selfcheck', label: 'Self-Checkout', kind: 'checkout', rect: rect(70, 58, 18, 6) },
    { id: 'cafe', label: 'Café', kind: 'counter', rect: rect(92, 58, 12, 6) },
  ],
  entrances: [
    { id: 'main', label: 'Main entrance', x: 10, y: 72 },
    { id: 'grocery', label: 'Grocery entrance', x: 98, y: 72 },
  ],
  checkouts: [
    { id: 'front-lanes', label: 'Front lanes', x: 19, y: 67 },
    { id: 'self', label: 'Self-checkout', x: 79, y: 66 },
  ],
  landmarks: [
    { id: 'lm-pharmacy', label: 'the pharmacy', x: 15, y: 25 },
    { id: 'lm-electronics', label: 'the electronics counter', x: 23, y: 15 },
    { id: 'lm-cafe', label: 'the café', x: 98, y: 65 },
    { id: 'lm-guest', label: 'guest services', x: 18, y: 61 },
    { id: 'lm-self', label: 'self-checkout', x: 79, y: 65 },
    { id: 'lm-restrooms', label: 'the restrooms', x: 13, y: 39 },
    { id: 'lm-apparel', label: 'apparel', x: 56, y: 15 },
    { id: 'lm-grocery', label: 'the grocery aisles', x: 71, y: 35 },
  ],
};

// ---------------------------------------------------------------------------
// Small format — drugstore / neighborhood grocer.
// ---------------------------------------------------------------------------

const PHARMACY: Floorplan = {
  id: 'pharmacy',
  name: 'Neighborhood store',
  width: 54,
  height: 42,
  fixtures: [
    { id: 'stockroom', label: 'Stockroom', kind: 'wall', rect: rect(0, 0, 54, 4) },
    { id: 'rx-counter', label: 'Pharmacy', kind: 'counter', rect: rect(30, 5, 22, 8) },
    { id: 'photo', label: 'Photo', kind: 'counter', rect: rect(2, 5, 14, 6) },

    ...bank({
      prefix: '', idPrefix: 'rx', count: 7, x: 4, y: 15, height: 16,
      names: ['1 · Health', '2 · Personal Care', '3 · Beauty', '4 · Baby & Pet',
              '5 · Household', '6 · Snacks & Party', '7 · Tech & Office'],
      categories: [
        ['health'], ['personal-care'], ['beauty'], ['baby', 'pet'],
        ['household', 'cleaning', 'paper'], ['snacks', 'party', 'dry-goods'],
        ['electronics-accessories', 'office'],
      ],
    }),

    { id: 'coolers', label: 'Coolers', kind: 'department', categories: ['beverages', 'dairy-frozen'], rect: rect(44, 15, 8, 16) },

    { id: 'reg-1', label: '', kind: 'checkout', rect: rect(6, 34, 4, 5) },
    { id: 'reg-2', label: '', kind: 'checkout', rect: rect(13, 34, 4, 5) },
    { id: 'selfcheck', label: 'Self-Checkout', kind: 'checkout', rect: rect(21, 34, 9, 5) },
  ],
  entrances: [{ id: 'main', label: 'Main entrance', x: 45, y: 39 }],
  checkouts: [{ id: 'front', label: 'Front register', x: 11, y: 32 }],
  landmarks: [
    { id: 'lm-rx', label: 'the pharmacy counter', x: 41, y: 14 },
    { id: 'lm-coolers', label: 'the coolers', x: 42, y: 23 },
    { id: 'lm-photo', label: 'the photo counter', x: 18, y: 8 },
  ],
};

// ---------------------------------------------------------------------------
// Electronics — Best Buy. Big departments, a short accessory bank in the middle.
// ---------------------------------------------------------------------------

const ELECTRONICS: Floorplan = {
  id: 'electronics',
  name: 'Electronics store',
  width: 68,
  height: 50,
  fixtures: [
    { id: 'stockroom', label: 'Stockroom', kind: 'wall', rect: rect(0, 0, 68, 3) },
    { id: 'tv-wall', label: 'TV Wall', kind: 'department', categories: ['electronics'], rect: rect(4, 3, 60, 5) },
    { id: 'dept-computers', label: 'Computers', kind: 'department', categories: ['electronics'], rect: rect(6, 12, 18, 11) },
    { id: 'dept-audio', label: 'Audio', kind: 'department', categories: ['electronics'], rect: rect(29, 12, 17, 11) },
    { id: 'dept-gaming', label: 'Gaming', kind: 'department', categories: ['electronics', 'toys'], rect: rect(51, 12, 13, 11) },

    ...bank({
      prefix: '', idPrefix: 'bb', count: 5, x: 6, y: 27, height: 11,
      names: ['1 · Cables', '2 · Power & Charging', '3 · Storage', '4 · Home', '5 · Office'],
      categories: [
        ['electronics-accessories'], ['electronics-accessories'], ['electronics-accessories'],
        ['household'], ['office'],
      ],
    }),

    { id: 'geeksquad', label: 'Service Counter', kind: 'counter', rect: rect(46, 27, 18, 11) },
    { id: 'reg-1', label: '', kind: 'checkout', rect: rect(10, 42, 5, 5) },
    { id: 'reg-2', label: '', kind: 'checkout', rect: rect(18, 42, 5, 5) },
    { id: 'reg-3', label: '', kind: 'checkout', rect: rect(26, 42, 5, 5) },
  ],
  entrances: [{ id: 'main', label: 'Main entrance', x: 56, y: 47 }],
  checkouts: [{ id: 'front', label: 'Checkout', x: 20, y: 40 }],
  landmarks: [
    { id: 'lm-tv', label: 'the TV wall', x: 34, y: 10 },
    { id: 'lm-service', label: 'the service counter', x: 44, y: 32 },
    { id: 'lm-gaming', label: 'gaming', x: 57, y: 25 },
  ],
};

// ---------------------------------------------------------------------------
// Hardware — long aisles, lumber and garden on the wings.
// ---------------------------------------------------------------------------

const HARDWARE: Floorplan = {
  id: 'hardware',
  name: 'Home improvement',
  width: 118,
  height: 72,
  fixtures: [
    { id: 'stockroom', label: 'Receiving', kind: 'wall', rect: rect(0, 0, 118, 4) },
    { id: 'lumber', label: 'Lumber', kind: 'department', categories: ['hardware'], rect: rect(4, 5, 44, 11) },
    { id: 'millwork', label: 'Millwork', kind: 'department', categories: ['hardware'], rect: rect(54, 5, 34, 11) },

    ...bank({
      prefix: '', idPrefix: 'hd', count: 12, x: 6, y: 20, height: 32,
      names: ['1 · Fasteners', '2 · Hand Tools', '3 · Power Tools', '4 · Electrical',
              '5 · Lighting', '6 · Plumbing', '7 · Paint', '8 · Cleaning',
              '9 · Automotive', '10 · Storage', '11 · Hardware', '12 · Safety'],
      categories: [
        ['hardware'], ['hardware'], ['hardware'], ['electronics-accessories'],
        ['household'], ['hardware'], ['hardware'], ['cleaning'],
        ['auto'], ['household'], ['hardware'], ['office'],
      ],
    }),

    { id: 'prodesk', label: 'Pro Desk', kind: 'counter', rect: rect(72, 20, 16, 10) },
    { id: 'rental', label: 'Tool Rental', kind: 'counter', rect: rect(72, 34, 16, 10) },
    { id: 'garden', label: 'Garden Center', kind: 'department', categories: ['garden'], rect: rect(96, 12, 20, 34) },

    { id: 'reg-1', label: '', kind: 'checkout', rect: rect(12, 58, 5, 6) },
    { id: 'reg-2', label: '', kind: 'checkout', rect: rect(20, 58, 5, 6) },
    { id: 'reg-3', label: '', kind: 'checkout', rect: rect(28, 58, 5, 6) },
    { id: 'selfcheck', label: 'Self-Checkout', kind: 'checkout', rect: rect(38, 58, 16, 6) },
    { id: 'returns', label: 'Returns', kind: 'counter', rect: rect(60, 58, 14, 6) },
  ],
  entrances: [
    { id: 'main', label: 'Main entrance', x: 22, y: 69 },
    { id: 'garden-door', label: 'Garden entrance', x: 104, y: 69 },
  ],
  checkouts: [{ id: 'front', label: 'Front registers', x: 22, y: 66 }],
  landmarks: [
    { id: 'lm-lumber', label: 'lumber', x: 26, y: 18 },
    { id: 'lm-prodesk', label: 'the pro desk', x: 70, y: 25 },
    { id: 'lm-garden', label: 'the garden center', x: 94, y: 30 },
    { id: 'lm-returns', label: 'the returns desk', x: 67, y: 56 },
  ],
};

export const FLOORPLANS: Record<FloorplanId, Floorplan> = {
  bigbox: BIGBOX,
  pharmacy: PHARMACY,
  electronics: ELECTRONICS,
  hardware: HARDWARE,
};

export const getFloorplan = (id: FloorplanId) => FLOORPLANS[id];

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

const BLOCKING: Set<string> = new Set([
  'shelving', 'department', 'counter', 'checkout', 'wall', 'fitting', 'restroom',
]);

const gridCache = new Map<FloorplanId, Uint8Array>();

/** 1 = blocked. Row-major, `width` columns. Cached per floorplan. */
export function blockedGrid(fp: Floorplan): Uint8Array {
  const hit = gridCache.get(fp.id);
  if (hit) return hit;

  const grid = new Uint8Array(fp.width * fp.height);
  for (const f of fp.fixtures) {
    if (!BLOCKING.has(f.kind)) continue;
    for (let y = f.rect.y; y < f.rect.y + f.rect.h; y++) {
      for (let x = f.rect.x; x < f.rect.x + f.rect.w; x++) {
        if (x >= 0 && y >= 0 && x < fp.width && y < fp.height) grid[y * fp.width + x] = 1;
      }
    }
  }
  gridCache.set(fp.id, grid);
  return grid;
}

export const isBlocked = (fp: Floorplan, x: number, y: number): boolean =>
  x < 0 || y < 0 || x >= fp.width || y >= fp.height || blockedGrid(fp)[y * fp.width + x] === 1;

export const aisleFixtures = (fp: Floorplan): Fixture[] =>
  fp.fixtures.filter((f) => f.kind === 'aisle');

export function findAisle(fp: Floorplan, code: string): Fixture | undefined {
  return fp.fixtures.find((f) => f.aisle === code);
}

/** Every place in this store that stocks a given category, aisles and departments alike. */
export function shelvesFor(fp: Floorplan, category: Category): Fixture[] {
  return fp.fixtures.filter((f) => f.categories?.includes(category));
}

/**
 * The exact spot to stand to reach an item: centre of the corridor, `bay` of the way
 * along it. For departments (no corridor) it's the nearest walkable cell to the edge.
 */
export function shelfPoint(fp: Floorplan, fixture: Fixture, bay: number): Point {
  const r = fixture.rect;
  if (fixture.kind === 'aisle') {
    const x = Math.floor(r.x + r.w / 2);
    const y = Math.round(r.y + Math.min(0.94, Math.max(0.06, bay)) * (r.h - 1));
    return { x, y };
  }
  // Departments and counters are approached from outside — walk the perimeter and
  // take the first open cell, biased to the side facing the front of the store.
  const candidates: Point[] = [];
  for (let x = r.x; x < r.x + r.w; x++) {
    candidates.push({ x, y: r.y + r.h }, { x, y: r.y - 1 });
  }
  for (let y = r.y; y < r.y + r.h; y++) {
    candidates.push({ x: r.x - 1, y }, { x: r.x + r.w, y });
  }
  const open = candidates.filter((p) => !isBlocked(fp, p.x, p.y));
  if (!open.length) return { x: r.x, y: r.y + r.h };
  const targetX = r.x + r.w * bay;
  open.sort(
    (a, b) => Math.abs(a.x - targetX) - Math.abs(b.x - targetX) + (b.y - a.y) * 0.35,
  );
  return open[0];
}

export function nearestEntrance(fp: Floorplan, to: Point): NamedPoint {
  return [...fp.entrances].sort(
    (a, b) => Math.hypot(a.x - to.x, a.y - to.y) - Math.hypot(b.x - to.x, b.y - to.y),
  )[0];
}

/** Rough sales-floor area in square meters — drives parking and walk-time estimates. */
export const footprint = (fp: Floorplan) => fp.width * fp.height;
