import { money, staleness } from './format';
import type { RankMode, StoreOption } from './types';

/** Weights per mode. They sum to 1 within each mode. */
const WEIGHTS: Record<RankMode, { time: number; price: number; stock: number; buffer: number; distance: number }> = {
  fastest:   { time: 0.42, price: 0.12, stock: 0.24, buffer: 0.16, distance: 0.06 },
  cheapest: { time: 0.18, price: 0.54, stock: 0.18, buffer: 0.04, distance: 0.06 },
  closest:  { time: 0.18, price: 0.08, stock: 0.14, buffer: 0.04, distance: 0.56 },
};

/** Map a value into 0-1 where lower is better, relative to the field. */
function invNorm(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  if (max - min < 1e-6) return 1;
  return 1 - (value - min) / (max - min);
}

export function scoreOptions(options: StoreOption[], mode: RankMode): StoreOption[] {
  if (!options.length) return options;
  const w = WEIGHTS[mode];

  const reachable = options.filter((o) => o.openNow && o.closingBufferMinutes > 0);
  const pool = reachable.length ? reachable : options;

  const times = pool.map((o) => o.totalMinutes);
  const prices = pool.filter((o) => o.complete).map((o) => o.subtotalCents);
  const dists = pool.map((o) => o.meters);
  const [tMin, tMax] = [Math.min(...times), Math.max(...times)];
  const [pMin, pMax] = prices.length ? [Math.min(...prices), Math.max(...prices)] : [0, 1];
  const [dMin, dMax] = [Math.min(...dists), Math.max(...dists)];

  const cheapest = pool.filter((o) => o.complete).sort((a, b) => a.subtotalCents - b.subtotalCents)[0];
  const fastest = [...pool].sort((a, b) => a.totalMinutes - b.totalMinutes)[0];

  for (const o of options) {
    const stock = o.items.length
      ? o.items.reduce((s, i) => s + i.confidence, 0) / o.items.length
      : 0;
    // A comfortable buffer is worth a lot; beyond ~45 min it stops mattering.
    const buffer = Math.max(0, Math.min(1, o.closingBufferMinutes / 45));

    let score =
      w.time * invNorm(o.totalMinutes, tMin, tMax) +
      w.price * (o.complete ? invNorm(o.subtotalCents, pMin, pMax) : 0.35) +
      w.stock * stock +
      w.buffer * buffer +
      w.distance * invNorm(o.meters, dMin, dMax);

    if (!o.complete) score *= 0.72;
    if (!o.openNow) score *= 0.12;
    else if (o.closingBufferMinutes <= 0) score *= 0.18;
    else if (o.closingBufferMinutes < 12) score *= 0.82;

    o.runScore = Math.round(Math.max(0, Math.min(1, score)) * 100);

    // ---- reasons -----------------------------------------------------------
    const reasons: string[] = [];
    if (o.allDay) {
      // No closing pressure at all — that is itself the useful fact late at night.
    } else if (!o.openNow) {
      reasons.push(`Closed right now — opens later`);
    } else if (o.closingBufferMinutes <= 0) {
      reasons.push(`Closes at ${o.closesAt} — you would not make it`);
    } else if (o.closingBufferMinutes < 20) {
      reasons.push(`Closes at ${o.closesAt} — ${Math.round(o.closingBufferMinutes)} min to spare, go now`);
    }

    if (o === fastest && o.openNow) reasons.push(`Fastest run — ${Math.round(o.totalMinutes)} min door to door`);
    if (cheapest && o === cheapest && options.length > 1) {
      const next = pool
        .filter((x) => x !== o && x.complete)
        .sort((a, b) => a.subtotalCents - b.subtotalCents)[0];
      reasons.push(next ? `Cheapest — ${money(next.subtotalCents - o.subtotalCents)} less than the next one` : 'Cheapest option');
    }

    const shaky = o.items.find((i) => i.inventory && i.confidence < 0.55);
    if (shaky?.inventory) {
      // "The stock count is 3 hours old" claims somebody counted. Only say that when a
      // retailer actually did; a modelled row has no count to be stale, and dressing one
      // up as a stale feed is the exact lie provenance exists to prevent.
      reasons.push(
        shaky.inventory.source.provenance === 'estimated'
          ? `Stock for ${shaky.product.name} here is estimated, not checked — call ahead`
          : `Stock count for ${shaky.product.name} is ${staleness(shaky.inventory.checkedMinutesAgo)} — call ahead`,
      );
    }
    const lastOne = o.items.find((i) => i.stock === 'last-one');
    if (lastOne) reasons.push(`Last ${lastOne.product.name} on the shelf`);
    if (!o.complete) {
      const missing = o.items.filter((i) => i.stock === 'out').map((i) => i.product.name);
      reasons.push(`Doesn't have ${missing.join(', ')}`);
    }

    o.reasons = reasons;
  }

  return options.sort(orderFor(mode));
}

/**
 * The sort a mode's own LABEL promises.
 *
 * These used to order by the blended `runScore`, which meant tapping "Cheapest" could put
 * $11.69 above $11.49 because the pricier shop scored better on distance. A control that
 * says Cheapest has to return cheapest; the blend belongs in the score we show, not in the
 * order of a list the user explicitly asked to re-sort.
 *
 * Two things still outrank the mode's own key, because they are not preferences:
 * a shop you cannot reach in time is not the fastest anything, and a shop missing half
 * your list is not cheaper for the list you actually asked for.
 */
function orderFor(mode: RankMode): (a: StoreOption, b: StoreOption) => number {
  const viable = (o: StoreOption) => (o.openNow && o.closingBufferMinutes > 0 ? 0 : 1);
  const key: Record<RankMode, (o: StoreOption) => number> = {
    fastest: (o) => o.totalMinutes,
    cheapest: (o) => o.subtotalCents,
    closest: (o) => o.meters,
  };

  return (a, b) => {
    const reach = viable(a) - viable(b);
    if (reach !== 0) return reach;
    // Completeness gates price only — for time and distance the trip is the trip.
    if (mode === 'cheapest' && a.complete !== b.complete) return a.complete ? -1 : 1;
    const primary = key[mode](a) - key[mode](b);
    if (Math.abs(primary) > 1e-9) return primary;
    return b.runScore - a.runScore;
  };
}
