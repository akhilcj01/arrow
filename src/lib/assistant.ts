import { resolveProducts } from './catalog';
import { findStores, warmStores } from './engine';
import { isAisleCode, miles, minutes, money } from './format';
import { STOCK_LABEL } from './inventory';
import {
  decodeLine,
  lineRef,
  packCount,
  packNote,
  rowSize,
  shortfall,
  shortfallText,
  sizeNote,
  times,
  unitPriceCents,
  type Line,
} from './quantity';
import { scoreOptions } from './rank';
import { parseQuery, resolveTermsAsync, SUGGESTIONS } from './search';
import type { Coords, Product, RankMode, StoreOption } from './types';

/**
 * The shared brain. Both the web app and the iMessage bridge call `ask()` and get the
 * same answer — one renders it as signage, the other as plain text.
 *
 * Keeping a single entry point is what makes "just text it" real rather than a second
 * half-built product.
 *
 * ASYNC. Everything underneath it is a network call now — the shop index, road routing,
 * the retailer feeds, and Open Food Facts for grocery search. `ask()` never invents a
 * store: if the shop index cannot be read it lets `StoreIndexUnavailable` out, and the
 * caller has to say so. The one thing it must never do is answer "nothing nearby" when
 * the truth is "I could not look".
 */

export type AskInput = {
  /** What the user typed or said. Ignored when `productIds` is supplied. */
  text?: string;
  /**
   * Set when the user has already picked exact products (disambiguation, or a re-rank).
   * Each entry is a product id, or a LINE REF — `"3xice-10lb"` — when the person asked
   * for more than one of it. That is how "three bags of ice" survives a tap on a
   * clarify row and a switch to the cheapest sort, neither of which carries a sentence.
   */
  productIds?: string[];
  origin: Coords;
  mode?: RankMode;
  /** ISO timestamp. Injectable so tests and demos aren't at the mercy of the clock. */
  now?: string;
};

export type PickOption = {
  /**
   * What to send back to `ask()` — a product id, or a line ref carrying how many were
   * asked for. `catalog.getProduct` resolves either, so anything that only knows how to
   * pass an id along keeps working and keeps the count.
   */
  id: string;
  /** The product itself, never prefixed. Use this as a key or to compare with a row. */
  productId: string;
  name: string;
  brand: string;
  emoji: string;
  msrpCents: number;
  /** Pack size as its source prints it: "8 ct", "2 L". Absent when nobody publishes one. */
  size?: string;
  /** Units inside that pack, where the size names a count. 8 for "8 ct", null for "12 oz". */
  packCount?: number;
  /** How many of it the person asked for. 1 unless they said otherwise. */
  count: number;
};

export type Reply =
  | { kind: 'say'; text: string }
  | {
      kind: 'clarify';
      term: string;
      options: PickOption[];
      /**
       * Products already resolved from the rest of the message — send them back with the
       * pick. Line refs, so the counts on the OTHER items survive the round trip too.
       */
      carryIds: string[];
      /** How many of the ambiguous thing were asked for. Already baked into each option's id. */
      count: number;
    }
  | {
      kind: 'results';
      mode: RankMode;
      /** Line refs. Sending these straight back re-runs the same request, counts and all. */
      productIds: string[];
      products: PickOption[];
      options: StoreOption[];
      urgent: boolean;
    }
  | { kind: 'empty'; text: string; suggestions: string[] };

const pick = (p: Product, count = 1): PickOption => ({
  id: lineRef(p.id, count),
  productId: p.id,
  name: p.name,
  brand: p.brand,
  emoji: p.emoji,
  msrpCents: p.msrpCents,
  size: p.size,
  packCount: packCount(p.size) ?? undefined,
  count,
});

// ---------------------------------------------------------------------------
// How many of each thing
// ---------------------------------------------------------------------------

/**
 * Line refs in, one entry per product out. A product named twice is one line for the
 * sum of the two counts — "2 bags of ice and a bag of ice" is three bags, not two rows
 * that each overwrite the other's quantity.
 */
function linesFrom(refs: string[]): Line[] {
  const byProduct = new Map<string, number>();
  for (const ref of refs) {
    const { productId, count } = decodeLine(ref);
    byProduct.set(productId, (byProduct.get(productId) ?? 0) + count);
  }
  return [...byProduct].map(([productId, count]) => ({ productId, count }));
}

