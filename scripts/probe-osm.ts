/**
 * Hits the real Overpass API and prints what came back. No mocks, no fixtures.
 *
 *   npm run probe:osm                       # downtown Seattle, 2 km
 *   npm run probe:osm -- 40.7128,-74.0060   # anywhere
 *   npm run probe:osm -- 48.8566,2.3522 3000 30
 *   npm run probe:osm -- 47.6205,-122.3212 1200 24 2026-09-11T22:00   # pretend it's Friday
 *
 * Args: [lat,lng] [radiusMeters] [limit] [ISO time, for the hours parse]
 */

import { closingLabel, isAllDay, isOpen, minutesUntilClose, todayHours } from '../src/lib/hours';
import { FALLBACK_ORIGIN, findStoresNear, isKnownChain, storeMark } from '../src/lib/stores';
import { osmCacheSize, OverpassError } from '../src/lib/sources/osm';
import { haversine, metersToMiles } from '../src/lib/geo';
import type { Coords } from '../src/lib/types';

const [where, radiusArg, limitArg, nowArg] = process.argv.slice(2);

const origin: Coords = (() => {
  if (!where) return FALLBACK_ORIGIN;
  const [lat, lng] = where.split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new Error(`Bad origin "${where}". Use lat,lng — e.g. 47.6101,-122.3344`);
  }
  return { lat, lng };
})();

const radiusMeters = Number(radiusArg) || 2000;
const limit = Number(limitArg) || 20;
const now = nowArg ? new Date(nowArg) : new Date();
if (Number.isNaN(now.getTime())) throw new Error(`Bad time "${nowArg}"`);

const pad = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));

async function main() {
  console.log(`origin ${origin.lat},${origin.lng}  radius ${radiusMeters}m  limit ${limit}`);
  console.log(`now    ${now.toString()}\n`);

  const t0 = Date.now();
  const stores = await findStoresNear(origin, { radiusMeters, limit, now });
  const networkMs = Date.now() - t0;

  const t1 = Date.now();
  await findStoresNear(origin, { radiusMeters, limit, now });
  const cachedMs = Date.now() - t1;

  console.log(`${stores.length} stores in ${networkMs}ms; same search again in ${cachedMs}ms (cache entries: ${osmCacheSize()})\n`);

  console.log(
    pad('NAME', 30) + pad('DIST', 8) + pad('ARCHETYPE', 21) + pad('TODAY', 40) + 'HOURS / RAW TAG',
  );
  for (const s of stores) {
    const meters = haversine(origin, s);
    const h = todayHours(s, now);
    const left = isAllDay(h) ? '' : ` ${Math.round(minutesUntilClose(s, now))}m left`;
    const state = isOpen(s, now)
      ? `open · ${closingLabel(s, now)}${left}`
      : `shut · ${closingLabel(s, now)}`;
    console.log(
      pad(`${storeMark(s)}  ${s.name}`, 30) +
        pad(`${metersToMiles(meters).toFixed(2)}mi`, 8) +
        pad(`${s.retailerId}/${s.floorplanId}`, 21) +
        pad(`${h.open}-${h.close} ${state}`, 40) +
        (s.hoursAreReal
          ? `real   "${s.hoursRaw}"`
          : `ASSUMED ${s.hoursRaw ? `(unparseable "${s.hoursRaw}")` : '(no tag)'}`),
    );
  }

  const withReal = stores.filter((s) => s.hoursAreReal).length;
  const chains = stores.filter(isKnownChain).length;
  console.log(
    `\nhours: ${withReal}/${stores.length} surveyed, ${stores.length - withReal} assumed by shop type`,
  );
  console.log(
    `brands: ${chains} known chains, ${stores.length - chains} independents (archetype pricing only)`,
  );

  // The two cases a hand-rolled parser always gets wrong, straight off the map.
  const allDay = stores.filter((s) => isAllDay(todayHours(s, now)));
  const pastMidnight = stores.filter((s) => todayHours(s, now).close > 1440);
  for (const s of [...allDay, ...pastMidnight]) {
    const h = todayHours(s, now);
    console.log(
      `  edge  ${pad(s.name, 26)} ${pad(`${h.open}-${h.close}`, 10)} ${pad(closingLabel(s, now), 16)} "${s.hoursRaw}"`,
    );
  }

  const sample = stores[0];
  if (sample) {
    console.log(
      `\nsample row  ${sample.name}\n  id       ${sample.id}\n  address  ${sample.address || '(untagged)'}` +
        `\n  phone    ${sample.phone || '(untagged)'}\n  coords   ${sample.lat},${sample.lng}` +
        `\n  source   ${sample.source.label} (${sample.source.provenance}) ${sample.source.url}` +
        `\n  fetched  ${sample.source.fetchedAt}`,
    );
  }
}

main().catch((err) => {
  if (err instanceof OverpassError) {
    console.error(`\nOVERPASS FAILED — no stores, and no fake ones either.\n${err.message}`);
    for (const a of err.attempts) console.error(`  ${a.endpoint} → ${a.status ?? '-'} ${a.problem}`);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
