/**
 * Opening hours: the display/state helpers, plus the OSM `opening_hours` → `DayHours[]`
 * conversion.
 *
 * `DayHours[]` is one open/close pair per weekday, index 0 = Sunday, minutes after
 * midnight. Two deliberate conventions extend it:
 *   - `close > 1440` means the store shuts after midnight (a 2 AM close is 1560).
 *   - `close <= open` means closed all day. See `isClosedAllDay`.
 *
 * OSM's `opening_hours` is a real grammar with holidays, split shifts and wrap-arounds,
 * so parsing is delegated to the `opening_hours` npm package rather than hand-rolled.
 */

import OpeningHours from 'opening_hours';
import tzlookup from 'tz-lookup';
import type { DayHours, Store } from './types';

export const MINUTES_PER_DAY = 1440;

export const minutesOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes();

/** `DayHours` has no "closed" member, so a zero-length day is the encoding for it. */
export const isClosedAllDay = (h: DayHours) => h.close <= h.open;

/**
 * OSM `opening_hours` is local time at the shop. The process clock is not: this
 * machine runs in UTC, so evaluating "Mo-Su 07:00-20:00" against `new Date()` would
 * close every Seattle pharmacy at 5 PM Pacific. Look the zone up from the shop's
 * coordinates and read the wall clock there.
 */
export function timezoneAt(lat: number, lng: number): string {
  try {
    return tzlookup(lat, lng);
  } catch {
    return 'UTC';
  }
}

/**
 * A Date whose local getters (`getHours`, `getDay`, …) match the wall clock in
 * `timeZone`. Only for reading those fields — the instant itself is not `now`.
 */
export function wallClockInZone(now: Date, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const hour = value('hour') % 24;
  return new Date(
    value('year'),
    value('month') - 1,
    value('day'),
    hour,
    value('minute'),
    value('second'),
  );
}

function localNow(store: Store, now: Date): Date {
  return wallClockInZone(now, timezoneAt(store.lat, store.lng));
}

export function todayHours(store: Store, now: Date = new Date()): DayHours {
  return store.hours[localNow(store, now).getDay()];
}

/** Yesterday's hours when they run past midnight and still cover `now`. */
function overnightSpill(store: Store, now: Date): DayHours | null {
  const y = store.hours[(now.getDay() + 6) % 7];
  if (!y || y.close <= MINUTES_PER_DAY) return null;
  return minutesOfDay(now) + MINUTES_PER_DAY < y.close ? y : null;
}

export function isOpen(store: Store, now: Date = new Date()): boolean {
  const local = localNow(store, now);
  const h = store.hours[local.getDay()];
  const m = minutesOfDay(local);
  if (!isClosedAllDay(h) && m >= h.open && m < h.close) return true;
  // 1 AM on a Saturday, at a store that closes at 2 AM: still open, on Friday's row.
  return overnightSpill(store, local) !== null;
}

/** Minutes from `now` until the doors lock. Negative if already closed for the day. */
export function minutesUntilClose(store: Store, now: Date = new Date()): number {
  const local = localNow(store, now);
  const m = minutesOfDay(local);
  const today = store.hours[local.getDay()];
  const spill = overnightSpill(store, local);
  if (spill && m < today.open) return spill.close - MINUTES_PER_DAY - m;
  return today.close - m;
}

export const isAllDay = (h: DayHours) => h.open === 0 && h.close >= MINUTES_PER_DAY;

/** What to print for a store's closing time. 24-hour stores don't have one. */
export function closingLabel(store: Store, now: Date = new Date()): string {
  const h = todayHours(store, now);
  if (isAllDay(h)) return 'Open 24 hours';
  if (isClosedAllDay(h)) return 'Closed today';
  return `Closes ${formatClock(h.close)}`;
}

