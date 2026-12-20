/**
 * Arrow — the iMessage bridge.
 *
 * Poll ~/Library/Messages/chat.db for new inbound texts, hand each one to the
 * same brain the web app uses, and text the answer back through Messages.app.
 *
 * There is no second product in here. `ask()` does the matching and ranking,
 * `replyToText()` does the formatting, `routeInStore()` does the walking route.
 * This file is plumbing, an allowlist, and a rate limiter.
 *
 *   npx tsx imessage/bridge.ts            dry run — prints, sends nothing
 *   npx tsx imessage/bridge.ts --live     actually texts people
 *   npx tsx imessage/bridge.ts --test "aa batteries"
 *
 * macOS only. Needs Full Disk Access to read, Automation access to send.
 */

import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { FALLBACK_ORIGIN } from '../src/lib/stores';
import type { Coords } from '../src/lib/types';

import {
  ChatDb,
  loadState,
  normalizeHandle,
  saveState,
  SetupError,
  type BridgeState,
  type IncomingMessage,
} from './chatdb';
import { respond } from './conversation';
import { buildInlineScript, sendMessage, splitForMessaging, type ServicePreference } from './send';
import { parseCommand, SessionStore, stripTrigger } from './session';

// ---------------------------------------------------------------------------
// Where things live
// ---------------------------------------------------------------------------

/**
 * Resolve alongside this script rather than the cwd, so `npm run imessage` from
 * anywhere finds the same config.json. argv[1] is the entry file under tsx.
 */
const HERE = process.argv[1]
  ? path.dirname(path.resolve(process.argv[1]))
  : path.join(process.cwd(), 'imessage');

const expandHome = (p: string): string =>
  p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p;

const resolveHere = (p: string): string =>
  path.isAbsolute(expandHome(p)) ? expandHome(p) : path.resolve(HERE, expandHome(p));

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

type Config = {
  /** Phone numbers / emails allowed to get a reply. Empty means nobody. */
  allowFrom: string[];
  /** Optional wake word. null answers every message from an allowed sender. */
  triggerPrefix: string | null;
  pollMs: number;
  service: ServicePreference;
  origin: Coords;
  maxCharsPerMessage: number;
  minGapMs: number;
  maxPerHour: number;
  sessionTtlMinutes: number;
  /**
   * Refuse to answer a text older than this. A Mac that was asleep for two hours
   * wakes up to a backlog, and "aa batteries" answered two hours late is worse
   * than silence for a product whose entire premise is the next sixty minutes.
   */
  maxMessageAgeMinutes: number;
  dbPath: string;
  statePath: string;
  /** Gap between parts of a split reply, so they arrive in order. */
  partDelayMs: number;
};

const DEFAULTS: Config = {
  allowFrom: [],
  triggerPrefix: null,
  pollMs: 3000,
  service: 'auto',
  origin: FALLBACK_ORIGIN,
  maxCharsPerMessage: 1200,
  minGapMs: 3000,
  maxPerHour: 20,
  sessionTtlMinutes: 30,
  maxMessageAgeMinutes: 15,
  dbPath: '~/Library/Messages/chat.db',
  statePath: './.state.json',
  partDelayMs: 800,
};

const num = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

