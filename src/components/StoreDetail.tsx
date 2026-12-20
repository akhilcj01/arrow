'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowNav } from '@/components/ArrowNav';
import { ProvenanceTag, fact, modelled } from '@/components/Provenance';
import { StoreMap, type MapControls } from '@/components/StoreMap';
import { SHELF_WORD, isAisleCode, miles, minutes, money, staleness } from '@/lib/format';
import {
  packCount,
  productIdOf,
  rowSize,
  shortfall,
  shortfallText,
  sizeNote,
  times,
  unitPriceCents,
} from '@/lib/quantity';
import type { Coords, StockLevel, StoreOption } from '@/lib/types';

/**
 * One store, raised over the result list.
 *
 * The model is the Maps place card: the list stays where it was, a sheet comes up over
 * it with everything about this one place, and there is exactly one primary action on
 * screen — "Directions inside" — because the list behind it is a list of places, not a
 * wall of buttons.
 *
 * Order is the order you need it in: who and where, then what it costs and which aisle,
 * then the plan and the turns. Every number carries where it came from.
 */

export type StoreDetailProps = {
  option: StoreOption;
  /** What the user asked for. Defaults to everything in the option. */
  productIds?: string[];
  origin: Coords;
  onClose: () => void;
};

const STOCK_WORD: Record<StockLevel, string> = {
  high: 'In stock',
  low: 'Only a few left',
  'last-one': 'Last one',
  out: 'Out of stock',
};

const STOCK_TONE: Record<StockLevel, string> = {
  high: 'text-ok',
  low: 'text-caution',
  'last-one': 'text-caution',
  out: 'text-alert',
};

/** Below this many minutes of slack, the closing time changes what you would do. */
const SLACK_WORTH_SAYING = 25;

/** Past this far down, or this fast, the sheet is being thrown away rather than nudged. */
const DISMISS_PX = 96;
const DISMISS_VELOCITY = 0.55; // px per ms

const SHEET_CSS = `
@keyframes aisle-scrim-in { from { opacity: 0; } to { opacity: 1; } }
.aisle-scrim {
  background: oklch(0.28 0.015 95 / 0.34);
  animation: aisle-scrim-in var(--dur-base) var(--ease-out) both;
}
@media (prefers-color-scheme: dark) { .aisle-scrim { background: oklch(0.08 0.004 95 / 0.58); } }

/* The shared .pressable repaints to --surface-2 on hover, which is exactly this
   button's own background. It gets the press and a hover of its own instead. */
.aisle-walk {
  transition: transform var(--dur-press) var(--ease-out),
              background-color var(--dur-fast) var(--ease-out);
}
.aisle-walk:active { transform: scale(0.975); }
@media (hover: hover) and (pointer: fine) {
  .aisle-walk:hover { background-color: var(--surface-3); }
}
@media (prefers-reduced-motion: reduce) { .aisle-walk:active { transform: none; } }
`;

