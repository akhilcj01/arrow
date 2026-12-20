/**
 * One turn of a text conversation.
 *
 * This module is the seam the whole "you can just text it" claim rests on.
 * `bridge.ts` (real texts, real chat.db) and `demo.ts` (no database, no sending)
 * both call `respond()`, and `respond()` calls the same `ask()` and
 * `replyToText()` the web app calls. There is no second brain, and there is no
 * path that only the demo exercises.
 *
 * Nothing here talks to Messages or to the filesystem. It does talk to the network,
 * because `ask()` does: the shop index, road routing and the retailer feeds all live
 * off this machine now. Give it a session and a string, get a string back.
 */

import { ask, replyToText, type Reply } from '../src/lib/assistant';
import { routeInStore, StoreIndexUnavailable } from '../src/lib/engine';
import { feet, isAisleCode, walkTime } from '../src/lib/format';
import type { Coords, InStoreRoute, RankMode, StoreOption } from '../src/lib/types';

import { HELP_TEXT, parseCommand, SessionStore, type Session } from './session';

/** The only configuration a turn actually needs. `Config` in bridge.ts satisfies it. */
export type ConversationConfig = {
  origin: Coords;
};

// ---------------------------------------------------------------------------
// Directions, rendered for a channel with no screen
// ---------------------------------------------------------------------------

export function renderDirections(option: StoreOption, route: InStoreRoute): string {
  const out: string[] = [option.store.name, option.store.address, ''];

  // Steps already carry their own distance in the text — pathfinding wrote them
  // that way for the map's step list, and re-appending feet() double-states it.
  let n = 1;
  for (const leg of route.legs) {
    // Same rule as every other surface: only a sign code gets the word "aisle" in
    // front of it. A department heading is just its own name.
    out.push(
      leg.aisle ? (isAisleCode(leg.aisle) ? `Aisle ${leg.aisle}` : leg.aisle) : leg.label,
    );
    for (const step of leg.steps) {
      out.push(`${String(n).padStart(2, ' ')}. ${step.text}`);
      n += 1;
    }
    out.push('');
  }

  out.push(`${feet(route.meters)} inside, ${walkTime(route.seconds)}.`);

  // On screen the plan carries a "this floorplan is modelled" note under it. A text has
  // no room for a tag, so the hedge has to be a sentence — otherwise "Aisle 5" reads as
  // a fact somebody checked.
  const stocked = option.items.filter((i) => i.inventory && i.stock !== 'out');
  if (stocked.length && !stocked.every((i) => i.inventory!.aisleIsReal)) {
    out.push('Aisle numbers here are our best guess — the sign hanging over the aisle wins.');
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// Session memory
// ---------------------------------------------------------------------------

/** Fold the answer back into session memory so follow-ups have something to point at. */
function remember(session: Session, replies: Reply[]): void {
  const results = replies.find((r): r is Extract<Reply, { kind: 'results' }> => r.kind === 'results');
  if (results) {
    session.lastResults = results.options;
    session.lastProductIds = results.productIds;
    session.lastMode = results.mode;
    session.pendingClarify = null;
  }

  const clarify = replies.find((r): r is Extract<Reply, { kind: 'clarify' }> => r.kind === 'clarify');
  session.pendingClarify = clarify
    ? { term: clarify.term, options: clarify.options, carryIds: clarify.carryIds }
    : session.pendingClarify;
}

async function answerQuery(
  session: Session,
  cfg: ConversationConfig,
  input: { text?: string; productIds?: string[]; mode?: RankMode },
): Promise<string> {
  const replies = await ask({
    text: input.text,
    productIds: input.productIds,
    origin: cfg.origin,
    mode: input.mode,
  });
  remember(session, replies);
  return replyToText(replies, { limit: 3 });
}

async function directionsFor(
  session: Session,
  cfg: ConversationConfig,
  index: number,
): Promise<string> {
  if (!session.lastResults.length) {
    return 'No stores on the board yet. Tell me what you need first.';
  }
  const option = session.lastResults[index - 1];
  if (!option) {
    return `I only listed ${session.lastResults.length}. Try DIR 1${session.lastResults.length > 1 ? ` through DIR ${session.lastResults.length}` : ''}.`;
  }
  const planned = await routeInStore(cfg.origin, option.store.id, session.lastProductIds);
  if (!planned) {
    return `${option.store.name} does not have a shelf location for that right now.`;
  }
  return renderDirections(option, planned.route);
}

// ---------------------------------------------------------------------------
// The turn
// ---------------------------------------------------------------------------

/**
 * Turn one inbound text into the text we would send back, or null for silence.
 *
 * Async since the brain became async — every answer is a live shop lookup now. A source
 * that will not answer becomes a sentence, not a stack trace: the bridge is a text
 * conversation and silence would read as the app ignoring you.
 */
export async function respond(
  session: Session,
  cfg: ConversationConfig,
  text: string,
  store: SessionStore,
): Promise<string | null> {
  try {
    return await turn(session, cfg, text, store);
  } catch (error) {
    if (error instanceof StoreIndexUnavailable) {
      return `I could not reach the shop map just now (${error.source}). Try again in a minute.`;
    }
    throw error;
  }
}

async function turn(
  session: Session,
  cfg: ConversationConfig,
  text: string,
  store: SessionStore,
): Promise<string | null> {
  const command = parseCommand(text);

  // The opt-out is enforced here, in the shared path, not in the caller. Someone
  // who sent STOP hears nothing back until they send exactly START — and "START"
  // has to mean what parseCommand says it means, so a message that merely begins
  // with the word cannot be used to talk to a muted handle.
  if (store.isMuted(session.handle) && command.kind !== 'start') return null;

  switch (command.kind) {
    case 'help':
      return HELP_TEXT;

    case 'reset':
      store.reset(session.handle);
      return 'Cleared. What do you need?';

    case 'stop':
      store.mute(session.handle);
      return 'Done. I will not text you again unless you send START.';

    case 'start':
      store.unmute(session.handle);
      return 'Back on. What do you need?';

    case 'directions':
      return directionsFor(session, cfg, command.index);

    case 'rank': {
      if (!session.lastProductIds.length) {
        return 'Nothing to re-rank yet. Tell me what you need first.';
      }
      return answerQuery(session, cfg, { productIds: session.lastProductIds, mode: command.mode });
    }

    case 'number': {
      const pending = session.pendingClarify;
      if (pending) {
        const chosen = pending.options[command.value - 1];
        if (!chosen) return `Pick 1 through ${pending.options.length}.`;
        session.pendingClarify = null;
        return answerQuery(session, cfg, {
          productIds: [...pending.carryIds, chosen.id],
          mode: session.lastMode,
        });
      }
      // No question outstanding, but a board on screen: a bare number after a
      // list of stores means "that one".
      if (session.lastResults.length) return directionsFor(session, cfg, command.value);
      return 'Tell me what you need and I will check what is on the shelf near you.';
    }

    case 'query':
      return answerQuery(session, cfg, { text: command.text });
  }
}
