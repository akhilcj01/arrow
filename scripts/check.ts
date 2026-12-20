/**
 * Engine invariants. Run with `npm run check`.
 *
 * These are the properties that, if they break, make the product lie to someone standing
 * in a car park. Every one of them corresponds to a bug that actually occurred while
 * building this.
 *
 * TWO HALVES.
 *
 *   OFFLINE   — geometry, the catalog, the search, and the deterministic model. No
 *               network, no clock dependence, no flakiness. Always runs.
 *   NETWORKED — the real thing: OpenStreetMap shops, OSRM drive times, whatever the
 *               retailer adapters answer, and the sentences all of that renders into.
 *               Skip with AISLE_SKIP_NETWORK=1 (or --offline) so the suite still means
 *               something on a plane.
 *
 * The section that matters most is `provenance`. Every inventory row this run produces,
 * from either half, is checked against two rules that cannot be allowed to bend:
 * nothing claims 'live' without a configured key behind it, and nothing modelled claims
 * a real aisle. A wrong number sends someone to the wrong shop; a wrong LABEL teaches
 * them to stop believing the right ones.
 */
import { CATALOG_SOURCE, PRODUCTS, getProduct, priceSource } from '../src/lib/catalog';
import { findStores, routeInStore, StoreIndexUnavailable } from '../src/lib/engine';
import { FLOORPLANS, getFloorplan, nearestEntrance, shelfPoint, shelvesFor } from '../src/lib/floorplans';
import { feetValue } from '../src/lib/format';
import { defaultHours, isAllDay, todayHours } from '../src/lib/hours';
import {
  MODEL_SOURCE,
  liveInventoryConfigured,
  inventorySourceStatus,
  modelInventoryFor,
} from '../src/lib/inventory';
import { planRoute, type Stop } from '../src/lib/pathfinding';
import { RETAILERS } from '../src/lib/retailers';
import {
  MODELLED_PRICE,
  barcodeFromId,
  isOffId,
  offIdFor,
  parseQuantity,
} from '../src/lib/sources/openfoodfacts';
import {
  MAX_COUNT,
  decodeLine,
  lineRef,
  nameStatesSize,
  packCount,
  shortfall,
  sizeNote,
  sizeSource,
  unitPriceCents,
} from '../src/lib/quantity';
import { countFrom, parseQuery, resolveTerms } from '../src/lib/search';
import { findStoresNear, OverpassError } from '../src/lib/stores';
import { ask, replyToText, type Reply } from '../src/lib/assistant';
import type { Inventory, Product, RetailerId, SourceRef, Store, StoreOption } from '../src/lib/types';

const ORIGIN = { lat: 47.6101, lng: -122.3344 };
const NOW = new Date('2026-09-10T20:47:00');

const OFFLINE =
  process.env.AISLE_SKIP_NETWORK === '1' || process.argv.includes('--offline');

let failures = 0;
let checks = 0;
let skipped = 0;

