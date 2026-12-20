'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ProvenanceTag, fact, modelled } from '@/components/Provenance';
import { SHELF_WORD, feet, isAisleCode } from '@/lib/format';
import type { Coords, InStoreRoute, Point, ShelfHeight, SourceRef, Step } from '@/lib/types';

/**
 * The Arrow Navigator — one instruction, one arrow, nothing else.
 *
 * Reference is Find My's Precision Finding: an almost empty screen, one huge arrow, a
 * large number, and a colour change on arrival. The restraint is the effect.
 *
 * WHAT THIS IS NOT, and the whole design follows from it: Find My knows where you are,
 * continuously, over ultra-wideband radio. We have no indoor positioning whatsoever.
 * So nothing here may imply tracking:
 *
 *  - The arrow shows the direction of the move you are ABOUT TO MAKE, relative to the
 *    way you are already walking. That is exactly what a turn-by-turn instruction means,
 *    and it is computed from geometry we actually have: consecutive polyline points give
 *    each segment's heading, and the angle between one segment and the next is the turn.
 *  - The number is THIS STEP's length, not a distance remaining that counts itself down.
 *  - The person advances the steps. The arrow never moves on its own.
 *
 * On the compass: `DeviceOrientationEvent` is deliberately NOT used. A floorplan here is
 * a modelled archetype with no real-world bearing, so there is nothing truthful to map a
 * compass heading onto — even a "point at the front doors" calibration would be aligning
 * the phone to a layout we invented. A live-looking heading on top of modelled geometry
 * is precisely the lie this screen exists to avoid.
 */

export type ArrowNavProps = {
  storeId: string;
  productIds: string[];
  origin: Coords;
  /** Which door the walk starts from, when the map has already chosen one. */
  entranceId?: string;
  onClose: () => void;
};

/** Same shape `/api/route-plan` sends; the aisle's own provenance included. */
type NavPick = {
  productId: string;
  name: string;
  aisle: string;
  side: 'left' | 'right';
  shelf: ShelfHeight;
  aisleIsReal: boolean;
  source: SourceRef;
};

type Plan = { route: InStoreRoute; picks: NavPick[] };

/** One step of the walk, flattened across legs, with the turn it asks you to make. */
type NavStep = {
  step: Step;
  /** Clockwise degrees from the previous segment's heading. 0 = carry straight on. */
  turnDeg: number;
  /** 1-based pick number, or 0 for a leg that is not a pick (the checkout). */
  stopNumber: number;
  legLabel: string;
  pick?: NavPick;
};

/** The floorplan is drawn, not sourced. No free feed publishes store planograms. */
const FLOOR_SOURCE: SourceRef = {
  id: 'model',
  label: 'Modelled layout',
  provenance: 'estimated',
};

/** Past this much horizontal travel, a drag was a swipe. */
const SWIPE_PX = 56;

/**
 * The arrow, drawn once. Tip at the top of a 120-unit box, stem to the bottom, with the
 * rounded corners coming from a round-joined stroke of its own colour rather than eight
 * hand-drawn arcs. Rotation is about the box centre, which is also the shape's centre.
 */
const ARROW_PATH = 'M60 9 L99 60 L76 60 L76 111 L44 111 L44 60 L21 60 Z';

/** Square, and about 45% of the viewport height until the screen gets narrow. */
const GLYPH_SIZE = 'max(170px, min(48vh, 88vw, 460px))';

/** The phone-shaped column the chrome lines up in, so a 1440px screen isn't a stretched rail. */
const COLUMN = 'mx-auto w-full max-w-[560px]';

/**
 * Component-scoped CSS, the way the sheet and the map do it.
 *
 * `.arrow-readout` is the display role sized for a screen that holds one number —
 * same weight and tracking as `.t-display`, scaled to the viewport. There is no type
 * role for a hero numeral, and the alternative was an inline font-size.
 *
 * `.arrow-press` is `.pressable` for a FILLED control: `.pressable:hover` repaints the
 * background to `--surface-2`, which is right for a row and wrong for a tint button.
 */
const NAV_CSS = `
.arrow-readout {
  font-size: clamp(2.5rem, 11vw, 3.75rem);
  line-height: 1.05;
  font-weight: 640;
  letter-spacing: -0.03em;
}
.arrow-press {
  transition: transform var(--dur-press) var(--ease-out),
              background-color var(--dur-fast) var(--ease-out);
}
.arrow-press:active:not(:disabled) { transform: scale(0.975); }
@media (hover: hover) and (pointer: fine) {
  .arrow-press-primary:hover:not(:disabled) { background-color: var(--tint-hover); }
  .arrow-press-quiet:hover:not(:disabled) { background-color: var(--surface-3); }
}
@media (prefers-reduced-motion: reduce) {
  .arrow-press:active:not(:disabled) { transform: none; }
}
`;

