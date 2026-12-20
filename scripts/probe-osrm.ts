/**
 * Measured vs modelled drive times. Run with `npm run probe:osrm`.
 *
 * Routes from one real coordinate to a set of real shops (coordinates pulled from
 * OpenStreetMap via Overpass — nothing here is invented) and prints the OSRM road answer
 * next to what the haversine + detour-factor model would have said. Two things it exists
 * to prove:
 *
 *  1. The model is wrong in a way that matters. Look at the West Seattle CVS: crow-flies
 *     is short, the road goes around a bay.
 *  2. When OSRM is unavailable the numbers still arrive and the SourceRef changes.
 */
import { haversine, metersToMiles, modelledTravel } from '../src/lib/geo';
import { travelTimes } from '../src/lib/sources/osrm';
import type { Coords } from '../src/lib/types';

/** Downtown Seattle — the app's fallback origin. */
const ORIGIN: Coords = { lat: 47.6101, lng: -122.3344 };

type Place = Coords & { name: string; addr: string };

/** Real shops, real coordinates. Source: OpenStreetMap (ODbL), fetched via Overpass. */
const PLACES: Place[] = [
  { name: 'Target',                addr: '1401 2nd Ave',          lat: 47.608443, lng: -122.338663 },
  { name: 'PCC Corner Market',     addr: '1320 4th Ave',          lat: 47.609088, lng: -122.335265 },
  { name: 'Ace Hardware',          addr: '1915 4th Ave',          lat: 47.612545, lng: -122.339597 },
  { name: 'Uwajimaya',             addr: '600 5th Ave S',         lat: 47.596843, lng: -122.327043 },
  { name: 'Metropolitan Market',   addr: '100 Mercer St',         lat: 47.624769, lng: -122.355058 },
  { name: 'Magnolia Ace Hardware', addr: '2420 32nd Ave W',       lat: 47.640283, lng: -122.398152 },
  { name: "Trader Joe's",          addr: '4555 Roosevelt Way NE', lat: 47.662647, lng: -122.317644 },
  { name: 'Whole Foods Market',    addr: '1026 NE 64th St',       lat: 47.675128, lng: -122.316204 },
  { name: 'CVS Pharmacy',          addr: '4706 42nd Ave SW',      lat: 47.560682, lng: -122.384804 },
];

const NOW = new Date('2026-09-10T17:20:00');

const pad = (s: string, n: number) => s.padEnd(n);
const num = (v: number, n: number, dp = 1) => v.toFixed(dp).padStart(n);

async function main() {
  console.log(`origin  ${ORIGIN.lat}, ${ORIGIN.lng}  (lat, lng)`);
  console.log(`clock   ${NOW.toString()}`);
  console.log(`stores  ${PLACES.length}, one table request\n`);

  const started = Date.now();
  const live = await travelTimes(ORIGIN, PLACES, { now: NOW });
  const elapsed = Date.now() - started;
  const model = modelledTravel(ORIGIN, PLACES, NOW);

  console.log(
    `${pad('store', 24)}${pad('addr', 22)}${pad('crow', 9)}${pad('road', 9)}` +
      `${pad('model', 9)}${pad('osrm', 9)}${pad('delta', 8)}source`,
  );
  console.log('-'.repeat(102));

  for (let i = 0; i < PLACES.length; i++) {
    const p = PLACES[i];
    const crowMi = metersToMiles(haversine(ORIGIN, p));
    const roadMi = metersToMiles(live.meters[i]);
    const delta = live.minutes[i] - model.minutes[i];
    console.log(
      pad(p.name, 24) +
        pad(p.addr, 22) +
        num(crowMi, 5, 1) + pad(' mi', 4) +
        num(roadMi, 5, 1) + pad(' mi', 4) +
        num(model.minutes[i], 5, 1) + pad(' m', 4) +
        num(live.minutes[i], 5, 1) + pad(' m', 4) +
        pad(`${delta >= 0 ? '+' : ''}${delta.toFixed(1)}`, 8) +
        live.sources[i].label,
    );
  }

  console.log(
    `\nbatch source   ${live.source.id} / ${live.source.provenance} — "${live.source.label}"` +
      (live.source.fetchedAt ? `  @ ${live.source.fetchedAt}` : ''),
  );
  console.log(`request time   ${elapsed} ms`);

  const measured = live.sources.filter((s) => s.provenance === 'live').length;
  console.log(`measured       ${measured}/${PLACES.length}`);

  const mean =
    PLACES.reduce((acc, _, i) => acc + Math.abs(live.minutes[i] - model.minutes[i]), 0) / PLACES.length;
  const worst = PLACES.reduce(
    (w, p, i) => {
      const d = Math.abs(live.minutes[i] - model.minutes[i]);
      return d > w.d ? { d, name: p.name } : w;
    },
    { d: 0, name: '' },
  );
  console.log(`model error    ${mean.toFixed(1)} min mean, worst ${worst.d.toFixed(1)} min at ${worst.name}`);
  console.log(
    'caveat         OSRM demo is free-flow (no live traffic); the model applies a rush-hour\n' +
      '               speed curve, so at this clock the truth sits between the two columns.',
  );

  // Cache: same origin + same destination set must not hit the network again.
  const t0 = Date.now();
  await travelTimes(ORIGIN, PLACES, { now: NOW });
  console.log(`cached repeat  ${Date.now() - t0} ms`);

  // Degradation: identical call shape, no network. The numbers still arrive, and the
  // SourceRef says they are guesses.
  const down = await travelTimes(ORIGIN, PLACES, { now: NOW, forceModel: true });
  console.log(
    `\nosrm unavailable -> ${down.source.id} / ${down.source.provenance} — "${down.source.label}"`,
  );
  console.log(
    `  ${PLACES[0].name}: ${down.minutes[0].toFixed(1)}m guessed vs ${live.minutes[0].toFixed(1)}m measured`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
