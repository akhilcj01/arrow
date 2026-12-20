/**
 * How many.
 *
 * Two different numbers wear that word and confusing them is how a screen starts
 * lying, so this module keeps them apart and names them differently everywhere:
 *
 *   PACK COUNT  — a property of the PRODUCT. "8 ct", "12-pack", "24 bottles". It comes
 *                 from a source (Open Food Facts' `quantity`, Kroger's `items[].size`)
 *                 or from the hand-written catalog, and it carries that source's
 *                 provenance like every other fact. Unit price is derived from it, and
 *                 only from a pack count that was actually published — never from one
 *                 we guessed at, because "$1.25 each" reads as arithmetic somebody did.
 *
 *   COUNT       — how many of the thing the PERSON asked for. "3 bags of ice". Parsed
 *                 out of the query in `search.ts`, carried through `ask()` on a line
 *                 ref, and multiplied into the subtotal at the end.
 *
 * Pure, no imports beyond formatting and types, safe in a client component.
 */
import { money } from './format';
import type { Inventory, Product, SourceRef } from './types';

// ---------------------------------------------------------------------------
// Pack count — how many are inside the box
// ---------------------------------------------------------------------------

/**
 * Words that count things you could hold one of. A number in front of one of these is
 * a pack count; a number in front of "oz" or "ft" is a measurement and there is no
 * "each" to divide by.
 */
const COUNT_UNIT =
  '(?:ct|cnt|count|pk|packs?|pieces?|pcs?|cans?|bottles?|rolls?|sheets?|pairs?|tablets?'
  + '|capsules?|caplets?|softgels?|bars?|pods?|wipes?|plates?|cups?|bags?|boxes|sticks?)';

/** "8 ct", "12-pack", "24 bottles". The unit has to follow the number directly. */
const COUNT_RE = new RegExp(`(?:^|[^a-z0-9.])(\\d{1,4})\\s*[-\\s]?\\s*${COUNT_UNIT}\\b`, 'gi');

/** "12 x 330 ml" is a twelve-pack. "20x25x1" is a furnace filter and is not anything. */
const MULTIPACK_RE = /(?:^|[^a-z0-9.])(\d{1,3})\s*[x×]\s*\d[\d.]*\s*[a-z]/i;

/** Past this, a "pack count" is a sheet count or a typo, and dividing by it says nothing. */
const MAX_PACK = 2000;

/**
 * Units inside one pack of this thing, or null when the size is a measurement rather
 * than a count. Null is the normal answer — most things are sold by weight or volume.
 */
export function packCount(size: string | undefined | null): number | null {
  if (!size) return null;
  const text = size.toLowerCase();

  // A dimension string ("20x25x1") is three numbers, not a multipack.
  if ((text.match(/[x×]/g) ?? []).length === 1) {
    const multi = text.match(MULTIPACK_RE);
    if (multi) {
      const n = Number(multi[1]);
      if (n >= 2 && n <= MAX_PACK) return n;
    }
  }

  COUNT_RE.lastIndex = 0;
  let best: number | null = null;
  let hit: RegExpExecArray | null;
  while ((hit = COUNT_RE.exec(text)) !== null) {
    const n = Number(hit[1]);
    // The LAST count wins: "Party Cups 18 oz, 50 ct" is fifty cups, not eighteen.
    if (Number.isFinite(n) && n >= 1 && n <= MAX_PACK) best = n;
  }
  return best;
}

/**
 * Units, collapsed to one spelling each. A product name and its size are written by
 * different people in different dialects — "1 Pint" and "1 pt", "8-Pack" and "8 ct",
 * "12 Mega Rolls" and "12 rolls" — and printing both halves of the same fact next to
 * each other reads as a bug.
 */
