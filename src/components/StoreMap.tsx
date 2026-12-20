'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ProvenanceTag, fact, modelled } from '@/components/Provenance';
import { RouteSteps, type RoutePick } from '@/components/RouteSteps';
import { feet, walkTime } from '@/lib/format';
import type {
  Coords,
  Fixture,
  FixtureKind,
  Floorplan,
  InStoreRoute,
  NamedPoint,
  Point,
  Retailer,
  SourceRef,
  Store,
} from '@/lib/types';

/**
 * The in-store walking map, as it sits inside the store sheet.
 *
 * Reference is an Apple Maps indoor mall plan: paper-white floor, soft grey fixtures,
 * hairline edges, and one thin tinted line for the route. The plan sticks to the top
 * of the sheet's scroll while the turn-by-turn runs underneath it, so scrubbing a
 * step always has something to move.
 *
 * Coordinates are floorplan metres straight from `src/lib/floorplans.ts`; the SVG
 * viewBox is the store, so nothing here needs a pixel conversion.
 *
 * The geometry — A* polyline, label collision, entrance switching — is unchanged.
 * What changed is everything you can see.
 */

type RoutePlan = {
  route: InStoreRoute;
  store: Store;
  retailer: Retailer;
  floorplan: Floorplan;
  picks: RoutePick[];
  entrances: NamedPoint[];
};

type Active = { leg: number; step: number };

export type StoreMapProps = {
  storeId: string;
  productIds: string[];
  origin: Coords;
  /**
   * Where the aisle came from. Kroger hands back a real aisle/bay/shelf; everything
   * else is placed by the model. The map says which, in words, under the plan.
   */
  aisleSource?: SourceRef;
  aisleIsReal?: boolean;
  /**
   * Command channel for the sheet's one primary action. Restarting the walkthrough is
   * something the user asks for once, not a piece of state worth re-rendering over, so
   * it is handed up as a function rather than pushed down as a prop.
   */
  controlsRef?: React.RefObject<MapControls | null>;
};

export type MapControls = {
  /** Rewind to the door and walk it again. */
  restart: () => void;
  /**
   * The door the drawn route actually starts from, which the user may have changed
   * with the toggle above the plan. Read it before opening any other view of this
   * walk, or that view plans from a different door than the one on screen.
   */
  entranceId: () => string;
};

/** The floorplan is drawn, not sourced. No free feed publishes store planograms. */
const FLOOR_SOURCE: SourceRef = {
  id: 'model',
  label: 'Modelled layout',
  provenance: 'estimated',
};

/**
 * Component-scoped keyframes. The route draw, the crawling dash and the two pulses
 * are the only motion on the plan, and none of them belong in the global sheet.
 * `prefers-reduced-motion` is flattened globally, so these stop with everything else.
 */
const MAP_CSS = `
@keyframes aisle-draw { from { stroke-dashoffset: var(--dash-total, 1); } to { stroke-dashoffset: 0; } }
@keyframes aisle-crawl { from { stroke-dashoffset: 0; } to { stroke-dashoffset: -24; } }
@keyframes aisle-ping { 0% { transform: scale(1); opacity: 0.5; } 70%, 100% { transform: scale(2.3); opacity: 0; } }
.aisle-plan { --map-shadow: oklch(0.30 0.02 95 / 0.30); }
@media (prefers-color-scheme: dark) { .aisle-plan { --map-shadow: oklch(0 0 0 / 0.55); } }
`;

/**
 * `prefers-reduced-motion`, live.
 *
 * globals.css flattens CSS animation, but the walker is driven by requestAnimationFrame
 * and would sail straight past it. Everything here that moves asks this first.
 */
const subscribeMotion = (onChange: () => void) => {
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
};

function useReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeMotion,
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    () => false,
  );
}

/** How long a step is held on screen when the walkthrough is stepping, not gliding. */
const STEP_HOLD_MS = 1400;

export function StoreMap({
  storeId,
  productIds,
  origin,
  aisleSource,
  aisleIsReal = false,
  controlsRef,
}: StoreMapProps) {
  const [entranceId, setEntranceId] = useState<string | undefined>(undefined);
  /** Bumped by "Try again", so a retry is a new request without new inputs. */
  const [attempt, setAttempt] = useState(0);

  // Depend on primitives, not on the array/object identities the parent hands us —
  // an inline `origin={{...}}` upstream would otherwise refetch on every render.
  const idsKey = productIds.join(',');
  const { lat, lng } = origin;

  // --- fetch -------------------------------------------------------------
  // `request` names the route the panel currently wants; whatever the server hands
  // back is stamped with the request it answered. So "pending" is a comparison, not
  // a flag anyone has to remember to flip.
  const request = `${storeId}|${idsKey}|${lat}|${lng}|${entranceId ?? ''}|${attempt}`;
  const [landed, setLanded] = useState<{
    request: string;
    plan: RoutePlan | null;
    error: string | null;
  } | null>(null);

  const pending = landed?.request !== request;
  const plan = landed?.plan ?? null;
  const error = pending ? null : (landed?.error ?? null);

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
        const data = (await res.json()) as Partial<RoutePlan> & { error?: string };
        if (!res.ok || !data.route) throw new Error(data.error ?? 'Route unavailable.');
        setLanded({ request, plan: data as RoutePlan, error: null });
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        // A failed re-route leaves you looking at the map you already have.
        setLanded((prev) => ({
          request,
          plan: prev?.plan ?? null,
          error: err instanceof Error ? err.message : 'Route unavailable.',
        }));
      });
    return () => ac.abort();
  }, [request, storeId, idsKey, lat, lng, entranceId]);

  if (plan) {
    return (
      <RouteView
        key={`${storeId}:${idsKey}:${plan.route.entranceId}`}
        plan={plan}
        pending={pending}
        entranceId={plan.route.entranceId}
        onEntrance={setEntranceId}
        aisleSource={aisleSource}
        aisleIsReal={aisleIsReal}
        controlsRef={controlsRef}
      />
    );
  }

  if (error) return <RouteFailed message={error} onRetry={() => setAttempt((n) => n + 1)} />;
  return <RouteSkeleton />;
}

