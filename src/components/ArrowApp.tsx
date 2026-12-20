'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Disambiguation } from '@/components/Disambiguation';
import { EmptyState } from '@/components/EmptyState';
import { MODE_LABEL, ResultList, ResultSkeleton } from '@/components/ResultList';
import { SearchField } from '@/components/SearchField';
import { StoreDetail } from '@/components/StoreDetail';
import type { Reply } from '@/lib/assistant';
import type { Coords, RankMode, StoreOption } from '@/lib/types';

/**
 * Arrow: a search surface, not a conversation.
 *
 * The old build was a chat transcript, which asks a person in a car park to scroll past
 * three dead answers to reach the live one. A search replaces its own result instead:
 * one field, one answer, and nothing behind it to scroll through.
 *
 * All of the state lives here. Everything below is presentational and reports intent up.
 */

type Phase = 'idle' | 'searching' | 'answer' | 'failed';

type LocationState = 'locating' | 'precise' | 'denied' | 'unavailable';

type Failure = { eyebrow: string; title: string; body: string };

type AskResponse = {
  replies?: Reply[];
  /** The route echoes the origin it actually used, which is how we learn the fallback. */
  origin?: Coords;
  error?: string;
  /** Set when a named adapter is what failed, e.g. "OpenStreetMap". */
  source?: string;
};

type ResultsReply = Extract<Reply, { kind: 'results' }>;
type ClarifyReply = Extract<Reply, { kind: 'clarify' }>;
type EmptyReply = Extract<Reply, { kind: 'empty' }>;

const RECENTS_KEY = 'aisle.recents.v1';
const MAX_RECENTS = 8;

/**
 * Cold-start examples. Deliberately a copy of `SUGGESTIONS` in `src/lib/search.ts`
 * rather than an import: that module reaches the whole catalog and the Open Food Facts
 * adapter, and a first paint does not need either in the browser bundle. Every later
 * suggestion list comes off the API reply, which is the live one.
 */
const EXAMPLES = ['phone charger', 'AA batteries', 'bag of ice', 'Tylenol', 'birthday card'];

/** Capability, not state: nothing changes it after the first client render. */
const noopSubscribe = () => () => {};

/**
 * Read once, synchronously, so nothing has to be set from an effect. Recents are never
 * in the first paint — the list only opens on focus — so reading storage during the
 * initial client render cannot disagree with the server's markup.
 */
function readRecents(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENTS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((r): r is string => typeof r === 'string').slice(0, MAX_RECENTS);
  } catch {
    // Private mode, or a browser with storage switched off. Recents are a convenience.
    return [];
  }
}

function find<K extends Reply['kind']>(replies: Reply[], kind: K) {
  return replies.find((r): r is Extract<Reply, { kind: K }> => r.kind === kind);
}