/**
 * Fold the counts into the board.
 *
 * The engine ranks shops for PRODUCTS; how many of each is a property of the request, so
 * it is applied here — the subtotal multiplies, every item carries its count, and the
 * board is re-scored so that "cheapest" is cheapest for the trolley you actually asked
 * for rather than for one of each. A request with no counts in it is returned untouched,
 * which keeps the ordinary path exactly as it was.
 */
function withCounts(
  options: StoreOption[],
  countOf: Map<string, number>,
  mode: RankMode,
): StoreOption[] {
  let some = false;
  for (const n of countOf.values()) if (n > 1) some = true;
  if (!some) return options;

  const counted = options.map((option) => {
    const items = option.items.map((item) => ({
      ...item,
      count: countOf.get(item.product.id) ?? 1,
    }));
    return {
      ...option,
      items,
      subtotalCents: items.reduce(
        (sum, i) => sum + (i.inventory && i.stock !== 'out' ? i.inventory.priceCents * i.count : 0),
        0,
      ),
    };
  });
  return scoreOptions(counted, mode);
}

/** What one line of a list is called, counted: "3 × Bagged Ice, 10 lb". */
const lineName = (option: PickOption): string =>
  `${times(option.count)}${option.name}${sizeSuffix(option)}`;

/**
 * The text channel has no room for a provenance tag, so the hedge has to live in the
 * sentence. A retailer's own planogram gets "aisle 5"; our guess gets "likely aisle 5",
 * the same word the list uses on screen. Saying the modelled one flatly is how someone
 * ends up standing in aisle 5 of a shop that shelves it in 9.
 *
 * Only a sign code gets called an aisle. A department — "Coolers", "Garden Center" —
 * is a place in the shop, not a numbered run, and claiming it is one is a small lie
 * that makes a person look for a sign that is not hanging anywhere.
 */
function aislePhrase(inv: { aisle: string; aisleIsReal: boolean }): string {
  const aisle = inv.aisle.trim();
  if (!aisle) return 'in store';
  if (!isAisleCode(aisle)) return inv.aisleIsReal ? `in ${aisle}` : `likely in ${aisle}`;
  return inv.aisleIsReal ? `aisle ${aisle}` : `likely aisle ${aisle}`;
}

/**
 * Only worth stating when the name doesn't already say it — "Cable, 6 ft (6 ft)" reads
 * as a bug, and so does "AA Batteries, 8-Pack (8 ct)", which is the same number twice in
 * two dialects.
 */
export function sizeSuffix(option: PickOption): string {
  const note = sizeNote(option.name, option.size);
  return note ? ` (${note})` : '';
}

function lead(options: StoreOption[], picks: PickOption[], urgent: boolean): string {
  const what = picks.length === 1 ? lineName(picks[0]) : `${picks.length} things`;
  if (!options.length) return `Nothing near you has ${what} on the shelf right now.`;

  const top = options[0];
  const item = top.items.find((i) => i.stock !== 'out');
  const where = item?.inventory ? aislePhrase(item.inventory) : 'in store';

  if (top.closingBufferMinutes > 0 && top.closingBufferMinutes < 25) {
    return `${top.store.name} has it — ${where}, ${money(top.subtotalCents)}. They close at ${top.closesAt}, so you've got about ${Math.round(top.closingBufferMinutes)} minutes of slack. Go now.`;
  }
  if (urgent) {
    return `Closest one that actually has it: ${top.store.name}. ${Math.round(top.totalMinutes)} minutes door to door, ${where}.`;
  }
  if (picks.length > 1) {
    // "have all 2" reads wrong; two things are "both".
    const everything = picks.length === 2 ? 'both' : `all ${picks.length}`;
    const whole = options.filter((o) => o.complete);
    if (!whole.length) {
      return `No single store has ${everything}. ${top.store.name} is the closest to complete.`;
    }
    const verb = whole.length === 1 ? 'store has' : 'stores have';
    // The top of the board is not always one of them — a partial shop two minutes away
    // can outscore a complete one. "1 store has all 3. Best run is Dimples." then reads
    // as though Dimples were that store, which is the sentence this branch exists to
    // avoid: name the shop that actually has everything, and say what the leader lacks.
    if (whole[0] === top) {
      return `${whole.length} ${verb} ${everything}. Best run is ${top.store.name}.`;
    }
    const got = top.items.filter((i) => i.inventory && i.stock !== 'out').length;
    return (
      `${whole.length} ${verb} ${everything}: best of those is ${whole[0].store.name}. `
      + `${top.store.name} is first on the list with ${got} of ${picks.length}.`
    );
  }
  return `${top.store.name} — ${where}, ${money(top.subtotalCents)}, ${Math.round(top.totalMinutes)} min door to door.`;
}