// ===========================================================================
// Loading / error
// ===========================================================================

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="t-section px-4 pt-4 pb-2">
      {children}
    </h3>
  );
}

/** Shaped like the plan it is waiting for, rather than a spinner over nothing. */
function RouteSkeleton() {
  return (
    <section aria-label="Store floorplan">
      <SectionLabel>Inside the store</SectionLabel>
      <div className="px-4">
        <div
          className="skeleton rounded-md"
          style={{ aspectRatio: '3 / 2', maxHeight: '38svh' }}
          role="status"
          aria-label="Plotting the route"
        />
      </div>
      <div className="mt-4 space-y-3 px-4">
        <div className="skeleton h-[14px] w-[62%] rounded-xs" />
        <div className="skeleton h-[14px] w-[45%] rounded-xs" />
        <div className="skeleton h-[14px] w-[54%] rounded-xs" />
      </div>
    </section>
  );
}

function RouteFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <section aria-label="Store floorplan">
      <SectionLabel>Inside the store</SectionLabel>
      <div className="mx-4 rounded-md bg-surface-2 px-4 py-6">
        <p className="t-body text-label">No route to plot.</p>
        <p className="t-sub mt-1 text-label-2">{message}</p>
        <button
          type="button"
          onClick={onRetry}
          className="pressable t-sub mt-4 inline-flex min-h-[44px] items-center rounded-md bg-surface px-4 font-semibold text-tint ring-1 ring-separator"
        >
          Try again
        </button>
      </div>
    </section>
  );
}

// ===========================================================================
// The route view
// ===========================================================================

