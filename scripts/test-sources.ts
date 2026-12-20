/**
 * Unit tests for the retail source adapters. Run with `npm run test:sources`.
 *
 * These exist because the adapters will ship having never run against the real APIs.
 * Every decision that could put a wrong price or a wrong aisle in front of someone
 * lives in a pure function, and every one of those is exercised here against fixture
 * JSON in `src/lib/sources/__fixtures__/` that matches the documented payload shape —
 * `kroger-products.json` is a verbatim capture of a real /v1/products response.
 *
 * Nothing here touches the network. `fetch` is replaced with a landmine to prove it.
 */
import { getProduct } from '../src/lib/catalog';
import {
  MODEL_SOURCE,
  confidence,
  inventoryFor,
  inventorySourceStatus,
  modelInventoryFor,
  placementOf,
  stockLevel,
  type Placement,
} from '../src/lib/inventory';
import {
  bestBuyRowFrom,
  bestBuySearchTerms,
  holdsSku,
  isBestBuyBanner,
  minutesSince,
  nearestBestBuyStore,
  pickBestBuyMatch,
  type BestBuyAvailabilityResponse,
  type BestBuyProductsResponse,
  type BestBuyStoresResponse,
} from '../src/lib/sources/bestbuy';
import {
  isKrogerBanner,
  krogerCanAnswer,
  krogerRowFrom,
  krogerSearchTerm,
  nearestKrogerLocation,
  pickKrogerMatch,
  primaryAisleLocation,
  shelfHeightFrom,
  sideFrom,
  type KrogerLocationsResponse,
  type KrogerProduct,
  type KrogerProductsResponse,
} from '../src/lib/sources/kroger';
import type { Product, Store } from '../src/lib/types';

import krogerMilkJson from '../src/lib/sources/__fixtures__/kroger-products.json';
import krogerBatteriesJson from '../src/lib/sources/__fixtures__/kroger-products-batteries.json';
import krogerLocationsJson from '../src/lib/sources/__fixtures__/kroger-locations.json';
import bestBuyProductsJson from '../src/lib/sources/__fixtures__/bestbuy-products.json';
import bestBuyStoresJson from '../src/lib/sources/__fixtures__/bestbuy-stores.json';
import bestBuyAvailabilityJson from '../src/lib/sources/__fixtures__/bestbuy-availability.json';

const krogerMilk = krogerMilkJson as unknown as KrogerProductsResponse;
const krogerBatteries = krogerBatteriesJson as unknown as KrogerProductsResponse;
const krogerLocations = krogerLocationsJson as unknown as KrogerLocationsResponse;
const bestBuyProducts = bestBuyProductsJson as unknown as BestBuyProductsResponse;
const bestBuyStores = bestBuyStoresJson as unknown as BestBuyStoresResponse;
const bestBuyAvailability = bestBuyAvailabilityJson as unknown as BestBuyAvailabilityResponse;

// --- harness ---------------------------------------------------------------

let failures = 0;
let checks = 0;

