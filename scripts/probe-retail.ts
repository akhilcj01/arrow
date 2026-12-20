/**
 * Retail source self-test. Run with `npm run probe:retail`.
 *
 * With keys configured it hits the real Kroger and Best Buy APIs and prints the price
 * and the aisle for a real product at a real store — the two facts this app exists to
 * deliver, straight off the wire, with nothing modelled in between.
 *
 * With no keys configured it prints exactly what to do to get them, and exits 0. That
 * is the normal case: the app works without any key, every number just carries the
 * 'estimated' label instead of 'live'.
 *
 * Flags:
 *   --lat --lng     where to look for a Kroger store   (default: downtown Cincinnati)
 *   --term          what to search for                 (default: milk)
 *   --bb-lat --bb-lng  where to look for a Best Buy    (default: Richfield, MN)
 *   --bb-term       what to search for at Best Buy     (default: hdmi cable)
 */
import { readFileSync } from 'node:fs';
import { inventorySourceStatus } from '../src/lib/inventory';
import {
  bestBuyAvailability,
  bestBuyConfigured,
  bestBuySearchProducts,
  bestBuyStoresNear,
  nearestBestBuyStore,
  type BestBuyProduct,
} from '../src/lib/sources/bestbuy';
import {
  krogerAccessToken,
  krogerConfigured,
  krogerLocationsNear,
  krogerSearchProducts,
  primaryAisleLocation,
  shelfHeightFrom,
  sideFrom,
  type KrogerProduct,
} from '../src/lib/sources/kroger';

// `next dev` reads .env.local for you; a bare tsx script does not. Load it here so the
// probe sees the same keys the app does. Anything already in the environment wins.
function loadEnvFiles() {
  for (const file of ['.env.local', '.env']) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const raw of text.split('\n')) {
      const stripped = raw.trim();
      if (!stripped || stripped.startsWith('#')) continue;
      const eq = stripped.indexOf('=');
      if (eq < 1) continue;
      const key = stripped.slice(0, eq).trim();
      if (process.env[key]) continue;
      const value = stripped.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (value) process.env[key] = value;
    }
  }
}

// --- arguments -------------------------------------------------------------

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const num = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const KROGER_AT = { lat: num(flag('lat'), 39.1092), lng: num(flag('lng'), -84.5147) };
const KROGER_TERM = flag('term') ?? 'milk';
const BESTBUY_AT = { lat: num(flag('bb-lat'), 44.87786), lng: num(flag('bb-lng'), -93.2819) };
const BESTBUY_TERM = flag('bb-term') ?? 'hdmi cable';

const money = (dollars: number) => `$${dollars.toFixed(2)}`;
const line = (label: string, value: string) => console.log(`  ${label.padEnd(14)}${value}`);

let failures = 0;

// --- no keys ---------------------------------------------------------------

function printSetup() {
  console.log('No retail API keys configured. Arrow runs fine like this — every price and');
  console.log('aisle is modelled and labelled "Estimated". To get live data:\n');

  console.log('KROGER  — per-store price, stock, and REAL AISLE LOCATIONS.');
  console.log('          Covers Kroger, Fred Meyer, QFC, Ralphs, King Soopers, Smith’s,');
  console.log('          Fry’s, Dillons, Harris Teeter, Mariano’s, Pick ’n Save,');
  console.log('          Food 4 Less, City Market and the rest of the Kroger Co. banners.');
  console.log('  1. Register at https://developer.kroger.com (free).');
  console.log('  2. Create an application. Add the "Products" and "Locations" public APIs.');
  console.log('  3. Copy the Client ID and Client Secret from the app’s Credentials tab.');
  console.log('  4. Put them in .env.local:');
  console.log('       KROGER_CLIENT_ID=...');
  console.log('       KROGER_CLIENT_SECRET=...');
  console.log('     The free tier is rate limited per day; this app caches for 3 minutes.\n');

  console.log('BEST BUY — per-store price and near-real-time stock. No aisle data exists.');
  console.log('  1. Request a key at https://developer.bestbuy.com/ (free, emailed to you).');
  console.log('  2. Put it in .env.local:');
  console.log('       BESTBUY_API_KEY=...\n');

  console.log('Then run this again: npm run probe:retail');
  console.log('Nothing else in the app changes. The only difference is that rows start');
  console.log('arriving with provenance "live" instead of "estimated".');
}

// --- kroger ----------------------------------------------------------------

function describeKroger(product: KrogerProduct) {
  const item = product.items?.[0];
  const regular = item?.price?.regular;
  const promo = item?.price?.promo;
  const aisle = primaryAisleLocation(product.aisleLocations);

  console.log(`\n  ${product.description ?? '(no description)'}`);
  line('size', item?.size ?? '—');
  line(
    'price',
    regular === undefined
      ? 'not priced at this store'
      : promo && promo > 0 && promo < regular
        ? `${money(promo)}  (was ${money(regular)})`
        : money(regular),
  );
  line('stock', item?.inventory?.stockLevel ?? '(not published on this tier)');
  line('in store', item?.fulfillment?.inStore === undefined ? '—' : String(item.fulfillment.inStore));
  if (aisle) {
    const side = sideFrom(aisle.side);
    const shelf = shelfHeightFrom(aisle.shelfNumber);
    line('AISLE', `${aisle.number ?? '—'}${aisle.description ? `  (${aisle.description})` : ''}`);
    line('position', `bay ${aisle.bayNumber ?? '—'}, shelf ${aisle.shelfNumber ?? '—'}`
      + `${shelf ? ` → ${shelf}` : ''}, side ${aisle.side ?? '—'}${side ? ` → ${side}` : ''}`
      + `, ${aisle.numberOfFacings ?? '?'} facings`);
    line('', 'this is planogram data — aisleIsReal: true');
  } else {
    line('AISLE', 'not published for this item — the row falls back to the model');
  }
}