function RouteView({
  plan,
  pending,
  entranceId,
  onEntrance,
  aisleSource,
  aisleIsReal,
  controlsRef,
}: {
  plan: RoutePlan;
  pending: boolean;
  entranceId: string;
  onEntrance: (id: string) => void;
  aisleSource?: SourceRef;
  aisleIsReal: boolean;
  controlsRef?: React.RefObject<MapControls | null>;
}) {
  const { route, store, retailer, floorplan } = plan;

  const geo = useGeometry(route);
  const picks = useMemo(() => {
    const map: Record<string, RoutePick> = {};
    for (const p of plan.picks ?? []) map[p.productId] = p;
    return map;
  }, [plan.picks]);

  const walkerRef = useRef<SVGGElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const distRef = useRef(0);
  const activeRef = useRef<Active>({ leg: 0, step: 0 });
  const [active, setActive] = useState<Active>({ leg: 0, step: 0 });
  const [playing, setPlaying] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const reduced = useReducedMotion();

  const svgTitleId = useId();
  const svgDescId = useId();
  const stepsId = useId();

  const apply = useCallback(
    (d: number) => {
      const p = geo.pointAt(d);
      walkerRef.current?.setAttribute('transform', `translate(${p.x} ${p.y})`);
      if (railRef.current) {
        railRef.current.style.transform = `scaleX(${geo.total ? d / geo.total : 0})`;
      }
      const next = geo.activeAt(d);
      const cur = activeRef.current;
      if (next.leg !== cur.leg || next.step !== cur.step) {
        activeRef.current = next;
        setActive(next);
      }
    },
    [geo],
  );

  // State resets by remount — this component is keyed on the route identity — so all
  // this does is park the walker and hand off to the reveal timer.
  useEffect(() => {
    apply(0);

    const t = window.setTimeout(
      () => {
        setDrawn(true);
        if (!reduced) setPlaying(true);
      },
      reduced ? 0 : 1150,
    );
    return () => window.clearTimeout(t);
  }, [apply, reduced]);

  // "Directions inside" — the sheet's one primary action. Published as a command, so
  // pressing it neither re-renders the sheet nor leaves a stale signal lying around.
  useEffect(() => {
    if (!controlsRef) return;
    controlsRef.current = {
      restart: () => {
        distRef.current = 0;
        apply(0);
        setPlaying(true);
      },
      entranceId: () => entranceId,
    };
    return () => {
      controlsRef.current = null;
    };
  }, [controlsRef, apply, entranceId]);

  // The walker. rAF over the polyline — no SMIL, no library.
  // Under reduced motion the same walkthrough runs as a slideshow: the puck cuts from
  // one turn to the next and holds, so you still get the route without the gliding.
  useEffect(() => {
    if (!playing || geo.total <= 0) return;

    if (reduced) {
      const marks = geo.stepDist.flatMap((dists, leg) =>
        dists.map((dist, step) => ({ leg, step, dist })),
      );
      if (!marks.length) return;
      let i = Math.max(0, marks.findIndex((m) => m.dist > distRef.current + 1e-6));
      const jump = () => {
        if (i >= marks.length) i = 0;
        const mark = marks[i++];
        distRef.current = mark.dist;
        apply(mark.dist);
        // Two turns can end on the same point; honour the one being shown.
        const exact = { leg: mark.leg, step: mark.step };
        activeRef.current = exact;
        setActive(exact);
      };
      jump();
      const id = window.setInterval(jump, STEP_HOLD_MS);
      return () => window.clearInterval(id);
    }

    const speed = Math.min(20, Math.max(7, geo.total / 9));
    let last: number | null = null;
    let raf = 0;
    const tick = (ts: number) => {
      if (last === null) last = ts;
      const dt = Math.min(80, ts - last);
      last = ts;
      distRef.current += (dt / 1000) * speed;
      if (distRef.current >= geo.total) distRef.current = 0;
      apply(distRef.current);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, geo, apply, reduced]);

  const seek = useCallback(
    (legIndex: number, stepIndex: number) => {
      setPlaying(false);
      distRef.current = geo.stepDist[legIndex]?.[stepIndex] ?? 0;
      apply(distRef.current);
      // Two steps can end on the same point; honour the one that was actually tapped
      // rather than whichever the distance lookup finds first.
      const exact = { leg: legIndex, step: stepIndex };
      activeRef.current = exact;
      setActive(exact);
    },
    [geo, apply],
  );

  // The plan sticks while the steps scroll under it. Auto-scrolling to the current
  // step has to clear whatever height that block currently is, so measure it and let
  // the steps use it as their scroll margin.
  const stickRef = useRef<HTMLDivElement | null>(null);
  const [stickH, setStickH] = useState(0);
  useEffect(() => {
    const el = stickRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setStickH(entry.contentRect.height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const activeAisle = route.legs[active.leg]?.aisle;
  const doors = floorplan.entrances;
  const stopCount = geo.stopNumbers.filter((n) => n > 0).length;
  const activeStopNumber = geo.stopNumbers[active.leg] ?? 0;

  // The floorplan is a picture of something the turn-by-turn already says in words,
  // so the two are wired together: the SVG names and describes itself, and points at
  // the steps as its long description.
  const doorLabel = doors.find((d) => d.id === entranceId)?.label ?? 'main';
  const svgTitle = `Floorplan of ${store.name}`;
  const svgDesc =
    `Walking route from the ${doorLabel.replace(/\s*entrance$/i, '').toLowerCase()} entrance to ` +
    `${stopCount} ${stopCount === 1 ? 'stop' : 'stops'}, then out through the checkout. ` +
    `Every turn is written out in the turn-by-turn directions.`;

  return (
    <section aria-label="Store floorplan and directions">
      <style href="aisle-map-motion" precedence="medium">
        {MAP_CSS}
      </style>

      <div className="flex items-baseline gap-3 px-4 pt-4 pb-2">
        <h3 className="t-section">Inside the store</h3>
        <p className="t-caption t-num ml-auto text-label-2">
          {feet(route.meters)} · {walkTime(route.seconds)}
        </p>
      </div>

      {doors.length > 1 && (
        <div className="flex items-center gap-3 px-4 pb-2">
            <span className="t-caption shrink-0 text-label-3">Door you came in</span>
            {/* A segmented control, not a row of buttons: one choice, and the
                unselected segments stay flat against the track. */}
            <div
              role="group"
              aria-label="Entrance"
              className="ml-auto flex min-w-0 gap-[2px] rounded-md bg-surface-2 p-[2px]"
            >
              {doors.map((d) => {
                const on = d.id === entranceId;
                return (
                  <button
                    key={d.id}
                    type="button"
                    aria-pressed={on}
                    disabled={pending}
                    onClick={() => onEntrance(d.id)}
                    style={on ? { backgroundColor: 'var(--surface)' } : undefined}
                    className={`pressable t-caption inline-flex min-h-[40px] min-w-0 items-center justify-center truncate rounded-sm px-3 disabled:cursor-not-allowed disabled:opacity-50 ${
                      on ? 'font-semibold text-label shadow-sm' : 'text-label-2'
                    }`}
                  >
                    {d.label.replace(/\s*entrance$/i, '')}
                  </button>
                );
              })}
            </div>
        </div>
      )}

      {/* The plan sticks to the top of the sheet's scroll while the turns run under
          it, so scrubbing a step always has something to move. */}
      <div ref={stickRef} className="sticky top-0 z-10 bg-surface pb-1">
        <div className="px-4">
          <div
            className="relative overflow-hidden rounded-md bg-canvas ring-1 ring-separator"
            style={{
              aspectRatio: `${floorplan.width} / ${floorplan.height}`,
              maxHeight: 'min(32svh, 300px)',
            }}
          >
            <Floor
              fp={floorplan}
              retailer={retailer}
              geo={geo}
              activeLeg={active.leg}
              activeAisle={activeAisle}
              drawn={drawn}
              walkerRef={walkerRef}
              titleId={svgTitleId}
              descId={svgDescId}
              detailsId={stepsId}
              title={svgTitle}
              desc={svgDesc}
            />
            {pending && (
              <p
                role="status"
                className="t-caption absolute top-2 left-2 rounded-sm bg-surface px-2 py-[2px] text-label-2 shadow-sm"
              >
                Rerouting
              </p>
            )}
          </div>
        </div>

        {/* --- transport bar --- */}
        <div className="flex items-center gap-3 px-4 py-2">
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? 'Pause the walkthrough' : 'Play the walkthrough'}
            className="pressable grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full bg-surface-2 text-label"
          >
            {playing ? <PauseGlyph /> : <PlayGlyph />}
          </button>

          <div className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-surface-3">
            <div
              ref={railRef}
              className="h-full w-full origin-left rounded-full bg-tint"
              style={{ transform: 'scaleX(0)' }}
            />
          </div>

          <p className="t-caption shrink-0 text-right text-label-2">
            {activeStopNumber > 0 ? (
              <>
                Stop <span className="t-num">{activeStopNumber}</span> of{' '}
                <span className="t-num">{stopCount}</span>
                {activeAisle ? (
                  <span className="text-label-3">
                    {' · '}
                    <span className="sr-only">aisle </span>
                    {activeAisle}
                  </span>
                ) : null}
              </>
            ) : (
              'To checkout'
            )}
          </p>
        </div>

        {/* Inside the sticky container on purpose: as a sibling below it, this was
            overlapped by the pinned map the moment the step list scrolled. */}
        <div className="flex items-center gap-2 px-4 pt-1.5">
          <p className="t-caption min-w-0 flex-1 truncate text-label-3">
            {aisleIsReal && aisleSource
              ? `Aisle from ${aisleSource.label}`
              : 'The sign in the shop wins'}
          </p>
          <span className="shrink-0">
            <ProvenanceTag
              align="end"
              facts={[
                ...fact('Aisle', aisleIsReal && aisleSource ? aisleSource : modelled(aisleSource)),
                { label: 'Floorplan', source: FLOOR_SOURCE },
              ]}
            />
          </span>
        </div>
      </div>


      <div id={stepsId} style={{ '--stick-h': `${Math.round(stickH) + 8}px` } as React.CSSProperties}>
        <RouteSteps
          legs={route.legs}
          stopNumbers={geo.stopNumbers}
          picks={picks}
          activeLeg={active.leg}
          activeStep={active.step}
          following={playing}
          onSeek={seek}
        />
      </div>
    </section>
  );
}

// ===========================================================================
// Geometry — everything derived from the polyline, computed once per route
// ===========================================================================

type Geometry = {
  points: Point[];
  total: number;
  /** Global index in route.points of each leg's local point 0. */
  offsets: number[];
  /** Distance along the route at each leg's final point. */
  legEnd: number[];
  /** Distance along the route at each step's end, per leg. */
  stepDist: number[][];
  /** 1-based pick number per leg, 0 for the checkout leg. */
  stopNumbers: number[];
  pins: { legIndex: number; n: number; p: Point; aisle: string }[];
  pointAt: (d: number) => Point;
  activeAt: (d: number) => Active;
};

function useGeometry(route: InStoreRoute): Geometry {
  return useMemo(() => {
    const points = route.points.length ? route.points : [{ x: 0, y: 0 }];
    const cum: number[] = new Array(points.length).fill(0);
    for (let i = 1; i < points.length; i++) {
      cum[i] = cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    }
    const total = cum[cum.length - 1];

    // planRoute concatenates legs, dropping the shared joint point each time.
    const offsets: number[] = [];
    for (let k = 0; k < route.legs.length; k++) {
      offsets[k] = k === 0 ? 0 : offsets[k - 1] + Math.max(0, route.legs[k - 1].points.length - 1);
    }

    const clampIdx = (i: number) => Math.max(0, Math.min(points.length - 1, i));

    const legEnd = route.legs.map((leg, k) =>
      cum[clampIdx(offsets[k] + Math.max(0, leg.points.length - 1))],
    );
    const stepDist = route.legs.map((leg, k) =>
      leg.steps.map((s) => cum[clampIdx(offsets[k] + s.atIndex)]),
    );

    let n = 0;
    const stopNumbers = route.legs.map((leg) => (leg.aisle ? ++n : 0));

    const pins = route.legs
      .map((leg, k) => ({
        legIndex: k,
        n: stopNumbers[k],
        aisle: leg.aisle ?? '',
        p: points[clampIdx(offsets[k] + Math.max(0, leg.points.length - 1))],
      }))
      .filter((pin) => pin.n > 0);

    const pointAt = (d: number): Point => {
      if (points.length < 2) return points[0];
      const t = Math.max(0, Math.min(total, d));
      let hi = 1;
      while (hi < cum.length - 1 && cum[hi] < t) hi++;
      const span = cum[hi] - cum[hi - 1];
      const f = span > 0 ? (t - cum[hi - 1]) / span : 0;
      const a = points[hi - 1];
      const b = points[hi];
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    };

    const activeAt = (d: number): Active => {
      if (!legEnd.length) return { leg: 0, step: 0 };
      // Standing exactly on a leg's last point means you have ARRIVED at that stop,
      // so only advance once you've walked past it.
      let leg = 0;
      while (leg < legEnd.length - 1 && d > legEnd[leg] + 1e-6) leg++;
      const dists = stepDist[leg] ?? [];
      let step = Math.max(0, dists.length - 1);
      for (let i = 0; i < dists.length; i++) {
        if (d <= dists[i] + 1e-6) {
          step = i;
          break;
        }
      }
      return { leg, step };
    };

    return { points, total, offsets, legEnd, stepDist, stopNumbers, pins, pointAt, activeAt };
  }, [route]);
}

// ===========================================================================
// The floorplan itself
// ===========================================================================

/**
 * Fill per fixture kind. The ladder is contrast-from-the-floor, not lightness, so it
 * inverts correctly in the dark scheme: corridors lift off the floor, fixtures sit
 * further off it again, departments are barely a wash.
 */
const FILL: Record<FixtureKind, string> = {
  aisle: 'var(--surface)',
  shelving: 'var(--surface-3)',
  department: 'var(--surface-2)',
  counter: 'var(--surface-3)',
  checkout: 'var(--surface-3)',
  wall: 'var(--surface-2)',
  fitting: 'var(--surface-3)',
  restroom: 'var(--surface-3)',
};

/** `aisle-crawl` shifts the dash by exactly 24 user units, so the period must divide 24. */
const PERIODS = [2, 3, 4, 6, 8, 12];

function Floor({
  fp,
  retailer,
  geo,
  activeLeg,
  activeAisle,
  drawn,
  walkerRef,
  titleId,
  descId,
  detailsId,
  title,
  desc,
}: {
  fp: Floorplan;
  retailer: Retailer;
  geo: Geometry;
  activeLeg: number;
  activeAisle?: string;
  drawn: boolean;
  walkerRef: React.RefObject<SVGGElement | null>;
  titleId: string;
  descId: string;
  /** The turn-by-turn list: this drawing's text alternative, in full. */
  detailsId: string;
  title: string;
  desc: string;
}) {
  const uid = useId().replace(/:/g, '');
  // Everything on the plan is sized against the big-box plan so a 54 m drugstore
  // and a 118 m warehouse render with the same optical weight.
  const S = fp.width / 106;
  /**
   * SVG units per rendered pixel, assuming the plan fills roughly a phone's width.
   *
   * `S` scales with the plan's own coordinate span, which is right for geometry (a 1 m
   * shelf is 1 m on every plan) and WRONG for type: a 54 m drugstore and a 118 m
   * warehouse are drawn at the same pixel width, so text sized in `S` came out half as
   * large on the small plan and was unreadable. Sizing type in `PX` keeps a 12 px label
   * 12 px on every archetype.
   */
  const PX = fp.width / 360;

  const base = useMemo(() => buildBase(fp, retailer, S, uid), [fp, retailer, S, uid]);

  const d = useMemo(
    () => geo.points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' '),
    [geo.points],
  );

  const period = PERIODS.reduce((a, b) => (Math.abs(b - 8 * S) < Math.abs(a - 8 * S) ? b : a));
  const routeW = 0.85 * S;
  const pinR = 2.1 * S;

  // Two picks in the same aisle can land on the same metre. Nudge later pins along the
  // corridor so every number in the walk order is actually visible.
  const pins = placePins(geo.pins, pinR, fp.height);

  // Aisle codes are floor paint: small, set in the corridor, turned along it when the
  // string is too long to sit across a 3 m one.
  const code = aisleCodeType(base.aisles, PX);

  const drawStyle = {
    strokeDasharray: geo.total || 1,
    '--dash-total': `${geo.total || 1}`,
    animation: 'aisle-draw 1.15s var(--ease-out) both',
  } as React.CSSProperties;

  const destAisles = new Set(pins.map((p) => p.aisle));
  const start = geo.points[0];

  return (
    <svg
      viewBox={`0 0 ${fp.width} ${fp.height}`}
      preserveAspectRatio="xMidYMid meet"
      className="aisle-plan block h-full w-full"
      role="img"
      aria-labelledby={titleId}
      aria-describedby={descId}
      aria-details={detailsId}
    >
      <title id={titleId}>{title}</title>
      <desc id={descId}>{desc}</desc>

      <defs>
        <pattern
          id={`hatch-${uid}`}
          width={2.6}
          height={2.6}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line x1={0} y1={0} x2={0} y2={2.6} stroke="var(--separator)" strokeWidth={0.4} />
        </pattern>
        <filter id={`drop-${uid}`} x="-60%" y="-60%" width="220%" height="220%">
          {/* A shadow has to stay dark in both schemes, so it is its own variable
              rather than one of the surface tokens. `style` and not an attribute:
              var() only substitutes inside a CSS declaration. */}
          <feDropShadow
            dx={0}
            dy={0.35 * S}
            stdDeviation={0.4 * S}
            style={{ floodColor: 'var(--map-shadow)' }}
          />
        </filter>
      </defs>

      {/* floor + walls */}
      <rect x={0} y={0} width={fp.width} height={fp.height} fill="var(--canvas)" />
      {base.shapes}
      <rect
        x={0.3}
        y={0.3}
        width={fp.width - 0.6}
        height={fp.height - 0.6}
        fill="none"
        stroke="var(--separator-strong)"
        strokeWidth={0.5}
        rx={0.8}
      />

      {base.labels}

      {/* Aisle codes sit under the route, like paint on the floor. They are never
          bigger than the product name they belong to — that inversion is what made
          the last version read as a departure board. */}
      <g>
        {base.aisles.map((f) => {
          const { x, y, w, h } = f.rect;
          const along = f.axis === 'horizontal' ? w : h;
          // Park the code at whichever end of the corridor the walk leaves alone.
          const ends = [0.88, 0.12].map((t) =>
            f.axis === 'horizontal'
              ? { x: x + w * t, y: y + h / 2 }
              : { x: x + w / 2, y: y + along * t },
          );
          const clearance = (p: Point) =>
            Math.min(
              distToPath(p, geo.points),
              ...pins.map((pin) => Math.hypot(pin.p.x - p.x, pin.p.y - p.y) - pinR),
            );
          const at = clearance(ends[0]) >= clearance(ends[1]) ? ends[0] : ends[1];
          const dest = destAisles.has(f.aisle ?? '');
          const live = activeAisle === f.aisle;
          return (
            <text
              key={f.id}
              x={at.x}
              y={at.y}
              transform={
                code.rotate && f.axis !== 'horizontal' ? `rotate(-90 ${at.x} ${at.y})` : undefined
              }
              textAnchor="middle"
              dominantBaseline="central"
              style={{
                fontSize: code.size,
                fontWeight: dest ? 600 : 500,
                letterSpacing: '0.02em',
                paintOrder: 'stroke',
              }}
              stroke="var(--surface)"
              strokeWidth={code.size * 0.24}
              strokeLinejoin="round"
              fill={dest ? 'var(--tint)' : 'var(--label-3)'}
              opacity={live ? 1 : dest ? 0.9 : 0.62}
            >
              {f.aisle}
            </text>
          );
        })}
      </g>

      {/* --- the route ---------------------------------------------------- */}
      {geo.points.length > 1 && (
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          {/* glow, casing, line. Opacity lives on the element so the glow doesn't
              double where the walk crosses itself. */}
          <path
            d={d}
            stroke="var(--tint)"
            strokeWidth={routeW * 3.4}
            opacity={0.13}
            style={drawStyle}
          />
          <path d={d} stroke="var(--surface)" strokeWidth={routeW * 2} style={drawStyle} />
          <path d={d} stroke="var(--tint)" strokeWidth={routeW} style={drawStyle} />
          <path
            d={d}
            stroke="var(--on-tint)"
            strokeWidth={routeW * 0.46}
            strokeDasharray={`${(period * 0.22).toFixed(2)} ${(period * 0.78).toFixed(2)}`}
            style={{
              animation: 'aisle-crawl 1.1s linear infinite',
              opacity: drawn ? 0.55 : 0,
              transition: 'opacity 300ms linear',
            }}
          />
        </g>
      )}

      <Entrances fp={fp} S={S} />

      {/* --- you are here -------------------------------------------------- */}
      {start && (
        <g transform={`translate(${start.x} ${start.y})`}>
          <circle
            r={1.15 * S}
            fill="var(--tint)"
            opacity={0.45}
            style={{
              transformBox: 'fill-box',
              transformOrigin: 'center',
              animation: 'aisle-ping 2.4s var(--ease-out) infinite',
            }}
          />
          <circle
            r={1.15 * S}
            fill="var(--tint)"
            stroke="var(--surface)"
            strokeWidth={0.42 * S}
          />
        </g>
      )}

      {/* --- destination pins ---------------------------------------------- */}
      {pins.map((pin) => {
        const live = pin.legIndex === activeLeg;
        return (
          <g key={pin.legIndex} transform={`translate(${pin.p.x} ${pin.p.y})`}>
            {live && (
              <circle
                r={pinR}
                fill="var(--tint)"
                opacity={0.35}
                style={{
                  transformBox: 'fill-box',
                  transformOrigin: 'center',
                  animation: 'aisle-ping 2s var(--ease-out) infinite',
                }}
              />
            )}
            <circle
              r={pinR}
              fill="var(--tint)"
              stroke="var(--surface)"
              strokeWidth={0.5 * S}
              filter={`url(#drop-${uid})`}
              opacity={live ? 1 : 0.82}
            />
            <text
              textAnchor="middle"
              dominantBaseline="central"
              y={0.08 * S}
              // Not tabular-nums: this font's tnum widens the period. See .t-num in globals.css.
              // Not tabular-nums: this font's tnum widens the period. See .t-num in globals.css.
              style={{ fontSize: 12 * PX, fontWeight: 600, fontVariantNumeric: 'lining-nums' }}
              fill="var(--on-tint)"
            >
              {pin.n}
            </text>
          </g>
        );
      })}

      {/* --- terminus, so the line doesn't just stop in open floor ---------- */}
      {geo.points.length > 1 &&
        (() => {
          const end = geo.points[geo.points.length - 1];
          // Set the label ahead of the last stride, so it lands on empty floor rather
          // than on the line you just walked in on, then keep it inside the plan.
          const label = placeTerminus(
            end,
            geo.points[geo.points.length - 2],
            'Out',
            1.7 * S,
            fp,
            geo.points,
          );
          return (
            <g>
              <circle
                cx={end.x}
                cy={end.y}
                r={1.35 * S}
                fill="var(--surface)"
                stroke="var(--tint)"
                strokeWidth={0.5 * S}
              />
              <text
                x={label.x}
                y={label.y}
                textAnchor={label.anchor}
                dominantBaseline="central"
                style={{ fontSize: 11 * PX, fontWeight: 560, paintOrder: 'stroke' }}
                stroke="var(--surface)"
                strokeWidth={0.34 * S}
                strokeLinejoin="round"
                fill="var(--label-2)"
              >
                Out
              </text>
            </g>
          );
        })()}

      {/* --- the walker (positioned imperatively by rAF) -------------------- */}
      {geo.points.length > 1 && (
        <g ref={walkerRef}>
          <circle r={2.5 * S} fill="var(--tint)" opacity={0.14} />
          <circle
            r={1.2 * S}
            fill="var(--tint)"
            stroke="var(--surface)"
            strokeWidth={0.45 * S}
            filter={`url(#drop-${uid})`}
          />
        </g>
      )}
    </svg>
  );
}

/** Nudge coincident pins apart along the corridor so every number stays readable. */
function placePins(source: Geometry['pins'], r: number, height: number): Geometry['pins'] {
  const gap = r * 2.15;
  const placed: Geometry['pins'] = [];
  for (const pin of source) {
    let y = pin.p.y;
    for (let guard = 0; guard < 8; guard++) {
      const hit = placed.find((o) => Math.hypot(o.p.x - pin.p.x, o.p.y - y) < gap);
      if (!hit) break;
      y = hit.p.y + (hit.p.y > height / 2 ? -gap : gap);
    }
    placed.push({ ...pin, p: { x: pin.p.x, y } });
  }
  return placed;
}

/** Schibsted Grotesk, mixed case — near enough to lay out labels without measuring. */
const ADVANCE = 0.55;

const textWidth = (text: string, size: number) => text.length * ADVANCE * size;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/**
 * One size and one orientation for every aisle code on a plan.
 *
 * Sized off the plan, not the metre grid: `S` keeps a 54 m drugstore and a 118 m
 * warehouse at the same optical weight. The target is deliberately small — the code
 * is a wayfinding mark on the floor, not the headline. It turns along the corridor
 * only when the string is too long to sit across a 3 m one.
 */
function aisleCodeType(aisles: Fixture[], PX: number): { size: number; rotate: boolean } {
  // ~11px rendered on every archetype, then shrunk only if the corridor is too narrow.
  const target = 11 * PX;
  if (!aisles.length) return { size: target, rotate: false };

  let cross = Infinity;
  let chars = 1;
  for (const f of aisles) {
    cross = Math.min(cross, f.axis === 'horizontal' ? f.rect.h : f.rect.w);
    chars = Math.max(chars, (f.aisle ?? '').length);
  }

  const flat = Math.min(target, (cross * 0.9) / (chars * ADVANCE));
  if (flat >= target * 0.85) return { size: flat, rotate: false };
  // Turned, only the cap height has to clear the corridor.
  return { size: Math.min(target, cross / 1.6), rotate: true };
}

/** Shortest distance from a point to the walked polyline. */
function distToPath(p: Point, pts: Point[]): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const dx = pts[i].x - a.x;
    const dy = pts[i].y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1) : 0;
    best = Math.min(best, Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t)));
  }
  return best;
}

