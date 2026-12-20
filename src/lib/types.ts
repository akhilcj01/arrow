/**
 * Core domain types for Arrow.
 *
 * Money is ALWAYS integer cents. Distance is meters internally, formatted at the edge.
 * Grid coordinates are in whole meters, x → right, y → down (y=0 is the back wall).
 *
 * PROVENANCE IS PART OF THE DOMAIN. This app tells someone to get in a car, so every
 * number it shows has to be traceable to where it came from. A price read from a
 * retailer API and a price inferred from a model are not the same fact and must never
 * render identically.
 */

/** Where a fact came from, in descending order of trust. */
export type Provenance =
  /** Read from the retailer's own API for this specific store, just now. */
  | 'live'
  /** Real data, but not per-store or not real-time (community-reported, catalog average). */
  | 'reported'
  /** Modelled. Directionally useful, not a promise. */
  | 'estimated';

export type SourceRef = {
  /** Machine id of the adapter, e.g. "kroger", "osm", "osrm", "openfoodfacts", "model". */
  id: string;
  /** What to show a person: "Kroger", "OpenStreetMap", "Estimated". */
  label: string;
  provenance: Provenance;
  /** ISO timestamp of the fetch, when the source gives one. */
  fetchedAt?: string;
  /** Link a curious or sceptical user can follow. */
  url?: string;
};

export type Category =
  | 'electronics-accessories'
  | 'electronics'
  | 'health'
  | 'personal-care'
  | 'beauty'
  | 'baby'
  | 'pet'
  | 'household'
  | 'cleaning'
  | 'paper'
  | 'office'
  | 'toys'
  | 'party'
  | 'snacks'
  | 'beverages'
  | 'dry-goods'
  | 'dairy-frozen'
  | 'hardware'
  | 'auto'
  | 'garden'
  | 'apparel'
  | 'sporting';

export type Product = {
  id: string;
  name: string;
  brand: string;
  category: Category;
  /**
   * A category glyph, NOT product imagery. Never render this where a photo of the
   * product belongs — `imageUrl` is the photo, and a row with neither shows neither.
   */
  emoji: string;
  /** Real product photograph, when the source has one. Currently Open Food Facts. */
  imageUrl?: string;
  /** Everything a panicking human might type or say for this thing. */
  keywords: string[];
  msrpCents: number;
  /**
   * Where `msrpCents` came from, when that differs from `source` — a grocery record
   * from Open Food Facts is real, but OFF carries no prices, so its price is modelled.
   * Defaults to `source` when absent.
   */
  msrpSource?: SourceRef;
  /**
   * Pack size as the source prints it: "8 ct", "12-pack", "1 gal", "144 fl oz".
   * A count is parsed back out of it by `packCount()` in `lib/quantity.ts` where there
   * is one, which is what makes a unit price possible. Never invented: a product whose
   * pack size nobody publishes has no size, and therefore no "each" price.
   */
  size?: string;
  /**
   * Where `size` came from, when that differs from `source` — Open Food Facts publishes
   * a real `quantity`, so an OFF size is as reported as the record it came on, while a
   * size we hand-wrote is only ever as good as the catalog. Defaults to `source`.
   */
  sizeSource?: SourceRef;
  /** Products people buy when the clock is running. Boosts search + gets a "last-minute" tag. */
  urgent?: boolean;
  /** Which tier of the catalog this record came from. Never render a product without it. */
  source: SourceRef;
};

export type RetailerId =
  | 'target'
  | 'walmart'
  | 'bestbuy'
  | 'cvs'
  | 'walgreens'
  | 'homedepot'
  | 'wholefoods';

export type Retailer = {
  id: RetailerId;
  name: string;
  /** Two-letter mark for the store chip. */
  mark: string;
  color: string;
  onColor: string;
  /** Multiplier applied to MSRP to get this chain's shelf price. */
  priceIndex: number;
  supportsHold: boolean;
  supportsCurbside: boolean;
  floorplanId: FloorplanId;
  /** Which categories this chain actually stocks. */
  carries: Category[];
  /** Rename shared-floorplan fixtures that don't fit this chain, keyed by fixture id. */
  fixtureLabels?: Record<string, string>;
};

export type DayHours = {
  /** Minutes after midnight. */
  open: number;
  close: number;
};

export type Store = {
  id: string;
  retailerId: RetailerId;
  name: string;
  address: string;
  phone: string;
  lat: number;
  lng: number;
  floorplanId: FloorplanId;
  /** Index 0 = Sunday. */
  hours: DayHours[];
  /** Chain, when the store is part of one — drives which inventory adapter can answer. */
  brand?: string;
  /** The raw OSM `opening_hours` string, kept so a wrong parse is debuggable. */
  hoursRaw?: string;
  /** True when hours came from data; false when they were assumed. */
  hoursAreReal: boolean;
  source: SourceRef;
};

export type ShelfHeight = 'top' | 'eye' | 'waist' | 'bottom';

export type StockLevel = 'high' | 'low' | 'last-one' | 'out';

