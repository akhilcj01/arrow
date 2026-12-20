/**
 * Per-conversation state for the iMessage bridge.
 *
 * A text thread has no interface, so the only memory a texter has is what we
 * remember for them. "2" has to mean something. "DIR 2" has to know which stores
 * were on the board. That is all this file does: remember the last answer per
 * handle, expire it, and parse the handful of words that count as commands.
 *
 * Nothing here ranks, matches or formats. That lives in src/lib and is shared
 * with the web app.
 */

import type { PickOption } from '../src/lib/assistant';
import type { RankMode, StoreOption } from '../src/lib/types';

export const SESSION_TTL_MS = 30 * 60 * 1000;

/** Two replies to the same person can't land closer together than this. */
export const MIN_GAP_MS = 3_000;
/** And no more than this many in a rolling hour, whatever happens. */
export const MAX_PER_HOUR = 20;

export type PendingClarify = {
  term: string;
  options: PickOption[];
  /** Products already resolved from the rest of the message. */
  carryIds: string[];
};

export type Session = {
  handle: string;
  /** Last time this handle texted us. Drives expiry. */
  touchedAt: number;
  /** The ranked board from the last answer. Index 0 is store "1" to the texter. */
  lastResults: StoreOption[];
  lastProductIds: string[];
  lastMode: RankMode;
  /** Set when the last reply asked "which one?" so a bare number resolves. */
  pendingClarify: PendingClarify | null;
  /** Epoch ms of every reply we sent, newest last. Rate limiting reads this. */
  sends: number[];
};

function blank(handle: string, now: number): Session {
  return {
    handle,
    touchedAt: now,
    lastResults: [],
    lastProductIds: [],
    lastMode: 'fastest',
    pendingClarify: null,
    sends: [],
  };
}

export type SessionStoreOptions = {
  ttlMs?: number;
  minGapMs?: number;
  maxPerHour?: number;
};

export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly muted = new Set<string>();
  readonly ttlMs: number;
  readonly minGapMs: number;
  readonly maxPerHour: number;

  constructor(opts: SessionStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? SESSION_TTL_MS;
    this.minGapMs = opts.minGapMs ?? MIN_GAP_MS;
    this.maxPerHour = opts.maxPerHour ?? MAX_PER_HOUR;
  }

  /**
   * Fetch the live session for a handle, starting a fresh one if the last
   * message was more than the TTL ago. Rate-limit history survives expiry —
   * otherwise going quiet for 31 minutes would reset the spam ceiling.
   */
  get(handle: string, now = Date.now()): Session {
    const existing = this.sessions.get(handle);
    if (!existing) {
      const fresh = blank(handle, now);
      this.sessions.set(handle, fresh);
      return fresh;
    }
    if (now - existing.touchedAt > this.ttlMs) {
      const fresh = blank(handle, now);
      fresh.sends = existing.sends;
      this.sessions.set(handle, fresh);
      return fresh;
    }
    existing.touchedAt = now;
    return existing;
  }

  /** Drop conversational memory but keep the rate-limit history and mute state. */
  reset(handle: string, now = Date.now()): Session {
    const sends = this.sessions.get(handle)?.sends ?? [];
    const fresh = blank(handle, now);
    fresh.sends = sends;
    this.sessions.set(handle, fresh);
    return fresh;
  }

  /** Housekeeping so a long-running daemon doesn't grow a map forever. */
  sweep(now = Date.now()): void {
    for (const [handle, s] of this.sessions) {
      const idle = now - s.touchedAt;
      const quiet = s.sends.every((t) => now - t > 60 * 60 * 1000);
      if (idle > this.ttlMs && quiet) this.sessions.delete(handle);
    }
  }

  // -- opt-out ---------------------------------------------------------------

  isMuted(handle: string): boolean {
    return this.muted.has(handle);
  }

  mute(handle: string): void {
    this.muted.add(handle);
  }

  unmute(handle: string): void {
    this.muted.delete(handle);
  }

  mutedHandles(): string[] {
    return [...this.muted].sort();
  }

  loadMuted(handles: readonly string[]): void {
    for (const h of handles) this.muted.add(h);
  }

  // -- rate limiting ---------------------------------------------------------

  /**
   * One answer per turn, not per outbound part: a three-part reply still counts
   * as one. Returns why it was blocked so the log can say something useful.
   */
  canSend(handle: string, now = Date.now()): { ok: true } | { ok: false; reason: string } {
    const s = this.get(handle, now);
    s.sends = s.sends.filter((t) => now - t < 60 * 60 * 1000);
    const last = s.sends[s.sends.length - 1];
    if (last !== undefined && now - last < this.minGapMs) {
      return { ok: false, reason: `throttled: ${Math.ceil((this.minGapMs - (now - last)) / 1000)}s until the next reply is allowed` };
    }
    if (s.sends.length >= this.maxPerHour) {
      return { ok: false, reason: `hourly cap reached: ${s.sends.length}/${this.maxPerHour}` };
    }
    return { ok: true };
  }

  recordSend(handle: string, now = Date.now()): void {
    this.get(handle, now).sends.push(now);
  }
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