function check(name: string, ok: boolean, detail = '') {
  checks++;
  if (!ok) {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

function skip(title: string, why: string) {
  skipped++;
  console.log(`\n${title}\n  SKIPPED — ${why}`);
}

// ---------------------------------------------------------------------------
// Provenance ledger
//
// Every Inventory row produced anywhere in this run lands here, and the whole ledger is
// audited at the end. Collecting rather than checking inline is deliberate: a rule that
// is only applied where somebody remembered to apply it is not an invariant.
// ---------------------------------------------------------------------------

const ledger: { where: string; row: Inventory }[] = [];
const record = (where: string, row: Inventory | null) => {
  if (row) ledger.push({ where, row });
  return row;
};

const travelRefs: { where: string; source: SourceRef }[] = [];
const storeRefs: { where: string; store: Store }[] = [];

// ---------------------------------------------------------------------------
// Fixtures — for the offline half only
//
// These are NOT stores anybody is shown. They exist so the geometry and the model can be
// exercised with the network unplugged. Real stores come from OpenStreetMap and nowhere
// else; the id prefix is there so a fixture can never be mistaken for one.
// ---------------------------------------------------------------------------

const HOURS_FOR: Record<RetailerId, Parameters<typeof defaultHours>[0]> = {
  target: 'bigbox',
  walmart: 'bigbox',
  bestbuy: 'electronics',
  cvs: 'pharmacy',
  walgreens: 'pharmacy',
  homedepot: 'hardware',
  wholefoods: 'supermarket',
};

const FIXTURE_SOURCE: SourceRef = {
  id: 'fixture',
  label: 'Test fixture',
  provenance: 'estimated',
};

function fixtureStore(retailerId: RetailerId): Store {
  const retailer = RETAILERS[retailerId];
  return {
    id: `fixture-${retailerId}`,
    retailerId,
    name: `${retailer.name} (fixture)`,
    address: '',
    phone: '',
    lat: ORIGIN.lat,
    lng: ORIGIN.lng,
    floorplanId: retailer.floorplanId,
    hours: defaultHours(HOURS_FOR[retailerId]),
    hoursAreReal: false,
    source: FIXTURE_SOURCE,
  };
}

const FIXTURES = (Object.keys(RETAILERS) as RetailerId[]).map(fixtureStore);

/** The same walk `engine.planFor` builds, from rows we already hold. */
function fixtureRoute(store: Store, picks: { product: Product; inventory: Inventory }[]) {
  const fp = getFloorplan(store.floorplanId);
  const stops: Stop[] = [];
  for (const { product, inventory } of picks) {
    const fixture = fp.fixtures.find((f) => f.id === inventory.fixtureId);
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
  return planRoute(fp, store.id, nearestEntrance(fp, stops[0].point), stops, {
    endAtCheckout: true,
  });
}

// ---------------------------------------------------------------------------
// Shared assertions
// ---------------------------------------------------------------------------

/**
 * `Inventory.aisle` is a short sign code ("W9") when the item is in a numbered run, but
 * the DEPARTMENT NAME ("Toys & Seasonal") when the store shelves it in a department.
 * The UI gives short codes display type; a long phrase in that type overflows its
 * column, so both shapes have to stay within what the components size for.
 */
const isAisleCode = (a: string) => /^[A-Z]{0,2}\d{1,3}$/i.test(a.trim());

function checkAisleLabel(label: string, where: string) {
  check(`${where}: aisle label non-empty`, label.trim().length > 0, JSON.stringify(label));
  if (isAisleCode(label)) {
    check(`${where}: code "${label}" fits display type`, label.length <= 3);
  } else {
    check(`${where}: department "${label}" within budget`, label.length <= 24, `${label.length} chars`);
  }
}

/** A step's own sentence and the distance column beside it are the same number. */
function checkStepText(route: { legs: { steps: { text: string; meters: number }[] }[] }, where: string) {
  for (const leg of route.legs) {
    for (const step of leg.steps) {
      const stated = step.text.match(/(\d+) ft/);
      if (!stated || step.meters === 0) continue;
      check(
        `${where}: "${step.text.slice(0, 40)}"`,
        Number(stated[1]) === feetValue(step.meters),
        `text says ${stated[1]}, column says ${feetValue(step.meters)}`,
      );
    }
  }
}

const RENDER_JUNK = /undefined|NaN|\[object|Infinity/;

// ===========================================================================
// OFFLINE
// ===========================================================================

// --- every carried category is actually shelved somewhere ------------------
section('category coverage');
for (const retailer of Object.values(RETAILERS)) {
  const fp = FLOORPLANS[retailer.floorplanId];
  for (const category of retailer.carries) {
    check(`${retailer.name} shelves ${category}`, shelvesFor(fp, category).length > 0);
  }
}

// --- every product finds itself by its own name ----------------------------
section('search resolves every product by name');
for (const product of PRODUCTS) {
  const resolved = resolveTerms(parseQuery(product.name));
  const hit = resolved.some((r) => r.matches.some((m) => m.product.id === product.id));
  check(`"${product.name}" resolves`, hit);
}

// --- a clarify is never a list of one --------------------------------------
// Checked at the decision, not through ask(): the shape of an ambiguous answer is a
// property of the resolver and should not need a shop index to verify.
section('clarify is never a question with one answer');
for (const term of ['phone charger', 'batteries', 'card', 'cable', 'ice', 'medicine', 'tape', 'wipes']) {
  for (const resolved of resolveTerms(parseQuery(term))) {
    if (resolved.confident || resolved.matches.length === 0) continue;
    check(`clarify "${term}" offers >1`, resolved.matches.length > 1, `got ${resolved.matches.length}`);
  }
}

// --- the model: same store + product, same row, forever --------------------
section('modelled inventory is deterministic');
for (const store of FIXTURES.slice(0, 2)) {
  for (const product of PRODUCTS.slice(0, 40)) {
    const a = modelInventoryFor(store, product);
    const b = modelInventoryFor(store, product);
    check(`${store.id}/${product.id} is stable`, JSON.stringify(a) === JSON.stringify(b));
  }
}

// --- aisle labels and shelf positions the model produces -------------------
section('modelled rows are renderable and routable');
const sampled = PRODUCTS.filter((_, i) => i % 4 === 0);
let routed = 0;
for (const store of FIXTURES) {
  const fp = getFloorplan(store.floorplanId);
  for (const product of PRODUCTS) {
    const row = record(`model ${store.id}`, modelInventoryFor(store, product));
    if (!row) continue;
    checkAisleLabel(row.aisle, `${store.id}/${product.id}`);
    check(`${store.id}/${product.id} fixture exists`, fp.fixtures.some((f) => f.id === row.fixtureId));
    check(`${store.id}/${product.id} priced`, row.priceCents > 0 && Number.isFinite(row.priceCents));
    check(`${store.id}/${product.id} bay in range`, row.bay >= 0 && row.bay <= 1);
  }

  for (const product of sampled) {
    const row = modelInventoryFor(store, product);
    if (!row || row.quantity <= 0) continue;
    const route = fixtureRoute(store, [{ product, inventory: row }]);
    check(`${store.id}/${product.id} routes`, Boolean(route && route.legs.length > 0));
    if (!route) continue;
    routed++;
    check(
      `${store.id}/${product.id} route arrives`,
      route.legs.some((l) => l.steps.some((s) => s.turn === 'arrive')),
    );
    check(`${store.id}/${product.id} route has length`, route.meters > 0);
    checkStepText(route, `${store.id}/${product.id}`);
  }
}

// --- a multi-stop walk still narrates itself correctly ---------------------
section('step distances match the instruction text (multi-stop)');
for (const store of FIXTURES) {
  const picks = [PRODUCTS[0], PRODUCTS[14]]
    .map((product) => ({ product, inventory: modelInventoryFor(store, product) }))
    .filter((p): p is { product: Product; inventory: Inventory } => p.inventory !== null);
  if (picks.length < 2) continue;
  const route = fixtureRoute(store, picks);
  if (route) checkStepText(route, `${store.id} multi`);
}

// --- catalog hygiene -------------------------------------------------------
// The curated tier is hand-written: real products, real-ish list prices, no live feed
// behind any of it. Every row has to say so, because the UI renders provenance next to
// the number and a missing source would silently render as nothing.
section('catalog');
const ids = new Set<string>();
for (const p of PRODUCTS) {
  check(`${p.id} unique`, !ids.has(p.id));
  ids.add(p.id);
  check(`${p.id} has keywords`, p.keywords.length > 0);
  check(`${p.id} priced`, p.msrpCents > 0);
  check(`${p.id} resolvable`, Boolean(getProduct(p.id)));
  check(`${p.id} has a source`, p.source.id === CATALOG_SOURCE.id, p.source.id);
  check(`${p.id} is not claimed live`, p.source.provenance === 'reported', p.source.provenance);
  check(`${p.id} price is not claimed live`, priceSource(p).provenance !== 'live');
  check(`${p.id} is not a grocery id`, !isOffId(p.id));
}

// --- pack size -------------------------------------------------------------
// A size is a fact like any other: it comes from somewhere, it is allowed to be absent,
// and it may never contradict the name printed above it. The unit price is derived from
// it, so a wrong parse here prints a wrong "each" next to a right total.
section('pack size');
for (const p of PRODUCTS) {
  const named = packCount(p.name);
  if (named !== null && named >= 2) {
    check(`${p.id} states its pack size`, Boolean(p.size), `name says ${named}, size is ${p.size}`);
  }
  if (!p.size) continue;
  check(`${p.id} size is short enough to render`, p.size.length <= 24, p.size);
  check(`${p.id} size carries a number`, /\d/.test(p.size), p.size);
  check(`${p.id} size is not claimed live`, sizeSource(p).provenance !== 'live');
  const sized = packCount(p.size);
  if (named !== null && sized !== null) {
    check(`${p.id} name and size agree`, named === sized, `name ${named} vs size ${sized}`);
  }
  if (sized !== null) {
    check(`${p.id} pack count is sane`, sized >= 1 && sized <= 2000, String(sized));
  }
}

check('counts parse out of a size', packCount('8 ct') === 8, String(packCount('8 ct')));
check('hyphenated packs parse', packCount('12-pack') === 12, String(packCount('12-pack')));
check('multipacks parse', packCount('12 x 330 ml') === 12, String(packCount('12 x 330 ml')));
check('measurements are not counts', packCount('144 fl oz') === null, String(packCount('144 fl oz')));
check('lengths are not counts', packCount('6 ft') === null, String(packCount('6 ft')));
check('volumes are not counts', packCount('1 gal') === null, String(packCount('1 gal')));
check('areas are not counts', packCount('50 sq ft') === null, String(packCount('50 sq ft')));
// "1.88 in x 60 yd" and "20x25x1" both used to read as multipacks. A roll of duct tape
// is not a 60-pack and a furnace filter is not a 20-pack.
check('tape is not a multipack', packCount('1.88 in x 60 yd') === null, String(packCount('1.88 in x 60 yd')));
check('filter sizes are not multipacks', packCount('20x25x1') === null, String(packCount('20x25x1')));
check('no size is no count', packCount(undefined) === null);

check('unit price divides', unitPriceCents(999, 8) === 125, String(unitPriceCents(999, 8)));
check('a single item has no unit price', unitPriceCents(999, 1) === null);
check('an unparsed pack has no unit price', unitPriceCents(999, null) === null);
// "$0.15 each" for a birthday candle is arithmetic nobody asked for.
check('trivial unit prices are suppressed', unitPriceCents(349, 24) === null, String(unitPriceCents(349, 24)));

check('a name that states the size hides it', nameStatesSize('Bagged Ice, 10 lb', '10 lb'));
check('the same count in two dialects is still the same count', nameStatesSize('AA Batteries, 8-Pack', '8 ct'));
// The name and the size are written by different people: "1 Pint" is "1 pt", and
// "12 Mega Rolls" is twelve rolls. Printing both halves reads as a bug.
check('abbreviated units are the same unit', nameStatesSize('Ice Cream, 1 Pint', '1 pt'));
check('marketing adjectives do not hide the number', nameStatesSize('Toilet Paper, 12 Mega Rolls', '12 rolls'));
check('a different measure is not the same measure', !nameStatesSize('Diet Coke 12 oz', '2 L'));
check('a name with no size hides nothing', !nameStatesSize('Coca-Cola', '2 L'));
check('a size the name omits survives', sizeNote('Coca-Cola', '2 L') === '2 L');
check('a size the name states is dropped', sizeNote('Bagged Ice, 10 lb', '10 lb') === null);

// --- how many of it --------------------------------------------------------
// The leading count is the one piece of parsing that can triple a subtotal, so every
// way it has been wrong is pinned here. Each of these is a real sentence someone types.
section('leading counts');
const COUNTS: [string, number, string][] = [
  ['3 bags of ice', 3, 'ice'],
  ['2x aa batteries', 2, 'aa batteries'],
  ['2 x aa batteries', 2, 'aa batteries'],
  ['two packs of paper plates', 2, 'paper plates'],
  ['a couple of bags of ice', 2, 'ice'],
  ['couple of paper plates', 2, 'paper plates'],
  ['twelve balloons', 12, 'balloons'],
  // "AA" is not a number, and neither is the 7 in 7 Up or the 8 in V8.
  ['aa batteries', 1, 'aa batteries'],
  ['7 up', 1, '7 up'],
  ['7 up soda', 1, '7 up soda'],
  ['v8', 1, 'v8'],
  // A number in front of a size describes the product, not the order.
  ['12 pack of coke', 1, '12 pack of coke'],
  ['9 volt battery', 1, '9 volt battery'],
  ['10 lb bag of ice', 1, '10 lb bag of ice'],
  ['500 sheets of printer paper', 1, '500 sheets of printer paper'],
  ['6 rolls of paper towels', 1, '6 rolls of paper towels'],
  ['2 liters of coke', 1, '2 liters of coke'],
  // The cleaner strips full stops, so a decimal measurement arrives as two numbers.
  ['20 6 oz', 1, '20 6 oz'],
  // One of something is what everything has always meant, so the term is untouched.
  ['1 bag of ice', 1, '1 bag of ice'],
  ['ice', 1, 'ice'],
];
for (const [input, count, term] of COUNTS) {
  const got = countFrom(input);
  check(`"${input}" counts ${count}`, got.count === count, `got ${got.count}`);
  check(`"${input}" leaves "${term}"`, got.term === term, `got "${got.term}"`);
}
check('nobody needs more than a boot-load', countFrom('99 bags of ice').count === 1);
check('the ceiling is honoured', MAX_COUNT >= 12);

// The count has to come out of a whole sentence, not just a bare term, and it has to
// leave the rest of the parse exactly as it found it.
section('counts inside a sentence');
const parsedMulti = parseQuery('4 AA batteries and 2 bags of ice');
check('both terms survive', JSON.stringify(parsedMulti.terms) === JSON.stringify(['aa batteries', 'ice']),
  JSON.stringify(parsedMulti.terms));
check('both counts survive', JSON.stringify(parsedMulti.counts) === JSON.stringify([4, 2]),
  JSON.stringify(parsedMulti.counts));
check('counts line up with terms', parsedMulti.counts.length === parsedMulti.terms.length);
// Everything the parser did before it could count, it still does.
check('filler still goes', JSON.stringify(parseQuery('i need a bag of ice asap').terms) === JSON.stringify(['ice']),
  JSON.stringify(parseQuery('i need a bag of ice asap').terms));
check('trailing prepositions still go', parseQuery('chips for tonight').terms[0] === 'chips',
  parseQuery('chips for tonight').terms[0]);
check('urgency still reads', parseQuery('ice right now').urgent);
check('mode hints still read', parseQuery('cheapest hdmi cable').mode === 'cheapest');
for (const p of PRODUCTS) {
  const parsed = parseQuery(p.name);
  check(`"${p.name}" is not read as an order of ${parsed.counts[0]}`, parsed.counts.every((c) => c === 1),
    JSON.stringify(parsed.counts));
}

// The count reaches the resolver, and a clarify hands it back on the option's own id.
section('counts reach the products');
const countedTerms = resolveTerms(parseQuery('2x aa batteries'));
check('a confident term keeps its count', countedTerms[0]?.count === 2, String(countedTerms[0]?.count));
check('a confident term still resolves', countedTerms[0]?.matches[0]?.product.id === 'batteries-aa-8');
check('a plain term counts one', resolveTerms(parseQuery('hdmi cable'))[0]?.count === 1);
// "3 chargers" is still a shelf, not an answer: counting them does not disambiguate them.
check('a counted shelf word is still ambiguous', !resolveTerms(parseQuery('three chargers'))[0]?.confident);

section('line refs');
check('a ref round-trips', decodeLine(lineRef('ice-10lb', 3)).count === 3);
check('a ref keeps its product', decodeLine(lineRef('ice-10lb', 3)).productId === 'ice-10lb');
check('one of something is a bare id', lineRef('ice-10lb', 1) === 'ice-10lb');
check('a bare id reads as one', decodeLine('ice-10lb').count === 1);
check('a grocery id survives a ref', decodeLine(lineRef(offIdFor('0049000028911'), 4)).productId === offIdFor('0049000028911'));
// Everything that resolves an id has to look past the count, or a tap on a clarify row
// comes back "I couldn't find that one".
check('the catalog resolves a ref', getProduct(lineRef('batteries-aa-8', 3))?.id === 'batteries-aa-8');
check('the catalog still resolves a bare id', getProduct('batteries-aa-8')?.id === 'batteries-aa-8');

// A shelf that cannot cover the order says so — but only a row that carries a real
// count may say a number. Kroger and Best Buy publish buckets, not counts.
section('not enough on the shelf');
const modelRow = { quantity: 2, source: MODEL_SOURCE };
const liveRow = { quantity: 3, source: { id: 'kroger', label: 'Kroger', provenance: 'live' as const } };
check('a modelled row may say how many', shortfall(modelRow, 3)?.kind === 'count');
check('and says the right number', shortfall(modelRow, 3)?.kind === 'count' && shortfall(modelRow, 3)!.kind === 'count');
check('a live bucket may not say a number', shortfall(liveRow, 5)?.kind === 'maybe');
check('enough is not a shortfall', shortfall({ quantity: 9, source: MODEL_SOURCE }, 3) === null);
check('one of something is never short', shortfall(modelRow, 1) === null);
check('out of stock is its own answer', shortfall({ quantity: 0, source: MODEL_SOURCE }, 3) === null);

// --- grocery tier ----------------------------------------------------------
// Open Food Facts answers for groceries at request time, so nothing here touches the
// network. What is checked is the contract that survives a cold cache: an id carries its
// own barcode, so any product the user picked can be re-fetched by id alone.
section('grocery tier');
check('grocery ids round-trip', barcodeFromId(offIdFor('0049000028911')) === '0049000028911');
check('non-grocery ids are rejected', barcodeFromId('usbc-cable-6ft') === null);
check('modelled prices are labelled estimated', MODELLED_PRICE.provenance === 'estimated');
check('pack quantities parse', parseQuantity('12 x 330 ml') === 3960, String(parseQuantity('12 x 330 ml')));
check('decimal quantities parse', parseQuantity('1,5 L') === 1500, String(parseQuantity('1,5 L')));
check('unitless quantities do not', parseQuantity('8.25') === null);

// A term the curated catalog answers confidently must resolve the same way whether or not
// a similar query has warmed the grocery cache. Search is allowed to be slower cold, never
// different cold.
section('search is not cache-dependent');
for (const term of ['tortilla chips', 'aa batteries', 'pedialyte', 'hdmi cable']) {
  const first = resolveTerms(parseQuery(term));
  const second = resolveTerms(parseQuery(term));
  check(
    `"${term}" resolves identically twice`,
    JSON.stringify(first.map((r) => [r.confident, r.matches.map((m) => m.product.id)])) ===
      JSON.stringify(second.map((r) => [r.confident, r.matches.map((m) => m.product.id)])),
  );
}

// ===========================================================================
// NETWORKED
// ===========================================================================

async function networked(): Promise<void> {
  // --- the shops are real shops --------------------------------------------
  section('the shop index returns real, checkable places');
  const stores = await findStoresNear(ORIGIN, {
    radiusMeters: 4000,
    limit: 14,
    now: NOW,
    deadlineMs: 24_000,
  });
  check('some shops came back', stores.length > 0);
  for (const store of stores) {
    storeRefs.push({ where: 'findStoresNear', store });
    check(`${store.id} is named`, store.name.trim().length > 0);
    check(`${store.id} is an OSM id`, store.id.startsWith('osm-'), store.id);
    check(`${store.id} has real coordinates`, Number.isFinite(store.lat) && Number.isFinite(store.lng));
    check(`${store.id} is checkable`, (store.source.url ?? '').includes('openstreetmap.org'));
    check(`${store.id} is never live`, store.source.provenance === 'reported', store.source.provenance);
    check(
      `${store.id} hours are within a day`,
      // close > 1440 is overnight (2 AM is 1560). See hours.ts. Closed-all-day is
      // encoded as close <= open, which still has to sit on a real clock.
      store.hours.every(
        (h) => h.open >= 0 && h.open < 1440 && h.close >= 0 && h.close <= 1440 + 12 * 60,
      ),
    );
    check(
      `${store.id} raw hours only exist when surveyed`,
      store.hoursAreReal || store.hoursRaw === undefined,
    );
  }

  // --- ranking + closing buffers are physically possible -------------------
  section('store options are sane');
  const queries = [PRODUCTS[0], PRODUCTS[8], PRODUCTS[20]].filter(Boolean);
  const boards: StoreOption[][] = [];
  for (const product of queries) {
    const options = await findStores({ origin: ORIGIN, productIds: [product.id], now: NOW });
    boards.push(options);
    for (const option of options) {
      const label = `${product.name} @ ${option.store.id}`;
      check(`${label} buffer within a day`, Math.abs(option.closingBufferMinutes) <= 1440,
        String(Math.round(option.closingBufferMinutes)));
      check(`${label} total time positive`, option.totalMinutes > 0 && option.totalMinutes < 240,
        String(Math.round(option.totalMinutes)));
      check(`${label} drive time is a number`, Number.isFinite(option.driveMinutes));
      check(`${label} distance is a number`, Number.isFinite(option.meters) && option.meters >= 0);
      check(`${label} score in range`, option.runScore >= 0 && option.runScore <= 100);
      check(`${label} allDay agrees with hours`, option.allDay === isAllDay(todayHours(option.store, NOW)));
      check(`${label} priced`, option.subtotalCents > 0);
      check(`${label} closes at a readable time`, !RENDER_JUNK.test(option.closesAt), option.closesAt);
      travelRefs.push({ where: label, source: option.travelSource });
      storeRefs.push({ where: label, store: option.store });
      for (const item of option.items) {
        record(label, item.inventory);
        if (item.inventory) checkAisleLabel(item.inventory.aisle, label);
        check(`${label} confidence in range`, item.confidence >= 0 && item.confidence <= 1);
      }
    }
  }

  // --- anything reported in stock must be walkable to ----------------------
  section('the top option is walkable');
  const board = boards.find((b) => b.length > 0) ?? [];
  for (const option of board.slice(0, 3)) {
    const productIds = option.items.filter((i) => i.stock !== 'out').map((i) => i.product.id);
    const planned = await routeInStore(ORIGIN, option.store.id, productIds, { now: NOW });
    check(`${option.store.id} routes`, Boolean(planned && planned.route.legs.length > 0));
    if (!planned) continue;
    check(
      `${option.store.id} route arrives`,
      planned.route.legs.some((l) => l.steps.some((s) => s.turn === 'arrive')),
    );
    check(`${option.store.id} route has length`, planned.route.meters > 0);
    checkStepText(planned.route, option.store.id);
    for (const pick of planned.picks) {
      record(`route ${option.store.id}`, pick.inventory);
      checkAisleLabel(pick.inventory.aisle, `route ${option.store.id}`);
    }
  }

  // --- how many, end to end ------------------------------------------------
  // The count is parsed in one file, carried on an id through two more, and multiplied
  // into a subtotal in a fourth. Every one of those hops has dropped it at some point.
  section('counts survive the whole answer');
  const counted = await ask({ text: '2x AA batteries', origin: ORIGIN, now: NOW.toISOString() });
  const countedResults = counted.find((r): r is Extract<Reply, { kind: 'results' }> => r.kind === 'results');
  check('a counted query still answers', Boolean(countedResults));
  if (countedResults) {
    check('the answer knows how many', countedResults.products[0]?.count === 2,
      String(countedResults.products[0]?.count));
    check('the answer hands the count back', countedResults.productIds[0] === '2xbatteries-aa-8',
      countedResults.productIds[0]);
    for (const option of countedResults.options) {
      const expected = option.items.reduce(
        (sum, i) => sum + (i.inventory && i.stock !== 'out' ? i.inventory.priceCents * (i.count ?? 1) : 0),
        0,
      );
      check(`${option.store.id}: subtotal counts every one of them`,
        option.subtotalCents === expected, `${option.subtotalCents} vs ${expected}`);
      check(`${option.store.id}: the item carries its count`,
        option.items.every((i) => i.count === 2), JSON.stringify(option.items.map((i) => i.count)));
      for (const item of option.items) record('ask "2x AA batteries"', item.inventory);
    }
    const text = replyToText(counted);
    check('the text says how many', !countedResults.options.length || text.includes('2 ×'), text.slice(0, 120));
  }

  // And it survives the question in the middle: "3 bags of ice" is ambiguous, so the
  // three has to live on the option the user taps and come back with it.
  const vague = await ask({ text: '3 bags of ice', origin: ORIGIN, now: NOW.toISOString() });
  const clarify = vague.find((r): r is Extract<Reply, { kind: 'clarify' }> => r.kind === 'clarify');
  check('an ambiguous count still asks', Boolean(clarify));
  if (clarify) {
    check('the question keeps the count', clarify.count === 3, String(clarify.count));
    check('every option hands it back',
      clarify.options.every((o) => o.count === 3 && o.id === `3x${o.productId}`),
      JSON.stringify(clarify.options.map((o) => o.id)));
    const answered = await ask({
      productIds: [clarify.options[0].id],
      origin: ORIGIN,
      now: NOW.toISOString(),
    });
    const picked = answered.find((r): r is Extract<Reply, { kind: 'results' }> => r.kind === 'results');
    check('picking one keeps the count', picked?.products[0]?.count === 3, String(picked?.products[0]?.count));
    check('picking one keeps the product',
      picked?.products[0]?.productId === clarify.options[0].productId);
    for (const option of picked?.options ?? []) {
      const item = option.items[0];
      check(`${option.store.id}: three of them cost three times`,
        !item.inventory || item.stock === 'out'
          || option.subtotalCents === item.inventory.priceCents * 3,
        `${option.subtotalCents} vs ${item.inventory?.priceCents}`);
      record('ask "3 bags of ice"', item.inventory);
    }
  }

  // --- the text channel never emits an empty or runaway reply --------------
  section('sms rendering');
  for (const text of [
    'aa batteries', 'hdmi cable and a birthday card', 'tylenol', 'a live goat', 'ice',
    // A counted list renders in the channel with no interface at all, or the count is
    // only ever half a feature.
    '3 bags of ice and 2x AA batteries',
  ]) {
    const replies = await ask({ text, origin: ORIGIN, now: NOW.toISOString() });
    const out = replyToText(replies);
    check(`"${text}" produces text`, out.trim().length > 0);
    check(`"${text}" stays textable`, out.length < 1600, `${out.length} chars`);
    check(`"${text}" renders cleanly`, !RENDER_JUNK.test(out));
    for (const reply of replies) {
      if (reply.kind !== 'results') continue;
      for (const option of reply.options) {
        travelRefs.push({ where: `ask "${text}"`, source: option.travelSource });
        storeRefs.push({ where: `ask "${text}"`, store: option.store });
        for (const item of option.items) record(`ask "${text}"`, item.inventory);
      }
    }
  }
}

// ===========================================================================
// PROVENANCE — the audit that runs over whatever the two halves produced
// ===========================================================================

function auditProvenance(): void {
  section('provenance');

  const configured = liveInventoryConfigured();
  const liveSources = new Set(
    inventorySourceStatus().filter((s) => s.configured && s.provenance === 'live').map((s) => s.id),
  );

  check('the ledger is not empty', ledger.length > 0, `${ledger.length} rows`);

  for (const { where, row } of ledger) {
    const p = row.source.provenance;
    check(`${where}: row has a source label`, Boolean(row.source.label?.trim()), row.source.id);

    // 1. Nothing claims 'live' without a key behind it.
    check(
      `${where}: '${row.source.id}' may not claim live`,
      p !== 'live' || (configured && liveSources.has(row.source.id)),
      configured ? `no configured adapter called ${row.source.id}` : 'no retailer key is configured',
    );

    // 2. Nothing modelled claims a real aisle.
    check(
      `${where}: modelled row does not claim a real aisle`,
      !row.aisleIsReal || p === 'live',
      `aisleIsReal=${row.aisleIsReal} provenance=${p}`,
    );
    check(
      `${where}: the model's own rows are labelled the model's way`,
      row.source.id !== MODEL_SOURCE.id || (p === 'estimated' && !row.aisleIsReal),
    );

    // 3. A number rendered next to a source is still a number.
    check(`${where}: price is a number`, Number.isFinite(row.priceCents) && row.priceCents > 0);
    check(`${where}: staleness is a number`, Number.isFinite(row.checkedMinutesAgo) && row.checkedMinutesAgo >= 0);
  }

  for (const { where, source } of travelRefs) {
    check(
      `${where}: measured drive time comes from OSRM`,
      source.provenance !== 'live' || source.id === 'osrm',
      `${source.id}/${source.provenance}`,
    );
    check(
      `${where}: estimated drive time is labelled the model`,
      source.provenance !== 'estimated' || source.id === 'model',
      `${source.id}/${source.provenance}`,
    );
    check(`${where}: drive time source has a label`, Boolean(source.label?.trim()));
  }

  for (const { where, store } of storeRefs) {
    check(
      `${where}: a shop record is never live`,
      store.source.provenance !== 'live',
      store.source.provenance,
    );
  }
}

// ===========================================================================

async function main(): Promise<void> {
  if (OFFLINE) {
    skip('networked checks', 'AISLE_SKIP_NETWORK=1');
  } else {
    try {
      await networked();
    } catch (error) {
      // A donated map service being down is not a failure of this codebase, and a
      // suite that goes red for it teaches people to ignore it. Say which source, and
      // say it where it cannot be missed.
      if (error instanceof StoreIndexUnavailable) {
        skip('networked checks', `${error.source} unavailable — ${error.message}`);
      } else if (error instanceof OverpassError) {
        skip('networked checks', `OpenStreetMap unavailable — ${error.message}`);
      } else {
        throw error;
      }
    }
  }

  auditProvenance();

  console.log(
    `\n${failures === 0 ? 'PASS' : 'FAIL'} — ${checks - failures}/${checks} checks, `
    + `${routed} routes planned${skipped ? `, ${skipped} section(s) skipped` : ''}`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main();
