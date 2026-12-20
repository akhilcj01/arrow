/**
 * Self-test for the parts of the bridge that are hard to eyeball and expensive to
 * get wrong: the Apple-epoch conversion, the AppleScript escaping, the allowlist
 * comparison, and the message splitter.
 *
 * The STOP section is the one part that reaches the network, because `respond()` does
 * now; it passes either way, since an unreachable source is answered with a sentence.
 * The AppleScript checks do shell out to the real
 * /usr/bin/osascript, because "I think this escaping is right" is not the same
 * claim as "the actual AppleScript parser round-trips it" — but they only ever
 * evaluate a bare string literal. No `tell application`, no Messages, no sends.
 *
 *   npm run imessage:check
 */

import { execFileSync } from 'node:child_process';

import {
  APPLE_EPOCH_MS,
  appleDateToDate,
  decodeAttributedBody,
  normalizeHandle,
} from './chatdb';
import { respond } from './conversation';
import { escapeAppleScript, splitForMessaging } from './send';
import { SessionStore } from './session';

let failures = 0;
let checks = 0;

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

function eq(name: string, got: unknown, want: unknown): void {
  const ok = Object.is(got, want);
  check(name, ok, ok ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
}

function section(title: string): void {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------------------
// Apple epoch
// ---------------------------------------------------------------------------
//
// message.date counts from 2001-01-01T00:00:00Z, in seconds on macOS <= 10.12 and
// in nanoseconds on everything since. Both units live in the same database. Every
// pair below is the SAME instant written both ways, so the conversion has to land
// on the same ISO string from either.

section('Apple epoch — seconds and nanoseconds, same instant');

const EPOCH_CASES: { iso: string; seconds: number; nanos: number }[] = [
  { iso: '2001-01-02T00:00:00.000Z', seconds: 86_400, nanos: 86_400_000_000_000 },
  { iso: '2016-06-01T09:30:00.000Z', seconds: 486_466_200, nanos: 486_466_200_000_000_000 },
  { iso: '2024-03-05T18:42:11.000Z', seconds: 731_356_931, nanos: 731_356_931_000_000_000 },
  { iso: '2025-12-31T23:59:59.000Z', seconds: 788_918_399, nanos: 788_918_399_000_000_000 },
];

eq('the epoch constant is 2001-01-01T00:00:00Z', new Date(APPLE_EPOCH_MS).toISOString(), '2001-01-01T00:00:00.000Z');

for (const c of EPOCH_CASES) {
  eq(`seconds  ${c.seconds}`, appleDateToDate(c.seconds).toISOString(), c.iso);
  eq(`nanos    ${c.nanos}`, appleDateToDate(c.nanos).toISOString(), c.iso);
}

// Where the 1e12 magnitude test actually sits, stated rather than assumed.
// Below the line, a nanosecond value is misread as seconds. That range is
// 2001-01-01T00:00:00Z to 00:16:40Z — sixteen minutes in which no iMessage was
// ever sent, since iMessage shipped in 2011. Above it, every real value is
// unambiguous in both directions, which is what the four pairs above prove.
eq('the first ambiguous nanosecond instant', new Date(1e12 / 1e6 + APPLE_EPOCH_MS).toISOString(),
   '2001-01-01T00:16:40.000Z');
eq('below the line, nanoseconds are read as seconds (documented, harmless)',
   appleDateToDate(1_000_000_000).toISOString(), '2032-09-09T01:46:40.000Z');
eq('a seconds timestamp stays under the line until the year 33689',
   appleDateToDate(3_124_137_600).toISOString(), '2100-01-01T00:00:00.000Z');

eq('null-ish date is not read as 2001', appleDateToDate(0).getTime(), 0);
eq('NaN date is not read as 2001', appleDateToDate(Number.NaN).getTime(), 0);

// Precision: a nanosecond timestamp is bigger than Number.MAX_SAFE_INTEGER, so
// confirm the rounding error stays far below one second.
const drift = Math.abs(appleDateToDate(731_356_931_000_000_000).getTime() - (731_356_931_000 + APPLE_EPOCH_MS));
check('nanosecond precision loss is sub-millisecond', drift < 1, `drift ${drift} ms`);

// ---------------------------------------------------------------------------
// AppleScript escaping
// ---------------------------------------------------------------------------

section('AppleScript escaping — round-tripped through the real parser');

const NASTY: { name: string; text: string }[] = [
  { name: 'double quotes', text: 'He said "hi" then left' },
  { name: 'backslashes', text: 'back\\slash and C:\\temp\\x' },
  { name: 'newline', text: 'line one\nline two' },
  { name: 'dollar signs', text: 'that is $9.99, not $HOME' },
  { name: 'shell metacharacters', text: '`whoami` $(id) & | ; > <' },
  { name: 'tab and carriage return', text: 'tab\there\rcr' },
  { name: 'all of it at once', text: 'combo "\\" $x\n\ttail' },
  { name: 'script injection attempt', text: '" & (do shell script "echo pwned") & "' },
  { name: 'terminator injection attempt', text: 'x" \nend tell\ndo shell script "echo pwned' },
];

if (process.platform === 'darwin') {
  for (const c of NASTY) {
    const literal = `"${escapeAppleScript(c.text)}"`;
    let out: string;
    try {
      // A bare literal. Nothing is told to do anything.
      out = execFileSync('/usr/bin/osascript', ['-e', `return ${literal}`], { encoding: 'utf8' });
    } catch (err) {
      check(c.name, false, `osascript rejected the literal: ${(err as Error).message.split('\n')[0]}`);
      continue;
    }
    // osascript appends one newline to the result it prints.
    const got = out.replace(/\n$/, '');
    const ok = got === c.text;
    check(c.name, ok, ok ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(c.text)}`);
  }
} else {
  console.log('  skip  not macOS — osascript round-trip needs the real parser');
}

// Structural checks that hold everywhere.
eq('backslashes are escaped before quotes, not after', escapeAppleScript('\\"'), '\\\\\\"');
eq('a literal newline never survives into the script', escapeAppleScript('a\nb').includes('\n'), false);
check('an unescaped quote cannot appear in the output',
  !/(^|[^\\])"/.test(escapeAppleScript('" & beep & "')));

// ---------------------------------------------------------------------------
// Allowlist comparison
// ---------------------------------------------------------------------------

section('Allowlist — the whole safety model is this comparison');

const SAME = ['+15555550123', '15555550123', '5555550123', '(555) 555-0123', '555.555.0123', '+1 555 555 0123'];
const first = normalizeHandle(SAME[0]);
for (const h of SAME) eq(`${h} matches`, normalizeHandle(h), first);

eq('a different number does not match', normalizeHandle('+15555559999') === first, false);
eq('email lowercases', normalizeHandle('  You@Example.COM '), 'you@example.com');
eq('a different email does not match', normalizeHandle('other@example.com') === 'you@example.com', false);
eq('empty stays empty, so it can be filtered out', normalizeHandle('   '), '');

// ---------------------------------------------------------------------------
// attributedBody
// ---------------------------------------------------------------------------

section('attributedBody — the body Messages hides in an NSArchiver blob');

/** Minimal streamtyped blob with the shape the decoder keys off. */
function fakeBlob(text: string): string {
  const body = Buffer.from(text, 'utf8');
  let header: Buffer;
  if (body.length < 0x80) {
    header = Buffer.from([0x2b, body.length]);
  } else {
    const n = Buffer.alloc(2);
    n.writeUInt16LE(body.length);
    header = Buffer.concat([Buffer.from([0x2b, 0x81]), n]);
  }
  return Buffer.concat([
    Buffer.from('\x04\x0bstreamtyped\x81\xe8\x03\x84\x01\x40\x84\x84\x84', 'latin1'),
    Buffer.from('NSString', 'latin1'),
    Buffer.from('\x01\x94\x84\x01', 'latin1'),
    header,
    body,
  ]).toString('hex');
}

eq('short body', decodeAttributedBody(fakeBlob('aa batteries')), 'aa batteries');
eq('body with emoji', decodeAttributedBody(fakeBlob('tylenol 😵 fast')), 'tylenol 😵 fast');
const long = 'hdmi cable '.repeat(30).trim();
eq('body over 127 bytes uses the 2-byte length', decodeAttributedBody(fakeBlob(long)), long);
eq('attachment placeholder becomes a space', decodeAttributedBody(fakeBlob('\uFFFCaa batteries')), 'aa batteries');
eq('no blob is not a crash', decodeAttributedBody(null), null);
eq('garbage is not a crash', decodeAttributedBody('zzzz'), null);

// ---------------------------------------------------------------------------
// Splitting
// ---------------------------------------------------------------------------

section('Message splitting — every part has to fit in one text');

const LONG_ANSWER = Array.from({ length: 12 }, (_, i) =>
  `${i + 1}. Store ${i + 1} — Somewhere\n   $10.49 · aisle W9 · in stock\n   1.2 mi · 14 min door to door`,
).join('\n\n');

for (const limit of [200, 400, 1200]) {
  const parts = splitForMessaging(LONG_ANSWER, limit);
  check(`limit ${limit}: no part is over the limit`, parts.every((p) => p.length <= limit),
    `longest ${Math.max(...parts.map((p) => p.length))}`);
  check(`limit ${limit}: nothing is dropped`,
    parts.join(' ').replace(/\s+/g, ' ') === LONG_ANSWER.replace(/\s+/g, ' '));
}
eq('a short answer stays one message', splitForMessaging('CVS — aisle 5, $10.49.', 1200).length, 1);
eq('an empty answer sends nothing at all', splitForMessaging('   ', 1200).length, 0);
check('a single unbroken run longer than the limit still fits',
  splitForMessaging('x'.repeat(3000), 500).every((p) => p.length <= 500));

// ---------------------------------------------------------------------------
// STOP
// ---------------------------------------------------------------------------

async function stopSection(): Promise<void> {
  section('STOP — enforced in the shared path, not in one caller');

  const store = new SessionStore();
  const session = store.get('+15555550123');
  const cfg = { origin: { lat: 47.6101, lng: -122.3344 } };

  // `respond()` is async now and reaches the network for an answer. The mute gate is
  // still what is under test, and it is checked ahead of any lookup, so this section
  // gives the same verdict with the wire unplugged: a source that will not answer
  // becomes a sentence, and a sentence is still a string.
  check('answers before STOP', typeof (await respond(session, cfg, 'aa batteries', store)) === 'string');
  check('STOP is acknowledged once', typeof (await respond(session, cfg, 'STOP', store)) === 'string');
  eq('silent after STOP', await respond(session, cfg, 'aa batteries', store), null);
  eq('a message that merely begins with "start" does not reopen the channel',
    await respond(session, cfg, 'start looking for aa batteries', store), null);
  check('exactly START reopens it', typeof (await respond(session, cfg, 'START', store)) === 'string');
  check('answers again after START', typeof (await respond(session, cfg, 'aa batteries', store)) === 'string');
}

// ---------------------------------------------------------------------------

void stopSection().then(() => {
  console.log();
  console.log(failures ? `${failures} of ${checks} checks FAILED` : `all ${checks} checks passed`);
  if (failures) process.exitCode = 1;
});