export function ArrowApp() {
  const [query, setQuery] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [replies, setReplies] = useState<Reply[]>([]);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [mode, setMode] = useState<RankMode>('fastest');
  const [reranking, setReranking] = useState(false);
  const [recents, setRecents] = useState<string[]>(readRecents);
  const [openStoreId, setOpenStoreId] = useState<string | null>(null);

  /** Null until either the browser or the API tells us where we are. */
  const [origin, setOrigin] = useState<Coords | null>(null);
  const [fix, setFix] = useState<LocationState>('locating');

  /** Last resolved products, so a re-sort does not have to re-parse the sentence. */
  const [productIds, setProductIds] = useState<string[]>([]);

  const requestRef = useRef(0);
  /** What the last ask actually sent, so "Try again" repeats it rather than guessing. */
  const lastAskRef = useRef<{ text?: string; productIds?: string[] } | null>(null);

  const canLocate = useSyncExternalStore(
    noopSubscribe,
    () => 'geolocation' in navigator,
    () => true,
  );
  const location: LocationState = canLocate ? fix : 'unavailable';

  /** Asking the browser where we are. Every state change lands in a callback, later. */
  const requestPosition = useCallback(() => {
    if (!canLocate) return;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setOrigin({ lat: position.coords.latitude, lng: position.coords.longitude });
        setFix('precise');
      },
      () => setFix('denied'),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 300_000 },
    );
  }, [canLocate]);

  /** The retry: a person pressed it, so it may show that something is happening. */
  const locate = useCallback(() => {
    setFix('locating');
    requestPosition();
  }, [requestPosition]);

  useEffect(() => requestPosition(), [requestPosition]);

  useEffect(() => {
    try {
      window.localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
    } catch {
      // As above.
    }
  }, [recents]);

  const runAsk = useCallback(
    async (payload: {
      text?: string;
      productIds?: string[];
      mode?: RankMode;
      /** Re-sorting something already on screen: keep the list, dim it, do not blank it. */
      rerank?: boolean;
    }) => {
      const id = ++requestRef.current;
      lastAskRef.current = { text: payload.text, productIds: payload.productIds };
      if (payload.rerank) setReranking(true);
      else setPhase('searching');

      try {
        const response = await fetch('/api/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: payload.text,
            productIds: payload.productIds,
            origin: origin ?? undefined,
            mode: payload.mode ?? mode,
          }),
        });
        const data: AskResponse = await response.json();
        if (requestRef.current !== id) return;

        if (!data.replies) {
          setFailure(failureFrom(data));
          setPhase('failed');
          return;
        }

        // The API answers with the origin it used, so a browser that refused to share
        // location still knows what the numbers on screen were measured from.
        if (data.origin) setOrigin((previous) => previous ?? data.origin ?? null);

        const results = find(data.replies, 'results');
        if (results) {
          setProductIds(results.productIds);
          setMode(results.mode);
        }
        setReplies(data.replies);
        setFailure(null);
        setPhase('answer');
      } catch {
        if (requestRef.current !== id) return;
        setFailure({
          eyebrow: 'No connection',
          title: 'Your phone could not reach Arrow.',
          body: 'Nothing was checked, so nothing on screen is out of date. Try again when you have signal.',
        });
        setPhase('failed');
      } finally {
        if (requestRef.current === id) setReranking(false);
      }
    },
    [mode, origin],
  );

  const search = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      setQuery(clean);
      setRecents((previous) => [
        clean,
        ...previous.filter((r) => r.toLowerCase() !== clean.toLowerCase()),
      ].slice(0, MAX_RECENTS));
      void runAsk({ text: clean });
    },
    [runAsk],
  );

  const pick = useCallback(
    (ids: string[]) => {
      void runAsk({ productIds: ids });
    },
    [runAsk],
  );

  const changeMode = useCallback(
    (next: RankMode) => {
      if (next === mode) return;
      setMode(next);
      if (productIds.length) void runAsk({ productIds, mode: next, rerank: true });
      else if (query.trim()) void runAsk({ text: query.trim(), mode: next, rerank: true });
    },
    [mode, productIds, query, runAsk],
  );

  const results = phase === 'answer' ? find(replies, 'results') : undefined;
  const clarify = phase === 'answer' ? find(replies, 'clarify') : undefined;
  const empty = phase === 'answer' ? find(replies, 'empty') : undefined;
  const notes = phase === 'answer' ? replies.filter((r) => r.kind === 'say').map((r) => r.text) : [];
  /**
   * With a list underneath it, the last thing said is the answer and anything before it
   * is an aside about the query ("skipping X"). With no list — a disambiguation, say —
   * there is no answer yet, so every line is an aside.
   */
  const lead = results && notes.length ? notes[notes.length - 1] : '';
  const asides = results ? notes.slice(0, -1) : notes;

  const openStore = useMemo(
    () => results?.options.find((o) => o.store.id === openStoreId) ?? null,
    [results, openStoreId],
  );

  const closeStore = useCallback(() => setOpenStoreId(null), []);

  return (
    <div className="min-h-dvh bg-canvas">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announce(phase, results, clarify, empty, failure)}
      </p>

      <header className="sticky top-0 z-20 border-b border-separator bg-canvas">
        <div className="mx-auto flex w-full max-w-[40rem] flex-col gap-2 px-4 pt-3 pb-3">
          <div className="flex items-baseline justify-between gap-3">
            <h1 className="t-title text-label">Arrow</h1>
            <LocationLine state={location} onRetry={locate} />
          </div>

          <SearchField
            value={query}
            onChange={setQuery}
            onSubmit={search}
            busy={phase === 'searching'}
            recents={recents}
            onRecent={search}
          />
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[40rem] flex-col gap-4 px-4 pt-5 pb-24">
        {phase === 'idle' && (
          <EmptyState
            size="lg"
            eyebrow="On the shelf, near you"
            title="Find what a shop near you actually has in stock."
            body="Say what you need. Arrow ranks the shops around you by how long the whole run takes — drive, park, find it, queue — and shows the price and the aisle with a source on every number."
            examples={EXAMPLES}
            onExample={search}
          >
            {location === 'denied' && (
              <p className="t-caption text-label-3">
                Location is off, so Arrow searches from a default position. Turn it on for the
                shops that are actually near you.
              </p>
            )}
          </EmptyState>
        )}

        {phase === 'searching' && <ResultSkeleton />}

        {phase === 'failed' && failure && (
          <EmptyState
            tone="alert"
            eyebrow={failure.eyebrow}
            title={failure.title}
            body={failure.body}
            action={{
              label: 'Try again',
              onAction: () => void runAsk(lastAskRef.current ?? { text: query.trim() }),
            }}
          />
        )}

        {phase === 'answer' && (
          <>
            {asides.map((text) => (
              <p key={text} className="t-caption measure text-label-3">
                {text}
              </p>
            ))}

            {clarify && (
              <Disambiguation
                term={clarify.term}
                options={clarify.options}
                carryIds={clarify.carryIds}
                onPick={pick}
              />
            )}

            {results && results.options.length > 0 && (
              <>
                {lead && <p className="t-body measure text-label">{lead}</p>}
                <ResultList
                  options={results.options}
                  mode={mode}
                  onMode={changeMode}
                  onOpen={setOpenStoreId}
                  busy={reranking}
                />
              </>
            )}

            {results && results.options.length === 0 && (
              <EmptyState
                eyebrow="Nothing on the shelf"
                title={lead || 'No shop near you has that right now.'}
                body="Only shops that answered are counted. A different size or brand usually clears it."
              />
            )}

            {empty && (
              <EmptyState
                eyebrow="No match"
                title={empty.text}
                examples={empty.suggestions.slice(0, 5)}
                onExample={search}
              />
            )}
          </>
        )}
      </main>

      {openStore && origin && (
        <StoreDetail
          option={openStore}
          productIds={results?.productIds}
          origin={origin}
          onClose={closeStore}
        />
      )}
    </div>
  );
}

