import { blockedGrid, isBlocked } from './floorplans';
import { feetValue, isAisleCode, shelfWord } from './format';
import type { Fixture, Floorplan, Heading, InStoreRoute, Leg, Point, Step } from './types';

/** Comfortable in-store walking pace. Slower than a sidewalk — carts, people, browsing. */
export const WALK_MPS = 1.05;
/** Time to actually spot the thing on the shelf and pick it up. */
export const DWELL_SECONDS = 25;

const key = (x: number, y: number, w: number) => y * w + x;

const NEIGHBORS: [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/** Nearest walkable cell, spiralling outward. Targets sometimes land inside a fixture. */
export function snapToWalkable(fp: Floorplan, p: Point): Point {
  if (!isBlocked(fp, p.x, p.y)) return p;
  for (let r = 1; r < 12; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = p.x + dx;
        const y = p.y + dy;
        if (!isBlocked(fp, x, y)) return { x, y };
      }
    }
  }
  return p;
}

/** A* on the 8-connected grid. Diagonals may not cut a blocked corner. */
export function findPath(fp: Floorplan, from: Point, to: Point): Point[] {
  const start = snapToWalkable(fp, from);
  const goal = snapToWalkable(fp, to);
  const w = fp.width;
  const size = w * fp.height;
  const grid = blockedGrid(fp);

  const gScore = new Float32Array(size).fill(Infinity);
  const fScore = new Float32Array(size).fill(Infinity);
  const cameFrom = new Int32Array(size).fill(-1);
  const closed = new Uint8Array(size);

  const heuristic = (x: number, y: number) => {
    const dx = Math.abs(x - goal.x);
    const dy = Math.abs(y - goal.y);
    return (dx + dy) + (Math.SQRT2 - 2) * Math.min(dx, dy);
  };

  const startIdx = key(start.x, start.y, w);
  const goalIdx = key(goal.x, goal.y, w);
  gScore[startIdx] = 0;
  fScore[startIdx] = heuristic(start.x, start.y);

  // Binary heap keyed on fScore.
  const heap: number[] = [startIdx];
  const push = (idx: number) => {
    heap.push(idx);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (fScore[heap[parent]] <= fScore[heap[i]]) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let best = i;
        if (l < heap.length && fScore[heap[l]] < fScore[heap[best]]) best = l;
        if (r < heap.length && fScore[heap[r]] < fScore[heap[best]]) best = r;
        if (best === i) break;
        [heap[best], heap[i]] = [heap[i], heap[best]];
        i = best;
      }
    }
    return top;
  };

  while (heap.length) {
    const current = pop();
    if (closed[current]) continue;
    closed[current] = 1;
    if (current === goalIdx) break;

    const cx = current % w;
    const cy = (current - cx) / w;

    for (const [dx, dy, cost] of NEIGHBORS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= fp.width || ny >= fp.height) continue;
      const ni = key(nx, ny, w);
      if (grid[ni] === 1 || closed[ni]) continue;
      // No squeezing diagonally between two blocked cells.
      if (dx && dy && (grid[key(cx + dx, cy, w)] === 1 || grid[key(cx, cy + dy, w)] === 1)) continue;

      const tentative = gScore[current] + cost;
      if (tentative < gScore[ni]) {
        cameFrom[ni] = current;
        gScore[ni] = tentative;
        fScore[ni] = tentative + heuristic(nx, ny);
        push(ni);
      }
    }
  }

  if (cameFrom[goalIdx] === -1 && goalIdx !== startIdx) return [];

  const path: Point[] = [];
  let node = goalIdx;
  while (node !== -1) {
    const x = node % w;
    path.push({ x, y: (node - x) / w });
    if (node === startIdx) break;
    node = cameFrom[node];
  }
  return path.reverse();
}

