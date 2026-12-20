import { PRODUCTS, cachedGroceries, findGroceries, isGroceryCategory, isRemoteProduct } from './catalog';
import { MAX_COUNT } from './quantity';
import type { Product, RankMode } from './types';

/**
 * Product resolution from what a person actually types at 8:47pm.
 * No index, no embeddings — the curated catalog fits comfortably in a linear scan, and a
 * hand-tuned scorer beats a vector search on this kind of short, misspelled query.
 *
 * Two tiers, one ranking. The curated catalog is searched synchronously and always; Open
 * Food Facts is asked only when the local answer is weak and the term could plausibly be
 * a grocery, and it is asked with a stopwatch running — a slow third party degrades the
 * answer, it never delays it.
 */

/**
 * Stripped before matching. Matched on word boundaries — an earlier version stripped
 * a bare "a " and turned "aa batteries" into "a bateries".
 */
const FILLER = [
  'i need', 'i want', 'i gotta get', 'gotta get', 'need to buy', 'need to get',
  'where can i buy', 'where can i get', 'where do i buy', 'looking for', 'find me',
  'get me', 'pick up', 'do you have', 'is there', 'anywhere with', 'who has',
  'somewhere with', 'a bag of', 'a box of', 'a pack of', 'a case of', 'some',
  'need', 'want', 'buy', 'get', 'grab', 'find', 'looking',
  'please', 'asap', 'right now', 'tonight', 'today', 'hurry', 'quickly',
];

