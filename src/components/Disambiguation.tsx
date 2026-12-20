'use client';

import { useState } from 'react';
import type { PickOption } from '@/lib/assistant';
import { sizeNote } from '@/lib/quantity';

/**
 * "Which phone charger?"
 *
 * Not a chat bubble and not a modal — a labelled group that sits above the results and
 * is answered by tapping a row. Picking one re-runs the search, so this disappears the
 * moment it has done its job.
 *
 * No price here on purpose: a catalog MSRP is not this store's shelf price, and an
 * unsourced number on the way to a sourced one is how people learn not to trust the
 * sourced ones. Size is what actually separates these anyway — "8 ct" against "4 ct" is
 * the whole question when the two names read the same.
 */

export type DisambiguationProps = {
  /** The ambiguous thing the user typed. */
  term: string;
  options: PickOption[];
  /** Products already resolved from the rest of the message — sent back with the pick. */
  carryIds: string[];
  onPick: (productIds: string[]) => void;
};

/**
 * Catalog names often carry the size already — "Lightning Cable, 6 ft" · "6 ft", or the
 * same count in two dialects, "8-Pack" · "8 ct". `sizeNote` drops those and keeps the
 * ones that add something.
 */
function subtitle(option: PickOption): string {
  return [option.brand, sizeNote(option.name, option.size)].filter(Boolean).join(' · ');
}

export function Disambiguation({ term, options, carryIds, onPick }: DisambiguationProps) {
  const [picked, setPicked] = useState<string | null>(null);

  // Every option carries the same count — it came off the term, not off the product.
  // Saying it once, next to the question, is how somebody who asked for three knows the
  // three did not get lost on the way to this list.
  const count = options[0]?.count ?? 1;

  return (
    <section aria-label={`Which ${term}`} className="flex flex-col gap-2">
      <div className="flex items-baseline gap-3 px-1">
        <h2 className="t-sub min-w-0 truncate text-label-2">Which {term}?</h2>
        {count > 1 && (
          <span className="t-caption ml-auto shrink-0 text-label-3">
            <span className="t-num">{count}</span> of whichever you pick
          </span>
        )}
      </div>

      <ul className="rounded-md border border-separator bg-surface">
        {options.map((option, index) => {
          const active = picked === option.id;
          return (
            <li
              key={option.id}
              className={`pressable relative bg-surface first:rounded-t-md last:rounded-b-md ${
                picked && !active ? 'opacity-45' : ''
              }`}
            >
              {index > 0 && (
                <span
                  aria-hidden
                  className="absolute top-0 right-0 left-4 block h-px bg-separator"
                />
              )}
              <button
                type="button"
                disabled={picked !== null}
                onClick={() => {
                  setPicked(option.id);
                  onPick([...carryIds, option.id]);
                }}
                className="flex w-full items-center gap-3 px-4 py-3 text-left disabled:pointer-events-none"
              >
                <span className="min-w-0 flex-1">
                  <span className="t-body block truncate font-medium text-label">{option.name}</span>
                  <span className="t-caption block truncate text-label-3">{subtitle(option)}</span>
                </span>

                {active ? (
                  <span className="t-caption shrink-0 text-label-3">Checking…</span>
                ) : (
                  <Chevron />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function Chevron() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 8 12"
      className="size-2.5 shrink-0 text-label-3"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1.25 1 L6.75 6 L1.25 11" />
    </svg>
  );
}