export type Inventory = {
  storeId: string;
  productId: string;
  quantity: number;
  priceCents: number;
  /** Set when the item is on sale; this is the crossed-out price. */
  wasPriceCents?: number;
  /**
   * Pack size of the item the retailer actually priced ("8 ct", "12 oz"), when the feed
   * publishes one. It is part of the row, so it carries the row's `source`: a live price
   * for a 6-pack is a live size too, and it outranks the catalog's.
   */
  size?: string;
  /** Aisle code as it is printed on the sign, e.g. "W9", or a department name. */
  aisle: string;
  /** Exact fixture this sits on. Routing uses this; `aisle` is only for display. */
  fixtureId: string;
  /** How far along the aisle, 0 = near the front of the aisle, 1 = far end. */
  bay: number;
  /** Which side of the aisle you'll be facing. */
  side: 'left' | 'right';
  shelf: ShelfHeight;
  /** Inventory feeds are stale. This is how stale. */
  checkedMinutesAgo: number;
  /** Where this row came from. Never render a price without rendering this. */
  source: SourceRef;
  /** Set when the retailer gives a real aisle; false when the position is modelled. */
  aisleIsReal: boolean;
};

// ---------------------------------------------------------------------------
// Floorplans
// ---------------------------------------------------------------------------

export type FloorplanId = 'bigbox' | 'pharmacy' | 'electronics' | 'hardware';

export type Rect = { x: number; y: number; w: number; h: number };

export type FixtureKind =
  /** Walkable corridor between two shelf runs — this is what the sign numbers refer to. */
  | 'aisle'
  /** The gondola itself. Blocked. */
  | 'shelving'
  | 'department'
  | 'counter'
  | 'checkout'
  | 'wall'
  | 'fitting'
  | 'restroom';

export type Fixture = {
  id: string;
  label: string;
  kind: FixtureKind;
  rect: Rect;
  /** Aisle code for aisle fixtures — matches Inventory.aisle. */
  aisle?: string;
  /** Long axis of an aisle. Product bays run along this. */
  axis?: 'vertical' | 'horizontal';
  /** Categories shelved here. Drives inventory placement. */
  categories?: Category[];
};

export type Point = { x: number; y: number };

export type NamedPoint = Point & { id: string; label: string };

export type Floorplan = {
  id: FloorplanId;
  /** Human name of the layout archetype. */
  name: string;
  width: number;
  height: number;
  fixtures: Fixture[];
  entrances: NamedPoint[];
  checkouts: NamedPoint[];
  /** Things a person can actually see, used to anchor turn-by-turn directions. */
  landmarks: NamedPoint[];
};

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export type Heading = 'N' | 'S' | 'E' | 'W' | 'NE' | 'NW' | 'SE' | 'SW';

export type Step = {
  /** Human instruction, e.g. "Turn right at the end of aisle W7". */
  text: string;
  /** Distance covered by this step, in meters. */
  meters: number;
  heading: Heading;
  turn: 'straight' | 'left' | 'right' | 'slight-left' | 'slight-right' | 'arrive' | 'start';
  /** Index into the route polyline where this step ends. */
  atIndex: number;
  landmark?: string;
};

export type Leg = {
  /** What you're walking to. */
  label: string;
  productId?: string;
  aisle?: string;
  points: Point[];
  steps: Step[];
  meters: number;
  seconds: number;
};

export type InStoreRoute = {
  storeId: string;
  entranceId: string;
  legs: Leg[];
  /** Flattened polyline across every leg, for drawing + animating. */
  points: Point[];
  meters: number;
  seconds: number;
};

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type StoreOption = {
  store: Store;
  retailer: Retailer;
  /** One entry per requested product. */
  items: {
    product: Product;
    inventory: Inventory | null;
    stock: StockLevel;
    /** 0-1. Inventory feeds lie; this is how much we trust this row. */
    confidence: number;
    /**
     * How many of this product the person asked for — "3 bags of ice" is 3. Absent
     * means one, which is what every request meant before anyone could ask for more.
     * The engine does not parse sentences, so `ask()` is what fills this in.
     */
    count?: number;
  }[];
  /** True when every requested product is in stock here. */
  complete: boolean;
  /** Every in-stock item's price times how many of it were asked for. */
  subtotalCents: number;
  meters: number;
  driveMinutes: number;
  /**
   * Parking and crossing the lot. Modelled from the building's footprint — nobody sells
   * lot data — and carried on the option because `totalMinutes` includes it: a breakdown
   * that lists drive, walk and checkout alone does not add up to the number beside it.
   */
  parkMinutes: number;
  inStoreMinutes: number;
  checkoutMinutes: number;
  /** drive + park + walk + checkout. The number that actually matters. */
  totalMinutes: number;
  /** Road routing vs straight-line estimate. Shown, because a person is deciding on it. */
  travelSource: SourceRef;
  /** Minutes between your projected arrival and the doors locking. Negative = too late. */
  closingBufferMinutes: number;
  openNow: boolean;
  closesAt: string;
  /** Open around the clock today — there is no closing time to warn about. */
  allDay: boolean;
  /** 0-100. Higher is a better run right now. */
  runScore: number;
  /** Why this store scored the way it did, in plain words. */
  reasons: string[];
};

export type RankMode = 'fastest' | 'cheapest' | 'closest';

export type Coords = { lat: number; lng: number };