const FILLER_RE = new RegExp(
  `\\b(?:${FILLER.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'g',
);

/**
 * Terms that name a whole shelf rather than a product. Never auto-pick for these —
 * "charger" could be a cable, a brick, or a power bank, and guessing wrong sends
 * someone across town for the wrong thing.
 */
const AMBIGUOUS = new Set([
  'charger', 'phone charger', 'cable', 'cord', 'batteries', 'battery', 'medicine',
  'painkiller', 'pain reliever', 'card', 'gift', 'wipes', 'adapter', 'headphones',
  'food', 'drinks', 'snacks', 'paper', 'tape', 'bulb', 'filter',
  // Asking for three of them does not make the shelf any less of a shelf.
  'chargers', 'phone chargers', 'cables', 'cords', 'cards', 'gifts', 'adapters',
  'bulbs', 'filters',
]);

// ---------------------------------------------------------------------------
// How many of it — "3 bags of ice", "2x AA batteries", "a couple of paper plates"
//
// This runs per TERM, after the sentence has been split, and it is deliberately timid:
// unless it is sure, it hands the term back byte-for-byte and the rest of the parser
// behaves exactly as it always has. A wrong count is worse than no count — it triples a
// subtotal and sends someone out for two bags they did not want.
// ---------------------------------------------------------------------------

/** Spoken counts. Past twelve people type the digits. */
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

/**
 * A number in front of one of these describes the PRODUCT — "12 pack of cola", "10 lb
 * bag of ice", "9 volt battery", "500 sheets", "12 mega rolls". Sizes, ratings and the
 * adjectives packaging uses to say "big". None of them are a number of items to buy.
 */
const SIZE_WORDS = new Set([
  'ct', 'cnt', 'count', 'pk', 'pack', 'packet', 'package', 'piece', 'pieces', 'pc', 'pcs',
  'oz', 'ounce', 'ounces', 'fl', 'lb', 'lbs', 'pound', 'pounds', 'g', 'gram', 'grams',
  'kg', 'mg', 'ml', 'l', 'liter', 'liters', 'litre', 'litres', 'gal', 'gallon', 'gallons',
  'qt', 'quart', 'quarts', 'pt', 'pint', 'pints', 'ft', 'foot', 'feet', 'in', 'inch',
  'inches', 'yd', 'yard', 'yards', 'sq', 'mm', 'cm', 'm', 'w', 'watt', 'watts', 'v',
  'volt', 'volts', 'amp', 'amps', 'gb', 'tb', 'mb', 'mah', 'percent', 'ply', 'sheet',
  'sheets', 'roll', 'rolls', 'can', 'cans', 'bottle', 'bottles', 'degree', 'degrees',
  'mega', 'jumbo', 'giant', 'double', 'triple', 'family', 'party', 'super', 'value',
]);

/**
 * Containers, and only in the plural: "3 bags of ice" is three bags, "12 pack of cola"
 * is one twelve-pack. Plurality is the whole signal, so the singular forms live in
 * SIZE_WORDS above and are never a count.
 */
const CONTAINER_OF =
  /^(?:bags|boxes|packs|packets|packages|cases|cartons|jars|jugs|tubs|sets|pairs|sleeves|bunches|containers)\s+of\s+(.+)$/;

/** Products whose name opens with a number. "7 Up" is a drink, not seven ups. */
const NUMBER_LED = [
  '7 up', '7up', '5 hour', '5-hour', '3 musketeers', '5 gum', '100 grand', '7 eleven',
  '2 percent', '1 percent',
];

/**
 * What the shortest real product name can be once the count is off the front. "up" is
 * two letters, which is exactly how "7 Up" survives this.
 */
const MIN_TERM_CHARS = 3;

type Counted = { count: number; term: string };

function taken(n: number, rest: string, whole: string): Counted {
  const none = { count: 1, term: whole };
  if (!Number.isFinite(n) || n < 2 || n > MAX_COUNT) return none;
  if (NUMBER_LED.some((name) => whole.startsWith(name))) return none;

  // Two numbers in a row is a measurement the cleaner pulled apart, not an order:
  // "Infant Formula, 20.6 oz" arrives here as "20 6 oz" because '.' is stripped, and
  // "10,000 mAh" as "10" and "000 mah". Neither is twenty of anything.
  if (/^\d/.test(rest)) return none;

  const container = rest.match(CONTAINER_OF);
  const body = (container ? container[1] : rest).trim();
  // No container to explain it, and the next word is a size: this is "10 lb bag of ice".
  if (!container && SIZE_WORDS.has(rest.split(' ')[0])) return none;
  if (body.length < MIN_TERM_CHARS) return none;
  return { count: n, term: body };
}

/**
 * A leading count, pulled off one term. Returns the term unchanged, with a count of 1,
 * whenever there is any doubt — which is most of the time.
 */
export function countFrom(term: string): Counted {
  const whole = term.trim();
  const none = { count: 1, term: whole };
  if (!whole) return none;

  // "a couple of bags of ice". The only vague quantity worth honouring, and it is two.
  const couple = whole.match(/^(?:a\s+)?couple\s+(?:of\s+)?(.+)$/);
  if (couple) return taken(2, couple[1], whole);

  // "2x AA batteries", "2 x AA batteries".
  const times = whole.match(/^(\d{1,3})\s*x\s+(.+)$/);
  if (times) return taken(Number(times[1]), times[2], whole);

  // "3 bags of ice", "three chargers". Anything glued to the number ("8-pack", "30w",
  // "10,000 mAh") fails this and is left alone.
  const head = whole.match(/^([a-z]+|\d{1,3})\s+(.+)$/);
  if (!head) return none;
  const n = NUMBER_WORDS[head[1]] ?? (/^\d+$/.test(head[1]) ? Number(head[1]) : NaN);
  return taken(n, head[2], whole);
}

const MODE_HINTS: { re: RegExp; mode: RankMode }[] = [
  { re: /\b(cheap(est)?|lowest price|best price|save money|budget)\b/i, mode: 'cheapest' },
  { re: /\b(closest|nearest|near me|nearby|shortest drive)\b/i, mode: 'closest' },
  { re: /\b(fast(est)?|quick(est)?|asap|right now|hurry|before (it )?clos)/i, mode: 'fastest' },
];

export type ParsedQuery = {
  terms: string[];
  /**
   * How many of each term the person asked for, aligned one-to-one with `terms`. 1
   * unless they said otherwise, which is almost always.
   */
  counts: number[];
  mode: RankMode | null;
  urgent: boolean;
  raw: string;
};

export function parseQuery(raw: string): ParsedQuery {
  const lower = ` ${raw.toLowerCase().trim()} `;

  let mode: RankMode | null = null;
  for (const hint of MODE_HINTS) {
    if (hint.re.test(lower)) { mode = hint.mode; break; }
  }
  const urgent = /\b(asap|right now|hurry|closing|before .* clos|last minute|tonight)\b/i.test(lower);

  const cleaned = lower
    .replace(FILLER_RE, ' ')
    .replace(/[?!.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const counted = cleaned
    .split(/\s*(?:,|\band\b|\+|&|\bplus\b|\balso\b)\s*/)
    // How many, before anything else touches the term: "a couple of" opens with the
    // same "a " the article strip below eats.
    .map((t) => countFrom(t))
    // Leading articles survive filler-stripping (we only strip on word boundaries)
    // and drag match scores down, so drop them per-term.
    .map(({ count, term }) => ({
      count,
      term: term
        .replace(/^(?:a|an|the|my|some)\s+/, '')
        // splitting on "and"/commas leaves danglers: "chips for tonight" -> "chips for"
        .replace(/\s+(?:for|to|at|in|on|with|from|by|of)$/, '')
        .trim(),
    }))
    .filter((t) => t.term.length > 1);

  const terms = counted.length ? counted.map((t) => t.term) : [cleaned].filter(Boolean);
  const counts = counted.length ? counted.map((t) => t.count) : terms.map(() => 1);

  return { terms, counts, mode, urgent, raw };
}

const bigrams = (s: string) => {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
};

/** Sørensen–Dice on character bigrams. Cheap, and forgiving of the usual typos. */
function dice(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a);
  const B = bigrams(b);
  let hits = 0;
  for (const g of A) if (B.has(g)) hits++;
  return (2 * hits) / (A.size + B.size);
}

const normalize = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Substring match that has to begin on a word boundary. Plain `includes` matched
 * "ice" inside "juice pack" and put a power bank in the results for a bag of ice.
 */
function containsWord(text: string, q: string): boolean {
  const at = text.indexOf(q);
  if (at < 0) return false;
  return at === 0 || text[at - 1] === ' ';
}

function scoreProduct(term: string, p: Product): number {
  const q = normalize(term);
  if (!q) return 0;
  const qTokens = q.split(' ');

  const haystacks: { text: string; weight: number }[] = [
    { text: normalize(p.name), weight: 1.0 },
    { text: normalize(`${p.brand} ${p.name}`), weight: 0.95 },
    ...p.keywords.map((k) => ({ text: normalize(k), weight: 1.0 })),
    { text: normalize(p.brand), weight: 0.55 },
    { text: normalize(p.category.replace(/-/g, ' ')), weight: 0.35 },
  ];

  let best = 0;
  for (const { text, weight } of haystacks) {
    let s = 0;
    if (text === q) s = 1;
    // The query is a prefix of the haystack: "ice" against "ice cream", "diapers size 4"
    // against the full product name. Still a strong signal, still 0.92.
    else if (text.startsWith(q)) s = 0.92;
    // The haystack is a prefix of the QUERY, which is much weaker: a three-letter keyword
    // at the front of a nine-letter query is usually a coincidence. Flat 0.92 here made
    // "pop" (a cola keyword) the confident answer for "pop tarts" — and a confident wrong
    // answer is wrong twice over, because it also stops the grocery tier being asked.
    else if (q.startsWith(text)) s = 0.92 * Math.min(1, text.length / q.length / 0.6);
    else if (containsWord(text, q)) s = 0.86;
    else {
      const tokens = text.split(' ');
      const covered = qTokens.filter((qt) =>
        tokens.some((t) => t === qt || (qt.length > 3 && t.startsWith(qt)) || (t.length > 3 && qt.startsWith(t))),
      ).length;
      const coverage = covered / qTokens.length;
      s = Math.max(coverage * 0.8, dice(q, text) * 0.78);
    }
    best = Math.max(best, s * weight);
  }

  // Nudge the panic-buy items up: if two products tie, the one people run out for wins.
  if (p.urgent) best += 0.015;
  return best;
}

export type MatchTier = 'local' | 'remote';

export type Match = {
  product: Product;
  /** Raw name/keyword match, 0-1. Not tier-adjusted — the confidence gap is read off it. */
  score: number;
  tier: MatchTier;
};

/**
 * A curated hit outranks a remote one at the same score, and at any score within this
 * much of it. The curated tier is hand-tuned for exactly these panic-buy queries, so it
 * should win ties; a remote hit that is *materially* better ("diet coke" against a
 * generic "Cola, 12-Pack") should still win, which a strict tier sort would prevent.
 */
const LOCAL_BONUS = 0.08;

/**
 * Remote hits clear a higher bar than local ones. Open Food Facts will happily return
 * some food for a query about jumper cables; a loose match from a database we did not
 * write is not worth sending anyone to a shelf for.
 */
const REMOTE_FLOOR = 0.62;

/** At or above this the top hit is an answer rather than a question. */
const CONFIDENT_SCORE = 0.78;

/** How long the whole answer is willing to wait on Open Food Facts. */
const REMOTE_BUDGET_MS = 1200;

const rankValue = (m: Match) => m.score + (m.tier === 'local' ? LOCAL_BONUS : 0);

function collect(term: string, products: Product[], floor: number): Match[] {
  const out: Match[] = [];
  for (const product of products) {
    const tier: MatchTier = isRemoteProduct(product) ? 'remote' : 'local';
    const score = scoreProduct(term, product);
    if (score >= (tier === 'local' ? floor : REMOTE_FLOOR)) out.push({ product, score, tier });
  }
  return out;
}

/**
 * One row per actual product. Open Food Facts holds dozens of separately-contributed
 * records for anything popular — five rows all reading "Diet Coke" is a useless question
 * to ask someone — so remote hits collapse on the product name alone, ignoring the brand
 * string, which OFF spells three different ways for the same company. The survivor is the
 * best-ranked record, which is the one with a US listing, a size and a photograph.
 */
function merge(matches: Match[], limit: number): Match[] {
  const best = new Map<string, Match>();
  for (const m of matches) {
    const key =
      m.tier === 'remote'
        ? `r:${normalize(m.product.name)}`
        : `l:${normalize(`${m.product.brand} ${m.product.name}`)}`;
    const seen = best.get(key);
    if (!seen || rankValue(m) > rankValue(seen)) best.set(key, m);
  }
  return [...best.values()].sort((a, b) => rankValue(b) - rankValue(a)).slice(0, limit);
}

/**
 * Things Open Food Facts categorically does not have. It is a FOOD database — asking it
 * for a charger is a round trip that can only return noise.
 */
const NON_GROCERY = [
  'charger', 'charging', 'cable', 'cord', 'usb', 'usbc', 'hdmi', 'adapter', 'dongle',
  'battery', 'batteries', 'bulb', 'lamp', 'flashlight', 'lantern', 'extension',
  'tape', 'glue', 'poster', 'board', 'card', 'wrapping', 'gift bag', 'balloon', 'candle',
  'propane', 'charcoal', 'lighter', 'jumper', 'wiper', 'antifreeze', 'umbrella',
  'diaper', 'diapers', 'nappy', 'nappies', 'wipes', 'thermometer', 'bandage',
  'phone', 'laptop', 'headphones', 'earbuds', 'mouse', 'keyboard',
];

const NON_GROCERY_RE = new RegExp(`\\b(?:${NON_GROCERY.join('|')})\\b`, 'i');

/**
 * Remote only when local is weak. A term the curated catalog already answers confidently
 * never leaves the process, which is what keeps the common queries instant.
 */
function worthAsking(term: string, local: Match[]): boolean {
  if (local.length && local[0].score >= CONFIDENT_SCORE) return false;
  if (NON_GROCERY_RE.test(term)) return false;
  // A decent local hit on a non-grocery shelf means this is a hardware/pharmacy query
  // that OFF has no business answering.
  if (local.length >= 1 && local[0].score >= 0.6 && !isGroceryCategory(local[0].product.category)) {
    return false;
  }
  return true;
}

function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    const settle = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    work.then(settle, () => settle(fallback));
  });
}

/**
 * Synchronous search: the curated catalog plus any grocery hits already in memory for
 * this term. Never touches the network, so it is safe anywhere — including the callers
 * that cannot be async.
 */
export function searchProducts(term: string, limit = 6, floor = 0.45): Match[] {
  const local = collect(term, PRODUCTS, floor);
  // The same gate as the async path, so a warm cache never changes the answer. A term the
  // curated catalog answers confidently must resolve identically whether or not somebody
  // searched something similar a minute ago.
  const remote = worthAsking(term, local) ? cachedGroceries(term) : [];
  return merge([...local, ...collect(term, remote, floor)], limit);
}

export type SearchOptions = { limit?: number; floor?: number; timeoutMs?: number };

/**
 * The full search: local first, Open Food Facts only when local is weak, and the whole
 * remote leg on a stopwatch. If OFF is slow, throttled or down, this returns the local
 * answer at the deadline — the request is never held hostage to a third party.
 */
export async function searchProductsAsync(term: string, opts: SearchOptions = {}): Promise<Match[]> {
  const limit = opts.limit ?? 6;
  const floor = opts.floor ?? 0.45;
  const local = collect(term, PRODUCTS, floor);

  const budget = opts.timeoutMs ?? REMOTE_BUDGET_MS;
  const remoteProducts = worthAsking(term, local)
    ? await withDeadline(findGroceries(term, { timeoutMs: budget }), budget, cachedGroceries(term))
    : [];

  return merge([...local, ...collect(term, remoteProducts, floor)], limit);
}

export type ResolvedTerm = {
  term: string;
  /** How many of it. Rides along so a clarify can hand the number back afterwards. */
  count: number;
  matches: Match[];
  /** True when the top hit is clearly ahead — safe to just pick it. */
  confident: boolean;
};

function decide(term: string, matches: Match[], count: number): ResolvedTerm {
  const ambiguousTerm = AMBIGUOUS.has(normalize(term));
  // One candidate is an answer, not a question — never ask someone to pick from a list of
  // one. That cuts both ways, and both halves are enforced here.
  const lone = matches.length === 1;

  const confident =
    matches.length > 0 &&
    matches[0].score >= CONFIDENT_SCORE &&
    // A whole-shelf word ("charger", "bulb", "filter") is only ambiguous when the shelf
    // holds more than one thing. With a single strong candidate there is nothing to
    // disambiguate, and the catalog carries exactly one bulb.
    (lone || (!ambiguousTerm && matches[0].score - matches[1].score >= 0.1));

  // And a lone candidate we are NOT confident about is not a question either: "Which
  // juice? 1. Bagged Ice, 10 lb" is worse than saying we don't carry it. Drop it.
  const offered = !confident && lone ? [] : matches;

  return { term, count, matches: offered, confident };
}

/** Local-only resolution. Same behaviour it has always had. */
export function resolveTerms(parsed: ParsedQuery): ResolvedTerm[] {
  return parsed.terms.map((term, i) => decide(term, searchProducts(term), parsed.counts[i] ?? 1));
}

/**
 * Resolution across both tiers. Every term races the same deadline in parallel, so a
 * three-item list costs one timeout, not three.
 */
export async function resolveTermsAsync(
  parsed: ParsedQuery,
  opts: { timeoutMs?: number } = {},
): Promise<ResolvedTerm[]> {
  const timeoutMs = opts.timeoutMs ?? REMOTE_BUDGET_MS;
  const searched = await Promise.all(
    parsed.terms.map((term) => searchProductsAsync(term, { timeoutMs })),
  );
  return parsed.terms.map((term, i) => decide(term, searched[i], parsed.counts[i] ?? 1));
}

/** Things to show when someone opens the app with nothing in mind. */
export const SUGGESTIONS = [
  'phone charger',
  'birthday card and a gift bag',
  'AA batteries',
  'bag of ice',
  'HDMI cable',
  'Tylenol',
  'diapers size 4',
];