// ---------------------------------------------------------------------------
// Geometry — the turn, straight off the polyline
// ---------------------------------------------------------------------------

/** Clockwise degrees from `a` to `b`. Screen y grows downward, so positive = right. */
function signedAngle(a: Point, b: Point): number {
  const cross = a.x * b.y - a.y * b.x;
  const dot = a.x * b.x + a.y * b.y;
  return (Math.atan2(cross, dot) * 180) / Math.PI;
}

/** Shortest way round, so three right turns keep turning right instead of unwinding. */
function shortestDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

/**
 * Every step of every leg, in walking order, each carrying its turn.
 *
 * A step covers the polyline from the previous step's `atIndex` to its own, which is
 * exactly how `directions()` cut them. The reference heading is the last segment that
 * actually moved — so an 'arrive' step (zero length) leaves it alone, and the first
 * step of the next leg is measured against the way you were walking when you stopped.
 */
function flatten(route: InStoreRoute, picks: NavPick[]): NavStep[] {
  const byId = new Map(picks.map((p) => [p.productId, p]));
  const out: NavStep[] = [];
  let stop = 0;
  let reference: Point | null = null;

  for (const leg of route.legs) {
    if (leg.productId) stop += 1;
    leg.steps.forEach((step, i) => {
      const from = leg.points[i === 0 ? 0 : leg.steps[i - 1].atIndex];
      const to = leg.points[step.atIndex];
      let vector: Point | null =
        from && to ? { x: to.x - from.x, y: to.y - from.y } : null;
      if (vector && Math.hypot(vector.x, vector.y) < 1e-6) vector = null;

      const turnDeg = vector && reference ? signedAngle(reference, vector) : 0;
      if (vector) reference = vector;

      out.push({
        step,
        turnDeg,
        stopNumber: leg.productId ? stop : 0,
        legLabel: leg.label,
        pick: leg.productId ? byId.get(leg.productId) : undefined,
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** "Turn right into aisle W9 and go 30 ft — you'll pass the pharmacy" → "Turn right into aisle W9". */
function shortInstruction(text: string): string {
  const head = text.split(' — ')[0].trim();
  const trimmed = head.replace(/\s*(?:and go|for)?\s*[\d,]+\s*ft\.?$/i, '').trim();
  return trimmed || head;
}

/** What the arrow is saying, for someone who cannot see it. */
function directionWord(deg: number): string {
  const d = Math.abs(deg);
  const side = deg > 0 ? 'right' : 'left';
  if (d < 20) return 'Straight ahead';
  if (d < 65) return `Slightly ${side}`;
  if (d < 115) return `To your ${side}`;
  if (d < 160) return `Sharply ${side}`;
  return 'Behind you — turn around';
}

function shelfLine(pick: NavPick): string {
  const where = isAisleCode(pick.aisle)
    ? `${pick.aisleIsReal ? 'Aisle' : 'Likely aisle'} ${pick.aisle}`
    : pick.aisle;
  return `${where} · ${pick.side} side, ${SHELF_WORD[pick.shelf]}`;
}

// ---------------------------------------------------------------------------

export function ArrowNav({ storeId, productIds, origin, entranceId, onClose }: ArrowNavProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const nextRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [state, setState] = useState<{ plan: Plan | null; error: string | null }>({
    plan: null,
    error: null,
  });
  const [index, setIndex] = useState(0);
  /** Unwrapped so the arrow always takes the short way round between steps. */
  const [angle, setAngle] = useState(0);

  const idsKey = productIds.join(',');
  const { lat, lng } = origin;

  // --- the route ---------------------------------------------------------
  useEffect(() => {
    const ac = new AbortController();
    fetch('/api/route-plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        storeId,
        productIds: idsKey.split(','),
        origin: { lat, lng },
        entranceId,
      }),
      signal: ac.signal,
    })
      .then(async (res) => {
        const data = (await res.json()) as Partial<Plan> & { error?: string };
        if (!res.ok || !data.route) throw new Error(data.error ?? 'Route unavailable.');
        setState({ plan: { route: data.route, picks: data.picks ?? [] }, error: null });
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        setState({ plan: null, error: err instanceof Error ? err.message : 'Route unavailable.' });
      });
    return () => ac.abort();
  }, [storeId, idsKey, lat, lng, entranceId]);

  const steps = useMemo(
    () => (state.plan ? flatten(state.plan.route, state.plan.picks) : []),
    [state.plan],
  );
  const stopCount = useMemo(
    () => state.plan?.route.legs.filter((l) => l.productId).length ?? 0,
    [state.plan],
  );

  const total = steps.length;
  const at = Math.min(index, Math.max(0, total - 1));
  const current: NavStep | undefined = steps[at];
  const arrived = current?.step.turn === 'arrive';
  const last = total > 0 && at === total - 1;

  // --- moving through it -------------------------------------------------
  // Each step's turn is an absolute bearing off the previous heading, but the rendered
  // angle accumulates: a run of right turns keeps rotating clockwise rather than
  // unwinding 270 degrees the other way. Step 0 is always 0, so the arrow starts up.
  const close = useCallback(() => onClose(), [onClose]);

  const goTo = useCallback(
    (to: number) => {
      const step = steps[to];
      // An arrival has no heading of its own — the arrow is hidden behind the target
      // there, so it holds its last bearing and stepping back needs no rotation at all.
      if (step && step.step.turn !== 'arrive') {
        setAngle((a) => a + shortestDelta(a, step.turnDeg));
      }
      setIndex(to);
    },
    [steps],
  );

  const forward = useCallback(() => {
    if (last) {
      close();
      return;
    }
    if (total) goTo(Math.min(at + 1, total - 1));
  }, [last, total, at, goTo, close]);

  const back = useCallback(() => {
    if (at > 0) goTo(at - 1);
  }, [at, goTo]);

  // --- dialog chrome -----------------------------------------------------
  // Scroll lock and the focus return are for the life of the view, and nothing else.
  // They are kept away from the key handler below, which re-binds on every step: a
  // cleanup that runs per step would throw focus back to the launcher mid-walk.
  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
      returnTo?.focus?.();
    };
  }, []);

  // The keys are taken on WINDOW capture, ahead of the store sheet's own document-level
  // trap: this view sits inside that sheet, and without getting there first Escape would
  // close the sheet underneath us and Tab would pull focus back into it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        forward();
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        back();
        return;
      }
      if (e.key !== 'Tab') return;

      e.stopPropagation();
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const end = focusable[focusable.length - 1];
      if (!root.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        end.focus();
      } else if (!e.shiftKey && document.activeElement === end) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [close, forward, back]);

  // Focus lands on the control the walk is driven from, not on the way out.
  useEffect(() => {
    if (!total) closeRef.current?.focus();
    else nextRef.current?.focus();
  }, [total]);

  // --- swipe -------------------------------------------------------------
  // Horizontal only, and it has to commit before it moves anything — a vertical drag on
  // a screen with nothing to scroll should do nothing at all rather than wobble.
  const drag = useRef<{ id: number; x0: number; y0: number; dx: number; live: boolean } | null>(
    null,
  );

  const paint = (dx: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const shift = Math.max(-90, Math.min(90, dx * 0.5));
    stage.style.transform = `translate3d(${shift}px, 0, 0)`;
    stage.style.opacity = `${1 - Math.min(0.3, Math.abs(dx) / 700)}`;
  };

  const release = (commit: boolean, dx: number) => {
    const stage = stageRef.current;
    if (stage) {
      stage.style.transition = 'transform var(--dur-base) var(--ease-out), opacity var(--dur-fast) linear';
      stage.style.transform = 'translate3d(0, 0, 0)';
      stage.style.opacity = '1';
    }
    if (!commit) return;
    if (dx < 0) forward();
    else back();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    drag.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, live: false };
    if (stageRef.current) stageRef.current.style.transition = 'none';
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    d.dx = e.clientX - d.x0;
    const dy = e.clientY - d.y0;
    if (!d.live) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(d.dx)) {
        drag.current = null;
        release(false, 0);
        return;
      }
      if (Math.abs(d.dx) < 10) return;
      d.live = true;
    }
    paint(d.dx);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    release(d.live && Math.abs(d.dx) > SWIPE_PX, d.dx);
  };

  // --- what gets said ----------------------------------------------------
  const instruction = current ? shortInstruction(current.step.text) : '';
  const stopLine = current
    ? current.stopNumber > 0
      ? `Stop ${current.stopNumber} of ${stopCount}`
      : 'To checkout'
    : '';
  const announcement = current
    ? `Step ${at + 1} of ${total}. ${stopLine}. ${current.step.text}`
    : '';

  const facts = [
    ...(current?.pick
      ? fact(
          'Aisle',
          current.pick.aisleIsReal ? current.pick.source : modelled(current.pick.source),
        )
      : []),
    { label: 'Route', source: FLOOR_SOURCE },
  ];

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Walking directions"
      className="fixed inset-0 z-[60] flex flex-col bg-canvas"
    >
      <style href="arrow-nav" precedence="medium">
        {NAV_CSS}
      </style>

      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </p>

      {/* --- progress + the way out ------------------------------------- */}
      <div className={`shrink-0 px-4 pt-3 ${COLUMN}`}>
        <ProgressRail count={total} at={at} arrived={Boolean(arrived)} />
      </div>

      <div className={`flex shrink-0 items-center gap-2 px-3 pt-1 ${COLUMN}`}>
        <button
          ref={closeRef}
          type="button"
          onClick={close}
          aria-label="Stop walking directions"
          className="arrow-press grid h-[44px] w-[44px] place-items-center rounded-full text-label-2"
        >
          <svg
            viewBox="0 0 16 16"
            width={16}
            height={16}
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

        <span className="ml-auto pr-1">
          <ProvenanceTag facts={facts} align="end" />
        </span>
      </div>

      {/* --- the arrow --------------------------------------------------- */}
      <div
        className="flex min-h-0 flex-1 select-none flex-col items-center justify-center px-6"
        style={{ touchAction: 'none' }}
        onPointerDown={total ? onPointerDown : undefined}
        onPointerMove={total ? onPointerMove : undefined}
        onPointerUp={total ? onPointerUp : undefined}
        onPointerCancel={total ? onPointerUp : undefined}
      >
        <div ref={stageRef} className="flex w-full flex-col items-center">
          {state.error && !total ? (
            <Failed message={state.error} onClose={close} />
          ) : !current ? (
            <Planning />
          ) : (
            <>
              <Glyph
                angle={angle}
                arrived={Boolean(arrived)}
                label={
                  arrived
                    ? `Arrived. ${current.pick ? shelfLine(current.pick) : current.legLabel}`
                    : `${directionWord(current.turnDeg)}. ${instruction}.`
                }
              />

              <div className="mt-7 w-full text-center">
                {arrived ? (
                  <>
                    <p className="t-caption text-ok">You’re here</p>
                    <p className="t-title mt-1 text-balance text-label">
                      {current.pick ? current.pick.name : current.legLabel}
                    </p>
                    {current.pick && (
                      <p className="t-body mt-1 text-label-2">
                        <ShelfPhrase pick={current.pick} />
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <p className="arrow-readout t-num text-label">{feet(current.step.meters)}</p>
                    <p className="t-body mx-auto mt-2 max-w-[26rem] text-balance text-label-2">
                      {instruction}
                    </p>
                  </>
                )}
                <p className="t-caption mt-3 text-label-3">
                  {current.stopNumber > 0 ? (
                    <>
                      Stop <span className="t-num">{current.stopNumber}</span> of{' '}
                      <span className="t-num">{stopCount}</span>
                    </>
                  ) : (
                    stopLine
                  )}
                </p>
              </div>
            </>
          )}
        </div>
      </div>

      {/* --- the lower third: one line of truth, then the thumb zone ----- */}
      <div
        className={`shrink-0 px-4 pt-2 ${COLUMN}`}
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom), 20px)' }}
      >
        <p className="t-caption mx-auto mb-3 max-w-[30rem] text-center text-balance text-label-3">
          Directions are from a modelled layout. Arrow can’t see where you are — tap Next as
          you go.
        </p>

        <div className="flex gap-3">
          <button
            type="button"
            onClick={back}
            disabled={at === 0 || !total}
            className="arrow-press arrow-press-quiet t-body flex min-h-[56px] w-[30%] min-w-[104px] items-center justify-center gap-2 rounded-md bg-surface-2 text-label disabled:opacity-40"
          >
            <Chevron />
            Back
          </button>
          <button
            ref={nextRef}
            type="button"
            onClick={forward}
            disabled={!total}
            className="arrow-press arrow-press-primary t-body flex min-h-[56px] flex-1 items-center justify-center rounded-md bg-tint text-on-tint disabled:opacity-40"
          >
            {last ? 'Done' : 'Next'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================

/**
 * The arrow, and the target it becomes.
 *
 * Both shapes sit in the same square so arrival is a cross-fade rather than a reflow.
 * The rotation is the one animation on this screen worth having, and it is a plain CSS
 * transform transition — interruptible by construction, and flattened to a snap by the
 * global `prefers-reduced-motion` rule.
 */
function Glyph({ angle, arrived, label }: { angle: number; arrived: boolean; label: string }) {
  return (
    <div
      role="img"
      aria-label={label}
      className="relative"
      style={{ width: GLYPH_SIZE, height: GLYPH_SIZE }}
    >
      <svg
        viewBox="0 0 120 120"
        aria-hidden
        focusable="false"
        className="absolute inset-0 h-full w-full text-tint"
        style={{
          transform: `rotate(${angle}deg)`,
          opacity: arrived ? 0 : 1,
          transition:
            'transform 260ms var(--ease-out), opacity var(--dur-fast) var(--ease-out)',
        }}
      >
        <path
          d={ARROW_PATH}
          fill="currentColor"
          stroke="currentColor"
          strokeWidth={9}
          strokeLinejoin="round"
        />
      </svg>

      <svg
        viewBox="0 0 120 120"
        aria-hidden
        focusable="false"
        className="absolute inset-0 h-full w-full text-ok"
        style={{
          opacity: arrived ? 1 : 0,
          transform: `scale(${arrived ? 1 : 0.96})`,
          transition:
            'transform var(--dur-base) var(--ease-out), opacity var(--dur-fast) var(--ease-out)',
        }}
      >
        {/* Smaller than the arrow it replaces, on purpose: arriving is a settling,
            not a bigger announcement. */}
        <circle cx={60} cy={60} r={40} fill="none" stroke="currentColor" strokeWidth={6} />
        <circle cx={60} cy={60} r={13} fill="currentColor" />
      </svg>
    </div>
  );
}

/** One hairline segment per step. Steps done, not a percentage. */
function ProgressRail({ count, at, arrived }: { count: number; at: number; arrived: boolean }) {
  const cells = Math.max(count, 1);
  return (
    <div
      role="progressbar"
      aria-valuemin={1}
      aria-valuemax={cells}
      aria-valuenow={Math.min(at + 1, cells)}
      aria-valuetext={count ? `Step ${at + 1} of ${count}` : 'Planning'}
      className="flex gap-[3px]"
    >
      {Array.from({ length: cells }, (_, i) => (
        <span
          key={i}
          className={`h-[3px] flex-1 rounded-full transition-colors duration-200 ${
            !count || i > at
              ? 'bg-surface-3'
              : arrived && i === at
                ? 'bg-ok'
                : 'bg-tint'
          }`}
        />
      ))}
    </div>
  );
}

function ShelfPhrase({ pick }: { pick: NavPick }) {
  if (!isAisleCode(pick.aisle)) {
    return (
      <>
        {pick.aisle} · {pick.side} side, {SHELF_WORD[pick.shelf]}
      </>
    );
  }
  return (
    <>
      {pick.aisleIsReal ? 'Aisle' : 'Likely aisle'}{' '}
      <span className="t-num font-semibold text-label">{pick.aisle}</span> · {pick.side} side,{' '}
      {SHELF_WORD[pick.shelf]}
    </>
  );
}

/** Shaped like the arrow it is waiting for, rather than a spinner over nothing. */
function Planning() {
  return (
    <>
      <div className="relative" style={{ width: GLYPH_SIZE, height: GLYPH_SIZE }}>
        <svg
          viewBox="0 0 120 120"
          aria-hidden
          focusable="false"
          className="absolute inset-0 h-full w-full text-surface-3"
        >
          <path
            d={ARROW_PATH}
            fill="currentColor"
            stroke="currentColor"
            strokeWidth={9}
            strokeLinejoin="round"
          />
        </svg>
      </div>
      <div className="mt-7 flex w-full flex-col items-center">
        <span className="skeleton h-[42px] w-[128px] rounded-sm" />
        <p className="t-body mt-3 text-label-3">Working out the walk</p>
      </div>
    </>
  );
}

function Failed({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div className="measure text-center">
      <p className="t-title text-label">No walk to show</p>
      <p className="t-body mt-2 text-pretty text-label-2">{message}</p>
      <button
        type="button"
        onClick={onClose}
        className="arrow-press arrow-press-quiet t-body mt-5 min-h-[44px] rounded-md bg-surface-2 px-5 text-label"
      >
        Back to the store
      </button>
    </div>
  );
}

function Chevron() {
  return (
    <svg
      viewBox="0 0 16 16"
      width={14}
      height={14}
      aria-hidden
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10 3 5 8l5 5" />
    </svg>
  );
}