export function pathLength(points: Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

/** Bresenham visibility check — used to pull the grid staircase into straight runs. */
function clearLine(fp: Floorplan, a: Point, b: Point): boolean {
  let x = a.x;
  let y = a.y;
  const dx = Math.abs(b.x - x);
  const dy = -Math.abs(b.y - y);
  const sx = x < b.x ? 1 : -1;
  const sy = y < b.y ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    if (isBlocked(fp, x, y)) return false;
    if (x === b.x && y === b.y) return true;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
}

/** String-pull the raw grid path into the few straight legs a person would actually walk. */
export function simplify(fp: Floorplan, path: Point[]): Point[] {
  if (path.length < 3) return path;
  const out: Point[] = [path[0]];
  let anchor = 0;
  for (let i = 2; i < path.length; i++) {
    if (!clearLine(fp, path[anchor], path[i])) {
      out.push(path[i - 1]);
      anchor = i - 1;
    }
  }
  out.push(path[path.length - 1]);
  return out;
}

// ---------------------------------------------------------------------------
// Turn-by-turn
// ---------------------------------------------------------------------------

function heading(from: Point, to: Point): Heading {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const vertical = Math.abs(dy) > Math.abs(dx) * 2;
  const horizontal = Math.abs(dx) > Math.abs(dy) * 2;
  if (vertical) return dy < 0 ? 'N' : 'S';
  if (horizontal) return dx > 0 ? 'E' : 'W';
  return `${dy < 0 ? 'N' : 'S'}${dx > 0 ? 'E' : 'W'}` as Heading;
}

/** y = 0 is the back wall, so "north" is deeper into the store. */
const HEADING_PHRASE: Record<Heading, string> = {
  N: 'toward the back of the store',
  S: 'toward the front of the store',
  E: 'to your right',
  W: 'to your left',
  NE: 'toward the back right',
  NW: 'toward the back left',
  SE: 'toward the front right',
  SW: 'toward the front left',
};

function turnBetween(prev: Point[], next: Point[]): Step['turn'] {
  const v1 = { x: prev[1].x - prev[0].x, y: prev[1].y - prev[0].y };
  const v2 = { x: next[1].x - next[0].x, y: next[1].y - next[0].y };
  const cross = v1.x * v2.y - v1.y * v2.x;
  const dot = v1.x * v2.x + v1.y * v2.y;
  const angle = Math.atan2(cross, dot) * (180 / Math.PI);
  if (Math.abs(angle) < 22) return 'straight';
  // Screen y grows downward, so a positive cross product turns clockwise = right.
  if (angle > 0) return angle > 60 ? 'right' : 'slight-right';
  return angle < -60 ? 'left' : 'slight-left';
}

// Shared with the step list in the UI so the instruction and the distance column agree.
const feetOf = feetValue;

function aisleAt(fp: Floorplan, p: Point): Fixture | undefined {
  return fp.fixtures.find(
    (f) =>
      f.kind === 'aisle' &&
      p.x >= f.rect.x && p.x < f.rect.x + f.rect.w &&
      p.y >= f.rect.y && p.y < f.rect.y + f.rect.h,
  );
}

function landmarkNear(fp: Floorplan, p: Point, within = 7): string | undefined {
  let best: { d: number; label: string } | undefined;
  for (const lm of fp.landmarks) {
    const d = Math.hypot(lm.x - p.x, lm.y - p.y);
    if (d <= within && (!best || d < best.d)) best = { d, label: lm.label };
  }
  return best?.label;
}

export type ArrivalHint = {
  aisle?: string;
  side?: 'left' | 'right';
  shelf?: string;
  label: string;
};

/**
 * Turn simplified polyline into instructions a person can follow while walking.
 * Segments shorter than ~4 m get folded into the next one — nobody says
 * "in 8 feet, turn left, then in 6 feet, turn right".
 */
export function directions(
  fp: Floorplan,
  points: Point[],
  arrival: ArrivalHint,
  opts: { first?: boolean } = {},
): Step[] {
  if (points.length < 2) {
    return [{ text: `You're already at ${arrival.label}.`, meters: 0, heading: 'N', turn: 'arrive', atIndex: 0 }];
  }

  const segments: { a: Point; b: Point; atIndex: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const prev = segments[segments.length - 1];
    // Fold a stub into the previous run rather than emitting a micro-instruction.
    if (len < 4 && prev && i < points.length - 1) {
      prev.b = b;
      prev.atIndex = i;
      continue;
    }
    segments.push({ a, b, atIndex: i });
  }

  const steps: Step[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const meters = Math.hypot(seg.b.x - seg.a.x, seg.b.y - seg.a.y);
    const head = heading(seg.a, seg.b);
    const turn: Step['turn'] =
      i === 0 ? 'start' : turnBetween([segments[i - 1].a, segments[i - 1].b], [seg.a, seg.b]);

    const enteringAisle = aisleAt(fp, seg.b) ?? aisleAt(fp, seg.a);
    const inAisle = enteringAisle && aisleAt(fp, seg.a)?.aisle === enteringAisle.aisle;
    const landmark = landmarkNear(fp, seg.b);
    const dist = feetOf(meters);

    let text: string;
    if (i === 0) {
      const open = opts.first ? 'Walk in and head' : 'Head';
      text = `${open} ${HEADING_PHRASE[head]} for ${dist} ft`;
    } else if (turn === 'straight') {
      text = `Keep going ${dist} ft`;
    } else {
      const dir = turn.replace('slight-', 'slight ').replace('-', ' ');
      const into =
        enteringAisle && !inAisle && enteringAisle.aisle === arrival.aisle
          ? ` into aisle ${enteringAisle.aisle}`
          : '';
      text = `Turn ${dir}${into} and go ${dist} ft`;
    }
    if (landmark && turn !== 'straight') text += ` — you'll pass ${landmark}`;

    steps.push({ text, meters, heading: head, turn, atIndex: seg.atIndex, landmark });
  }

  const last = steps[steps.length - 1];
  // The last sentence of the walk, and the only one a texter gets with no tag beside it:
  // only a sign code is called an aisle ("Aisle Coolers" is not a thing anyone says), and
  // the shelf height is said in words rather than as the bare enum it arrives as.
  const arriveBits: string[] = [];
  if (arrival.aisle) {
    arriveBits.push(isAisleCode(arrival.aisle) ? `Aisle ${arrival.aisle}` : arrival.aisle);
  }
  if (arrival.side) arriveBits.push(`${arrival.side} side`);
  if (arrival.shelf) arriveBits.push(shelfWord(arrival.shelf));
  steps.push({
    text: arriveBits.length
      ? `${arrival.label} — ${arriveBits.join(', ')}`
      : `You're at ${arrival.label}`,
    meters: 0,
    heading: last.heading,
    turn: 'arrive',
    atIndex: points.length - 1,
  });

  return steps;
}

// ---------------------------------------------------------------------------
// Multi-stop ordering
// ---------------------------------------------------------------------------

export type Stop = {
  point: Point;
  label: string;
  productId?: string;
  aisle?: string;
  side?: 'left' | 'right';
  shelf?: string;
};

/**
 * Order stops for the shortest total walk: nearest-neighbour seed, then 2-opt.
 * Exact TSP is unnecessary — a real list is under a dozen items and 2-opt on that
 * is optimal or within a percent of it.
 */
function orderStops(dist: number[][], count: number): number[] {
  const order: number[] = [];
  const used = new Set<number>();
  let current = 0; // index 0 is the entrance
  for (let i = 0; i < count; i++) {
    let best = -1;
    let bestD = Infinity;
    for (let j = 1; j <= count; j++) {
      if (used.has(j)) continue;
      if (dist[current][j] < bestD) { bestD = dist[current][j]; best = j; }
    }
    used.add(best);
    order.push(best);
    current = best;
  }

  const legLength = (o: number[]) => {
    let total = dist[0][o[0]];
    for (let i = 1; i < o.length; i++) total += dist[o[i - 1]][o[i]];
    return total;
  };

  let improved = true;
  let guard = 0;
  while (improved && guard++ < 40) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const candidate = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
        if (legLength(candidate) < legLength(order) - 1e-6) {
          order.splice(0, order.length, ...candidate);
          improved = true;
        }
      }
    }
  }
  return order;
}

