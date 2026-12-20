/**
 * Sending replies through Messages.app via osascript.
 *
 * Two things matter here.
 *
 * 1. Injection. The message text is attacker-controlled — it is whatever a human
 *    typed at us, quotes and backslashes and all. So the real send path never
 *    interpolates text into the script at all: osascript hands trailing argv to
 *    the `on run argv` handler as opaque strings, which is unforgeable.
 *    `escapeAppleScript` exists for the inline form used in dry-run previews and
 *    it does the backslash-then-quote escaping properly, in that order. `npm run
 *    imessage:check` round-trips it through the real parser to prove that.
 *
 * 2. Services. A handle might be reachable over iMessage, over SMS relay, or
 *    only through the existing thread. Try them in order and report which won.
 */

import { execFile } from 'node:child_process';

const OSASCRIPT = '/usr/bin/osascript';

export type ServicePreference = 'auto' | 'imessage' | 'sms';

export type SendResult = {
  ok: boolean;
  /** Which service actually carried it: "iMessage", "SMS", "chat", "buddy". */
  via: string;
  error?: string;
};

/**
 * Escape a string for use as an AppleScript double-quoted literal.
 *
 * Order is load-bearing: backslashes first, then quotes, then the control
 * characters that are themselves written with a backslash. Doing it the other
 * way round double-escapes everything. A literal newline also cannot appear
 * inside an AppleScript string at all, so it becomes \\n.
 */
export function escapeAppleScript(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

/**
 * The literal script an operator would run by hand, for `--verbose` dry-run previews
 * only. Nothing executes this: the live path is SEND_LINES below, which takes the
 * text as argv and never interpolates it. Escaping is verified against the real
 * osascript parser in selftest.ts, including quote- and terminator-injection attempts.
 */
export function buildInlineScript(address: string, text: string): string {
  return [
    'tell application "Messages"',
    `  set svc to 1st service whose service type = iMessage`,
    `  send "${escapeAppleScript(text)}" to buddy "${escapeAppleScript(address)}" of svc`,
    'end tell',
  ].join('\n');
}

/**
 * argv: 1 = address, 2 = message text, 3 = service preference.
 * Every branch is wrapped in `try` so a missing SMS relay or an unknown buddy
 * falls through to the next option instead of aborting the send.
 */
const SEND_LINES = [
  'on run argv',
  '  set targetAddress to item 1 of argv',
  '  set messageText to item 2 of argv',
  '  set preferred to item 3 of argv',
  '  tell application "Messages"',
  '    if preferred is not "sms" then',
  '      try',
  '        set svc to 1st service whose service type = iMessage',
  '        send messageText to buddy targetAddress of svc',
  '        return "iMessage"',
  '      end try',
  '    end if',
  '    if preferred is not "imessage" then',
  '      try',
  '        set svc to 1st service whose service type = SMS',
  '        send messageText to buddy targetAddress of svc',
  '        return "SMS"',
  '      end try',
  '    end if',
  '    try',
  '      set oneToOne to 1st chat whose id contains targetAddress and (count of participants) is 1',
  '      send messageText to oneToOne',
  '      return "chat"',
  '    end try',
  '    try',
  '      send messageText to buddy targetAddress',
  '      return "buddy"',
  '    end try',
  '  end tell',
  '  error "Messages could not reach " & targetAddress & " on any service."',
  'end run',
];

/** macOS Automation permission, which is separate from Full Disk Access. */
export function automationInstructions(): string {
  return [
    'Messages refused the AppleScript. That is the Automation permission, not Full Disk Access.',
    '',
    '  1. Open System Settings.',
    '  2. Privacy & Security  >  Automation.',
    '  3. Find the terminal you are running this in (Terminal, iTerm, Ghostty, VS Code).',
    '  4. Turn ON its "Messages" toggle.',
    '',
    'If the app is not listed yet, run the bridge with --live once and approve the prompt',
    'macOS shows. If you dismissed that prompt, reset it with:',
    '',
    '  tccutil reset AppleEvents',
    '',
    'then quit and reopen the terminal.',
  ].join('\n');
}

export type SendOptions = {
  /** When true, nothing leaves the machine. */
  dryRun: boolean;
  service?: ServicePreference;
  /** Log sink; every attempt is reported through this. */
  log?: (line: string) => void;
};

export async function sendMessage(
  address: string,
  text: string,
  opts: SendOptions,
): Promise<SendResult> {
  if (!address.trim()) return { ok: false, via: 'none', error: 'empty address' };
  if (!text.trim()) return { ok: false, via: 'none', error: 'empty message' };

  if (opts.dryRun) return { ok: true, via: 'dry-run' };

  const args: string[] = [];
  for (const line of SEND_LINES) args.push('-e', line);
  args.push('--', address, text, opts.service ?? 'auto');

  try {
    const out = await run(OSASCRIPT, args);
    return { ok: true, via: out.trim() || 'unknown' };
  } catch (err) {
    const message = (err as Error).message;
    if (/-1743|not authori[sz]ed to send apple events|assistive access/i.test(message)) {
      return { ok: false, via: 'none', error: `${message}\n\n${automationInstructions()}` };
    }
    return { ok: false, via: 'none', error: message };
  }
}

// ---------------------------------------------------------------------------
// Length
// ---------------------------------------------------------------------------

/**
 * Long answers get broken on paragraph boundaries so each message is a complete
 * thought — a store block never gets sliced in half across two bubbles.
 * Falls back to line breaks, then to a hard cut at the last space.
 */
export function splitForMessaging(text: string, limit = 1200): string[] {
  const body = text.trim();
  if (!body) return [];
  if (body.length <= limit) return [body];

  const out: string[] = [];
  let current = '';

  const flush = () => {
    if (current.trim()) out.push(current.trim());
    current = '';
  };

  for (const para of body.split(/\n{2,}/)) {
    for (const piece of fitParagraph(para, limit)) {
      const joined = current ? `${current}\n\n${piece}` : piece;
      if (joined.length <= limit) {
        current = joined;
      } else {
        flush();
        current = piece;
      }
    }
  }
  flush();
  return out;
}

function fitParagraph(para: string, limit: number): string[] {
  if (para.length <= limit) return [para];

  const out: string[] = [];
  let current = '';
  for (const line of para.split('\n')) {
    const joined = current ? `${current}\n${line}` : line;
    if (joined.length <= limit) {
      current = joined;
      continue;
    }
    if (current) out.push(current);
    current = '';
    if (line.length <= limit) {
      current = line;
    } else {
      out.push(...hardWrap(line, limit));
    }
  }
  if (current) out.push(current);
  return out;
}

function hardWrap(line: string, limit: number): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > limit) {
    const slice = rest.slice(0, limit);
    const cut = slice.lastIndexOf(' ');
    const at = cut > limit * 0.6 ? cut : limit;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// ---------------------------------------------------------------------------

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      reject(new Error(`${stderr || ''}${(err as Error).message || ''}`.trim() || 'osascript failed'));
    });
  });
}