async function loadConfig(file: string): Promise<{ config: Config; found: boolean }> {
  let raw: Record<string, unknown> = {};
  let found = false;
  try {
    raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    found = true;
  } catch {
    // No config is not fatal. It just means allowFrom is empty, which means
    // the bridge reads and reports but never replies to anyone.
  }

  const rate = (raw.rateLimit ?? {}) as Record<string, unknown>;
  const origin = (raw.origin ?? {}) as Record<string, unknown>;
  const service = String(raw.service ?? DEFAULTS.service).toLowerCase();
  const prefix = typeof raw.triggerPrefix === 'string' ? raw.triggerPrefix.trim() : '';

  return {
    found,
    config: {
      allowFrom: Array.isArray(raw.allowFrom)
        ? raw.allowFrom.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        : [],
      triggerPrefix: prefix || null,
      pollMs: num(raw.pollMs, DEFAULTS.pollMs, 1000, 60_000),
      service: (['auto', 'imessage', 'sms'].includes(service) ? service : 'auto') as ServicePreference,
      origin: {
        lat: num(origin.lat, FALLBACK_ORIGIN.lat, -90, 90),
        lng: num(origin.lng, FALLBACK_ORIGIN.lng, -180, 180),
      },
      maxCharsPerMessage: num(raw.maxCharsPerMessage, DEFAULTS.maxCharsPerMessage, 200, 4000),
      minGapMs: num(rate.minGapMs, DEFAULTS.minGapMs, 0, 600_000),
      maxPerHour: num(rate.perHour, DEFAULTS.maxPerHour, 1, 500),
      sessionTtlMinutes: num(raw.sessionTtlMinutes, DEFAULTS.sessionTtlMinutes, 1, 1440),
      maxMessageAgeMinutes: num(raw.maxMessageAgeMinutes, DEFAULTS.maxMessageAgeMinutes, 1, 10_080),
      dbPath: resolveHere(String(raw.dbPath ?? DEFAULTS.dbPath)),
      statePath: resolveHere(String(raw.statePath ?? DEFAULTS.statePath)),
      partDelayMs: num(raw.partDelayMs, DEFAULTS.partDelayMs, 0, 10_000),
    },
  };
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const stamp = (): string => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const log = (line: string): void => {
  for (const l of line.split('\n')) console.log(`[${stamp()}] ${l}`);
};

const raw = (line = ''): void => console.log(line);

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A sleep the shutdown handler can cut short. Without this, Ctrl-C during the
 * poll gap left the process alive for a further pollMs with no output, which
 * reads exactly like a hang.
 */
function interruptibleSleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    cancel = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  return { promise, cancel };
}

class UsageError extends Error {}

type Flags = {
  live: boolean;
  once: boolean;
  verbose: boolean;
  configPath: string;
  /** True when --config named the file, so "missing" is an error and not a default. */
  configExplicit: boolean;
  statePath: string | null;
  replay: number;
  /** Repeatable. Each --test is one turn in the same fake conversation. */
  test: string[];
  help: boolean;
};

