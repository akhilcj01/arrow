'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { staleness } from '@/lib/format';
import type { Provenance as Level, SourceRef } from '@/lib/types';

/**
 * Where a number came from, said quietly.
 *
 * This app tells someone to get in a car, so nothing it prints is allowed to be
 * anonymous. But a screen where every row shouts ESTIMATED is a screen nobody reads,
 * and with no retailer keys configured "estimated" is the normal state, not an error.
 * So the tag is the lightest thing in the row — label-3, one line, a dotted underline
 * that says "there is more here" — and the detail lives one tap away.
 *
 * A row hands in several facts at once (price, aisle, drive time, hours). Identical
 * sources collapse into one tag; a mix says so honestly and enumerates itself in the
 * panel, which is what keeps "every price, every travel time, every aisle" true
 * without printing the word four times per row.
 */

export type Fact = { label: string; source: SourceRef };

const RANK: Record<Level, number> = { live: 2, reported: 1, estimated: 0 };

const NOTE: Record<Level, string> = {
  // Not only retailers wear this level — a measured OSRM drive time is live too — so the
  // wording has to fit a price, a stock count and a road route alike.
  live: 'Read from the source’s own API moments ago, for this exact shop or route.',
  reported: 'Real data, but not specific to this store or this minute.',
  estimated: 'Modelled from what we know. Good enough to choose with, not a promise.',
};

/** Never let a modelled number wear a real source’s name. */
export function sourceText(source: SourceRef): string {
  const label = source.label?.trim() || 'Unknown source';
  if (source.provenance === 'live') return `${label} · live`;
  if (source.provenance === 'estimated') {
    return /estimat|model/i.test(label) ? label : `${label} · estimated`;
  }
  return label;
}

/**
 * Sources are required by the domain but the adapters land in stages, so a fact whose
 * source has not been wired up yet is dropped rather than invented.
 */
export function fact(label: string, source: SourceRef | undefined | null): Fact[] {
  return source && source.label ? [{ label, source }] : [];
}

/** A real feed we then modelled on top of is not that feed any more. */
export function modelled(source: SourceRef | undefined | null): SourceRef {
  return { id: source?.id ?? 'model', label: 'Estimated', provenance: 'estimated' };
}

function distinctSources(facts: Fact[]): SourceRef[] {
  const seen = new Map<string, SourceRef>();
  for (const f of facts) seen.set(`${f.source.label}|${f.source.provenance}`, f.source);
  return [...seen.values()];
}

function weakest(facts: Fact[]): Level {
  return facts.reduce<Level>(
    (low, f) => (RANK[f.source.provenance] < RANK[low] ? f.source.provenance : low),
    'live',
  );
}

/** The one line that shows on the row. Everything else is behind the tap. */
function collapse(facts: Fact[]): string {
  const sources = distinctSources(facts);
  if (sources.length === 1) return sourceText(sources[0]);

  const levels = new Set(sources.map((s) => s.provenance));
  if (levels.size > 1) return levels.has('estimated') ? 'Partly estimated' : 'Mixed sources';
  if (sources.length === 2) return `${sources[0].label} · ${sources[1].label}`;
  return `${sources[0].label} +${sources.length - 1}`;
}

/** "4 min ago", only where the source actually told us when it looked. */
function checkedAt(iso: string | undefined): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const minutesAgo = (Date.now() - then) / 60000;
  if (minutesAgo < 1) return 'just now';
  if (minutesAgo < 0) return null;
  return staleness(minutesAgo);
}

export type ProvenanceTagProps = {
  facts: Fact[];
  /** Which edge the panel hangs from. Use 'end' when the tag sits near the right rail. */
  align?: 'start' | 'end';
  className?: string;
};

export function ProvenanceTag({ facts, align = 'start', className = '' }: ProvenanceTagProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!facts.length) return null;

  const level = weakest(facts);
  const levels = [...new Set(facts.map((f) => f.source.provenance))].sort(
    (a, b) => RANK[b] - RANK[a],
  );
  const links = distinctSources(facts).filter((s) => s.url);

  return (
    // z-10 keeps the tag and its panel above the row-wide tap target underneath.
    <span ref={rootRef} className={`relative z-10 inline-flex ${className}`}>
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
        className={`t-caption border-b border-dotted border-separator-strong whitespace-nowrap transition-colors duration-150 hover:text-label ${
          level === 'live' ? 'text-label-2' : 'text-label-3'
        }`}
      >
        <span className="sr-only">Source: </span>
        {collapse(facts)}
      </button>

      {open && (
        <span
          id={panelId}
          className={`animate-pop absolute top-full z-30 mt-2 block w-[min(17rem,calc(100vw-3rem))] rounded-md border border-separator bg-surface p-3 text-left shadow-lg ${
            align === 'end' ? 'right-0' : 'left-0'
          }`}
        >
          <span className="t-section block">Where this comes from</span>

          <span className="mt-2 flex flex-col gap-2">
            {facts.map((f) => {
              const when = checkedAt(f.source.fetchedAt);
              const value = (
                <>
                  {sourceText(f.source)}
                  {when && <span className="text-label-3"> · {when}</span>}
                </>
              );
              // A single unlabelled fact is its own headline — "Source: Estimated"
              // twice over is the kind of filler that makes people stop reading.
              return f.label ? (
                <span key={f.label} className="flex items-baseline justify-between gap-3">
                  <span className="t-caption text-label-2">{f.label}</span>
                  <span className="t-caption min-w-0 text-right text-label">{value}</span>
                </span>
              ) : (
                <span key="only" className="t-caption block text-label">
                  {value}
                </span>
              );
            })}
          </span>

          <span className="mt-3 flex flex-col gap-2 border-t border-separator pt-3">
            {levels.map((l) => (
              <span key={l} className="t-caption block text-label-3">
                {NOTE[l]}
              </span>
            ))}
          </span>

          {links.length > 0 && (
            <span className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
              {links.map((s) => (
                <a
                  key={s.label}
                  href={s.url}
                  target="_blank"
                  rel="noreferrer"
                  className="t-caption text-tint hover:underline"
                >
                  {s.label} ↗
                </a>
              ))}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * The single-source form, for a place that is annotating exactly one number.
 * `label` names the fact when the surrounding text does not already.
 */
export function Provenance({
  source,
  label = '',
  align,
  className,
}: {
  source: SourceRef;
  label?: string;
  align?: 'start' | 'end';
  className?: string;
}) {
  return <ProvenanceTag facts={[{ label, source }]} align={align} className={className} />;
}
