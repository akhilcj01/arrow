/** Presentation helpers. Nothing in here makes decisions. */
import type { ShelfHeight } from './types';

export function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function miles(meters: number): string {
  const mi = meters / 1609.344;
  if (mi < 0.1) return `${Math.round(meters * 3.28084)} ft`;
  return `${mi.toFixed(mi < 10 ? 1 : 0)} mi`;
}

/**
 * Walking distances round to the nearest 5 ft. Nobody paces out 37 feet, and an exact
 * figure in the step list next to a rounded one in the instruction text reads as a bug.
 * This is the single source for both.
 */
export function feetValue(meters: number): number {
  return Math.max(5, Math.round((meters * 3.28084) / 5) * 5);
}

export function feet(meters: number): string {
  return `${feetValue(meters)} ft`;
}

export function minutes(mins: number): string {
  const m = Math.round(mins);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function walkTime(seconds: number): string {
  const m = Math.round(seconds / 60);
  return m < 1 ? '<1 min walk' : `${m} min walk`;
}

export function staleness(minutesAgo: number): string {
  if (minutesAgo < 60) return `${Math.round(minutesAgo)} min ago`;
  const h = Math.round(minutesAgo / 60);
  return h === 1 ? '1 hr ago' : `${h} hrs ago`;
}

/**
 * An aisle sign is short — "W9", "G4", "7". Anything else is a department name
 * ("Coolers", "Garden Center"), and "aisle Garden Center" is not a thing anyone says.
 * One test, shared by every surface that has to put the word "aisle" in a sentence.
 */
export const isAisleCode = (aisle: string): boolean => /^[A-Z]{0,2}\d{1,3}$/i.test(aisle.trim());

/**
 * The one place a shelf height becomes words.
 *
 * There were four copies of this map — three components and, by omission, the arrival
 * step, which printed the bare enum ("right side, top"). One of them said "waist level"
 * where the others said "waist height". A person reading the step list and then the
 * sheet should not be told two different things about the same shelf.
 */
export const SHELF_WORD: Record<ShelfHeight, string> = {
  top: 'top shelf',
  eye: 'eye level',
  waist: 'waist height',
  bottom: 'bottom shelf',
};

/** Tolerant of a string that is not one of the four, because `Stop.shelf` is a string. */
export const shelfWord = (shelf: string): string =>
  SHELF_WORD[shelf as ShelfHeight] ?? shelf;