function parseFlags(argv: string[]): Flags {
  const flags: Flags = {
    live: false,
    once: false,
    verbose: false,
    configPath: path.join(HERE, 'config.json'),
    configExplicit: false,
    statePath: null,
    replay: 0,
    test: [],
    help: false,
  };

  /** A flag that swallowed the next flag as its value is a silent misconfiguration. */
  const value = (flag: string, next: string | undefined): string => {
    if (next === undefined || next.startsWith('--')) {
      throw new UsageError(`${flag} needs a value.`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') flags.live = true;
    else if (a === '--once') flags.once = true;
    else if (a === '--verbose' || a === '-v') flags.verbose = true;
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--config') {
      flags.configPath = resolveHere(value(a, argv[++i]));
      flags.configExplicit = true;
    } else if (a === '--state') flags.statePath = resolveHere(value(a, argv[++i]));
    else if (a === '--replay') {
      const n = Number(value(a, argv[++i]));
      if (!Number.isFinite(n) || n < 0) throw new UsageError('--replay needs a count, e.g. --replay 5.');
      flags.replay = Math.trunc(n);
    } else if (a === '--test') flags.test.push(value(a, argv[++i]));
    else throw new UsageError(`unknown option ${a}.`);
  }
  return flags;
}

const USAGE = `
Arrow iMessage bridge

  npx tsx imessage/bridge.ts [options]

  --live            actually send messages. Without it, nothing is sent.
  --test "<text>"   run one turn through the brain and print the reply. No chat.db, no
                    sending. Repeat the flag to play out a whole conversation.
  --once            poll once and exit.
  --replay <n>      re-read the last n inbound messages. Dry run only.
  --config <path>   default: imessage/config.json
  --state <path>    default: imessage/.state.json
  --verbose         log ignored senders and the equivalent inline AppleScript.
  --help
`.trim();

/**
 * No config.json is a supported state, not an error: the bridge runs with an empty
 * allowlist and answers nobody, which is the right way to watch the log before you
 * trust it. But it has to SAY so, with the command to fix it.
 */
async function explainMissingConfig(configPath: string): Promise<void> {
  const example = path.join(HERE, 'config.example.json');
  const rel = (p: string) => path.relative(process.cwd(), p) || p;

  raw('  No config.json yet.');
  raw(`  Expected it at  ${configPath}`);
  raw();
  try {
    await access(example);
    raw('  Copy the example and put your own number in allowFrom:');
    raw();
    raw(`      cp ${rel(example)} ${rel(configPath)}`);
  } catch {
    raw(`  The example is missing too (${rel(example)}). A config.json needs at least:`);
    raw();
    raw('      { "allowFrom": ["+15555550123"] }');
  }
  raw();
  raw('  Until then allowFrom is empty, so nothing is answered. Reading and logging only.');
  raw();
}

async function main(): Promise<void> {
  let flags: Flags;
  try {
    flags = parseFlags(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    raw(`${err.message}\n`);
    raw(USAGE);
    process.exitCode = 1;
    return;
  }
  if (flags.help) {
    raw(USAGE);
    return;
  }

  const { config: cfgBase, found } = await loadConfig(flags.configPath);
  const cfg: Config = { ...cfgBase, statePath: flags.statePath ?? cfgBase.statePath };

  // Falling back to defaults is right for the default path and wrong for a path
  // someone typed: they meant that file, and answering nobody instead of saying so
  // looks like the bridge is broken.
  if (!found && flags.configExplicit) {
    raw();
    log(`no config at ${flags.configPath} — that path came from --config, so this is a typo, not a default.`);
    process.exitCode = 1;
    return;
  }

  // --test never touches Messages at all. It exists so someone can prove the
  // brain works before granting any permissions.
  if (flags.test.length) {
    const store = new SessionStore();
    const session = store.get('--test');
    for (const turn of flags.test) {
      raw(`>> ${turn}`);
      raw();
      raw((await respond(session, cfg, turn, store)) ?? '(no reply)');
      raw();
    }
    return;
  }

  if (process.platform !== 'darwin') {
    log('This bridge only runs on macOS. It reads Messages.app data and drives it with AppleScript.');
    process.exitCode = 1;
    return;
  }

  const allowKeys = new Set(cfg.allowFrom.map(normalizeHandle).filter(Boolean));
  const live = flags.live;

  if (flags.replay > 0 && live) {
    log('--replay cannot be combined with --live. Replaying would re-answer old messages.');
    process.exitCode = 1;
    return;
  }

  // -- banner ---------------------------------------------------------------
  raw();
  raw('  Arrow / iMessage bridge');
  raw('  ' + '-'.repeat(52));
  raw(`  mode        ${live ? 'LIVE — replies are really sent' : 'DRY RUN — nothing is sent'}`);
  raw(`  config      ${flags.configPath}${found ? '' : '  (not found, using defaults)'}`);
  raw(`  database    ${cfg.dbPath}`);
  raw(`  state       ${cfg.statePath}`);
  raw(`  poll        every ${Math.round(cfg.pollMs / 1000)}s`);
  raw(`  allowFrom   ${allowKeys.size ? `${allowKeys.size} handle${allowKeys.size === 1 ? '' : 's'}` : 'EMPTY — nobody gets a reply'}`);
  raw(`  trigger     ${cfg.triggerPrefix ? `messages must start with "${cfg.triggerPrefix}"` : 'none — every message is answered'}`);
  raw(`  max age     ${flags.replay > 0 ? 'ignored (--replay)' : `${cfg.maxMessageAgeMinutes} min — older texts are not answered`}`);
  raw(`  origin      ${cfg.origin.lat.toFixed(4)}, ${cfg.origin.lng.toFixed(4)}`);
  raw('  ' + '-'.repeat(52));
  raw();

  if (!found) await explainMissingConfig(flags.configPath);

  if (!allowKeys.size) {
    log('allowFrom is empty, so nobody gets a reply. Inbound handles are logged below');
    log('so you can copy one straight into allowFrom.');
  }
  if (!live) {
    log('Dry run. Text yourself and watch what would go out. Add --live when it reads right.');
  }

  // -- open the database ----------------------------------------------------
  const db = new ChatDb({ dbPath: cfg.dbPath, log });
  try {
    await db.open();
  } catch (err) {
    if (err instanceof SetupError) {
      raw();
      raw(err.message);
      raw();
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  log(`chat.db open, read-only (${db.accessMode} access)`);

  // -- state ----------------------------------------------------------------
  const state: BridgeState = await loadState(cfg.statePath);
  const sessions = new SessionStore({
    ttlMs: cfg.sessionTtlMinutes * 60 * 1000,
    minGapMs: cfg.minGapMs,
    maxPerHour: cfg.maxPerHour,
  });
  sessions.loadMuted(state.muted);

  const head = await db.maxRowId();
  if (state.lastRowId === 0) {
    state.lastRowId = head;
    log(`first run — starting at message ${head}, skipping history`);
  } else if (state.lastRowId > head) {
    state.lastRowId = head;
    log('state was ahead of the database (restored backup?) — resyncing to the newest message');
  }
  if (flags.replay > 0) {
    state.lastRowId = Math.max(0, head - flags.replay);
    log(`replaying the last ${flags.replay} inbound messages from row ${state.lastRowId}`);
  }
  await saveState(cfg.statePath, { lastRowId: state.lastRowId, muted: sessions.mutedHandles() });

  // -- shutdown -------------------------------------------------------------
  let running = true;
  let wake: () => void = () => {};
  const stop = () => {
    if (!running) {
      // Second Ctrl-C. Something is wedged; honour the default behaviour rather
      // than making someone reach for kill.
      raw();
      log('forced');
      process.exit(130);
    }
    running = false;
    raw();
    log('stopping');
    wake();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // -- poll -----------------------------------------------------------------
  log('watching for messages. Ctrl-C to stop.');
  raw();

  while (running) {
    try {
      const batch = await db.since(state.lastRowId);
      if (batch.length) {
        state.lastRowId = Math.max(state.lastRowId, ...batch.map((m) => m.rowId));
        await handleBatch(batch, {
          cfg,
          allowKeys,
          sessions,
          live,
          verbose: flags.verbose,
          enforceFreshness: flags.replay === 0,
        });
        await saveState(cfg.statePath, { lastRowId: state.lastRowId, muted: sessions.mutedHandles() });
      }
      sessions.sweep();
    } catch (err) {
      if (err instanceof SetupError) {
        raw();
        raw(err.message);
        raw();
        process.exitCode = 1;
        return;
      }
      log(`poll failed: ${(err as Error).message}`);
    }

    if (flags.once || !running) break;
    const nap = interruptibleSleep(cfg.pollMs);
    wake = nap.cancel;
    await nap.promise;
    wake = () => {};
  }

  await saveState(cfg.statePath, { lastRowId: state.lastRowId, muted: sessions.mutedHandles() });
}

type BatchContext = {
  cfg: Config;
  allowKeys: Set<string>;
  sessions: SessionStore;
  live: boolean;
  verbose: boolean;
  /** False under --replay, where answering old messages is the whole point. */
  enforceFreshness: boolean;
};

/** Minutes since a message was sent, per its own Apple-epoch timestamp. */
const ageMinutes = (m: IncomingMessage, now = Date.now()): number =>
  (now - m.sentAt.getTime()) / 60_000;

async function handleBatch(batch: IncomingMessage[], ctx: BatchContext): Promise<void> {
  const { cfg, allowKeys, live, verbose } = ctx;

  // Two texts in one poll window from the same person means the second one is
  // the real question. Answer once, per handle, using the latest.
  const latest = new Map<string, IncomingMessage>();

  for (const m of batch) {
    // A backlog from a Mac that was asleep. Answering "aa batteries" ninety
    // minutes late is worse than not answering: the person has already bought it.
    if (ctx.enforceFreshness) {
      const age = ageMinutes(m);
      if (age > cfg.maxMessageAgeMinutes) {
        log(`stale ${m.handle || 'unknown'} — sent ${Math.round(age)} min ago, past the ${cfg.maxMessageAgeMinutes} min cutoff`);
        continue;
      }
    }
    if (m.roomName) {
      if (verbose) log(`skip ${m.handle || 'unknown'} — group chat, the bridge never replies into those`);
      continue;
    }
    if (!m.handleKey) continue;
    if (!allowKeys.has(m.handleKey)) {
      // Handle only, never the text: this person did not opt in to being read aloud.
      log(`ignored ${m.handle} — not in allowFrom`);
      continue;
    }
    if (!m.text.trim()) {
      if (verbose) log(`skip ${m.handle} — no text (attachment or reaction)`);
      continue;
    }
    const prior = latest.get(m.handleKey);
    if (prior) log(`superseded ${prior.handle} row ${prior.rowId} by row ${m.rowId}`);
    latest.set(m.handleKey, m);
  }

  for (const m of latest.values()) {
    await handleMessage(m, ctx);
    if (live) await sleep(cfg.partDelayMs);
  }
}

async function handleMessage(m: IncomingMessage, ctx: BatchContext): Promise<void> {
  const { cfg, sessions, live, verbose } = ctx;

  const body = stripTrigger(m.text, cfg.triggerPrefix);
  if (body === null) {
    if (verbose) log(`skip ${m.handle} — no "${cfg.triggerPrefix}" prefix`);
    return;
  }

  // respond() enforces this too — it is the shared path and it is the authority.
  // The check is repeated here only so the log can say why nothing happened, and
  // so a muted handle never reaches the rate limiter or the brain at all.
  if (sessions.isMuted(m.handleKey) && parseCommand(body).kind !== 'start') {
    log(`muted ${m.handle} — sent STOP earlier, ignoring`);
    return;
  }

  log(`<- ${m.handle} (${m.service}): ${body.replace(/\s+/g, ' ').slice(0, 140)}`);

  const gate = sessions.canSend(m.handleKey);
  if (!gate.ok) {
    log(`   dropped — ${gate.reason}`);
    return;
  }

  const session = sessions.get(m.handleKey);
  session.handle = m.handleKey;

  let answer: string | null;
  try {
    answer = await respond(session, cfg, body, sessions);
  } catch (err) {
    log(`   brain failed: ${(err as Error).message}`);
    answer = 'Something broke on my end. Try again.';
  }
  if (!answer) return;

  const parts = splitForMessaging(answer, cfg.maxCharsPerMessage).slice(0, 4);
  sessions.recordSend(m.handleKey);

  for (let i = 0; i < parts.length; i++) {
    const label = parts.length > 1 ? ` (${i + 1}/${parts.length})` : '';
    const result = await sendMessage(m.handle, parts[i], {
      dryRun: !live,
      service: cfg.service,
      log,
    });

    if (result.ok) {
      log(`-> ${m.handle}${label} via ${result.via}, ${parts[i].length} chars`);
      for (const line of parts[i].split('\n')) raw(`     | ${line}`);
      if (!live && verbose) {
        // Not the script the live path runs — that one takes the text as argv and
        // never interpolates it. This is the readable equivalent, escaped, so you
        // can eyeball what Messages would be handed.
        raw('     · equivalent inline AppleScript (the live path passes text as argv):');
        for (const line of buildInlineScript(m.handle, parts[i]).split('\n')) raw(`     ·   ${line}`);
      }
    } else {
      log(`   send failed${label}: ${result.error ?? 'unknown error'}`);
      break;
    }

    if (i < parts.length - 1) await sleep(cfg.partDelayMs);
  }
  raw();
}

main().catch((err: unknown) => {
  raw();
  raw(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