async function probeKroger() {
  console.log('\n' + '-'.repeat(72));
  console.log('KROGER');
  console.log('-'.repeat(72));

  const token = await krogerAccessToken();
  if (!token) {
    console.log('  Could not get an access token. Check KROGER_CLIENT_ID / KROGER_CLIENT_SECRET');
    console.log('  and that the app has the Products and Locations APIs added.');
    failures++;
    return;
  }
  line('token', `ok (${token.length} chars)`);

  const locations = await krogerLocationsNear(KROGER_AT, 10, 5);
  if (!locations.length) {
    console.log(`  No Kroger Co. store within 10 miles of ${KROGER_AT.lat}, ${KROGER_AT.lng}.`);
    console.log('  Try --lat/--lng somewhere Kroger operates.');
    failures++;
    return;
  }

  const location = locations[0];
  line('store', `${location.name ?? location.chain ?? 'Kroger'}  #${location.locationId}`);
  line('address', [location.address?.addressLine1, location.address?.city, location.address?.state]
    .filter(Boolean).join(', ') || '—');

  const products = await krogerSearchProducts(KROGER_TERM, location.locationId ?? '', 5);
  if (!products.length) {
    console.log(`  No products for "${KROGER_TERM}" at that store.`);
    failures++;
    return;
  }

  console.log(`\n  ${products.length} results for "${KROGER_TERM}":`);
  for (const product of products) describeKroger(product);

  const withAisle = products.filter((p) => (p.aisleLocations ?? []).length > 0).length;
  console.log(`\n  ${withAisle}/${products.length} results carried a real aisle location.`);
  if (!withAisle) {
    console.log('  Arrow data is per-store and not universal. Try another store or term.');
  }
}

// --- best buy --------------------------------------------------------------

function describeBestBuy(product: BestBuyProduct) {
  console.log(`\n  ${product.name ?? '(no name)'}`);
  line('sku', String(product.sku ?? '—'));
  const sale = product.salePrice;
  const regular = product.regularPrice;
  line('price', sale === undefined ? '—'
    : regular !== undefined && regular > sale ? `${money(sale)}  (was ${money(regular)})`
      : money(sale));
  line('in stores', String(product.inStoreAvailability ?? '—'));
  line('updated', product.inStoreAvailabilityUpdateDate ?? '—');
}

async function probeBestBuy() {
  console.log('\n' + '-'.repeat(72));
  console.log('BEST BUY');
  console.log('-'.repeat(72));

  const stores = await bestBuyStoresNear(BESTBUY_AT, 25, 10);
  if (!stores.length) {
    console.log(`  No Best Buy within 25 miles of ${BESTBUY_AT.lat}, ${BESTBUY_AT.lng},`);
    console.log('  or the key was rejected. Check BESTBUY_API_KEY.');
    failures++;
    return;
  }
  // The area() query comes back sorted by proximity, so the first row is the one.
  const store = nearestBestBuyStore(stores, BESTBUY_AT) ?? stores[0];
  line('store', `${store.longName ?? store.name}  #${store.storeId}`);
  line('type', store.storeType ?? '—');

  const terms = BESTBUY_TERM.split(/\s+/).filter(Boolean);
  const products = await bestBuySearchProducts(terms, 5);
  if (!products.length) {
    console.log(`  No products for "${BESTBUY_TERM}".`);
    failures++;
    return;
  }

  console.log(`\n  ${products.length} results for "${BESTBUY_TERM}":`);
  for (const product of products) describeBestBuy(product);

  const first = products.find((p) => p.sku !== undefined);
  if (!first?.sku) return;

  const availability = await bestBuyAvailability(first.sku, { storeId: store.storeId });
  console.log(`\n  In-store availability for sku ${first.sku} at #${store.storeId}:`);
  if (!availability) {
    line('result', 'the availability endpoint returned nothing');
    failures++;
    return;
  }
  const held = (availability.stores ?? []).find(
    (s) => String(s.storeID ?? s.storeId) === String(store.storeId),
  );
  line('holds it', held ? 'yes' : 'no — Best Buy omits stores that are out');
  if (held) line('low stock', String(held.lowStock ?? false));
  line('nearby', `${(availability.stores ?? []).length} stores carry it`);
  console.log('  Best Buy publishes no planogram, so this row carries aisleIsReal: false.');
}

// --- main ------------------------------------------------------------------

async function main() {
  loadEnvFiles();

  console.log('Arrow — retail source probe\n');
  for (const source of inventorySourceStatus()) {
    const mark = source.configured ? 'configured' : 'not configured';
    console.log(`  ${source.label.padEnd(10)} ${mark.padEnd(16)} ${source.envKeys.join(', ') || '—'}`);
  }
  console.log('');

  if (!krogerConfigured() && !bestBuyConfigured()) {
    printSetup();
    process.exit(0);
  }

  if (krogerConfigured()) await probeKroger();
  else console.log('\nKroger: skipped, no KROGER_CLIENT_ID / KROGER_CLIENT_SECRET.');

  if (bestBuyConfigured()) await probeBestBuy();
  else console.log('\nBest Buy: skipped, no BESTBUY_API_KEY.');

  console.log('');
  process.exit(failures ? 1 : 0);
}

main();
