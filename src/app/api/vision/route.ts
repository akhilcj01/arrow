import { NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { PRODUCTS, PRODUCTS_BY_ID } from '@/lib/catalog';

/**
 * POST { image: dataUrl } → { guesses, label } | { unconfigured, reason }
 *
 * Turns a photo into catalog ids. The model is only ever allowed to name ids that
 * exist in `PRODUCTS`, and every id it returns is checked against the catalog again
 * here before it leaves the server. An unmatched photo returns zero guesses — it
 * never invents a product.
 */

export const runtime = 'nodejs';

const MODEL = 'claude-opus-5';

/**
 * Roughly 3 MB of pixels once decoded. A caller is expected to downscale to a 1024 px
 * long edge first; nothing in the current UI calls this route, so there is no client-side
 * downscale to point at — see the vision note in docs/ARCHITECTURE.md.
 */
const MAX_BASE64_BYTES = 4 * 1024 * 1024;

const MAX_GUESSES = 4;

type MediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

const MEDIA_TYPES: Record<string, MediaType> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/png': 'image/png',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
};

export type VisionGuess = {
  id: string;
  name: string;
  brand: string;
  /** 0-1, the model's own read on the match. */
  confidence: number;
};

const CATALOG_IDS = PRODUCTS.map((p) => p.id);

/** One line per product. Stable order so the prompt prefix stays cacheable. */
const CATALOG_LINES = PRODUCTS.map(
  (p) => `${p.id} | ${p.brand} ${p.name}${p.size ? ` (${p.size})` : ''} | ${p.category}`,
).join('\n');

const SYSTEM = [
  'You identify retail products in photos for a store-inventory app.',
  'The user photographed something they need to buy again, or a shelf tag, or a box.',
  '',
  'Rules:',
  '- Only ever return ids from the catalog below. Nothing else is a valid id.',
  '- Rank best match first. Return at most 4.',
  '- If the photo shows something the catalog does not carry, return an empty guesses',
  '  array. Do not stretch for the nearest category. A wrong aisle wastes a trip.',
  '- confidence is 0 to 1 and reflects the photo, not politeness. Blurry, partial, or',
  '  ambiguous means low.',
  '- label is 2 to 5 plain words naming what is actually in the frame, e.g. "braided',
  '  usb-c cable" or "AA battery 4-pack". No sentence, no punctuation, no hedging.',
  '',
  'Catalog (id | product | category):',
  CATALOG_LINES,
].join('\n');

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      description: '2-5 plain words naming what is in the photo.',
    },
    guesses: {
      type: 'array',
      description: 'Catalog matches, best first. Empty when the catalog has no match.',
      items: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            enum: CATALOG_IDS,
            description: 'A catalog id, copied exactly.',
          },
          confidence: {
            type: 'number',
            description: '0 to 1.',
          },
        },
        required: ['id', 'confidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['label', 'guesses'],
  additionalProperties: false,
} as const;

type ModelOutput = {
  label?: unknown;
  guesses?: unknown;
};

/** data:image/jpeg;base64,AAAA… → the two halves we need, or null. */
function parseDataUrl(input: string): { media: MediaType; data: string } | null {
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(input.trim());
  if (!match) return null;
  const media = MEDIA_TYPES[match[1].toLowerCase()];
  if (!media) return null;
  const data = match[2].replace(/\s/g, '');
  if (!data) return null;
  return { media, data };
}

function clampConfidence(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** Drops anything that is not a real catalog id, plus duplicates. */
function toGuesses(raw: unknown): VisionGuess[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const guesses: VisionGuess[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, confidence } = entry as { id?: unknown; confidence?: unknown };
    if (typeof id !== 'string') continue;
    const product = PRODUCTS_BY_ID.get(id);
    if (!product || seen.has(id)) continue;
    seen.add(id);
    guesses.push({
      id: product.id,
      name: product.name,
      brand: product.brand,
      confidence: clampConfidence(confidence),
    });
    if (guesses.length >= MAX_GUESSES) break;
  }

  return guesses.sort((a, b) => b.confidence - a.confidence);
}

function cleanLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').replace(/[.]+$/, '').slice(0, 80);
}

export async function POST(request: Request) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return NextResponse.json({
      unconfigured: true,
      reason:
        'No ANTHROPIC_API_KEY set, so photo matching is off. Copy .env.example to .env.local and add a key, or type the item instead.',
    });
  }

  let body: { image?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  if (typeof body.image !== 'string' || !body.image) {
    return NextResponse.json({ error: 'image must be a data URL.' }, { status: 400 });
  }

  if (body.image.length > MAX_BASE64_BYTES) {
    return NextResponse.json(
      { error: 'Photo is too large. Send 4 MB or less.' },
      { status: 413 },
    );
  }

  const parsed = parseDataUrl(body.image);
  if (!parsed) {
    return NextResponse.json(
      { error: 'image must be a base64 data URL: JPEG, PNG, WebP or GIF.' },
      { status: 400 },
    );
  }

  if (parsed.data.length > MAX_BASE64_BYTES) {
    return NextResponse.json(
      { error: 'Photo is too large. Send 4 MB or less.' },
      { status: 413 },
    );
  }

  const client = new Anthropic({ apiKey: key });

  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4096,
      // Cheap, well-specified classification — no reason to spend deep reasoning on it.
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: OUTPUT_SCHEMA },
      },
      // A policy decline here would just strand the user; let the server reroute.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: parsed.media, data: parsed.data },
            },
            {
              type: 'text',
              text: 'Identify this. Return catalog ids only, or none if the catalog has no match.',
            },
          ],
        },
      ],
    });

    if (response.stop_reason === 'refusal') {
      return NextResponse.json(
        { error: 'Could not read that photo. Type what you need instead.' },
        { status: 422 },
      );
    }

    const text = response.content
      .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();

    let parsedOutput: ModelOutput;
    try {
      parsedOutput = JSON.parse(text) as ModelOutput;
    } catch {
      console.error('[vision] unparseable model output', text.slice(0, 200));
      return NextResponse.json(
        { error: 'Could not read that photo. Type what you need instead.' },
        { status: 502 },
      );
    }

    return NextResponse.json({
      guesses: toGuesses(parsedOutput.guesses),
      label: cleanLabel(parsedOutput.label),
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      return NextResponse.json({
        unconfigured: true,
        reason: 'The ANTHROPIC_API_KEY was rejected. Photo matching is off until it is fixed.',
      });
    }
    if (error instanceof Anthropic.RateLimitError) {
      return NextResponse.json(
        { error: 'Vision is rate limited right now. Type it instead.' },
        { status: 429 },
      );
    }
    if (error instanceof Anthropic.APIError) {
      console.error('[vision]', error.status, error.message);
      return NextResponse.json(
        { error: 'Vision is down right now. Type it instead.' },
        { status: 502 },
      );
    }
    console.error('[vision]', error);
    return NextResponse.json(
      { error: 'Could not read that photo. Type what you need instead.' },
      { status: 500 },
    );
  }
}
