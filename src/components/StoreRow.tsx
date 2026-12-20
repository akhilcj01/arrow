'use client';

import { useId } from 'react';
import { miles, minutes, money } from '@/lib/format';
import { shortfall, shortfallText } from '@/lib/quantity';
import type { Inventory, StockLevel, StoreOption } from '@/lib/types';

/**
 * One shop, as a row in a list of places.
 *
 * Not a card. The row carries no border, no shadow and no button of its own: the whole
 * row is the tap target, and the only ornament is the retailer mark. Every number sits
 * in the same column at the same width on every row, so two shops can be compared by
 * running an eye down the right rail rather than by reading.
 *
 *   [mark]  Target                    2.6 mi
 *           Closes 10 PM              14 min
 *           • In stock                $12.99
 *
 * Three lines and no more. The aisle, the shelf position and the provenance tag all
 * live in the sheet: this row is for choosing a shop, and where it sits inside one is
 * a question you only have after you have chosen. Provenance for the whole list is
 * stated once underneath it by `SourceSummary` in `ResultList`.
 *
 * Pack sizes stay OUT of this row too. The price already reflects how many were asked
 * for, and "8 ct · $1.25 each" on every line turns a column you can run an eye down
 * into a paragraph. What does earn a place here is a shelf that cannot cover the
 * order — "Only 2 of 3 here" changes which shop you drive to.
 */

export type StoreRowProps = {
  option: StoreOption;
  /** Position in the list. Drives the entry stagger and the leading hairline. */
  index: number;
  onOpen: (storeId: string) => void;
};

/** Status colour is small and desaturated on purpose — it reads as status, not brand. */
const DOT: Record<StockLevel, string> = {
  high: 'bg-ok',
  low: 'bg-caution',
  'last-one': 'bg-caution',
  out: 'bg-alert',
};

const TEXT: Record<StockLevel, string> = {
  high: 'text-label-2',
  low: 'text-caution',
  'last-one': 'text-caution',
  out: 'text-alert',
};

/** Below this many minutes of slack, the closing time changes what you would do. */
const SLACK_WORTH_SAYING = 25;

/** OSM names are usually plain, but a mapper writing "Chain — Area" should not
 * put the area in the headline. Split on the dash and keep the chain. */
function splitName(name: string): { chain: string; area: string | null } {
  const cut = name.indexOf('—');
  if (cut < 0) return { chain: name.trim(), area: null };
  return { chain: name.slice(0, cut).trim(), area: name.slice(cut + 1).trim() || null };
}


/** "Bagged Ice, 10 lb" → "Bagged Ice". The size does not help you spot what is missing. */
function shortProduct(name: string): string {
  return name.split(',')[0].trim();
}

type Line = { text: string; tone: string };

/**
 * One line for what is on the shelf here, whether that is one thing or five. The level
 * comes back with the words so the dot and the colour cannot drift apart.
 */
function stockLine(option: StoreOption): { text: string; level: StockLevel } {
  const { items } = option;
  if (items.length === 1) {
    const level = items[0].stock;
    // Fewer on the shelf than were asked for is the one thing that outranks the stock
    // word: "In stock" is true and useless when you need three and they have two.
    const short = level === 'out' ? null : shortfall(items[0].inventory, items[0].count ?? 1);
    if (short) return { text: shortfallText(short, items[0].count ?? 1), level: 'low' };
    const text =
      level === 'out'
        ? 'Not on the shelf'
        : level === 'last-one'
          ? 'Last one'
          : level === 'low'
            ? 'Only a few left'
            : 'In stock';
    return { text, level };
  }

  const has = items.filter((i) => i.inventory && i.stock !== 'out');
  const missing = items.filter((i) => !i.inventory || i.stock === 'out');
  const short = has.filter((i) => shortfall(i.inventory, i.count ?? 1));
  const low = items.filter((i) => i.stock === 'low' || i.stock === 'last-one').length;

  // Say what you CAN get here, not what you can't.
  //
  // Every row previously read "Missing 2 of 3" in red, which on a list where nothing is
  // complete turns the whole answer into a wall of alarm and still doesn't tell you
  // which shop is worth the drive. A partial shop is a caution, not a failure — red is
  // reserved for a wasted trip.
  if (!has.length) return { text: 'None of it here', level: 'out' };

  if (missing.length) {
    const text =
      has.length === 1
        ? `${shortProduct(has[0].product.name)} only`
        : `${has.length} of ${items.length} here`;
    return { text, level: 'low' };
  }

  if (short.length) {
    return {
      text: `All ${items.length} here · not enough ${shortProduct(short[0].product.name)}`,
      level: 'low',
    };
  }

  return low > 0
    ? { text: `All ${items.length} here · ${low} running low`, level: 'low' }
    : { text: `All ${items.length} in stock`, level: 'high' };
}