export type Command =
  | { kind: 'help' }
  | { kind: 'reset' }
  | { kind: 'stop' }
  | { kind: 'start' }
  | { kind: 'directions'; index: number }
  | { kind: 'rank'; mode: RankMode }
  | { kind: 'number'; value: number }
  | { kind: 'query'; text: string };

const RANK_WORDS: { re: RegExp; mode: RankMode }[] = [
  { re: /^(?:cheapest|cheaper|cheap|lowest|price)$/, mode: 'cheapest' },
  { re: /^(?:closest|close|nearest|near|nearby)$/, mode: 'closest' },
  { re: /^(?:fastest|fast|quickest|quick|soonest|urgent)$/, mode: 'fastest' },
];

/**
 * Deliberately narrow. Anything that isn't obviously a command goes to ask()
 * as a natural-language query, because that is the thing this product is for.
 */
export function parseCommand(raw: string): Command {
  const text = raw.trim();
  const one = text.toLowerCase().replace(/[.!?,]+$/, '').trim();

  if (!one || one === 'help' || one === '?' || one === 'commands') return { kind: 'help' };
  if (one === 'reset' || one === 'clear' || one === 'new') return { kind: 'reset' };
  if (one === 'stop' || one === 'unsubscribe' || one === 'quit') return { kind: 'stop' };
  if (one === 'start' || one === 'resume' || one === 'unstop') return { kind: 'start' };

  const dir = /^(?:dir|directions|route|walk|where)\b\s*(?:me\s*)?(?:to\s*)?#?\s*(\d{1,2})?$/.exec(one);
  if (dir) return { kind: 'directions', index: dir[1] ? Number(dir[1]) : 1 };

  for (const r of RANK_WORDS) {
    if (r.re.test(one)) return { kind: 'rank', mode: r.mode };
  }

  const num = /^#?\s*(\d{1,2})$/.exec(one);
  if (num) return { kind: 'number', value: Number(num[1]) };

  return { kind: 'query', text };
}

/** Strip an optional wake word so "arrow aa batteries" queries "aa batteries". */
export function stripTrigger(text: string, prefix: string | null): string | null {
  if (!prefix) return text;
  const t = text.trimStart();
  if (!t.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  return t.slice(prefix.length).replace(/^[\s:,-]+/, '');
}

export const HELP_TEXT = [
  'Arrow. Text me what you need and I check what is actually on the shelf near you.',
  '',
  'Just say it:  "aa batteries" · "hdmi cable and a birthday card" · "tylenol before it closes"',
  '',
  'Commands',
  '  DIR 2       walking directions inside store 2',
  '  CHEAPEST    re-rank the last answer by price',
  '  CLOSEST     re-rank by drive distance',
  '  FASTEST     re-rank by door-to-door time',
  '  2           picks option 2 when I ask which one you meant',
  '  RESET       forget this conversation',
  '  STOP        I stop replying. START turns it back on.',
].join('\n');