export function planRoute(
  fp: Floorplan,
  storeId: string,
  entrance: Point & { id: string },
  stops: Stop[],
  opts: { endAtCheckout?: boolean } = {},
): InStoreRoute {
  if (!stops.length) {
    return { storeId, entranceId: entrance.id, legs: [], points: [], meters: 0, seconds: 0 };
  }

  const nodes: Point[] = [entrance, ...stops.map((s) => s.point)];
  const paths: Point[][][] = nodes.map(() => nodes.map(() => []));
  const dist: number[][] = nodes.map(() => nodes.map(() => Infinity));

  for (let i = 0; i < nodes.length; i++) {
    dist[i][i] = 0;
    for (let j = i + 1; j < nodes.length; j++) {
      const p = findPath(fp, nodes[i], nodes[j]);
      const d = p.length ? pathLength(p) : Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y) * 2;
      paths[i][j] = p;
      paths[j][i] = [...p].reverse();
      dist[i][j] = d;
      dist[j][i] = d;
    }
  }

  const order = orderStops(dist, stops.length);

  const legs: Leg[] = [];
  const all: Point[] = [];
  let cursor = 0;
  let first = true;

  for (const stopIdx of order) {
    const stop = stops[stopIdx - 1];
    const raw = paths[cursor][stopIdx];
    const pts = simplify(fp, raw.length ? raw : [nodes[cursor], nodes[stopIdx]]);
    const meters = pathLength(pts);
    const steps = directions(
      fp,
      pts,
      { aisle: stop.aisle, side: stop.side, shelf: stop.shelf, label: stop.label },
      { first },
    );
    legs.push({
      label: stop.label,
      productId: stop.productId,
      aisle: stop.aisle,
      points: pts,
      steps,
      meters,
      seconds: meters / WALK_MPS + DWELL_SECONDS,
    });
    all.push(...(all.length ? pts.slice(1) : pts));
    cursor = stopIdx;
    first = false;
  }

  if (opts.endAtCheckout) {
    const checkout = fp.checkouts[0];
    const raw = findPath(fp, nodes[cursor], checkout);
    if (raw.length) {
      const pts = simplify(fp, raw);
      const meters = pathLength(pts);
      legs.push({
        label: checkout.label,
        points: pts,
        steps: directions(fp, pts, { label: checkout.label }),
        meters,
        seconds: meters / WALK_MPS,
      });
      all.push(...pts.slice(1));
    }
  }

  return {
    storeId,
    entranceId: entrance.id,
    legs,
    points: all,
    meters: legs.reduce((s, l) => s + l.meters, 0),
    seconds: legs.reduce((s, l) => s + l.seconds, 0),
  };
}