/** Where the numbers are measured from. One line, and only a control when it is broken. */
function LocationLine({ state, onRetry }: { state: LocationState; onRetry: () => void }) {
  if (state === 'denied') {
    return (
      <button type="button" onClick={onRetry} className="t-caption text-tint hover:underline">
        Use my location
      </button>
    );
  }
  return (
    <span className="t-caption text-label-3">
      {state === 'locating' ? 'Locating…' : state === 'precise' ? 'Near you' : 'Default area'}
    </span>
  );
}

/**
 * A failed ask has to name what failed. "Something went wrong" is what an app says when
 * it is about to send you to a shop that closed in 2019.
 */
function failureFrom(data: AskResponse): Failure {
  const detail = data.error?.trim();
  if (data.source) {
    return {
      eyebrow: 'Source unreachable',
      title: `${data.source} did not answer.`,
      body:
        detail ||
        `Arrow will not guess store data, so there is nothing to show until ${data.source} is back.`,
    };
  }
  return {
    eyebrow: 'Could not check',
    title: 'That search did not go through.',
    body: detail || 'The shelf data could not be reached just now. Nothing here is a guess.',
  };
}

/** One spoken line per answer. The list itself is too long to hear. */
function announce(
  phase: Phase,
  results: ResultsReply | undefined,
  clarify: ClarifyReply | undefined,
  empty: EmptyReply | undefined,
  failure: Failure | null,
): string {
  if (phase === 'searching') return 'Checking shelves.';
  if (phase === 'failed') return failure ? `${failure.title} ${failure.body}` : '';
  if (clarify) return `Pick one: which ${clarify.term}? ${clarify.options.length} to choose from.`;
  if (empty) return empty.text;
  if (results) {
    if (!results.options.length) return 'Nothing on the shelf near you right now.';
    const top: StoreOption = results.options[0];
    const count = results.options.length;
    return `${count} ${count === 1 ? 'store' : 'stores'}, ${MODE_LABEL[
      results.mode
    ].toLowerCase()} first. Best run: ${top.store.name}.`;
  }
  return '';
}
