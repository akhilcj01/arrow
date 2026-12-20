/**
 * Real stores, from OpenStreetMap.
 *
 * There are no seeded, invented or offset-from-you stores any more. Every row here is a
 * shop somebody surveyed and put on the map, with its real name, real coordinates, real
 * address tags and — when the tag exists — its real opening hours.
 *
 * Provenance: everything from this module is `reported`. OSM is real data, but it is not
 * per-store live: a shop can have closed last month and still be on the map. `source.url`
 * points at the exact OSM feature so a sceptical user can check it, and `hoursAreReal`
 * says whether the hours were surveyed or assumed.
 *
 * If Overpass is down, `findStoresNear` throws. It never substitutes plausible fiction.
 */

import { haversine } from './geo';
import { parseOpeningHours, type HoursArchetype } from './hours';
import { fetchShopsNear, type OsmPlace } from './sources/osm';
import { RETAILERS } from './retailers';
import type { Coords, FloorplanId, RetailerId, SourceRef, Store } from './types';

/** Fallback position when the browser won't share location. Downtown Seattle. */
export const FALLBACK_ORIGIN: Coords = { lat: 47.6101, lng: -122.3344 };

export { OverpassError } from './sources/osm';

// ---------------------------------------------------------------------------
// Shop type → archetype
// ---------------------------------------------------------------------------

/**
 * The indoor floorplan is the one thing here that stays modelled — no free source of real
 * planograms exists — so each OSM shop type is mapped onto the closest archetype plan.
 *
 * `retailerId` is the *pricing and assortment archetype*, NOT a claim about the brand.
 * For an independent it is a stand-in until `RETAILERS` grows a neutral entry, so UI must
 * render `store.name` (and `store.brand`, which is only set for chains we recognise) and
 * must not put a chain's mark or colour on a store with no `brand`. `storeMark()` below
 * gives an honest chip for independents.
 */
type Archetype = {
  floorplanId: FloorplanId;
  retailerId: RetailerId;
  hours: HoursArchetype;
};

const ARCHETYPE_BY_SHOP: Record<string, Archetype> = {
  supermarket: { floorplanId: 'bigbox', retailerId: 'wholefoods', hours: 'supermarket' },
  greengrocer: { floorplanId: 'pharmacy', retailerId: 'wholefoods', hours: 'supermarket' },
  department_store: { floorplanId: 'bigbox', retailerId: 'target', hours: 'bigbox' },
  variety_store: { floorplanId: 'bigbox', retailerId: 'target', hours: 'bigbox' },
  convenience: { floorplanId: 'pharmacy', retailerId: 'cvs', hours: 'convenience' },
  chemist: { floorplanId: 'pharmacy', retailerId: 'walgreens', hours: 'pharmacy' },
  pharmacy: { floorplanId: 'pharmacy', retailerId: 'walgreens', hours: 'pharmacy' },
  hardware: { floorplanId: 'hardware', retailerId: 'homedepot', hours: 'hardware' },
  doityourself: { floorplanId: 'hardware', retailerId: 'homedepot', hours: 'hardware' },
  electronics: { floorplanId: 'electronics', retailerId: 'bestbuy', hours: 'electronics' },
};

const PHARMACY_ARCHETYPE = ARCHETYPE_BY_SHOP.pharmacy;

function archetypeFor(tags: Readonly<Record<string, string>>): Archetype | null {
  const byShop = tags.shop ? ARCHETYPE_BY_SHOP[tags.shop] : undefined;
  if (byShop) return byShop;
  if (tags.amenity === 'pharmacy') return PHARMACY_ARCHETYPE;
  return null;
}

/** Hours archetype for a chain, which we know better than the generic shop type. */
const CHAIN_HOURS: Record<RetailerId, HoursArchetype> = {
  target: 'bigbox',
  walmart: 'bigbox',
  bestbuy: 'electronics',
  cvs: 'pharmacy',
  walgreens: 'pharmacy',
  homedepot: 'hardware',
  wholefoods: 'supermarket',
};

// ---------------------------------------------------------------------------
// Chain recognition
// ---------------------------------------------------------------------------

const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^the /, '');

/** Name/brand prefixes that identify a chain we have an assortment model for. */
const CHAIN_NAMES: [prefix: string, id: RetailerId][] = [
  ['walmart', 'walmart'],
  ['target', 'target'],
  ['best buy', 'bestbuy'],
  ['cvs', 'cvs'],
  ['walgreens', 'walgreens'],
  ['home depot', 'homedepot'],
  ['whole foods', 'wholefoods'],
];

/** `brand:wikidata` is the precise key; used only when the name didn't already match. */
const CHAIN_WIKIDATA: Record<string, RetailerId> = {
  Q483551: 'walmart',
  Q1046951: 'target',
  Q533415: 'bestbuy',
  Q2078880: 'cvs',
  Q1591889: 'walgreens',
  Q864407: 'homedepot',
  Q1809448: 'wholefoods',
};

function matchChain(tags: Readonly<Record<string, string>>): RetailerId | null {
  for (const candidate of [tags.brand, tags.name, tags.operator]) {
    if (!candidate) continue;
    const n = normalize(candidate);
    const hit = CHAIN_NAMES.find(([prefix]) => n === prefix || n.startsWith(`${prefix} `));
    if (hit) return hit[1];
  }
  const wikidata = tags['brand:wikidata'];
  return (wikidata && CHAIN_WIKIDATA[wikidata]) || null;
}