export async function ask(input: AskInput): Promise<Reply[]> {
  const now = input.now ? new Date(input.now) : new Date();
  const mode = input.mode ?? 'fastest';

  // Which shops are nearby does not depend on what the sentence turns out to mean, so
  // the index request starts now and runs under the parsing and the catalog lookup.
  warmStores(input.origin, { now });

  // --- direct product ids: the user already picked ---------------------------
  if (input.productIds?.length) {
    const lines = linesFrom(input.productIds);
    const countOf = new Map(lines.map((l) => [l.productId, l.count]));
    const products = await resolveProducts(lines.map((l) => l.productId));
    if (!products.length) {
      return [{ kind: 'empty', text: "I couldn't find that one.", suggestions: SUGGESTIONS }];
    }
    const picks = products.map((p) => pick(p, countOf.get(p.id) ?? 1));
    const board = await findStores({ origin: input.origin, productIds: products.map((p) => p.id), now, mode });
    const options = withCounts(board, countOf, mode);
    return [
      { kind: 'say', text: lead(options, picks, false) },
      { kind: 'results', mode, productIds: picks.map((p) => p.id), products: picks, options, urgent: false },
    ];
  }

  // --- natural language ------------------------------------------------------
  const raw = (input.text ?? '').trim();
  if (!raw) {
    return [{
      kind: 'empty',
      text: 'Tell me what you need and how fast. I check what is actually on the shelf nearby.',
      suggestions: SUGGESTIONS,
    }];
  }

  const parsed = parseQuery(raw);
  const resolved = await resolveTermsAsync(parsed);
  const effectiveMode = input.mode ?? parsed.mode ?? 'fastest';

  const unmatched = resolved.filter((r) => r.matches.length === 0);
  if (unmatched.length === resolved.length) {
    return [{
      kind: 'empty',
      text: `Nothing in the catalog matches "${raw}". Try one of these.`,
      suggestions: SUGGESTIONS,
    }];
  }

  // The count the sentence carried travels with the id from here on.
  const confidentRefs = resolved
    .filter((r) => r.confident)
    .map((r) => lineRef(r.matches[0].product.id, r.count));
  const vague = resolved.find((r) => !r.confident && r.matches.length > 0);

  if (vague) {
    const replies: Reply[] = [];
    if (unmatched.length) {
      replies.push({ kind: 'say', text: `No luck on ${unmatched.map((u) => `"${u.term}"`).join(', ')}.` });
    }
    replies.push({
      kind: 'clarify',
      term: vague.term,
      // Each option's id already carries "three of these", so tapping one keeps the
      // three without the caller having to know anything about counts.
      options: vague.matches.slice(0, 5).map((m) => pick(m.product, vague.count)),
      carryIds: confidentRefs,
      count: vague.count,
    });
    return replies;
  }

  const lines = linesFrom(confidentRefs);
  const countOf = new Map(lines.map((l) => [l.productId, l.count]));
  const products = await resolveProducts(lines.map((l) => l.productId));
  const picks = products.map((p) => pick(p, countOf.get(p.id) ?? 1));
  const board = await findStores({ origin: input.origin, productIds: products.map((p) => p.id), now, mode: effectiveMode });
  const options = withCounts(board, countOf, effectiveMode);

  const replies: Reply[] = [];
  if (unmatched.length) {
    replies.push({ kind: 'say', text: `Skipping ${unmatched.map((u) => `"${u.term}"`).join(', ')} — not in the catalog.` });
  }
  replies.push({ kind: 'say', text: lead(options, picks, parsed.urgent) });
  replies.push({
    kind: 'results',
    mode: effectiveMode,
    productIds: picks.map((p) => p.id),
    products: picks,
    options,
    urgent: parsed.urgent,
  });
  return replies;
}

