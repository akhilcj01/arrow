/**
 * Arrow over iMessage, without iMessage.
 *
 * Runs a scripted conversation through `respond()` — the exact function
 * `bridge.ts` calls for every real inbound text, which in turn calls the exact
 * `ask()` / `replyToText()` the web app calls — and prints what would go out.
 *
 * No chat.db. No osascript. No Full Disk Access. Nothing is sent, and there is
 * no code path in here that the real bridge does not also take. It does reach the
 * network — the shops are real shops from OpenStreetMap and the drive times are
 * real road routes — so the answers below are the answers a texter would get.
 * This is the thing to run when someone says "show me".
 *
 *   npm run imessage:demo
 *   npm run imessage:demo -- "aa batteries" "cheapest"
 */

import { FALLBACK_ORIGIN } from '../src/lib/stores';

import { respond, type ConversationConfig } from './conversation';
import { splitForMessaging } from './send';
import { SessionStore } from './session';

/** Matches the bridge's default. Downtown Seattle; the shops are whatever OSM has around it. */
const CONFIG: ConversationConfig = { origin: FALLBACK_ORIGIN };

/** The bridge's default maxCharsPerMessage, so the split shown here is the real one. */
const MAX_CHARS = 1200;

/**
 * A conversation that exercises every branch a texter can reach: a plain lookup,
 * disambiguation by number, in-store directions, a re-rank, a multi-item run, a
 * miss, and the opt-out.
 */
const SCRIPT = [
  'aa batteries',
  'phone charger',
  '3',
  'dir 2',
  'cheapest',
  'hdmi cable and a birthday card',
  'a live goat',
  'help',
  'stop',
  'aa batteries',
  'start',
];

const GUTTER = 11;
const label = (who: string, sigil: string) => `${who.padEnd(GUTTER - 2)}${sigil} `;
const indent = ' '.repeat(GUTTER);

function rule(char = '─'): string {
  return char.repeat(64);
}

async function main(): Promise<void> {
  const turns = process.argv.slice(2).filter((a) => a.trim().length > 0);
  const script = turns.length ? turns : SCRIPT;

  const store = new SessionStore();
  const session = store.get('demo');

  console.log();
  console.log('  Arrow / iMessage — scripted demo');
  console.log(`  ${rule('-')}`);
  console.log('  brain       src/lib/assistant.ts  ask() + replyToText()');
  console.log('  turn        imessage/conversation.ts  respond()  — same call the bridge makes');
  console.log(`  origin      ${CONFIG.origin.lat.toFixed(4)}, ${CONFIG.origin.lng.toFixed(4)}`);
  console.log('  sources     OpenStreetMap + OSRM, live — real shops, no invented ones');
  console.log('  database    none — this script never opens chat.db');
  console.log('  sending     none — this script never launches osascript');
  console.log(`  ${rule('-')}`);
  console.log();

  for (const turn of script) {
    console.log(`${label('you', '›')}${turn}`);
    console.log();

    const answer = await respond(session, CONFIG, turn, store);
    if (answer === null) {
      console.log(`${label('arrow', '‹')}(silence)`);
      console.log();
      continue;
    }

    // The real bridge sends these parts, not the whole string. Show the seams.
    const parts = splitForMessaging(answer, MAX_CHARS).slice(0, 4);
    parts.forEach((part, i) => {
      const tag = parts.length > 1 ? ` (${i + 1}/${parts.length})` : '';
      part.split('\n').forEach((line, j) => {
        const prefix = j === 0 ? label('arrow', '‹') : indent;
        // A blank line in the reply stays blank — no gutter of trailing spaces.
        console.log(line ? `${prefix}${line}` : '');
      });
      console.log(`${indent}— ${part.length} chars${tag}`);
      console.log();
    });
  }

  console.log(`  ${rule('-')}`);
  console.log(`  ${script.length} turns. Nothing was read from disk and nothing was sent.`);
  console.log('  Grant Full Disk Access and run `npm run imessage` to do this over real texts.');
  console.log();
}

void main();
