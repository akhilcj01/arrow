'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRecognizer, isSpeechAvailable, type Recognizer } from '@/lib/speech';

/**
 * The one input. Typing and submitting replaces the answer rather than adding to a
 * transcript, so nothing on this screen ever has to be scrolled past.
 *
 * Recent queries hang under the field while it is focused and empty — there when you
 * want the thing you looked up in the car park ten minutes ago, gone the instant you
 * start typing.
 */

export type SearchFieldProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  busy: boolean;
  recents: string[];
  onRecent: (value: string) => void;
};

/** Capability, not state: nothing changes it after the first client render. */
const noopSubscribe = () => () => {};

const MAX_RECENTS_SHOWN = 5;

export function SearchField({
  value,
  onChange,
  onSubmit,
  busy,
  recents,
  onRecent,
}: SearchFieldProps) {
  const [open, setOpen] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceNote, setVoiceNote] = useState('');

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const recognizerRef = useRef<Recognizer | null>(null);
  /** What was already in the field when dictation started. */
  const baseRef = useRef('');
  /** The settled phrase, so we know whether ending the session should search. */
  const settledRef = useRef('');

  // `false` on the server and through hydration, so a mic button never flashes into
  // existence on a browser that cannot transcribe.
  const canListen = useSyncExternalStore(noopSubscribe, isSpeechAvailable, () => false);

  useEffect(() => () => recognizerRef.current?.stop(), []);

  const submit = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      setOpen(false);
      inputRef.current?.blur();
      onSubmit(clean);
    },
    [onSubmit],
  );

  const listen = useCallback(() => {
    if (listening) {
      recognizerRef.current?.stop();
      return;
    }
    baseRef.current = value.trim();
    settledRef.current = '';
    setVoiceNote('');
    setOpen(false);

    const join = (phrase: string) => (baseRef.current ? `${baseRef.current} ${phrase}` : phrase);
    // Rebuilt per session so it closes over the current handlers rather than the ones
    // that existed the first time the mic was tapped.
    const recognizer = createRecognizer({
      onInterim: (phrase) => onChange(join(phrase)),
      onFinal: (phrase) => {
        settledRef.current = join(phrase);
        onChange(settledRef.current);
      },
      onError: (message) => setVoiceNote(message),
      onEnd: () => {
        setListening(false);
        recognizerRef.current = null;
        // Saying a thing out loud is asking for it, so it searches without a second tap.
        if (settledRef.current) submit(settledRef.current);
      },
    });
    recognizerRef.current = recognizer;
    setListening(true);
    recognizer.start();
  }, [listening, onChange, submit, value]);

  const showRecents = open && !value.trim() && recents.length > 0;

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <form
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          submit(value);
        }}
        className="flex h-11 items-center gap-2 rounded-md bg-surface-2 px-3 transition-shadow duration-150 focus-within:ring-2 focus-within:ring-tint"
      >
        <MagnifierGlyph active={listening} />

        <input
          ref={inputRef}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setVoiceNote('');
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            if (showRecents) setOpen(false);
            else if (value) onChange('');
          }}
          type="text"
          name="q"
          enterKeyHint="search"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-label="What do you need"
          placeholder={listening ? 'Listening…' : 'Charger, batteries, bag of ice…'}
          className="t-body min-w-0 flex-1 bg-transparent text-label outline-none placeholder:text-label-3"
        />

        {value && !busy && (
          <button
            type="button"
            onClick={() => {
              onChange('');
              inputRef.current?.focus();
            }}
            aria-label="Clear"
            className="grid size-6 shrink-0 place-items-center rounded-full bg-surface-3 text-label-2 transition-colors duration-150 hover:bg-separator hover:text-label"
          >
            <svg
              aria-hidden
              viewBox="0 0 12 12"
              className="size-2.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M2 2 L10 10 M10 2 L2 10" />
            </svg>
          </button>
        )}

        {canListen && (
          <button
            type="button"
            onClick={listen}
            aria-pressed={listening}
            aria-label={listening ? 'Stop listening' : 'Say it instead'}
            className={`grid size-8 shrink-0 place-items-center rounded-sm transition-colors duration-150 ${
              listening
                ? 'bg-tint text-on-tint'
                : 'text-label-2 hover:bg-surface-3 hover:text-label'
            }`}
          >
            <svg
              aria-hidden
              viewBox="0 0 16 16"
              className="size-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            >
              <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" />
              <path d="M3.25 7.5a4.75 4.75 0 0 0 9.5 0 M8 12.25 V14.25" />
            </svg>
          </button>
        )}
      </form>

      {voiceNote && <p className="t-caption mt-1.5 px-1 text-alert">{voiceNote}</p>}

      {showRecents && (
        <div
          // Keeping focus in the field means the list does not blink out from under
          // the finger that is on its way to a row.
          onMouseDown={(event) => event.preventDefault()}
          className="animate-pop absolute top-full right-0 left-0 z-30 mt-2 overflow-hidden rounded-md border border-separator bg-surface shadow-lg"
        >
          <p className="t-section px-4 pt-3 pb-1">Recent</p>
          <ul>
            {recents.slice(0, MAX_RECENTS_SHOWN).map((recent, index) => (
              <li key={recent} className="pressable relative">
                {index > 0 && (
                  <span
                    aria-hidden
                    className="absolute top-0 right-0 left-4 block h-px bg-separator"
                  />
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    inputRef.current?.blur();
                    onRecent(recent);
                  }}
                  className="t-sub flex w-full items-center gap-3 px-4 py-3 text-left text-label"
                >
                  <ClockGlyph />
                  <span className="min-w-0 flex-1 truncate">{recent}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function MagnifierGlyph({ active }: { active: boolean }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className={`size-4 shrink-0 transition-colors duration-150 ${active ? 'text-tint' : 'text-label-3'}`}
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

function ClockGlyph() {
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
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.5 V8 L10.25 9.75" />
    </svg>
  );
}
