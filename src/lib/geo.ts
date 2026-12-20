import type { Coords, SourceRef } from './types';

const EARTH_RADIUS_M = 6_371_000;

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** Great-circle distance in meters. */
export function haversine(a: Coords, b: Coords): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/** Point `distanceM` away from `origin` along `bearingDeg` (0 = north, clockwise). */
export function destination(origin: Coords, bearingDeg: number, distanceM: number): Coords {
  const δ = distanceM / EARTH_RADIUS_M;
  const θ = toRad(bearingDeg);
  const φ1 = toRad(origin.lat);
  const λ1 = toRad(origin.lng);

  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 =
    λ1 +
    Math.atan2(
      Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
      Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2),
    );

  return { lat: toDeg(φ2), lng: ((toDeg(λ2) + 540) % 360) - 180 };
}

export const METERS_PER_MILE = 1609.344;

export const metersToMiles = (m: number) => m / METERS_PER_MILE;

/**
 * Straight-line distance understates a drive. This is the standard detour factor —
 * short trips wander more (one-ways, no through-streets), long trips get highways.
 */
export function detourFactor(meters: number): number {
  if (meters < 1200) return 1.55;
  if (meters < 4000) return 1.38;
  if (meters < 12000) return 1.28;
  return 1.2;
}

/**
 * Average driving speed in mph for a given local time. Rush hour is real and it is
 * the difference between making it before close and not.
 */
function averageSpeedMph(date: Date): number {
  const hour = date.getHours() + date.getMinutes() / 60;
  const weekday = date.getDay() >= 1 && date.getDay() <= 5;
  if (weekday && hour >= 7 && hour < 9.5) return 17; // morning rush
  if (weekday && hour >= 15.5 && hour < 18.5) return 15; // evening rush
  if (hour >= 22 || hour < 6) return 32; // empty roads
  return 24;
}

/**
 * Minutes behind the wheel, door to parking lot — MODELLED, not measured.
 *
 * This is the fallback for `travelTimes()` in `sources/osrm.ts`. Anything derived from
 * it must carry `MODEL_TRAVEL_SOURCE`, never the OSRM source ref. A user has to be able
 * to tell "8 min" measured from "8 min" guessed.
 */
export function driveMinutes(meters: number, now: Date = new Date()): number {
  const roadMeters = meters * detourFactor(meters);
  const mph = averageSpeedMph(now);
  const hours = metersToMiles(roadMeters) / mph;
  // Every trip has a fixed tax: getting to the car, lights, turning into the lot.
  return hours * 60 + 2.5;
}

/** Parking, walking the lot, getting through the doors. Bigger stores, bigger lots. */
export function parkingMinutes(storeFootprint: number): number {
  return 1.5 + Math.min(3, storeFootprint / 3000);
}

// ---------------------------------------------------------------------------
// Travel times — the shape every travel source returns
// ---------------------------------------------------------------------------

/**
 * One entry per destination, in the order they were passed in.
 *
 * `meters` is ROAD distance: measured by OSRM, or straight-line × detour factor when
 * modelled. It is not crow-flies distance — use `haversine()` directly if you want that.
 */
export type TravelTimes = {
  minutes: number[];
  meters: number[];
  /**
   * Provenance for the batch as a whole. Only 'live' when EVERY entry was measured;
   * one modelled entry downgrades the batch, because the batch is what gets labelled
   * at the top of a list.
   */
  source: SourceRef;
  /** Per-destination provenance, same length and order as `minutes`. Label rows from this. */
  sources: SourceRef[];
};

/** Nothing was measured. Every number under this ref is a model output. */
export const MODEL_TRAVEL_SOURCE: SourceRef = {
  id: 'model',
  label: 'Estimated from distance',
  provenance: 'estimated',
};

/**
 * The named fallback: haversine + detour factor + time-of-day speed, no network.
 * Always resolves, always labelled 'estimated'.
 */
export function modelledTravel(
  origin: Coords,
  destinations: Coords[],
  now: Date = new Date(),
): TravelTimes {
  const minutes: number[] = [];
  const meters: number[] = [];
  for (const d of destinations) {
    const straight = haversine(origin, d);
    minutes.push(driveMinutes(straight, now));
    meters.push(straight * detourFactor(straight));
  }
  return {
    minutes,
    meters,
    source: MODEL_TRAVEL_SOURCE,
    sources: destinations.map(() => MODEL_TRAVEL_SOURCE),
  };
}