function check(name: string, ok: boolean, detail = '') {
  checks++;
  if (!ok) {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq<T>(name: string, actual: T, expected: T) {
  check(name, Object.is(actual, expected), `got ${String(actual)}, want ${String(expected)}`);
}

function section(title: string) {
  console.log(`\n${title}`);
}

// --- fixtures --------------------------------------------------------------

const storeSource = { id: 'test', label: 'Test', provenance: 'reported' as const };

const krogerStore: Store = {
  id: 'kr-1',
  retailerId: 'target', // the router keys off `brand`, not our seven-chain enum
  name: 'Kroger — Downtown',
  brand: 'Kroger',
  address: '1420 Vine St',
  phone: '(513) 381-0101',
  lat: 39.1092,
  lng: -84.5147,
  floorplanId: 'bigbox',
  hours: Array.from({ length: 7 }, () => ({ open: 360, close: 1380 })),
  hoursAreReal: true,
  source: storeSource,
};

const bestBuyStore: Store = {
  ...krogerStore,
  id: 'bb-1',
  retailerId: 'bestbuy',
  name: 'Best Buy — Richfield',
  brand: 'Best Buy',
  lat: 44.87786,
  lng: -93.2819,
  floorplanId: 'electronics',
};

const placement: Placement = {
  aisle: 'W9',
  fixtureId: 'aisle-w9',
  bay: 0.42,
  side: 'left',
  shelf: 'waist',
};

const productOf = (id: string): Product => {
  const product = getProduct(id);
  if (!product) throw new Error(`catalog is missing ${id} — the tests are out of date`);
  return product;
};

const milk = productOf('milk-gallon');
const batteriesAA = productOf('batteries-aa-8');
const hdmi = productOf('hdmi-cable-6ft');

const FETCHED_AT = '2026-09-10T19:00:00.000Z';

// --- kroger: shape of the real capture -------------------------------------
section('kroger — the captured /v1/products response');

const milkProduct = (krogerMilk.data ?? [])[0];
check('capture has one product', Boolean(milkProduct));
check('capture carries aisleLocations', (milkProduct?.aisleLocations ?? []).length === 2);
eq('capture price is dollars', milkProduct?.items?.[0]?.price?.regular, 2.29);
eq('capture promo of 0 means no promo', milkProduct?.items?.[0]?.price?.promo, 0);
eq('capture fulfilment is per-store', milkProduct?.items?.[0]?.fulfillment?.inStore, true);

const milkRow = krogerRowFrom({
  store: krogerStore,
  product: milk,
  match: milkProduct as KrogerProduct,
  locationId: '01400943',
  placement,
  fetchedAt: FETCHED_AT,
});
check('capture maps to a row', Boolean(milkRow));
eq('price in cents', milkRow?.priceCents, 229);
eq('no sale price', milkRow?.wasPriceCents, undefined);
eq('aisle is the real one', milkRow?.aisle, '100');
eq('aisle is flagged real', milkRow?.aisleIsReal, true);
eq('side L becomes left', milkRow?.side, 'left');
eq('shelf 4 is the bottom shelf', milkRow?.shelf, 'bottom');
eq('provenance is live', milkRow?.source.provenance, 'live');
eq('source is labelled by banner', milkRow?.source.label, 'Kroger');
eq('fetch time is carried', milkRow?.source.fetchedAt, FETCHED_AT);
eq('live rows are not stale', milkRow?.checkedMinutesAgo, 0);
eq('routing keeps the modelled fixture', milkRow?.fixtureId, placement.fixtureId);
eq('in stock via fulfilment', stockLevel(milkRow ?? null), 'high');

// --- kroger: matching ------------------------------------------------------
section('kroger — matching');

const batteryCandidates = krogerBatteries.data ?? [];
const aaMatch = pickKrogerMatch(batteryCandidates, batteriesAA);
eq('AA batteries match the AA entry', aaMatch?.productId, '0004133302305');
check('AAA is never the answer for AA', aaMatch?.description?.includes('AAA') !== true);

const aaaOnly = batteryCandidates.filter((p) => p.description?.includes('AAA'));
eq('AA against an AAA-only shelf refuses', pickKrogerMatch(aaaOnly, batteriesAA), null);
eq('whole milk does not match 2% milk', pickKrogerMatch(krogerMilk.data ?? [], milk), null);
eq('nothing matches nothing', pickKrogerMatch([], batteriesAA), null);

eq('search term drops the size qualifier', krogerSearchTerm(batteriesAA), 'Duracell AA Batteries');
eq('search term drops a placeholder brand', krogerSearchTerm(milk), 'Whole Milk');

// --- kroger: aisle + price mapping -----------------------------------------
section('kroger — aisle and price mapping');

const aaRow = krogerRowFrom({
  store: krogerStore,
  product: batteriesAA,
  match: aaMatch as KrogerProduct,
  locationId: '01400943',
  placement,
  fetchedAt: FETCHED_AT,
});
eq('promo becomes the price', aaRow?.priceCents, 999);
eq('regular becomes the was-price', aaRow?.wasPriceCents, 1299);
eq('the home bay wins over the endcap', aaRow?.aisle, '12');
eq('side R becomes right', aaRow?.side, 'right');
eq('shelf 2 is eye level', aaRow?.shelf, 'eye');
eq('LOW reads as low', stockLevel(aaRow ?? null), 'low');

const houseBrand = batteryCandidates.find((p) => p.productId === '0001111087324');
const houseRow = krogerRowFrom({
  store: krogerStore,
  product: batteriesAA,
  match: houseBrand as KrogerProduct,
  locationId: '01400943',
  placement,
  fetchedAt: FETCHED_AT,
});
eq('no planogram means no real aisle', houseRow?.aisleIsReal, false);
eq('and the aisle falls back to the model', houseRow?.aisle, placement.aisle);
eq('but the price is still live', houseRow?.source.provenance, 'live');
eq('house brand price', houseRow?.priceCents, 799);

const outOfStock = batteryCandidates.find((p) => p.brand === 'Energizer');
const outRow = krogerRowFrom({
  store: krogerStore,
  product: batteriesAA,
  match: outOfStock as KrogerProduct,
  locationId: '01400943',
  placement,
  fetchedAt: FETCHED_AT,
});
eq('TEMPORARILY_OUT_OF_STOCK reads as out', stockLevel(outRow ?? null), 'out');
eq('an out row still has its real price', outRow?.priceCents, 1349);

eq('a product with no price is not an answer', krogerRowFrom({
  store: krogerStore,
  product: batteriesAA,
  match: { productId: 'x', description: 'No price here', items: [{ itemId: 'x' }] },
  locationId: '01400943',
  placement,
  fetchedAt: FETCHED_AT,
}), null);

eq('facings pick the primary location', primaryAisleLocation(aaMatch?.aisleLocations)?.number, '12');
eq('no locations, no primary', primaryAisleLocation(undefined), null);
eq('sideFrom L', sideFrom('L'), 'left');
eq('sideFrom r', sideFrom('r'), 'right');
eq('sideFrom garbage', sideFrom('middle'), null);
eq('shelf 1 is the top', shelfHeightFrom('1'), 'top');
eq('shelf 3 is waist', shelfHeightFrom('3'), 'waist');
eq('shelf 9 is the bottom', shelfHeightFrom('9'), 'bottom');
eq('shelf blank is nothing', shelfHeightFrom(''), null);

// --- kroger: store identity ------------------------------------------------
section('kroger — store identity');

const locations = krogerLocations.data ?? [];
eq('the store at the coordinates matches',
  nearestKrogerLocation(locations, krogerStore)?.locationId, '01400943');
eq('a shop a kilometre away does not',
  nearestKrogerLocation(locations, { ...krogerStore, lat: 39.1192, lng: -84.5147 }), null);
eq('an empty result matches nothing', nearestKrogerLocation([], krogerStore), null);

for (const banner of ['Kroger', 'Fred Meyer', "Smith's Food and Drug", 'QFC', "Pick 'n Save", 'Harris Teeter']) {
  check(`${banner} is a Kroger banner`, isKrogerBanner(banner));
}
for (const other of ['PayLess ShoeSource', "Trader Joe's", 'Best Buy', 'Safeway', '', undefined]) {
  check(`${other ?? '(undefined)'} is not a Kroger banner`, !isKrogerBanner(other));
}
check('Best Buy is a Best Buy', isBestBuyBanner('Best Buy'));
check('Best Western is not', !isBestBuyBanner('Best Western'));

check('no credentials, no Kroger answer', !krogerCanAnswer(krogerStore, batteriesAA));

// --- best buy --------------------------------------------------------------
section('best buy — matching and mapping');

const bbCandidates = bestBuyProducts.products ?? [];
const hdmiMatch = pickBestBuyMatch(bbCandidates, hdmi);
eq('HDMI cable matches the Belkin HDMI cable', hdmiMatch?.sku, 6428989);
eq('a wall charger is not an HDMI cable',
  pickBestBuyMatch(bbCandidates.filter((p) => p.sku === 6390161), hdmi), null);
check('search terms are single words', bestBuySearchTerms(hdmi).every((t) => !t.includes(' ')));
check('search terms lead with the brand', bestBuySearchTerms(hdmi)[0] === 'belkin');

const NOW_MS = Date.parse('2026-09-10T16:31:00');

const liveRow = bestBuyRowFrom({
  store: bestBuyStore,
  product: hdmi,
  match: hdmiMatch!,
  availability: bestBuyAvailability,
  storeId: 281,
  placement,
  fetchedAt: FETCHED_AT,
  nowMs: NOW_MS,
});
eq('sale price wins', liveRow?.priceCents, 2499);
eq('regular price is the was-price', liveRow?.wasPriceCents, 2999);
eq('per-store answer is live', liveRow?.source.provenance, 'live');
eq('lowStock reads as low', stockLevel(liveRow ?? null), 'low');
eq('best buy never claims a real aisle', liveRow?.aisleIsReal, false);
eq('and uses the modelled aisle', liveRow?.aisle, placement.aisle);
eq('a live per-store answer is not stale', liveRow?.checkedMinutesAgo, 0);

const absentRow = bestBuyRowFrom({
  store: bestBuyStore,
  product: hdmi,
  match: hdmiMatch!,
  availability: bestBuyAvailability,
  storeId: 611,
  placement,
  fetchedAt: FETCHED_AT,
  nowMs: NOW_MS,
});
eq('a store missing from the list is out', stockLevel(absentRow ?? null), 'out');
eq('and that is still a live fact', absentRow?.source.provenance, 'live');

const catalogRow = bestBuyRowFrom({
  store: bestBuyStore,
  product: hdmi,
  match: hdmiMatch!,
  availability: null,
  storeId: null,
  placement,
  fetchedAt: FETCHED_AT,
  nowMs: NOW_MS,
});
eq('no store proof means reported, not live', catalogRow?.source.provenance, 'reported');
eq('catalog stock is a hedge, not a count', stockLevel(catalogRow ?? null), 'high');
eq('staleness comes off the update date', catalogRow?.checkedMinutesAgo, 60);

const notSoldInStores = bestBuyRowFrom({
  store: bestBuyStore,
  product: hdmi,
  match: { ...hdmiMatch!, inStoreAvailability: false },
  availability: null,
  storeId: null,
  placement,
  fetchedAt: FETCHED_AT,
  nowMs: NOW_MS,
});
eq('not sold in stores is out', stockLevel(notSoldInStores ?? null), 'out');

eq('a product with no price is not an answer', bestBuyRowFrom({
  store: bestBuyStore,
  product: hdmi,
  match: { sku: 1, name: 'Mystery' },
  availability: null,
  storeId: null,
  placement,
  fetchedAt: FETCHED_AT,
  nowMs: NOW_MS,
}), null);

eq('storeID and storeId are both read',
  holdsSku({ stores: [{ storeId: 42, lowStock: false }] }, '42')?.storeId, 42);
eq('an unknown store holds nothing', holdsSku(bestBuyAvailability, 9999), null);
eq('minutesSince clamps a future timestamp',
  minutesSince('2026-09-11T00:00:00', NOW_MS), 0);
eq('minutesSince ignores nonsense', minutesSince('not a date', NOW_MS), null);

eq('the store at the coordinates matches',
  nearestBestBuyStore(bestBuyStores.stores ?? [], bestBuyStore)?.storeId, 281);
eq('a shop a kilometre away does not',
  nearestBestBuyStore(bestBuyStores.stores ?? [], { ...bestBuyStore, lat: 44.8869 }), null);

// --- the router ------------------------------------------------------------
// The router is async, so the rest runs inside main().

async function main() {
    section('router — with no keys configured');

  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error('the router made a network request with no keys configured');
  }) as typeof fetch;

  const modelled = modelInventoryFor(bestBuyStore, hdmi);
  check('the model still answers', Boolean(modelled));
  eq('and says so', modelled?.source.id, MODEL_SOURCE.id);
  eq('with estimated provenance', modelled?.source.provenance, 'estimated');
  eq('and never claims a real aisle', modelled?.aisleIsReal, false);

  const again = modelInventoryFor(bestBuyStore, hdmi);
  eq('the model is reproducible',
    JSON.stringify(modelled), JSON.stringify(again));

  const routed = await inventoryFor(bestBuyStore, hdmi);
  eq('the router returns the modelled row untouched',
    JSON.stringify(routed), JSON.stringify(modelled));

  const noCategory = await inventoryFor(bestBuyStore, productOf('dog-food-15lb'));
  eq('a shop that does not carry it has no row', noCategory, null);

  globalThis.fetch = realFetch;

  eq('placementOf round-trips', placementOf(modelled!).fixtureId, modelled!.fixtureId);

  section('confidence ceilings');
  const base = { ...modelled!, checkedMinutesAgo: 0, quantity: 20 };
  eq('a live count can be nearly certain',
    confidence({ ...base, source: { id: 'kroger', label: 'Kroger', provenance: 'live' } }), 0.99);
  eq('a real but not-this-store count cannot',
    confidence({ ...base, source: { id: 'bestbuy', label: 'Best Buy', provenance: 'reported' } }), 0.85);
  // The ceilings have to stay monotonic in trust. This assertion used to demand 0.97 for
  // a modelled row — the value from before the ceilings existed — which is the exact
  // inversion `CONFIDENCE_CEILING` was introduced to kill: a guess scoring more
  // trustworthy than a real number that merely was not scoped to this building.
  eq('a modelled row sits below both', confidence(base), 0.70);
  eq('no row, no confidence', confidence(null), 0);

  section('source status');
  const status = inventorySourceStatus();
  eq('three sources are described', status.length, 3);
  check('the model is always available', status.some((s) => s.id === 'model' && s.configured));
  check('the live sources name their env keys',
    status.filter((s) => s.id !== 'model').every((s) => s.envKeys.length > 0));

  // --- done ------------------------------------------------------------------
  console.log(`\n${failures ? 'FAILED' : 'ok'} — ${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main();