const UNIT_ALIAS: Record<string, string> = {
  // Anything you can count one of collapses to the same unit: eight is eight whether
  // the pack calls them pieces, cans or a pack.
  ct: 'ct', cnt: 'ct', count: 'ct', pk: 'ct', pack: 'ct', packs: 'ct', piece: 'ct',
  pieces: 'ct', pc: 'ct', pcs: 'ct', can: 'ct', cans: 'ct', bottle: 'ct', bottles: 'ct',
  roll: 'ct', rolls: 'ct', sheet: 'ct', sheets: 'ct', pair: 'ct', pairs: 'ct',
  tablet: 'ct', tablets: 'ct', capsule: 'ct', capsules: 'ct', bar: 'ct', bars: 'ct',
  pod: 'ct', pods: 'ct', wipe: 'ct', wipes: 'ct', plate: 'ct', plates: 'ct',
  cup: 'ct', cups: 'ct', bag: 'ct', bags: 'ct', box: 'ct', boxes: 'ct',
  oz: 'oz', ounce: 'oz', ounces: 'oz', 'fl oz': 'floz', 'fl. oz': 'floz', floz: 'floz',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  gal: 'gal', gallon: 'gal', gallons: 'gal',
  pt: 'pt', pint: 'pt', pints: 'pt', qt: 'qt', quart: 'qt', quarts: 'qt',
  l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l', ml: 'ml',
  g: 'g', gram: 'g', grams: 'g', kg: 'kg', mg: 'mg',
  ft: 'ft', foot: 'ft', feet: 'ft', in: 'in', inch: 'in', inches: 'in',
  yd: 'yd', yard: 'yd', yards: 'yd', 'sq ft': 'sqft',
};

/**
 * Every "number unit" in a string, canonicalised. One adjective is allowed in between,
 * because packaging writes "12 Mega Rolls" and means twelve rolls.
 */
const MEASURE_RE = /(\d+(?:\.\d+)?)\s*-?\s*(?:[a-z]+\s+)?(fl\.?\s*oz|sq\.?\s*ft|[a-z]+)\b/g;

function measures(text: string): Set<string> {
  const found = new Set<string>();
  const lower = text.toLowerCase();
  MEASURE_RE.lastIndex = 0;
  let hit: RegExpExecArray | null;
  while ((hit = MEASURE_RE.exec(lower)) !== null) {
    const unit = UNIT_ALIAS[hit[2].replace(/\.\s*/, ' ').replace(/\s+/g, ' ')];
    if (unit) found.add(`${Number(hit[1])} ${unit}`);
  }
  return found;
}

/**
 * True when the product's own name already tells you the pack size, so repeating it
 * underneath is noise. Verbatim first ("Bagged Ice, 10 lb" · "10 lb"), then by what the
 * two strings actually mean, because a name says "8-Pack" where a size says "8 ct".
 */
export function nameStatesSize(name: string, size: string | undefined | null): boolean {
  if (!size) return true;
  const flat = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  if (flat(name).includes(flat(size))) return true;

  const stated = measures(name);
  const wanted = measures(size);
  if (wanted.size > 0 && [...wanted].every((m) => stated.has(m))) return true;

  const n = packCount(size);
  return n !== null && packCount(name) === n;
}

/** The size worth printing next to this name, or null when the name already said it. */
export function sizeNote(name: string, size: string | undefined | null): string | null {
  return size && !nameStatesSize(name, size) ? size : null;
}

/**
 * Below this, a unit price is arithmetic nobody asked for: "$0.02 each" does not change
 * anyone's mind about which shop to drive to.
 */
const UNIT_PRICE_FLOOR_CENTS = 20;

/**
 * "$9.99 · 8 ct · $1.25 each" — but only when the division is genuinely informative and
 * the pack count came from a real size string rather than a guess.
 */
export function unitPriceCents(priceCents: number, pack: number | null): number | null {
  if (pack === null || pack < 2) return null;
  if (!Number.isFinite(priceCents) || priceCents <= 0) return null;
  const each = Math.round(priceCents / pack);
  return each >= UNIT_PRICE_FLOOR_CENTS ? each : null;
}

