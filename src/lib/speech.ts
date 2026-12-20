/**
 * Web Speech API wrapper — browser only.
 *
 * The spec is still vendor-prefixed in Safari and unimplemented in Firefox, and the
 * DOM lib types for it come and go between TypeScript releases. So the minimal shape
 * we actually touch is declared here and the constructor is read off `window` behind
 * an SSR guard. Nothing in this module runs at import time.
 */

type SpeechAlternativeLike = {
  readonly transcript: string;
  readonly confidence: number;
};

interface SpeechResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechAlternativeLike;
}

interface SpeechResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechResultLike;
}

interface SpeechResultEventLike {
  readonly resultIndex: number;
  readonly results: SpeechResultListLike;
}

interface SpeechErrorEventLike {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: SpeechErrorEventLike) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export type RecognizerOptions = {
  /** Fires continuously while the user is still talking. Not final text. */
  onInterim: (transcript: string) => void;
  /** Fires once per settled phrase. Append these, don't replace. */
  onFinal: (transcript: string) => void;
  /** Already turned into a sentence a human can act on. */
  onError: (message: string) => void;
  /** Always fires last, whether it ended by stop(), silence, or error. */
  onEnd: () => void;
  /** Defaults to the browser's language, then en-US. */
  lang?: string;
};

export type Recognizer = {
  start: () => void;
  stop: () => void;
};

function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const scope = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

/** True only in a browser that can actually transcribe. Call it in an effect, not during render. */
export function isSpeechAvailable(): boolean {
  return recognitionCtor() !== null;
}

/** Error codes are terse and inconsistent across browsers. Say the useful thing instead. */
function errorMessage(code: string): string | null {
  switch (code) {
    case 'aborted':
      // We stopped it. Not worth telling anyone.
      return null;
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone is blocked. Allow it in your browser settings.';
    case 'no-speech':
      return 'Heard nothing. Try again.';
    case 'audio-capture':
      return 'No microphone found.';
    case 'network':
      return 'Voice needs a connection. Type it instead.';
    case 'language-not-supported':
      return 'Voice does not support this language.';
    default:
      return 'Voice cut out. Type it instead.';
  }
}

/**
 * One recognition session, restartable. `start()` while already running is ignored;
 * `stop()` when idle is a no-op. `onEnd` fires exactly once per run.
 */
export function createRecognizer(opts: RecognizerOptions): Recognizer {
  const Ctor = recognitionCtor();
  let active: SpeechRecognitionLike | null = null;

  const detach = (recognition: SpeechRecognitionLike) => {
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    recognition.onstart = null;
  };

  return {
    start() {
      if (!Ctor) {
        opts.onError('Voice input is not available in this browser.');
        opts.onEnd();
        return;
      }
      if (active) return;

      const recognition = new Ctor();
      recognition.lang =
        opts.lang ??
        (typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US');
      // One phrase per tap: the browser ends the session on its own when speech stops.
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognition.onresult = (event) => {
        let interim = '';
        let settled = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          const text = result[0]?.transcript ?? '';
          if (result.isFinal) settled += text;
          else interim += text;
        }
        if (settled.trim()) opts.onFinal(settled.trim());
        if (interim.trim()) opts.onInterim(interim.trim());
      };

      recognition.onerror = (event) => {
        const message = errorMessage(event.error);
        if (message) opts.onError(message);
      };

      recognition.onend = () => {
        detach(recognition);
        active = null;
        opts.onEnd();
      };

      active = recognition;

      try {
        recognition.start();
      } catch {
        // Safari throws InvalidStateError if a session is somehow still winding down.
        detach(recognition);
        active = null;
        opts.onError('Could not start the microphone. Try again.');
        opts.onEnd();
      }
    },

    stop() {
      if (!active) return;
      try {
        active.stop();
      } catch {
        active.abort();
      }
    },
  };
}
