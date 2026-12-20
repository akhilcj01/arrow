/**
 * Probe Open Food Facts with real terms and print exactly what comes back.
 * `npm run probe:off` — or `npm run probe:off -- "pop tarts" "oat milk"`.
 *
 * This exists because the difference between "the integration works" and "the integration
 * returns usable rows" is only visible by looking: whether the name is a product or a
 * contributor's essay, whether the pack size parsed, and — the whole reason for this
 * source — whether there is a real photograph instead of an emoji standing in for one.
 */
import { clearOffCache, parseQuantity } from '../src/lib/sources/openfoodfacts';
import { findGroceries, priceSource } from '../src/lib/catalog';
import { money } from '../src/lib/format';
import { parseQuery, resolveTermsAsync } from '../src/lib/search';

const TERMS = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['tortilla chips', 'diet coke', 'pedialyte'];

async function main() {
  clearOffCache();

  for (const term of TERMS) {
    const started = Date.now();
    // Generous by probe standards: in the app this leg is capped at 1.2s and degrades
    // to local-only, which would hide exactly what we came here to look at.
    const hits = await findGroceries(term, { limit: 5, timeoutMs: 8000 });
    const ms = Date.now() - started;

    console.log(`\n"${term}" — ${hits.length} hit${hits.length === 1 ? '' : 's'} in ${ms}ms`);
    if (!hits.length) {
      console.log('   (nothing — throttled, offline, or genuinely not groceries)');
      continue;
    }
    for (const p of hits) {
      const grams = p.size ? parseQuantity(p.size) : null;
      const size = p.size ? `${p.size} → ${grams === null ? 'unparsed' : `${Math.round(grams)} g/ml`}` : 'no size';
      console.log(`   ${p.brand} · ${p.name}`);
      console.log(`      ${p.id}  ${p.category}  ${size}`);
      console.log(`      ${money(p.msrpCents)} (${priceSource(p).label}, ${priceSource(p).provenance})`);
      console.log(`      image: ${p.imageUrl ?? 'NONE'}`);
      console.log(`      source: ${p.source.label} ${p.source.provenance} ${p.source.url}`);
    }
  }

  // The same terms through the real search path, to show tiering and the clarify gate.
  console.log('\n--- through search (local tier ranks above remote) ---');
  for (const term of TERMS) {
    const started = Date.now();
    const resolved = await resolveTermsAsync(parseQuery(term));
    const ms = Date.now() - started;
    for (const r of resolved) {
      const list = r.matches
        .slice(0, 3)
        .map((m) => `${m.tier === 'local' ? 'L' : 'R'} ${m.product.name} (${m.score.toFixed(2)})`)
        .join(' | ');
      console.log(`"${r.term}" confident=${r.confident} ${ms}ms\n   ${list || 'NO MATCH'}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
