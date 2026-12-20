'use client';

import { useEffect, useRef } from 'react';
import { SHELF_WORD, feet, isAisleCode } from '@/lib/format';
import type { Leg, ShelfHeight, Step } from '@/lib/types';

/**
 * Turn-by-turn for one in-store walk, as a grouped list.
 *
 * The shape is a Maps directions list, not a departure board: one group per stop,
 * a quiet header saying what you are picking up and which aisle it is in, then the
 * turns underneath. Tapping any turn scrubs the walker on the map, so the list is
 * also the timeline.
 *
 * The aisle is a badge, deliberately small. The product name is the headline — the
 * aisle only means anything once you know what you are looking for.
 */

export type RoutePick = {
  productId: string;
  name: string;
  emoji: string;
  aisle: string;
  side: 'left' | 'right';
  shelf: ShelfHeight;
  priceCents: number;
  quantity: number;
};

export type RouteStepsProps = {
  legs: Leg[];
  /** 1-based destination number per leg index; 0 for legs that aren't a pick. */
  stopNumbers: number[];
  picks: Record<string, RoutePick>;
  activeLeg: number;
  activeStep: number;
  /** True while the walker is moving — only then do we pull the list along. */
  following: boolean;
  onSeek: (legIndex: number, stepIndex: number) => void;
};