// ---------------------------------------------------------------------------
// Plain-text rendering — this is what goes out over iMessage/SMS.
// ---------------------------------------------------------------------------

/** Below this many minutes of slack, the closing time changes what you'd do. Above it, noise. */
const SLACK_WORTH_SAYING = 90;

/**
 * What one item costs here, counted. "$29.97 (3 × $9.99)" when several were asked for;
 * the pack's unit price otherwise, where dividing it out tells you something.
 *
 * Only one "each" is ever allowed in a line. When both could apply, the multiplication
 * says the same thing without the word, so the "each" is left for the pack — which is
 * the one a person cannot work out in their head.
 */
function priceText(priceCents: number, count: number, size: string | undefined): string {
  const total = money(priceCents * count);
  if (count > 1) return `${total} (${count} × ${money(priceCents)})`;
  const each = unitPriceCents(priceCents, packCount(size));
  return each !== null ? `${total} (${money(each)} each)` : total;
}

/** "only 2 left" — but only where the number underneath is a count and not a bucket. */
function shortText(item: StoreOption['items'][number], count: number): string {
  const short = shortfall(item.inventory, count);
  return short ? shortfallText(short, count).toLowerCase() : STOCK_LABEL[item.stock].toLowerCase();
}

function optionToText(o: StoreOption, index: number): string {
  const lines: string[] = [`${index}. ${o.store.name}`];
  for (const item of o.items) {
    const count = item.count ?? 1;
    const { size } = rowSize(item.product, item.inventory);
    const note = sizeNote(item.product.name, size);
    const named = `${times(count)}${item.product.name}${note ? ` (${note})` : ''}`;
    // A count has to be said out loud, so it forces the long form even for one item.
    if (!o.complete || o.items.length > 1 || count > 1) {
      lines.push(
        item.inventory && item.stock !== 'out'
          ? `   ${named} — ${priceText(item.inventory.priceCents, count, size)}, ${aislePhrase(item.inventory)} (${shortText(item, count)})`
          : `   ${named} — out of stock`,
      );
    } else if (item.inventory) {
      // One thing, one of it, and it is here: the name is already in the sentence above,
      // so the line is the numbers — including the pack size, which nothing else states.
      const pack = size ? packNote(size, item.inventory.priceCents) : null;
      lines.push(
        `   ${money(item.inventory.priceCents)}${pack ? ` · ${pack}` : ''} · ${aislePhrase(item.inventory)} · ${STOCK_LABEL[item.stock].toLowerCase()}`,
      );
    }
  }
  // Match the UI: only surface slack when it's actually decision-relevant.
  const slack = o.allDay
    ? 'open 24 hours'
    : o.closingBufferMinutes <= 0
      ? `closes ${o.closesAt} — too late`
      : o.closingBufferMinutes < SLACK_WORTH_SAYING
        ? `closes ${o.closesAt} — ${Math.round(o.closingBufferMinutes)} min to spare`
        : `closes ${o.closesAt}`;
  lines.push(`   ${miles(o.meters)} · ${minutes(o.totalMinutes)} door to door · ${slack}`);
  return lines.join('\n');
}

/** Render an answer for a channel that has no interface at all. */
export function replyToText(replies: Reply[], opts: { limit?: number } = {}): string {
  const chunks: string[] = [];
  for (const r of replies) {
    if (r.kind === 'say') chunks.push(r.text);
    else if (r.kind === 'empty') chunks.push(`${r.text}\n\nTry: ${r.suggestions.slice(0, 4).join(' · ')}`);
    else if (r.kind === 'clarify') {
      chunks.push(
        `Which "${r.term}"?\n` +
          r.options.map((o, i) => `${i + 1}. ${o.brand} ${o.name}${sizeSuffix(o)}`).join('\n') +
          (r.count > 1 ? `\n\n(${r.count} of whichever you pick.)` : '') +
          `\n\nReply with a number.`,
      );
    } else if (r.kind === 'results') {
      if (!r.options.length) continue;
      chunks.push(r.options.slice(0, opts.limit ?? 3).map((o, i) => optionToText(o, i + 1)).join('\n\n'));
      chunks.push('Reply DIR 1 for walking directions inside that store.');
    }
  }
  return chunks.join('\n\n');
}
