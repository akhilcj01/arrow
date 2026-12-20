/**
 * Reading incoming iMessage/SMS out of ~/Library/Messages/chat.db.
 *
 * Constraints that shaped this file:
 *
 *  - No native SQLite dependency. macOS ships the `sqlite3` CLI at /usr/bin/sqlite3,
 *    and `-json` gives us parseable output, so we shell out and parse.
 *  - The database is opened READ-ONLY (`-readonly`, the CLI's form of
 *    `file:...?mode=ro`). We never write to the user's message history. If a WAL
 *    journal blocks a read-only open, we fall back to a copy-on-write snapshot in
 *    a temp directory and read that instead.
 *  - Reading chat.db at all requires Full Disk Access for whatever terminal is
 *    running this. That failure is detected and explained rather than thrown raw,
 *    and it is told apart from "there is no database at that path", which looks
 *    almost identical coming out of sqlite3 but has a completely different fix.
 */

import { execFile } from 'node:child_process';
import { constants as FS } from 'node:fs';
import { access, copyFile, mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** 2001-01-01T00:00:00Z in Unix milliseconds. Cocoa counts from here. */
export const APPLE_EPOCH_MS = 978_307_200_000;

const SQLITE = '/usr/bin/sqlite3';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Base class for the two setup failures that are not bugs, just ungranted permissions. */
export class SetupError extends Error {
  readonly dbPath: string;
  constructor(name: string, dbPath: string, detail: string) {
    super(detail);
    this.name = name;
    this.dbPath = dbPath;
  }
}

/** Thrown when macOS TCC refuses to let us open chat.db. Carries the fix. */
export class FullDiskAccessError extends SetupError {
  constructor(dbPath: string, detail: string) {
    super('FullDiskAccessError', dbPath, detail);
  }
}

/**
 * Thrown when there is no database at dbPath at all. A different problem with a
 * different fix, and telling someone to grant Full Disk Access for it sends them
 * into System Settings to solve a typo.
 */
export class DatabaseNotFoundError extends SetupError {
  constructor(dbPath: string, detail: string) {
    super('DatabaseNotFoundError', dbPath, detail);
  }
}

/**
 * macOS phrases a TCC denial several ways depending on version and on whether TCC
 * or the sandbox bounced us. Verified on macOS 15.5: `sqlite3 -readonly` on an
 * ungranted terminal prints
 *   Error: unable to open database "...": authorization denied
 * while open(2) on the same path returns EPERM.
 *
 * "unable to open database file" on its own is deliberately NOT in this list:
 * sqlite3 says exactly that for a path that does not exist, and misreading a typo
 * as a permission problem is how people end up granting Full Disk Access for
 * nothing. `probeAccess` separates the two before any query runs.
 */
function isPermissionFailure(text: string): boolean {
  const t = text.toLowerCase();
  return (
    t.includes('authorization denied') ||
    t.includes('operation not permitted') ||
    t.includes('eperm') ||
    t.includes('eacces') ||
    t.includes('permission denied')
  );
}

/** Single-quote a path for the copy-pasteable shell commands below. */
const shellQuote = (p: string): string => `'${p.replace(/'/g, `'\\''`)}'`;

export function fullDiskAccessInstructions(dbPath: string): string {
  return [
    'Arrow cannot read your Messages database. macOS keeps it behind Full Disk Access.',
    '',
    `  database: ${dbPath}`,
    '',
    'Grant it to the terminal you are running this in. On macOS 15 (Sequoia):',
    '',
    '  1. Open System Settings. To jump straight to the right pane:',
    '',
    '       open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"',
    '',
    '  2. Privacy & Security  >  Full Disk Access.',
    '  3. Click + below the list and authenticate with Touch ID or your password.',
    '  4. Add the app running this process - Terminal, iTerm, Ghostty, Warp,',
    '     or Visual Studio Code. Not node, not the project folder: the terminal.',
    '  5. Make sure its toggle is ON.',
    '  6. QUIT the terminal completely (Cmd-Q, not just closing the window) and reopen it.',
    '     The grant is only picked up by a freshly launched process. This is the step',
    '     everybody skips.',
    '',
    'Verify:',
    '',
    `  sqlite3 -readonly ${shellQuote(dbPath)} "select count(*) from message;"`,
    '',
    'A number means you are set. "authorization denied" or "operation not permitted"',
    'means the grant is missing, or step 6 did not happen.',
  ].join('\n');
}

export function missingDatabaseInstructions(dbPath: string, why: string): string {
  return [
    `Arrow found no Messages database at that path (${why}).`,
    '',
    `  looked for: ${dbPath}`,
    '',
    'This is not a permissions problem - the path itself is wrong or Messages has',
    'never run on this Mac.',
    '',
    '  - Open Messages.app once and sign in to iMessage. The database is created',
    '    on first launch, not at install.',
    '  - If you set "dbPath" in imessage/config.json, check it. The default is',
    '    ~/Library/Messages/chat.db and you should not normally need to change it.',
    '',
    'Nothing was read and nothing was sent.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Apple epoch
// ---------------------------------------------------------------------------

/**
 * message.date is seconds-since-2001 on macOS <= 10.12 and NANOseconds-since-2001
 * on everything after. Both are in the wild, because chat.db survives OS upgrades
 * and old rows keep their old units. So detect per row by magnitude rather than
 * assuming the host OS.
 *
 * A plausible seconds value is ~8e8; the same instant in nanoseconds is ~8e17.
 * The 1e12 line between them is only ambiguous for the first 16 minutes and 40
 * seconds of 2001-01-01, which predates iMessage by a decade. Pinned by
 * selftest.ts, which converts four real instants from both units.
 */
export function appleDateToDate(raw: number): Date {
  if (!Number.isFinite(raw) || raw === 0) return new Date(0);
  const ms = Math.abs(raw) > 1e12 ? raw / 1e6 : raw * 1000;
  return new Date(ms + APPLE_EPOCH_MS);
}

// ---------------------------------------------------------------------------
// attributedBody
// ---------------------------------------------------------------------------

const OBJECT_REPLACEMENT = /\uFFFC/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** U+FFFC is the placeholder Messages leaves where an attachment sat. */
function cleanBody(s: string): string {
  return s.replace(OBJECT_REPLACEMENT, ' ').replace(CONTROL_CHARS, '').trim();
}

/**
 * Since Ventura, message.text is often NULL and the body only exists inside
 * `attributedBody`, an NSArchiver "streamtyped" blob. There is no supported way
 * to read that without Foundation, but the layout is stable: the class name
 * NSString, then a 0x2b marker, then a variable-width length, then UTF-8.
 *
 * The blob arrives as hex because sqlite3's JSON output mangles raw bytes that
 * are not valid UTF-8.
 */
export function decodeAttributedBody(hex: string | null | undefined): string | null {
  if (!hex) return null;
  try {
    const buf = Buffer.from(hex, 'hex');
    let anchor = buf.indexOf('NSString', 0, 'latin1');
    if (anchor < 0) anchor = buf.indexOf('NSMutableString', 0, 'latin1');
    if (anchor < 0) return null;

    const marker = buf.indexOf(0x2b, anchor);
    if (marker < 0) return null;

    let len: number = buf[marker + 1];
    let start = marker + 2;
    if (len === 0x81) {
      len = buf.readUInt16LE(marker + 2);
      start = marker + 4;
    } else if (len === 0x82) {
      len = buf.readUIntLE(marker + 2, 3);
      start = marker + 5;
    } else if (len === 0x83) {
      len = buf.readUInt32LE(marker + 2);
      start = marker + 6;
    }
    if (!Number.isFinite(len) || len <= 0 || start + len > buf.length) return null;

    return cleanBody(buf.subarray(start, start + len).toString('utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------

/**
 * chat.db stores whatever the sending device sent: "+15555550123", "5555550123",
 * "(555) 555-0123". Compare on the last 10 digits so an allowlist entry written
 * any of those ways still matches. Emails just lowercase.
 */
export function normalizeHandle(raw: string): string {
  const h = (raw ?? '').trim();
  if (!h) return '';
  if (h.includes('@')) return h.toLowerCase();
  const digits = h.replace(/\D/g, '');
  if (!digits) return h.toLowerCase();
  return digits.length > 10 ? digits.slice(-10) : digits;
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

export type BridgeState = {
  /** Highest message ROWID already handled. Stops a restart replaying history. */
  lastRowId: number;
  /** Handles that texted STOP. Persisted: opting out has to survive a restart. */
  muted: string[];
};

const EMPTY_STATE: BridgeState = { lastRowId: 0, muted: [] };

export async function loadState(file: string): Promise<BridgeState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { ...EMPTY_STATE };
    const raw = parsed as Partial<BridgeState>;
    return {
      lastRowId: Number.isSafeInteger(raw.lastRowId) ? Number(raw.lastRowId) : 0,
      muted: Array.isArray(raw.muted)
        ? raw.muted.filter((m): m is string => typeof m === 'string')
        : [],
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

/** Write-then-rename, so a Ctrl-C mid-write cannot leave a truncated state file. */
export async function saveState(file: string, state: BridgeState): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type IncomingMessage = {
  rowId: number;
  guid: string;
  /** Sender address as stored: "+15555550123" or "someone@example.com". */
  handle: string;
  /** Normalized for allowlist comparison. */
  handleKey: string;
  text: string;
  sentAt: Date;
  /** "iMessage" or "SMS", as the row recorded it. */
  service: string;
  /** Non-empty on group chats. We never auto-reply into those. */
  roomName: string;
  chatIdentifier: string;
};

type Row = {
  rowid: number;
  guid: string | null;
  text: string | null;
  body_hex: string | null;
  date: number | null;
  service: string | null;
  handle: string | null;
  room_name: string | null;
  chat_identifier: string | null;
};

/**
 * is_from_me = 0 is enforced in SQL, not in JS: the bridge must never be able to
 * answer the user's own outgoing messages, which is how you build a loop that
 * texts someone forever.
 *
 * hex() on every attributedBody would drag megabytes through stdout, so only
 * reach for the blob on rows where `text` came back empty.
 *
 * One message can be joined to more than one chat, which without the GROUP BY
 * returns the same ROWID twice. `max(room_name)` collapses those the safe way:
 * aggregate max ignores NULLs, so if ANY chat this message belongs to is a group,
 * room_name comes back non-null and the bridge treats it as a group and stays out.
 */
const SELECT = `
SELECT
  m.ROWID                                                             AS rowid,
  m.guid                                                              AS guid,
  m.text                                                              AS text,
  CASE WHEN m.text IS NULL OR m.text = '' THEN hex(m.attributedBody)
       ELSE NULL END                                                  AS body_hex,
  m.date                                                              AS date,
  m.service                                                           AS service,
  h.id                                                                AS handle,
  max(c.room_name)                                                    AS room_name,
  min(c.chat_identifier)                                              AS chat_identifier
FROM message m
LEFT JOIN handle h            ON h.ROWID = m.handle_id
LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
LEFT JOIN chat c              ON c.ROWID = j.chat_id
WHERE m.is_from_me = 0
  AND m.ROWID > __LAST__
GROUP BY m.ROWID
ORDER BY m.ROWID ASC
LIMIT __LIMIT__;
`;

/**
 * Tell "you have not granted Full Disk Access" apart from "there is no database
 * there", before any query runs, because the two have completely different fixes.
 *
 * Verified on macOS 15.5 against a genuinely ungranted process: stat() on a
 * TCC-protected chat.db SUCCEEDS (metadata is not protected) while access(R_OK)
 * and open(2) both fail EPERM. A path that does not exist fails stat() with
 * ENOENT even inside the protected directory. So stat first, then access.
 */
async function probeAccess(dbPath: string): Promise<void> {
  let info;
  try {
    info = await stat(dbPath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') {
      throw new DatabaseNotFoundError(dbPath, missingDatabaseInstructions(dbPath, 'no such file'));
    }
    throw new FullDiskAccessError(dbPath, fullDiskAccessInstructions(dbPath));
  }

  if (!info.isFile()) {
    throw new DatabaseNotFoundError(dbPath, missingDatabaseInstructions(dbPath, 'not a file'));
  }

  try {
    await access(dbPath, FS.R_OK);
  } catch {
    throw new FullDiskAccessError(dbPath, fullDiskAccessInstructions(dbPath));
  }
}

export type ChatDbOptions = {
  dbPath: string;
  /** Log line sink. */
  log?: (line: string) => void;
};

export class ChatDb {
  readonly dbPath: string;
  private readonly log: (line: string) => void;
  /** 'direct' reads chat.db read-only; 'snapshot' reads a copy-on-write clone. */
  private strategy: 'direct' | 'snapshot' = 'direct';
  private snapshotDir: string | null = null;

  constructor(opts: ChatDbOptions) {
    this.dbPath = opts.dbPath;
    this.log = opts.log ?? (() => {});
  }

  get accessMode(): 'direct' | 'snapshot' {
    return this.strategy;
  }

  /**
   * Probe access once at startup so the operator gets the Full Disk Access
   * message immediately instead of three seconds later inside the poll loop.
   */
  async open(): Promise<void> {
    await probeAccess(this.dbPath);
    try {
      await this.query<{ n: number }>('SELECT count(*) AS n FROM message LIMIT 1;');
      return;
    } catch (err) {
      if (err instanceof SetupError) throw err;
      const first = (err as Error).message.split('\n')[0];
      this.log(`direct read-only open failed (${first}); switching to snapshot reads`);
    }
    this.strategy = 'snapshot';
    await this.query<{ n: number }>('SELECT count(*) AS n FROM message LIMIT 1;');
  }

  /** Highest ROWID right now - used to skip history on a first run. */
  async maxRowId(): Promise<number> {
    const rows = await this.query<{ m: number | null }>('SELECT max(ROWID) AS m FROM message;');
    return Number(rows[0]?.m ?? 0);
  }

  async since(lastRowId: number, limit = 40): Promise<IncomingMessage[]> {
    // lastRowId is ours, never a texter's, but it is interpolated into SQL, so
    // prove it is an integer before it goes anywhere near the query.
    if (!Number.isSafeInteger(lastRowId) || lastRowId < 0) {
      throw new Error(`refusing to query with a non-integer lastRowId: ${String(lastRowId)}`);
    }
    const sql = SELECT
      .replace('__LAST__', String(lastRowId))
      .replace('__LIMIT__', String(Math.max(1, Math.min(500, Math.trunc(limit)))));
    const rows = await this.query<Row>(sql);

    return rows.map((r) => {
      const body = (r.text && r.text.trim()) || decodeAttributedBody(r.body_hex) || '';
      const handle = (r.handle ?? '').trim();
      return {
        rowId: Number(r.rowid),
        guid: r.guid ?? '',
        handle,
        handleKey: normalizeHandle(handle),
        text: cleanBody(body),
        sentAt: appleDateToDate(Number(r.date ?? 0)),
        service: (r.service ?? '').trim() || 'iMessage',
        roomName: (r.room_name ?? '').trim(),
        chatIdentifier: (r.chat_identifier ?? '').trim(),
      } satisfies IncomingMessage;
    });
  }

  // -- plumbing -------------------------------------------------------------

  private async query<T>(sql: string): Promise<T[]> {
    const target = this.strategy === 'snapshot' ? await this.refreshSnapshot() : this.dbPath;
    const stdout = await run(SQLITE, ['-readonly', '-json', target, sql], this.dbPath);
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    return JSON.parse(trimmed) as T[];
  }

  /**
   * APFS clonefile makes this near-free and costs no extra disk, which is the
   * only reason snapshotting on every poll is acceptable. The -wal and -shm
   * files have to come along or the newest messages are missing from the copy.
   */
  private async refreshSnapshot(): Promise<string> {
    if (!this.snapshotDir) this.snapshotDir = await mkdtemp(path.join(tmpdir(), 'arrow-chatdb-'));
    const dest = path.join(this.snapshotDir, 'chat.db');
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        await copyFile(`${this.dbPath}${suffix}`, `${dest}${suffix}`, FS.COPYFILE_FICLONE);
      } catch (err) {
        if (suffix !== '') continue; // a missing -wal/-shm just means it was checkpointed
        const e = err as NodeJS.ErrnoException;
        if (e.code === 'ENOENT') {
          throw new DatabaseNotFoundError(
            this.dbPath,
            missingDatabaseInstructions(this.dbPath, 'it disappeared while the bridge was running'),
          );
        }
        if (isPermissionFailure(`${e.code ?? ''} ${e.message}`)) {
          throw new FullDiskAccessError(this.dbPath, fullDiskAccessInstructions(this.dbPath));
        }
        throw err;
      }
    }
    return dest;
  }
}

function run(cmd: string, args: string[], dbPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return reject(new Error(`${cmd} is not on this machine. macOS ships it; a stripped or non-macOS system does not.`));
      }
      const detail = `${stderr || ''}${(err as Error).message || ''}`;
      if (isPermissionFailure(detail)) {
        return reject(new FullDiskAccessError(dbPath, fullDiskAccessInstructions(dbPath)));
      }
      return reject(new Error(detail.trim() || 'sqlite3 failed'));
    });
  });
}
