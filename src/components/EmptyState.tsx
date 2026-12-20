'use client';

import type { ReactNode } from 'react';
import { Chevron } from '@/components/Disambiguation';

/**
 * Every screen that is not a list of stores: first run, nothing in the catalog,
 * nothing on the shelf nearby, location refused, a data source that would not answer.
 *
 * One shape for all of them, because they are all the same moment — the app has to say
 * something true and then give exactly one way forward. The examples are real queries
 * this build can answer, rendered as the same grouped list the results use, so the
 * cold start already teaches the shape of the answer.
 */

export type EmptyStateProps = {
  /** Small caps line above the title. Names the situation. */
  eyebrow?: string;
  title: string;
  body?: string;
  /** 'alert' is for a genuine failure — a refused source, not an empty shelf. */
  tone?: 'quiet' | 'alert';
  /** Cold start gets the display size; everything else stays at title size. */
  size?: 'lg' | 'md';
  /** Real queries, tapped to run. */
  examples?: string[];
  onExample?: (text: string) => void;
  action?: { label: string; onAction: () => void };
  children?: ReactNode;
};

export function EmptyState({
  eyebrow,
  title,
  body,
  tone = 'quiet',
  size = 'md',
  examples,
  onExample,
  action,
  children,
}: EmptyStateProps) {
  return (
    <section
      aria-label={eyebrow ?? title}
      className={`animate-rise flex flex-col ${size === 'lg' ? 'gap-4 pt-2' : 'gap-3'}`}
    >
      {eyebrow && (
        <p className={`t-section ${tone === 'alert' ? 'text-alert' : ''}`}>{eyebrow}</p>
      )}

      <h2 className={`${size === 'lg' ? 't-display' : 't-title'} measure text-label`}>{title}</h2>

      {body && <p className="t-body measure text-label-2">{body}</p>}

      {children}

      {action && (
        <div>
          <button
            type="button"
            onClick={action.onAction}
            className="pressable t-sub inline-flex h-11 items-center rounded-md bg-tint px-5 font-medium text-on-tint hover:bg-tint-hover"
          >
            {action.label}
          </button>
        </div>
      )}

      {examples && examples.length > 0 && onExample && (
        <div className="mt-2 flex flex-col gap-2">
          <p className="t-section">Try</p>
          <ul className="rounded-md border border-separator bg-surface">
            {examples.map((example, index) => (
              <li
                key={example}
                className="pressable relative bg-surface first:rounded-t-md last:rounded-b-md"
              >
                {index > 0 && (
                  <span
                    aria-hidden
                    className="absolute top-0 right-0 left-11 block h-px bg-separator"
                  />
                )}
                <button
                  type="button"
                  onClick={() => onExample(example)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left"
                >
                  <MagnifierGlyph />
                  <span className="t-sub min-w-0 flex-1 truncate text-label">{example}</span>
                  <Chevron />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function MagnifierGlyph() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className="size-4 shrink-0 text-label-3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
    >
      <circle cx="7" cy="7" r="4.75" />
      <path d="M10.6 10.6 L14 14" />
    </svg>
  );
}