/**
 * Park the end-of-route label off the line. Four places to try, scored on how far the
 * whole string sits from the polyline, tie-broken toward the direction of travel so
 * the label reads as the continuation of the walk. Anything that would fall outside
 * the plan is not a candidate at all — that is how "Out" stops getting clipped.
 */
function placeTerminus(
  end: Point,
  prev: Point,
  text: string,
  size: number,
  fp: Floorplan,
  pts: Point[],
) {
  const w = textWidth(text, size);
  const off = size * 1.8;
  const pad = 0.9;
  const len = Math.hypot(end.x - prev.x, end.y - prev.y) || 1;
  const heading = { x: (end.x - prev.x) / len, y: (end.y - prev.y) / len };

  const options = ([
    { dx: 1, dy: 0, anchor: 'start' },
    { dx: -1, dy: 0, anchor: 'end' },
    { dx: 0, dy: 1, anchor: 'middle' },
    { dx: 0, dy: -1, anchor: 'middle' },
  ] as const).map((o) => {
    const x = end.x + o.dx * off;
    const y = end.y + o.dy * off;
    const x0 = o.anchor === 'start' ? x : o.anchor === 'end' ? x - w : x - w / 2;
    const inside =
      x0 >= pad && x0 + w <= fp.width - pad && y - size >= pad && y + size <= fp.height - pad;
    let clear = Infinity;
    for (let i = 0; i <= 4; i++) clear = Math.min(clear, distToPath({ x: x0 + (w * i) / 4, y }, pts));
    return {
      x,
      y,
      anchor: o.anchor,
      score: (inside ? clear : -100) + (o.dx * heading.x + o.dy * heading.y),
    };
  });

  return options.reduce((a, b) => (b.score > a.score ? b : a));
}