export function formatClock(minutesAfterMidnight: number): string {
  const total = ((minutesAfterMidnight % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const h24 = Math.floor(total / 60);
  const m = total % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ampm = h24 < 12 || h24 === 24 ? 'AM' : 'PM';
  return m === 0 ? `${h12} ${ampm}` : `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

// ---------------------------------------------------------------------------
// OSM opening_hours → DayHours[]
// ---------------------------------------------------------------------------

/** Shop shapes with meaningfully different default hours, for when the tag is missing. */
export type HoursArchetype =
  | 'supermarket'
  | 'convenience'
  | 'pharmacy'
  | 'bigbox'
  | 'hardware'
  | 'electronics';

export type ParsedHours = {
  hours: DayHours[];
  /** True only when these came from a real `opening_hours` tag we could parse. */
  hoursAreReal: boolean;
  /** The tag verbatim, so a wrong parse is debuggable. Absent when there was no tag. */
  hoursRaw?: string;
  /** Why a tag was not used, or what we had to drop. For logs and the probe script. */
  problem?: string;
};

const hm = (hour: number, min = 0) => hour * 60 + min;

/** [Sun, Mon…Sat] from a weekday pair and optional Saturday/Sunday overrides. */
function week(
  weekday: [number, number],
  saturday: [number, number] = weekday,
  sunday: [number, number] = saturday,
): DayHours[] {
  const wd = { open: weekday[0], close: weekday[1] };
  return [
    { open: sunday[0], close: sunday[1] },
    wd,
    wd,
    wd,
    wd,
    wd,
    { open: saturday[0], close: saturday[1] },
  ];
}

/**
 * Plausible hours by shop type, used ONLY when the tag is missing or unparseable.
 * Anything built on these carries `hoursAreReal: false` and must be labelled as an
 * assumption wherever it is rendered.
 */
const DEFAULT_WEEK: Record<HoursArchetype, DayHours[]> = {
  supermarket: week([hm(8), hm(21)], [hm(8), hm(21)], [hm(9), hm(20)]),
  convenience: week([hm(7), hm(23)]),
  pharmacy: week([hm(8), hm(21)], [hm(9), hm(18)], [hm(10), hm(18)]),
  bigbox: week([hm(9), hm(21)], [hm(9), hm(21)], [hm(10), hm(20)]),
  hardware: week([hm(7), hm(20)], [hm(8), hm(20)], [hm(9), hm(18)]),
  electronics: week([hm(10), hm(21)], [hm(10), hm(21)], [hm(11), hm(19)]),
};

export const defaultHours = (archetype: HoursArchetype): DayHours[] =>
  DEFAULT_WEEK[archetype].map((d) => ({ ...d }));

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/**
 * The window we sample: yesterday (so this morning's overnight spill is visible),
 * the seven days that make the week, and tomorrow (so Saturday's 2 AM close is visible).
 */
const WINDOW_DAYS = 9;

/** Minute offset of `d` from midnight at `mapStart`. Calendar-based, so DST-safe. */
function minuteIndex(mapStart: Date, d: Date): number {
  const days = Math.round((startOfDay(d).getTime() - mapStart.getTime()) / 86_400_000);
  return days * MINUTES_PER_DAY + minutesOfDay(d);
}

/**
 * Collapse one day of the open/closed minute map into a single `DayHours`.
 *
 * Split shifts ("Mo-Fr 09:00-12:00,13:00-18:00") do not fit the one-pair-per-day shape,
 * so they collapse to their envelope: first open, last close. That is the right trade for
 * this app — the closing time is the number someone is racing, and the envelope never
 * makes a store look open later than it is. `hoursRaw` keeps the truth.
 */
function dayFromMap(open: Uint8Array, offset: number): DayHours {
  const base = offset * MINUTES_PER_DAY;

  let allOpen = true;
  for (let i = 0; i < MINUTES_PER_DAY; i++) {
    if (!open[base + i]) {
      allOpen = false;
      break;
    }
  }
  if (allOpen) return { open: 0, close: MINUTES_PER_DAY };

  // Minutes at the head of the day that belong to yesterday's late shift, not to today.
  let spillEnd = 0;
  if (open[base] === 1 && open[base - 1] === 1) {
    while (spillEnd < MINUTES_PER_DAY && open[base + spillEnd] === 1) spillEnd++;
  }

  let first = -1;
  let last = -1;
  for (let i = spillEnd; i < MINUTES_PER_DAY; i++) {
    if (open[base + i]) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return { open: 0, close: 0 }; // closed today

  let close = last + 1;
  if (last === MINUTES_PER_DAY - 1) {
    // Still open at midnight: borrow tomorrow's leading run so the close time is real.
    let over = 0;
    const next = base + MINUTES_PER_DAY;
    while (over < MINUTES_PER_DAY && open[next + over] === 1) over++;
    // Tomorrow open all day means a multi-day stretch, not a 2 AM close — don't chain.
    close = over >= MINUTES_PER_DAY ? MINUTES_PER_DAY : MINUTES_PER_DAY + over;
  }
  return { open: first, close };
}

function weekFromTag(tag: string, now: Date): DayHours[] | null {
  const oh = new OpeningHours(tag, null);
  const mapStart = addDays(now, -1);
  const intervals = oh.getOpenIntervals(mapStart, addDays(mapStart, WINDOW_DAYS));
  if (!intervals.length) return null;

  const open = new Uint8Array(WINDOW_DAYS * MINUTES_PER_DAY);
  for (const [from, to] of intervals) {
    const a = Math.max(0, minuteIndex(mapStart, from));
    const b = Math.min(open.length, minuteIndex(mapStart, to));
    for (let i = a; i < b; i++) open[i] = 1;
  }

  const hours: DayHours[] = new Array(7).fill(null).map(() => ({ open: 0, close: 0 }));
  let anyOpen = false;
  for (let offset = 1; offset <= 7; offset++) {
    const day = dayFromMap(open, offset);
    hours[(mapStart.getDay() + offset) % 7] = day;
    if (!isClosedAllDay(day)) anyOpen = true;
  }
  return anyOpen ? hours : null;
}

/** Drop `PH`/`SH` rules, which need country context we don't have, and retry without. */
function stripHolidayRules(tag: string): string {
  return tag
    .split(';')
    .filter((rule) => !/\b(PH|SH)\b/.test(rule))
    .join(';')
    .trim();
}

/**
 * Turn an OSM `opening_hours` tag into a week. Never throws.
 *
 * A missing or unparseable tag falls back to `defaultHours(archetype)` and reports
 * `hoursAreReal: false` — the caller must carry that flag through to the UI so an
 * assumed 9-to-9 never renders like a surveyed one.
 */
export function parseOpeningHours(
  raw: string | null | undefined,
  archetype: HoursArchetype,
  now: Date = new Date(),
  at?: { lat: number; lng: number },
): ParsedHours {
  const tag = raw?.trim();
  if (!tag) {
    return { hours: defaultHours(archetype), hoursAreReal: false, problem: 'no opening_hours tag' };
  }

  const local = at ? wallClockInZone(now, timezoneAt(at.lat, at.lng)) : now;

  try {
    const hours = weekFromTag(tag, local);
    if (hours) return { hours, hoursAreReal: true, hoursRaw: tag };
    return {
      hours: defaultHours(archetype),
      hoursAreReal: false,
      hoursRaw: tag,
      problem: 'parsed but never open in the next week',
    };
  } catch (err) {
    const first = err instanceof Error ? err.message : String(err);
    const stripped = stripHolidayRules(tag);
    if (stripped && stripped !== tag) {
      try {
        const hours = weekFromTag(stripped, local);
        if (hours) {
          return { hours, hoursAreReal: true, hoursRaw: tag, problem: 'holiday rules dropped' };
        }
      } catch {
        // fall through to the default week
      }
    }
    return {
      hours: defaultHours(archetype),
      hoursAreReal: false,
      hoursRaw: tag,
      problem: `unparseable: ${first.split('\n')[0].slice(0, 120)}`,
    };
  }
}