export function RouteSteps({
  legs,
  stopNumbers,
  picks,
  activeLeg,
  activeStep,
  following,
  onSeek,
}: RouteStepsProps) {
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!following) return;
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeLeg, activeStep, following]);

  return (
    <ol className="pb-12">
      {legs.map((leg, li) => {
        const pick = leg.productId ? picks[leg.productId] : undefined;
        const live = li === activeLeg;
        const done = li < activeLeg;

        return (
          <li key={`${leg.label}-${li}`}>
            <LegHeader
              leg={leg}
              pick={pick}
              stopNumber={stopNumbers[li]}
              live={live}
              done={done}
              first={li === 0}
            />

            <ol>
              {leg.steps.map((step, si) => {
                const current = live && si === activeStep;
                return (
                  <li key={si}>
                    {/* The wash is an inline style rather than a utility class because
                        `.pressable:hover` outranks a background utility and would
                        repaint the current step the moment the pointer crossed it. */}
                    <button
                      ref={current ? activeRef : undefined}
                      type="button"
                      onClick={() => onSeek(li, si)}
                      aria-current={current ? 'step' : undefined}
                      style={{
                        scrollMarginTop: 'var(--stick-h, 0px)',
                        backgroundColor: current ? 'var(--tint-wash)' : undefined,
                      }}
                      className="pressable flex min-h-[44px] w-full items-start gap-3 py-[10px] pr-4 pl-6 text-left focus-visible:outline-offset-[-3px]"
                    >
                      <TurnGlyph
                        turn={step.turn}
                        className={`mt-[3px] shrink-0 ${
                          current ? 'text-tint' : done ? 'text-label-3' : 'text-label-2'
                        }`}
                      />
                      <span
                        className={`t-body min-w-0 max-w-[52ch] flex-1 text-pretty ${
                          current ? 'text-label' : done ? 'text-label-3' : 'text-label-2'
                        }`}
                      >
                        {step.text}
                      </span>
                      {step.meters >= 0.5 && (
                        <span
                          className={`t-caption t-num mt-[2px] ml-auto shrink-0 ${
                            current ? 'text-tint' : 'text-label-3'
                          }`}
                        >
                          {feet(step.meters)}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ol>
          </li>
        );
      })}
    </ol>
  );
}

// ---------------------------------------------------------------------------

/**
 * The group header. A numbered dot that matches the pin on the map, the item, and a
 * modest aisle badge — everything at reading size, so the eye goes to the product
 * name first and the aisle second.
 */
function LegHeader({
  leg,
  pick,
  stopNumber,
  live,
  done,
  first,
}: {
  leg: Leg;
  pick?: RoutePick;
  stopNumber: number;
  live: boolean;
  done: boolean;
  /** The rule between groups belongs to the second group onward, not to this one. */
  first: boolean;
}) {
  const detail: string[] = [];
  if (pick) {
    detail.push(`${pick.side} side`);
    detail.push(SHELF_WORD[pick.shelf]);
  }

  return (
    <header
      className={`flex items-center gap-3 bg-surface-2 px-4 py-[10px] ${
        first ? '' : 'border-t border-separator'
      }`}
    >
      <span
        aria-hidden
        className={`t-num grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full text-[0.75rem] font-semibold ${
          stopNumber > 0
            ? live
              ? 'bg-tint text-on-tint'
              : 'bg-surface-3 text-label-2'
            : 'bg-surface-3 text-label-2'
        }`}
      >
        {stopNumber > 0 ? stopNumber : <CartGlyph />}
      </span>

      <div className="min-w-0 flex-1">
        <p className={`t-sub truncate font-semibold ${live ? 'text-label' : 'text-label-2'}`}>
          {leg.label}
        </p>
        {detail.length > 0 && (
          <p className="t-caption truncate text-label-3">{detail.join(' · ')}</p>
        )}
      </div>

      {leg.aisle ? (
        <span className="t-caption t-num shrink-0 rounded-xs bg-surface px-[6px] py-[2px] font-semibold text-label-2 ring-1 ring-separator">
          {isAisleCode(leg.aisle) ? (
            <>
              <span className="sr-only">Aisle </span>
              {leg.aisle}
            </>
          ) : (
            leg.aisle
          )}
        </span>
      ) : (
        <span className="t-caption shrink-0 text-label-3">{done ? 'Done' : 'Then out'}</span>
      )}

      <span className="t-caption t-num w-[52px] shrink-0 text-right text-label-3">
        {feet(leg.meters)}
      </span>
    </header>
  );
}

function CartGlyph() {
  return (
    <svg
      viewBox="0 0 16 16"
      width={11}
      height={11}
      aria-hidden
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 2.6h1.9l1.6 7.2h6.3l1.3-5H4.4" />
      <circle cx={6.4} cy={13} r={1.05} fill="currentColor" stroke="none" />
      <circle cx={11.6} cy={13} r={1.05} fill="currentColor" stroke="none" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Turn glyphs — hand-drawn arrows on a 16×16 grid. No icon library, no emoji.
// ---------------------------------------------------------------------------

export function TurnGlyph({ turn, className }: { turn: Step['turn']; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={16}
      height={16}
      aria-hidden
      focusable="false"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {GLYPH[turn]}
    </svg>
  );
}

const GLYPH: Record<Step['turn'], React.ReactNode> = {
  start: (
    <>
      <circle cx={8} cy={8} r={5} />
      <circle cx={8} cy={8} r={1.7} fill="currentColor" stroke="none" />
    </>
  ),
  straight: (
    <>
      <path d="M8 13.5V3.6" />
      <path d="M4.2 7.4 8 3.6l3.8 3.8" />
    </>
  ),
  left: (
    <>
      <path d="M12 13.5V8.4a1.8 1.8 0 0 0-1.8-1.8H4.6" />
      <path d="M7.6 3.6 4 6.6l3.6 3" />
    </>
  ),
  right: (
    <>
      <path d="M4 13.5V8.4a1.8 1.8 0 0 1 1.8-1.8h5.6" />
      <path d="M8.4 3.6 12 6.6l-3.6 3" />
    </>
  ),
  'slight-left': (
    <>
      <path d="M10.4 13.5V9.6L5.2 4.6" />
      <path d="M4.6 8.8 4.8 4.2l4.6.2" />
    </>
  ),
  'slight-right': (
    <>
      <path d="M5.6 13.5V9.6l5.2-5" />
      <path d="M11.4 8.8 11.2 4.2l-4.6.2" />
    </>
  ),
  arrive: (
    <>
      <path d="M8 14.2s4.8-4.6 4.8-7.4a4.8 4.8 0 1 0-9.6 0C3.2 9.6 8 14.2 8 14.2Z" />
      <circle cx={8} cy={6.7} r={1.7} fill="currentColor" stroke="none" />
    </>
  ),
};