/**
 * Doors, drawn as gaps in the front wall. The active one is not marked here — the
 * "you are here" dot on the route's first point already says which door you used,
 * and two marks for one fact is one mark too many.
 */
function Entrances({ fp, S }: { fp: Floorplan; S: number }) {
  return (
    <g>
      {fp.entrances.map((e) => {
        const halfW = 4.5 * S;
        const size = 1.5 * S;
        const text = e.label.replace(/\s*entrance$/i, '');
        const w = textWidth(text, size);
        // Beside the door, not above it: the route starts at the door and used to be
        // drawn straight through the sign. Whichever side has room wins.
        const fitsRight = e.x + halfW + 0.8 + w <= fp.width - 0.8;
        const fitsLeft = e.x - halfW - 0.8 - w >= 0.8;
        const right = e.x < fp.width / 2 ? fitsRight || !fitsLeft : !fitsLeft && fitsRight;
        // Last resort for a door too close to a corner to sign from either side: sit on
        // the door rather than run off the edge. A clipped sign is worse than a busy one.
        const tx = right
          ? Math.min(e.x + halfW + 0.8, fp.width - 0.8 - w)
          : Math.max(e.x - halfW - 0.8, 0.8 + w);
        return (
          <g key={e.id}>
            <rect
              x={e.x - halfW}
              y={fp.height - 1.4}
              width={halfW * 2}
              height={1.4}
              rx={0.4}
              fill="var(--surface)"
              stroke="var(--separator-strong)"
              strokeWidth={0.3}
            />
            <text
              x={tx}
              y={fp.height - 2.2}
              textAnchor={right ? 'start' : 'end'}
              dominantBaseline="central"
              style={{ fontSize: size, fontWeight: 500, paintOrder: 'stroke' }}
              stroke="var(--canvas)"
              strokeWidth={0.3 * S}
              strokeLinejoin="round"
              fill="var(--label-3)"
            >
              {text}
            </text>
          </g>
        );
      })}
    </g>
  );
}

