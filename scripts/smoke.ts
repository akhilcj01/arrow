import { findStores, routeInStore } from '../src/lib/engine';
import { parseQuery, resolveTerms } from '../src/lib/search';
import { money, miles, minutes } from '../src/lib/format';

const origin = { lat: 47.6101, lng: -122.3344 };
const now = new Date('2026-09-10T20:12:00');

for (const q of ['i need a phone charger asap', 'birthday card and a gift bag', 'aa bateries', 'tylenol', 'bag of ice, solo cups and chips']) {
  const parsed = parseQuery(q);
  const resolved = resolveTerms(parsed);
  console.log(`\n"${q}"  mode=${parsed.mode} urgent=${parsed.urgent}`);
  for (const r of resolved) {
    console.log(`   "${r.term}" -> ${r.matches.slice(0,3).map(m => `${m.product.name} (${m.score.toFixed(2)})`).join(' | ') || 'NO MATCH'} confident=${r.confident}`);
  }
}

/** Dev scratch pad: prints one full search and one full walk. Not part of `npm run check`. */
async function main(): Promise<void> {
  const ids = ['usbc-cable-6ft'];
  const opts = await findStores({ origin, productIds: ids, now, mode: 'fastest' });
  console.log(`\n=== ${opts.length} stores for a USB-C cable at 8:12pm ===`);
  for (const o of opts) {
  console.log(
    `${String(o.runScore).padStart(3)} ${o.store.name.padEnd(34)} ${miles(o.meters).padStart(7)}  ${minutes(o.totalMinutes).padStart(7)} total  ` +
    `${money(o.subtotalCents).padStart(8)}  aisle ${o.items[0].inventory?.aisle ?? '-'}  ` +
    `closes ${o.closesAt} (buffer ${Math.round(o.closingBufferMinutes)}m)  conf ${o.items[0].confidence}`,
  );
  for (const r of o.reasons) console.log(`      · ${r}`);
  }

  const multi = await findStores({ origin, productIds: ['ice-10lb','solo-cups-50','chips-party'], now, mode: 'fastest' });
  console.log(`\n=== party run: ${multi.length} stores ===`);
  for (const o of multi.slice(0,3)) {
  console.log(`${o.store.name} complete=${o.complete} ${money(o.subtotalCents)} in-store ${o.inStoreMinutes.toFixed(1)}m`);
  }

  const top = opts[0];
  const r = await routeInStore(origin, top.store.id, ids);
  console.log(`\n=== walking route inside ${top.store.name} ===`);
  if (r) {
  console.log(`entrance=${r.route.entranceId} ${Math.round(r.route.meters*3.28)}ft ${Math.round(r.route.seconds)}s legs=${r.route.legs.length} pts=${r.route.points.length}`);
  for (const leg of r.route.legs) {
    console.log(` LEG → ${leg.label}`);
    for (const s of leg.steps) console.log(`    ${s.turn.padEnd(12)} ${s.text}`);
  }
  } else console.log('NO ROUTE');

  const party = await routeInStore(origin, multi[0].store.id, ['ice-10lb','solo-cups-50','chips-party']);
  console.log(`\n=== multi-stop route inside ${multi[0].store.name} ===`);
  party?.route.legs.forEach(l => console.log(` → ${l.label} (${l.aisle ?? '-'}) ${Math.round(l.meters*3.28)}ft`));
}

void main();
