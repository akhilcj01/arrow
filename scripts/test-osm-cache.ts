/**
 * The store index is the one layer with no model to fall back on, and it depends on a
 * donated service that rate-limits and goes down. This proves the disk cache turns that
 * outage into "results from earlier" instead of "no answer".
 *
 * Run with `npm run test:cache`. Needs no network — it stubs fetch to fail.
 */
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { clearOsmCache, fetchShopsNear } from '../src/lib/sources/osm';

const ORIGIN = { lat: 47.6101, lng: -122.3344 };
const RADIUS = 2000;

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// Mirror osm.ts's key + filename derivation.
const key = `${ORIGIN.lat.toFixed(3)},${ORIGIN.lng.toFixed(3)}/${RADIUS}`;
function diskFile(k: string) {
  let h = 2166136261;
  for (let i = 0; i < k.length; i++) {
    h ^= k.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `.cache/osm/${(h >>> 0).toString(16)}.json`;
}

const SEEDED = {
  places: [
    {
      ref: 'node/1',
      type: 'node' as const,
      osmId: 1,
      lat: 47.6105,
      lng: -122.335,
      tags: { name: 'Cached Corner Market', shop: 'convenience' },
      url: 'https://www.openstreetmap.org/node/1',
    },
  ],
  fetchedAt: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
  endpoint: 'https://overpass-api.de/api/interpreter',
  cached: false,
  center: { lat: 47.61, lng: -122.334 },
  radiusMeters: RADIUS,
};

async function main() {
  const realFetch = globalThis.fetch;
  console.log('\nstale-if-error');

  // Seed a day-old entry, then make every network call fail.
  await mkdir('.cache/osm', { recursive: true });
  await writeFile(
    diskFile(key),
    JSON.stringify({ at: Date.now() - 26 * 60 * 60 * 1000, key, value: SEEDED }),
    'utf8',
  );
  clearOsmCache();
  globalThis.fetch = (async () => {
    throw new Error('network down (simulated)');
  }) as typeof fetch;

  try {
    const result = await fetchShopsNear(ORIGIN, RADIUS, { deadlineMs: 2000 });
    check('serves the cached index instead of throwing', result.places.length === 1);
    check('marks it stale', result.stale === true);
    check('keeps the original fetch time', result.fetchedAt === SEEDED.fetchedAt);
    check('names the shop it cached', result.places[0]?.tags.name === 'Cached Corner Market');
  } catch (error) {
    check('serves the cached index instead of throwing', false, (error as Error).message);
  }

  console.log('\nno cache, no network');
  await rm('.cache/osm', { recursive: true, force: true });
  clearOsmCache();
  try {
    await fetchShopsNear({ lat: 40.758, lng: -73.9855 }, RADIUS, { deadlineMs: 2000 });
    check('still fails loudly when there is nothing to serve', false, 'it returned instead');
  } catch (error) {
    check(
      'still fails loudly when there is nothing to serve',
      /Overpass unavailable/.test((error as Error).message),
    );
  }

  globalThis.fetch = realFetch;
  clearOsmCache();
  console.log(failures === 0 ? '\nPASS' : `\nFAIL — ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}
main();