// ---------------------------------------------------------------------------
// Static plan layers. Shapes first, then every label, so nothing gets covered.
// ---------------------------------------------------------------------------

function buildBase(fp: Floorplan, retailer: Retailer, S: number, uid: string) {
  // Type is sized in rendered pixels, not plan units — see PX in the component above.
  const PX = fp.width / 360;
  const shapes: React.ReactNode[] = [];
  const labels: React.ReactNode[] = [];
  const aisles: Fixture[] = [];

  for (const f of fp.fixtures) {
    const { x, y, w, h } = f.rect;
    if (f.kind === 'aisle') {
      aisles.push(f);
      shapes.push(<rect key={f.id} x={x} y={y} width={w} height={h} fill={FILL.aisle} />);
      continue;
    }

    const outlined = f.kind === 'department' || f.kind === 'wall';
    shapes.push(
      <rect
        key={f.id}
        x={x}
        y={y}
        width={w}
        height={h}
        rx={f.kind === 'counter' || f.kind === 'checkout' ? 0.5 : 0.3}
        fill={FILL[f.kind]}
        stroke={outlined ? 'var(--separator)' : 'none'}
        strokeWidth={outlined ? 0.22 : 0}
      />,
    );
    if (f.kind === 'wall') {
      shapes.push(
        <rect
          key={`${f.id}-hatch`}
          x={x}
          y={y}
          width={w}
          height={h}
          fill={`url(#hatch-${uid})`}
          opacity={0.7}
        />,
      );
    }

    const text = retailer.fixtureLabels?.[f.id] ?? f.label;
    if (!text) continue;

    const isDept = f.kind === 'department';
    const fit = fitLabel(text, w - 1.4 * S, h, isDept ? 13 * PX : 11 * PX);
    const cx = x + w / 2;
    const cy = y + h / 2;

    labels.push(
      <text
        key={`${f.id}-label`}
        x={cx}
        y={cy}
        textAnchor="middle"
        dominantBaseline="central"
        style={{ fontSize: fit.size, fontWeight: isDept ? 560 : 500 }}
        fill={isDept ? 'var(--label-2)' : 'var(--label-3)'}
        opacity={f.kind === 'wall' ? 0.75 : 1}
      >
        {fit.lines.length === 1 ? (
          fit.lines[0]
        ) : (
          fit.lines.map((line, i) => (
            <tspan key={i} x={cx} dy={i === 0 ? -fit.size * 0.62 : fit.size * 1.24}>
              {line}
            </tspan>
          ))
        )}
      </text>,
    );
  }

  return { shapes, labels, aisles };
}