export function StoreDetail({ option, productIds, origin, onClose }: StoreDetailProps) {
  const { store, retailer, items } = option;
  const titleId = useMemo(() => `store-${store.id}-title`, [store.id]);

  const sheetRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<HTMLDivElement | null>(null);

  /** The map publishes its walkthrough controls here once the route lands. */
  const walkRef = useRef<MapControls | null>(null);
  /** The entry animation must be off the element before a drag can move it. */
  const [entered, setEntered] = useState(false);
  /** The full-screen Arrow Navigator, over everything, when the user asks to walk it. */
  const [walking, setWalking] = useState(false);
  /**
   * The door the map is currently routing from, captured when the navigator opens. The
   * map lets you say which door you parked at; a navigator that ignored that would walk
   * you from the other side of the building while the plan above it said otherwise.
   */
  const [walkEntrance, setWalkEntrance] = useState<string | undefined>(undefined);
  const closingRef = useRef(false);

  // The board hands back line refs ("3xice-10lb") so a re-sort keeps the counts. The
  // route does not care how many you are buying, only which shelf to walk to, so the
  // count comes off before this goes anywhere near the map.
  const ids = useMemo(
    () => (productIds ?? items.map((i) => i.product.id)).map(productIdOf),
    [productIds, items],
  );

  // Aisle honesty, straight off the inventory rows: only claim the aisle is real when
  // every row we are routing to says so.
  const stocked = items.filter((i) => i.inventory && i.stock !== 'out');
  const aisleIsReal = stocked.length > 0 && stocked.every((i) => i.inventory!.aisleIsReal);
  const aisleSource = stocked[0]?.inventory?.source;

  // --- close, with an exit ------------------------------------------------
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const dismiss = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    const sheet = sheetRef.current;
    const scrim = scrimRef.current;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!sheet || reduced) {
      onCloseRef.current();
      return;
    }
    sheet.style.transition = 'transform var(--dur-base) var(--ease-sheet)';
    sheet.style.transform = `translate3d(0, ${sheet.getBoundingClientRect().height}px, 0)`;
    if (scrim) {
      scrim.style.transition = 'opacity var(--dur-base) linear';
      scrim.style.opacity = '0';
    }
    window.setTimeout(() => onCloseRef.current(), 220);
  }, []);

  // --- sheet chrome: escape, focus trap, scroll lock, focus return --------
  // Installed once for the life of the sheet. It reads the close callback through a
  // ref rather than depending on it, so a parent re-render can't tear the trap down
  // mid-read and fire the focus-return early.
  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismiss();
        return;
      }
      if (e.key !== 'Tab') return;
      const root = sheetRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), ' +
            'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === root);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!root.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = prevOverflow;
      // Back to the row that opened this, so the keyboard lands where it left off
      // rather than at the top of the document.
      returnTo?.focus?.();
    };
  }, [dismiss]);

  // The entry animation is a CSS animation with `fill: both`, which outranks an inline
  // transform — so it has to come off the element before drag-to-dismiss can move it.
  useEffect(() => {
    const t = window.setTimeout(() => setEntered(true), 460);
    return () => window.clearTimeout(t);
  }, []);

  // --- drag to dismiss ----------------------------------------------------
  // Only the header grabs. That keeps it away from the scrolling body entirely, so
  // there is no "is the list at the top yet" guessing and no fighting the scroller.
  const drag = useRef<{ id: number; y0: number; t0: number; dy: number } | null>(null);

  const onGrabDown = (e: React.PointerEvent<HTMLElement>) => {
    if (!entered || closingRef.current) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const sheet = sheetRef.current;
    if (!sheet) return;
    drag.current = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, dy: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    sheet.style.transition = 'none';
  };

  const onGrabMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const sheet = sheetRef.current;
    if (!d || d.id !== e.pointerId || !sheet) return;
    // Downward only. Pulling up on a sheet that is already at its full height does
    // nothing, so resisting it is more honest than rubber-banding.
    d.dy = Math.max(0, e.clientY - d.y0);
    sheet.style.transform = `translate3d(0, ${d.dy}px, 0)`;
    if (scrimRef.current) {
      scrimRef.current.style.opacity = `${Math.max(0.35, 1 - d.dy / 420)}`;
    }
  };

  const onGrabEnd = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const sheet = sheetRef.current;
    if (!d || d.id !== e.pointerId || !sheet) return;
    drag.current = null;
    const velocity = d.dy / Math.max(1, e.timeStamp - d.t0);
    if (d.dy > DISMISS_PX || velocity > DISMISS_VELOCITY) {
      dismiss();
      return;
    }
    sheet.style.transition = 'transform var(--dur-base) var(--ease-sheet)';
    sheet.style.transform = 'translate3d(0, 0, 0)';
    if (scrimRef.current) {
      scrimRef.current.style.transition = 'opacity var(--dur-fast) linear';
      scrimRef.current.style.opacity = '1';
    }
  };

  // --- the one primary action --------------------------------------------
  const startDirections = () => {
    walkRef.current?.restart();
    const target = mapRef.current;
    const scroller = scrollerRef.current;
    if (!target || !scroller) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const top = target.offsetTop - scroller.offsetTop;
    scroller.scrollTo({ top, behavior: reduced ? 'auto' : 'smooth' });
  };

  const [chain, area] = splitStoreName(store.name);

  // See StoreRow: the chain mark belongs only to a shop that really is that chain.
  const knownChain = Boolean(store.brand) && retailer.name === store.brand;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <style href="aisle-sheet-scrim" precedence="medium">
        {SHEET_CSS}
      </style>

      {/* The scrim is a click target, not a control: the close button and Escape are
          the labelled ways out, so it stays out of the accessibility tree. */}
      <div
        ref={scrimRef}
        aria-hidden
        onClick={dismiss}
        className="aisle-scrim absolute inset-0"
      />

      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`relative flex h-[92svh] w-full flex-col overflow-hidden rounded-t-xl bg-surface shadow-lg sm:h-[88svh] sm:max-w-[560px] sm:rounded-xl ${
          entered ? '' : 'animate-sheet'
        }`}
      >
        {/* --- header ---------------------------------------------------- */}
        <header
          onPointerDown={onGrabDown}
          onPointerMove={onGrabMove}
          onPointerUp={onGrabEnd}
          onPointerCancel={onGrabEnd}
          className="shrink-0 touch-none border-b border-separator bg-surface px-4 pb-4"
        >
          <div className="flex justify-center py-[10px]">
            <span aria-hidden className="h-[5px] w-[40px] rounded-full bg-separator" />
          </div>

          <div className="flex items-start gap-3">
            {/* The same mark, at the same size, as the row that was tapped — so the
                sheet reads as that row opening rather than a new screen arriving. */}
            <span
              aria-hidden
              className={`t-caption grid size-9 shrink-0 place-items-center rounded-sm font-semibold tracking-tight ${
                knownChain ? '' : 'bg-surface-3 text-label-2'
              }`}
              style={
                knownChain
                  ? { background: retailer.color, color: retailer.onColor || undefined }
                  : undefined
              }
            >
              {knownChain ? retailer.mark : chain.slice(0, 1).toUpperCase()}
            </span>

            <div className="min-w-0 flex-1">
              <h2
                id={titleId}
                className="t-title [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden text-label"
              >
                {chain}
              </h2>
              <p className="t-sub truncate text-label-2">
                {area ? `${area} · ` : ''}
                {store.address}
              </p>
            </div>

            <button
              ref={closeRef}
              type="button"
              onClick={dismiss}
              aria-label="Close"
              className="pressable -mt-[2px] -mr-2 grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full text-label-2"
            >
              <svg
                viewBox="0 0 16 16"
                width={15}
                height={15}
                aria-hidden
                focusable="false"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
              >
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>

          <div className="mt-3 flex items-baseline gap-3">
            <p className="t-body text-label">
              <span className="t-num font-medium">{miles(option.meters)}</span>
              <span className="text-label-3"> · </span>
              <span className="t-num font-medium">{minutes(option.totalMinutes)}</span>{' '}
              <span className="text-label-2">door to door</span>
            </p>
            <span className="ml-auto shrink-0">
              <ProvenanceTag facts={travelFacts(option)} align="end" />
            </span>
          </div>

          <p className="t-caption mt-1 text-label-3">
            <ClosingPhrase option={option} />
            <span> · </span>
            <span className="t-num">{minutes(option.driveMinutes)}</span> driving,{' '}
            <span className="t-num">{minutes(option.parkMinutes)}</span> parking,{' '}
            <span className="t-num">{minutes(option.inStoreMinutes)}</span> inside,{' '}
            <span className="t-num">{minutes(option.checkoutMinutes)}</span> at the register
          </p>

          {/* Still one primary action: the filled button. "Walk it" is the quiet way
              into the full-screen navigator, for someone already out of the car. */}
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={startDirections}
              className="pressable t-body flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-md bg-tint font-semibold text-on-tint hover:bg-tint-hover"
            >
              <ArrowGlyph />
              Directions inside
            </button>

            <button
              type="button"
              onClick={() => {
                setWalkEntrance(walkRef.current?.entranceId());
                setWalking(true);
              }}
              className="aisle-walk t-body flex min-h-[48px] shrink-0 items-center justify-center gap-2 rounded-md bg-surface-2 px-4 text-label"
            >
              <WalkGlyph />
              Walk it
            </button>
          </div>
        </header>

        {/* --- body ------------------------------------------------------- */}
        <div
          ref={scrollerRef}
          className="scroller min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <section aria-label="What you asked for">
            <h3 className="t-section px-4 pt-4 pb-1">
              {items.length === 1 ? 'What you asked for' : `Your list · ${items.length} items`}
            </h3>

            <ul>
              {items.map((item) => (
                <ItemRow key={item.product.id} item={item} />
              ))}
            </ul>

            {stocked.length > 0 && (
              <div className="flex items-baseline gap-3 border-t border-separator px-4 py-3">
                <p className="t-sub text-label-2">
                  Subtotal
                  {stocked.length < items.length ? (
                    <span className="text-label-3"> · in-stock items only</span>
                  ) : null}
                </p>
                <p className="t-body t-num ml-auto font-semibold text-label">
                  {money(option.subtotalCents)}
                </p>
              </div>
            )}
          </section>

          <div ref={mapRef}>
            <StoreMap
              storeId={store.id}
              productIds={ids}
              origin={origin}
              aisleSource={aisleSource}
              aisleIsReal={aisleIsReal}
              controlsRef={walkRef}
            />
          </div>
        </div>
      </div>

      {walking && (
        <ArrowNav
          storeId={store.id}
          productIds={ids}
          origin={origin}
          entranceId={walkEntrance}
          onClose={() => setWalking(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

/**
 * One requested product at this store. Name first, price right — the two things being
 * compared down a list of stores — then the aisle, the stock and where the row came
 * from, on one quiet line underneath.
 */
function ItemRow({ item }: { item: StoreOption['items'][number] }) {
  const { product, inventory, stock } = item;
  const out = stock === 'out' || !inventory;
  const fetched = inventory?.source.provenance !== 'estimated';

  // How many were asked for, and how many are in the pack. Two different numbers, so
  // they are never printed in the same dialect: the order multiplies ("3 × $4.49"), the
  // pack divides ("$1.25 each").
  const count = item.count ?? 1;
  const { size, source: sizeRef } = rowSize(product, inventory);
  const each = inventory ? unitPriceCents(inventory.priceCents, packCount(size)) : null;
  // A size the name already states is normally dropped — except when an "each" price
  // follows it, because "$1.39 each" is meaningless without the number it divided by
  // sitting next to it. "Duracell · 8 ct · $1.39 each" needs all three words.
  const note = each !== null ? size : sizeNote(product.name, size);
  const short = out ? null : shortfall(inventory, count);

  return (
    <li className="border-t border-separator px-4 py-3 first:border-t-0">
      <div className="flex items-baseline gap-3">
        <p className={`t-body min-w-0 flex-1 font-medium ${out ? 'text-label-3' : 'text-label'}`}>
          {count > 1 && <span className="t-num text-label-2">{times(count)}</span>}
          {product.name}
        </p>
        {inventory && !out ? (
          <p className="t-body t-num shrink-0 font-semibold text-label">
            {money(inventory.priceCents * count)}
          </p>
        ) : (
          <p className={`t-sub shrink-0 font-semibold ${STOCK_TONE.out}`}>Out of stock</p>
        )}
      </div>

      <div className="mt-[2px] flex items-baseline gap-2">
        <p className="t-caption min-w-0 flex-1 truncate text-label-3">
          {[product.brand, note, each !== null ? `${money(each)} each` : null]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {count > 1 && inventory && !out ? (
          <p className="t-caption t-num shrink-0 text-label-3">
            {count} × {money(inventory.priceCents)}
          </p>
        ) : null}
        {inventory?.wasPriceCents && !out ? (
          <p className="t-caption t-num shrink-0 text-label-3 line-through">
            {money(inventory.wasPriceCents)}
          </p>
        ) : null}
      </div>

      {inventory && !out && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* Asking for three when the shelf holds two is the fact that changes the
              trip, so it takes the stock word's place rather than sitting beside it. */}
          <span className={`t-caption font-semibold ${short ? STOCK_TONE.low : STOCK_TONE[stock]}`}>
            {short ? shortfallText(short, count) : STOCK_WORD[stock]}
          </span>
          {/* "Likely" is the whole difference between a retailer's planogram and our
              model, so it is said in words rather than encoded in a badge. Only a sign
              code is called an aisle — a department is a place, not a numbered run. */}
          <span className="t-caption text-label-2">
            {isAisleCode(inventory.aisle)
              ? inventory.aisleIsReal
                ? 'Aisle'
                : 'Likely aisle'
              : inventory.aisleIsReal
                ? 'In'
                : 'Likely in'}{' '}
            <span
              className={`font-semibold text-label ${isAisleCode(inventory.aisle) ? 't-num' : ''}`}
            >
              {inventory.aisle}
            </span>
          </span>
          <span className="t-caption text-label-3">
            {inventory.side} side, {SHELF_WORD[inventory.shelf]}
          </span>
          {fetched && (
            <span className="t-caption text-label-3">{staleness(inventory.checkedMinutesAgo)}</span>
          )}
          <span className="ml-auto shrink-0">
            {/* No feed anywhere says "left, eye level", so the shelf position is
                downgraded rather than borrowing the price's source. */}
            <ProvenanceTag
              align="end"
              facts={[
                ...fact('Price', inventory.source),
                // The pack size is a number on the screen like any other, and it does not
                // always come from the same place as the price: a live row prices the
                // size the shop stocks, otherwise it is whoever described the product.
                ...(size ? fact('Pack size', sizeRef) : []),
                ...fact('Aisle', inventory.aisleIsReal ? inventory.source : modelled(inventory.source)),
                ...fact('Shelf position', modelled(inventory.source)),
              ]}
            />
          </span>
        </div>
      )}
    </li>
  );
}

/**
 * Closing time is only urgent when it is urgent for *this* arrival. A store that shuts
 * in six hours gets the same grey as everything else on the line.
 */
function ClosingPhrase({ option }: { option: StoreOption }) {
  if (option.allDay) return <span>Open 24 hours</span>;
  if (!option.openNow) return <span className="font-semibold text-alert">Closed now</span>;

  const slack = Math.round(option.closingBufferMinutes);
  if (slack <= 0) {
    return (
      <span className="font-semibold text-alert">
        Closes {option.closesAt} — too late
      </span>
    );
  }
  if (slack < SLACK_WORTH_SAYING) {
    return (
      <span className="font-semibold text-caution">
        Closes {option.closesAt} · <span className="t-num">{slack}</span> min to spare
      </span>
    );
  }
  return <span>Open until {option.closesAt}</span>;
}

/**
 * Everything the header asserts about getting there: how long the drive is, whether
 * the hours are real, and who says this shop exists at all.
 */
function travelFacts(option: StoreOption) {
  const { store } = option;
  return [
    ...fact('Drive time', option.travelSource),
    ...fact('Hours', store.hoursAreReal ? store.source : modelled(store.source)),
    ...fact('Store', store.source),
  ];
}

/** The navigator's own arrow, shrunk to a label glyph. */
function WalkGlyph() {
  return (
    <svg
      viewBox="0 0 120 120"
      width={15}
      height={15}
      aria-hidden
      focusable="false"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={9}
      strokeLinejoin="round"
    >
      <path d="M60 15 L97 62 L76 62 L76 101 L44 101 L44 62 L23 62 Z" />
    </svg>
  );
}

function ArrowGlyph() {
  return (
    <svg
      viewBox="0 0 16 16"
      width={15}
      height={15}
      aria-hidden
      focusable="false"
      fill="currentColor"
    >
      <path d="M8 1.4 14.6 14a.6.6 0 0 1-.82.78L8 11.9l-5.78 2.88A.6.6 0 0 1 1.4 14L8 1.4Z" />
    </svg>
  );
}

/** `${chain} — ${area}`, split back into the two things it always was. */
function splitStoreName(name: string): [string, string] {
  const parts = name.split(/\s*[—–]\s*/);
  return [parts[0] || name, parts.slice(1).join(' · ')];
}