/** Urgency is information, not decoration: this only turns colour when it is a problem. */
function hoursLine(option: StoreOption): Line {
  if (option.allDay) return { text: 'Open 24 hours', tone: 'text-label-3' };
  if (!option.openNow) return { text: 'Closed now', tone: 'text-alert' };
  // OSM often has no `opening_hours` tag at all. Saying "Closes " with nothing after it
  // is worse than saying less.
  if (!option.closesAt) return { text: 'Open now', tone: 'text-label-3' };
  if (option.closingBufferMinutes <= 0) {
    return { text: `Closes ${option.closesAt} — too late`, tone: 'text-alert' };
  }
  if (option.closingBufferMinutes < SLACK_WORTH_SAYING) {
    return {
      text: `Closes ${option.closesAt} · ${minutes(option.closingBufferMinutes)} to spare`,
      tone: 'text-caution',
    };
  }
  return { text: `Closes ${option.closesAt}`, tone: 'text-label-3' };
}

export function StoreRow({ option, index, onOpen }: StoreRowProps) {
  const { store, retailer, items } = option;
  const metaId = useId();
  const detailId = useId();

  const { chain } = splitName(store.name);
  const invs = items
    .map((i) => i.inventory)
    .filter((inv): inv is Inventory => inv !== null && inv.quantity > 0);

  const stock = stockLine(option);
  const hours = hoursLine(option);
  const price = invs.length ? money(option.subtotalCents) : null;

  // `retailer` is an assortment ARCHETYPE, not a claim about who runs this shop: an
  // independent corner store is costed against the nearest chain profile we have. Only a
  // shop whose OSM brand tag actually matches that chain may wear its mark and colour.
  // Painting "Sean's Place" in CVS red would be the first lie on the screen.
  const knownChain = Boolean(store.brand) && retailer?.name === store.brand;
  const hasBrandMark = knownChain && Boolean(retailer?.color && retailer.mark);

  return (
    <li
      className="pressable animate-rise relative bg-surface first:rounded-t-md last:rounded-b-md [&:has(:focus-visible)]:outline-[2.5px] [&:has(:focus-visible)]:outline-tint [&:has(:focus-visible)]:[outline-offset:-2px]"
      style={{ animationDelay: `${Math.min(index, 7) * 35}ms` }}
    >
      {/* Separators start where the text starts, the way a grouped list does. */}
      {index > 0 && (
        <span aria-hidden className="absolute top-0 right-0 left-16 block h-px bg-separator" />
      )}

      {/* The right rail is a fixed track, not `auto`: identical on every row is what
          lets an eye run down the column instead of reading it. */}
      <div className="grid grid-cols-[auto_minmax(0,1fr)_4.5rem] items-baseline gap-x-3 gap-y-0.5 px-4 py-3">
        <span
          aria-hidden
          className={`t-caption col-start-1 row-span-3 grid size-9 shrink-0 translate-y-0.5 place-items-center self-start rounded-sm font-semibold tracking-tight ${
            hasBrandMark ? '' : 'bg-surface-3 text-label-2'
          }`}
          style={
            hasBrandMark
              ? { background: retailer.color, color: retailer.onColor || undefined }
              : undefined
          }
        >
          {hasBrandMark ? retailer.mark : chain.slice(0, 1).toUpperCase()}
        </span>

        <h3 className="t-body col-start-2 min-w-0 font-medium text-label">
          <button
            type="button"
            onClick={() => onOpen(store.id)}
            aria-describedby={`${metaId} ${detailId}`}
            // The stretched pseudo-element is the tap target: one per row, covering all
            // of it, so the row never grows a button of its own.
            className="block w-full text-left [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden after:absolute after:inset-0 after:content-[''] focus-visible:outline-none"
          >
            {chain}
          </button>
        </h3>
        <span className="t-sub t-num col-start-3 text-right whitespace-nowrap text-label-2">
          {miles(option.meters)}
        </span>

        <p id={metaId} className="t-caption col-start-2 min-w-0 truncate text-label-3">
          <span className={hours.tone}>{hours.text}</span>
        </p>
        <span className="t-sub t-num col-start-3 text-right whitespace-nowrap text-label">
          {minutes(option.totalMinutes)}
        </span>

        <p id={detailId} className="t-caption col-start-2 flex min-w-0 items-baseline gap-1.5">
          <span
            aria-hidden
            className={`inline-block size-1.5 shrink-0 translate-y-[-1px] rounded-full ${DOT[stock.level]}`}
          />
          <span className={`min-w-0 truncate ${TEXT[stock.level]}`}>{stock.text}</span>
        </p>
        <span className="t-caption t-num col-start-3 text-right whitespace-nowrap text-label-2">
          {price}
        </span>
      </div>
    </li>
  );
}