/** The whole phrase, or null. "8 ct · $1.25 each". */
export function packNote(size: string | undefined | null, priceCents: number): string | null {
  if (!size) return null;
  const each = unitPriceCents(priceCents, packCount(size));
  return each === null ? size : `${size} · ${money(each)} each`;
}

/** Where a pack size came from. Same shape as `priceSource`: the product's own unless told otherwise. */
export const sizeSource = (product: Pick<Product, 'source' | 'sizeSource'>): SourceRef =>
  product.sizeSource ?? product.source;

/**
 * The size to show for a row: what the retailer lists for the item it actually priced,
 * falling back to the catalog's. A live row's size is as live as its price.
 */
export function rowSize(
  product: Pick<Product, 'size' | 'source' | 'sizeSource'>,
  inventory: Pick<Inventory, 'size' | 'source'> | null | undefined,
): { size: string | undefined; source: SourceRef } {
  if (inventory?.size) return { size: inventory.size, source: inventory.source };
  return { size: product.size, source: sizeSource(product) };
}

// ---------------------------------------------------------------------------
// Count — how many the person asked for
// ---------------------------------------------------------------------------

/** Nobody needs forty-nine of anything within the hour. */
export const MAX_COUNT = 48;

/**
 * A line ref: one product plus how many of it were asked for, in a single string.
 *
 * It exists because the count has to survive a round trip through places that only
 * carry product ids — the clarify list the user taps, the re-rank the mode switch
 * sends, the text bridge's session memory. Rather than thread a parallel array through
 * every one of them, the count rides on the id and `catalog.resolveProduct` knows how
 * to look past it.
 *
 * A count of one encodes to the bare id, so the common case is byte-identical to what
 * it has always been and nothing downstream can tell the difference.
 */
export function lineRef(productId: string, count = 1): string {
  return count > 1 ? `${Math.min(count, MAX_COUNT)}x${productId}` : productId;
}

const REF_RE = /^(\d{1,2})x(.+)$/;

export type Line = { productId: string; count: number };

/** The inverse. A bare id reads as one of it, which is what a bare id has always meant. */
export function decodeLine(ref: string): Line {
  const m = ref.match(REF_RE);
  if (!m) return { productId: ref, count: 1 };
  const count = Number(m[1]);
  if (!Number.isFinite(count) || count < 2 || count > MAX_COUNT) return { productId: ref, count: 1 };
  return { productId: m[2], count };
}

/** Just the product, for everything that does not care how many. */
export const productIdOf = (ref: string): string => decodeLine(ref).productId;

/** "3 × " for a line that needs it, "" for the ordinary one. */
export const times = (count: number): string => (count > 1 ? `${count} × ` : '');

// ---------------------------------------------------------------------------
// Not enough on the shelf
// ---------------------------------------------------------------------------

/**
 * You asked for three and the shelf has two.
 *
 * The honest form depends on what the number underneath is. Our model produces a real
 * (modelled) count and says so; the retailer adapters produce BUCKET PROXIES — Kroger
 * publishes "LOW", Best Buy publishes "running low", and neither publishes a number —
 * so a live row may say the shelf is short but must never say by how much. Printing
 * "only 3 left" off a bucket is inventing a count out of a word.
 */
export type Shortfall =
  /** The row carries a count. Say it. */
  | { kind: 'count'; left: number }
  /** The row carries a bucket. Hedge. */
  | { kind: 'maybe' };

export function shortfall(
  inventory: Pick<Inventory, 'quantity' | 'source'> | null | undefined,
  count: number,
): Shortfall | null {
  if (!inventory || count <= 1) return null;
  if (inventory.quantity <= 0) return null; // out of stock is its own, louder answer
  if (inventory.quantity >= count) return null;
  return inventory.source.provenance === 'estimated'
    ? { kind: 'count', left: inventory.quantity }
    : { kind: 'maybe' };
}

/** The sentence, for a screen or a text message. */
export function shortfallText(short: Shortfall, count: number): string {
  return short.kind === 'count'
    ? `Only ${short.left} of ${count} here`
    : `May not have ${count} here`;
}
