'use client';

import { StoreRow } from '@/components/StoreRow';
import type { RankMode, StoreOption } from '@/lib/types';

/**
 * The answer: a grouped inset list of places, with the count and the sort control
 * sitting above it in one quiet line.
 *
 * The list is one surface with hairlines between rows — not a stack of cards. Sorting
 * appears exactly once, at small size, because it re-orders something already on
 * screen and is never the reason anyone opened the app.
 */

export const MODES: RankMode[] = ['fastest', 'cheapest', 'closest'];

export const MODE_LABEL: Record<RankMode, string> = {
  fastest: 'Fastest',
  cheapest: 'Cheapest',
  closest: 'Closest',
};

export type ResultListProps = {
  options: StoreOption[];
  mode: RankMode;
  onMode: (mode: RankMode) => void;
  onOpen: (storeId: string) => void;
  /** A re-rank is in flight: the list stays put and stops taking taps. */
  busy?: boolean;
};

export function ResultList({ options, mode, onMode, onOpen, busy = false }: ResultListProps) {
  return (
    <section aria-label="Stores that have it" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3 px-1">
        <h2 className="t-caption text-label-2">
          <span className="t-num">{options.length}</span> {options.length === 1 ? 'store' : 'stores'}
        </h2>
        <Segmented mode={mode} onMode={onMode} disabled={busy} />
      </div>

      <ul
        aria-busy={busy || undefined}
        className={`rounded-md border border-separator bg-surface transition-opacity duration-200 ${
          busy ? 'pointer-events-none opacity-60' : ''
        }`}
      >
        {options.map((option, index) => (
          <StoreRow key={option.store.id} option={option} index={index} onOpen={onOpen} />
        ))}
      </ul>

      <SourceSummary options={options} />
    </section>
  );
}

/**
 * Provenance, stated once for the whole list rather than repeated on every row.
 *
 * It used to sit in each row, where it said the same thing eight times and stole the
 * width the stock label needed. With no retailer key configured every row IS estimated,
 * so per-row it read as noise; here it reads as a caveat, which is what it is.
 *
 * Every clause is counted across the whole list, not sampled from it. "Some" is a word
 * this paragraph has to be willing to say: one shop with surveyed hours does not make
 * the other seven's hours surveyed, and one live price does not make the list live.
 */
function SourceSummary({ options }: { options: StoreOption[] }) {
  if (!options.length) return null;

  const some = (test: (o: StoreOption) => boolean) => {
    const n = options.filter(test).length;
    return n === 0 ? 'none' : n === options.length ? 'all' : 'some';
  };

  const shelf = some((o) => o.items.some((i) => i.inventory?.source.provenance === 'live'));
  const travel = some((o) => o.travelSource.provenance === 'live');
  const hours = some((o) => o.store.hoursAreReal);
  const storeLabel = options[0].store.source.label;

  return (
    <p className="t-caption px-1 text-label-3">
      Shops from {storeLabel}
      {hours === 'all'
        ? ', opening hours too'
        : hours === 'some'
          ? ', with its opening hours where it has them'
          : '; opening hours are assumed'}
      . Drive times{' '}
      {travel === 'all'
        ? 'measured by road routing'
        : travel === 'some'
          ? 'measured by road routing where it answered'
          : 'estimated from distance'}
      .{' '}
      {shelf === 'all' ? (
        <>Prices and aisles come from the retailer.</>
      ) : shelf === 'some' ? (
        <>
          Some prices and aisles come from the retailer; the rest are{' '}
          <span className="text-label-2">estimated</span>.
        </>
      ) : (
        <>
          Prices and aisle positions are <span className="text-label-2">estimated</span> — no
          retailer account is connected yet.
        </>
      )}
    </p>
  );
}

/**
 * Three toggles, not a tablist: there is no panel to switch and arrow keys do not move
 * between them. It is drawn small so it does not out-shout the list it sorts, but each
 * toggle carries a stretched 44px hit area — visual size and touch size are separate
 * problems and only one of them is a matter of taste.
 */
function Segmented({
  mode,
  onMode,
  disabled,
}: {
  mode: RankMode;
  onMode: (mode: RankMode) => void;
  disabled: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Sort stores by"
      className="flex shrink-0 items-center gap-0.5 rounded-sm bg-surface-2 p-0.5"
    >
      {MODES.map((m) => {
        const on = mode === m;
        return (
          <button
            key={m}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onMode(m)}
            className={`t-caption relative rounded-xs px-3 py-1.5 transition-colors duration-150 disabled:opacity-50 before:absolute before:top-1/2 before:left-0 before:h-11 before:w-full before:-translate-y-1/2 before:content-[''] ${
              on
                ? 'bg-surface text-label shadow-sm'
                : 'text-label-2 hover:text-label active:bg-surface-3'
            }`}
          >
            {MODE_LABEL[m]}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Waiting. Same geometry as a real row — mark, two text lines, a right rail — so the
 * answer lands in place instead of pushing the page around, and so this never reads as
 * a spinner pretending to be progress.
 */
export function ResultSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <section aria-label="Checking shelves" aria-busy className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3 px-1">
        <span className="skeleton block h-3 w-16 rounded-xs" />
        <span className="skeleton block h-8 w-[13.5rem] rounded-sm" />
      </div>

      <ul className="rounded-md border border-separator bg-surface">
        {Array.from({ length: rows }, (_, i) => (
          <li key={i} className="relative">
            {i > 0 && (
              <span aria-hidden className="absolute top-0 right-0 left-16 block h-px bg-separator" />
            )}
            <div className="grid grid-cols-[auto_minmax(0,1fr)_4.5rem] items-start gap-x-3 gap-y-1.5 px-4 py-4">
              <span className="skeleton col-start-1 row-span-3 size-9 rounded-sm" />
              <span
                className="skeleton col-start-2 block h-3.5 rounded-xs"
                style={{ width: `${58 - i * 6}%` }}
              />
              <span className="skeleton col-start-3 ml-auto block h-3.5 w-12 rounded-xs" />
              <span
                className="skeleton col-start-2 block h-3 rounded-xs"
                style={{ width: `${44 + i * 5}%` }}
              />
              <span className="skeleton col-start-3 ml-auto block h-3 w-10 rounded-xs" />
              <span
                className="skeleton col-start-2 block h-3 rounded-xs"
                style={{ width: `${36 + i * 4}%` }}
              />
              <span className="skeleton col-start-3 ml-auto block h-3 w-14 rounded-xs" />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