// ---------------------------------------------------------------------------
// OSM place → Store
// ---------------------------------------------------------------------------

function addressFrom(tags: Readonly<Record<string, string>>): string {
  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ');
  const town =
    tags['addr:city'] ?? tags['addr:town'] ?? tags['addr:suburb'] ?? tags['addr:neighbourhood'];
  return [street, town].filter(Boolean).join(', ');
}

const phoneFrom = (tags: Readonly<Record<string, string>>) =>
  tags.phone ?? tags['contact:phone'] ?? '';

function toStore(place: OsmPlace, fetchedAt: string, now: Date): Store | null {
  const { tags } = place;
  const name = tags.name?.trim() || tags.brand?.trim();
  // An unnamed shop cannot be an answer — "go to the convenience store" helps nobody.
  if (!name) return null;

  const archetype = archetypeFor(tags);
  if (!archetype) return null;

  const chain = matchChain(tags);
  const retailerId = chain ?? archetype.retailerId;
  const floorplanId = chain ? RETAILERS[chain].floorplanId : archetype.floorplanId;
  const parsed = parseOpeningHours(
    tags.opening_hours,
    chain ? CHAIN_HOURS[chain] : archetype.hours,
    now,
    { lat: place.lat, lng: place.lng },
  );

  const source: SourceRef = {
    id: 'osm',
    label: 'OpenStreetMap',
    provenance: 'reported',
    fetchedAt,
    url: place.url,
  };

  return {
    // Stable across searches, so a modelled shelf stays put for a given shop.
    id: `osm-${place.type[0]}${place.osmId}`,
    retailerId,
    name,
    address: addressFrom(tags),
    phone: phoneFrom(tags),
    lat: place.lat,
    lng: place.lng,
    floorplanId,
    hours: parsed.hours,
    brand: chain ? RETAILERS[chain].name : tags.brand,
    hoursRaw: parsed.hoursRaw,
    hoursAreReal: parsed.hoursAreReal,
    source,
  };
}

/** How much a duplicate is worth keeping: the better-surveyed element wins. */
const richness = (s: Store) =>
  (s.hoursAreReal ? 2 : 0) + (s.address ? 1 : 0) + (s.phone ? 1 : 0);

/** Same shop, mapped twice — a POI node sitting inside its own building way. */
const SAME_SHOP_METERS = 150;

/**
 * Big stores are often mapped both as a node and as a building polygon. Same name within
 * 150 m is one shop; keep whichever element is better surveyed.
 */
function dedupe(stores: Store[]): Store[] {
  const byName = new Map<string, Store[]>();
  for (const store of stores) {
    const key = normalize(store.name);
    const group = byName.get(key);
    if (group) group.push(store);
    else byName.set(key, [store]);
  }

  const out: Store[] = [];
  for (const group of byName.values()) {
    const kept: Store[] = [];
    for (const store of group) {
      const twin = kept.findIndex((k) => haversine(k, store) < SAME_SHOP_METERS);
      if (twin < 0) kept.push(store);
      else if (richness(store) > richness(kept[twin])) kept[twin] = store;
    }
    out.push(...kept);
  }
  return out;
}

export type FindStoresNearOptions = {
  /** Search radius in meters. Overpass fetches in 500 m buckets, so this is a hint. */
  radiusMeters?: number;
  /** How many of the nearest stores to return. */
  limit?: number;
  /** Reference time for the hours parse. Pass it in tests so the week is deterministic. */
  now?: Date;
  /** Ceiling on the whole Overpass search, mirrors included. See `FetchShopsOptions`. */
  deadlineMs?: number;
};

/**
 * Every mappable shop near `origin`, nearest first.
 *
 * Throws `OverpassError` when OpenStreetMap can't be reached. Callers must surface that
 * as a failure — an empty list and a broken index are different answers.
 */
export async function findStoresNear(
  origin: Coords,
  { radiusMeters = 8000, limit = 24, now = new Date(), deadlineMs }: FindStoresNearOptions = {},
): Promise<Store[]> {
  const result = await fetchShopsNear(origin, radiusMeters, { deadlineMs });

  const stores = result.places
    .map((place) => toStore(place, result.fetchedAt, now))
    .filter((s): s is Store => s !== null)
    .filter((s) => haversine(origin, s) <= radiusMeters);

  return dedupe(stores)
    .sort((a, b) => haversine(origin, a) - haversine(origin, b))
    .slice(0, limit);
}

/**
 * True when this really is one of the chains in `RETAILERS`. When it is false the store's
 * `retailerId` is only an assortment archetype, so nothing chain-branded — mark, colour,
 * name — may be rendered for it.
 */
export function isKnownChain(store: Store): boolean {
  return Boolean(store.brand) && RETAILERS[store.retailerId].name === store.brand;
}

/**
 * Two-letter chip for a store. A recognised chain gets its own mark; an independent gets
 * its own initials, never a chain's — the archetype in `retailerId` is a pricing model,
 * not a brand claim.
 */
export function storeMark(store: Store): string {
  if (isKnownChain(store)) return RETAILERS[store.retailerId].mark;
  const words = store.name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return '??';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}