/** Estimate wide and shrink to fit; two lines when the fixture is tall enough. */
function fitLabel(text: string, maxW: number, maxH: number, base: number) {
  const one = Math.min(base, maxW / Math.max(1, text.length * ADVANCE));
  if (one >= base * 0.86) return { lines: [text], size: one };

  const words = text.split(/\s+/);
  if (words.length > 1 && maxH >= base * 2.8) {
    let cut = 1;
    let best = Infinity;
    for (let i = 1; i < words.length; i++) {
      const diff = Math.abs(
        words.slice(0, i).join(' ').length - words.slice(i).join(' ').length,
      );
      if (diff < best) {
        best = diff;
        cut = i;
      }
    }
    const lines = [words.slice(0, cut).join(' '), words.slice(cut).join(' ')];
    const longest = Math.max(lines[0].length, lines[1].length);
    const two = Math.min(base, maxW / Math.max(1, longest * ADVANCE));
    if (two > one) return { lines, size: two };
  }
  return { lines: [text], size: Math.max(one, base * 0.55) };
}

// ===========================================================================
// Small controls
// ===========================================================================

function PlayGlyph() {
  return (
    <svg viewBox="0 0 16 16" width={14} height={14} aria-hidden focusable="false" fill="currentColor">
      <path d="M5 3.2v9.6l8-4.8z" />
    </svg>
  );
}

function PauseGlyph() {
  return (
    <svg viewBox="0 0 16 16" width={14} height={14} aria-hidden focusable="false" fill="currentColor">
      <path d="M4.6 3.2h2.6v9.6H4.6zM8.8 3.2h2.6v9.6H8.8z" />
    </svg>
  );
}
