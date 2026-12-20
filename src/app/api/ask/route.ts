import { NextResponse } from 'next/server';
import { ask, type AskInput } from '@/lib/assistant';
import { StoreIndexUnavailable } from '@/lib/engine';
import { FALLBACK_ORIGIN } from '@/lib/stores';
import type { RankMode } from '@/lib/types';

/**
 * POST { text?, productIds?, origin, mode?, now? } → { replies, origin }
 *
 * Everything under `ask()` is a network call now, so this route has two failure shapes
 * and they mean different things:
 *
 *   503 + `source` — a named source would not answer. There is nothing to show and the
 *                    UI says which source is down. It does NOT show an empty shelf.
 *   500            — our bug.
 *
 * `{ replies: [...] }` with an empty results list is the third, honest answer: the shops
 * answered and none of them has it.
 */

export const runtime = 'nodejs';
/** Every answer is scoped to a coordinate and a clock. Nothing here is cacheable. */
export const dynamic = 'force-dynamic';
/** Shop-index failover can take longer than a default platform cap. */
export const maxDuration = 30;

const MODES: RankMode[] = ['fastest', 'cheapest', 'closest'];

export async function POST(request: Request) {
  let body: Partial<AskInput> & { mode?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  const origin =
    body.origin && Number.isFinite(body.origin.lat) && Number.isFinite(body.origin.lng)
      ? body.origin
      : FALLBACK_ORIGIN;

  const mode = MODES.includes(body.mode as RankMode) ? (body.mode as RankMode) : undefined;

  try {
    const replies = await ask({
      text: typeof body.text === 'string' ? body.text.slice(0, 400) : undefined,
      productIds: Array.isArray(body.productIds) ? body.productIds.slice(0, 12) : undefined,
      origin,
      mode,
      now: body.now,
    });
    return NextResponse.json({ replies, origin });
  } catch (error) {
    if (error instanceof StoreIndexUnavailable) {
      console.warn('[ask] store index unavailable —', error.message);
      return NextResponse.json(
        { error: error.message, source: error.source, origin },
        { status: 503 },
      );
    }
    console.error('[ask]', error);
    return NextResponse.json({ error: 'Could not work that one out.' }, { status: 500 });
  }
}
