<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Arrow — build contract

Read `.impeccable.md` first. It is the design brief and it is binding.

## What this app is
Someone needs a physical object in the next hour. They type it or say it, and Arrow
returns the shops near them that actually have it on the shelf — price, drive time, aisle —
then walks them to the spot inside the store, on an animated floorplan (`StoreMap` +
`RouteSteps`) or one instruction at a time on a full-screen arrow (`ArrowNav`).
A photo endpoint exists (`/api/vision`) and nothing in the UI calls it — see `ROADMAP.md`.

## The rule that outranks the others: PROVENANCE
This app tells someone to get in a car. Every fact it renders carries a `SourceRef`
(`src/lib/types.ts`) saying where it came from and how much it is worth:

| provenance  | means                                              | example |
|-------------|----------------------------------------------------|---------|
| `live`      | the retailer's own API, this store, just now       | Kroger price + real aisle |
| `reported`  | real, but not per-store or not real-time           | an OpenStreetMap shop, an Open Food Facts product |
| `estimated` | modelled — directionally useful, not a promise     | the shelf position, a drive time with OSRM down |

Three things follow, and none of them are negotiable:

1. **A number never renders without its source.** `ProvenanceTag` in
   `src/components/Provenance.tsx` is how; `fact()` and `modelled()` are how you build the
   list. A field a source does not publish is downgraded, not borrowed: Kroger names an
   aisle but nobody publishes "left side, eye level", so the shelf position is `modelled()`
   even on a live row.
2. **A fallback changes the label at the same instant it changes the number.** If OSRM
   times out, `travelSource` becomes `MODEL_TRAVEL_SOURCE`. If a retailer lookup misses,
   the row comes back with `MODEL_SOURCE` and `aisleIsReal: false`. There is no code path
   that degrades the data quietly, and `npm run check` audits every row produced in a run
   for exactly that.
3. **"We could not look" is not "there is nothing".** If the shop index is unreachable the
   engine throws `StoreIndexUnavailable`, `/api/ask` answers 503 with `source`, and the UI
   names the source that is down. Never an empty list, never an invented store.

## Architecture
- `src/lib/types.ts` — every domain type, `Provenance`/`SourceRef` included. Read it before
  writing any component.
- `src/lib/sources/` — **the outside world.** One adapter per service, each owning its own
  cache, timeout, failure mode and `SourceRef`. Nothing above this layer knows a URL.
  - `osm.ts` — Overpass. The shop index. One request per search, mirrors tried in order,
    throws `OverpassError` when all of them fail. `deadlineMs` is the caller's budget and
    bounds the whole failover, so a dead mirror cannot outlive the person waiting.
  - `osrm.ts` — road drive times. `travelTimes()` scores every candidate in ONE table
    request. Degrades per-destination to the `geo.ts` model, relabelling as it goes.
  - `kroger.ts` — per-store price, stock, and the only REAL AISLE source in the app
    (`aisleIsReal: true`). Needs `KROGER_CLIENT_ID` / `KROGER_CLIENT_SECRET`.
  - `bestbuy.ts` — per-store price and stock for electronics. Needs `BESTBUY_API_KEY`.
  - `openfoodfacts.ts` — real grocery products, real photos. No prices exist there, so an
    OFF product's price carries its own `estimated` ref via `Product.msrpSource`.
  - With no keys configured nothing breaks: every adapter refuses synchronously and rows
    come back modelled and labelled. `npm run probe:retail` prints what is wired up.
- `src/lib/stores.ts` — OSM places → `Store`. Chain recognition, `opening_hours` parsing,
  de-duplication of node-plus-building. `retailerId` on an independent is an ASSORTMENT
  ARCHETYPE, not a brand claim: never render a chain's mark or colour for a store whose
  `brand` does not match that chain (`isKnownChain` / `storeMark`).
- `src/lib/engine.ts` — **async.** `findStores()` and `routeInStore()`. One shop-index
  request, one OSRM table request, one inventory fan-out, then ranking. `DEADLINE_MS`
  (~6 s, `AISLE_DEADLINE_MS`) bounds everything that can degrade; `STORE_DEADLINE_MS`
  (`AISLE_STORE_DEADLINE_MS`) bounds the one thing that cannot. **Never add a per-store
  `await fetch` to this file** — that is the change that makes it unusable on a phone.
- `src/lib/inventory.ts` — the router: ask whichever adapter can answer for this store,
  fall back to the deterministic model. `inventoryMatrix()` is the batch entry point the
  engine uses. Same store + product still yields the same modelled row, forever.
- `src/lib/assistant.ts` — `ask()` is the single brain and it is async. Web and iMessage
  both call it. `replyToText()` renders the same answer as plain text. Never fork this.
- `src/lib/pathfinding.ts` — A*, path simplification, turn-by-turn `Step[]`.
- `src/lib/floorplans.ts` — floorplan geometry. **An `aisle` fixture is the walkable
  corridor**, `shelving` is the blocked gondola beside it. Pure data, no server deps, safe
  to import from client components. The layout is modelled and says so on screen.
- `src/lib/format.ts` — `money`, `miles`, `feet`, `minutes`, `walkTime`, `staleness`.
  Use these; never format a number inline.
- `src/lib/quantity.ts` — the two numbers called "how many", kept apart: PACK COUNT (a
  property of the product, parsed out of `size`, and the only thing a unit price may be
  derived from) and COUNT (how many the person asked for, parsed in `search.ts` and
  carried through `ask()` on a line ref like `3xice-10lb`, which `getProduct` resolves).
  Pure and client-safe.

## API
- `POST /api/ask` → `{ text?, productIds?, origin, mode?, now? }`
  → `{ replies: Reply[], origin }` · 503 `{ error, source }` when a named source is down
- `POST /api/route-plan` → `{ storeId, productIds, origin, entranceId? }`
  → `{ route, store, retailer, floorplan, picks, entrances }`. `picks` come out of the same
  lookup the route was planned from — do not re-query inventory in the route.
- `POST /api/vision` → `{ image: dataUrl }` → `{ guesses, label }` | `{ unconfigured, reason }`

## Scripts
16 in `package.json`. The ones that matter here:
`check` (engine + provenance invariants; `AISLE_SKIP_NETWORK=1` for the offline half) ·
`test:cache` (the OSM memory/disk cache) · `test:sources` (adapter parsing against the
committed fixtures) · `shots` (headless Playwright at four device sizes, with overflow and
console-error detection) · `probe:osm` · `probe:osrm` · `probe:off` · `probe:retail` ·
`imessage:demo` · `imessage:check`. `scripts/smoke.ts` has no npm script and no assertions;
run it with `npx tsx`.

## Design system — use the tokens, never raw hex
Defined in `src/app/globals.css` and exposed to Tailwind v4 via `@theme inline`.

- Surfaces: `bg-canvas` `bg-surface` `bg-surface-2` `bg-surface-3`,
  hairlines `border-separator` / `border-separator-strong`
- Text: `text-label` `text-label-2` `text-label-3`. Three levels; a fourth gets misused.
- Tint: one only — `text-tint` / `bg-tint` / `text-on-tint` / `bg-tint-wash`
  (+ `tint-hover`). Sparing, never decorative.
- Status: `ok` / `caution` / `alert`, each with a `-wash`. Small and desaturated, so it
  reads as status rather than brand.
- Radii `rounded-xs/sm/md/lg/xl`, shadows `shadow-sm/md/lg`, spacing on the `--space-*`
  4pt scale.
- Type roles — never an ad-hoc font-size where one of these fits:
  `.t-display` `.t-title` `.t-body` `.t-sub` `.t-caption` `.t-section` (small caps label),
  `.t-num` (tabular figures — use for EVERY comparable number), `.measure` (line length).
- One typeface: Schibsted Grotesk (`--font-schibsted`). No second display face.
- Motion: `.pressable` (`scale(0.975)` on `:active`), `.animate-rise` `.animate-pop`
  `.animate-sheet`, `.skeleton`, easings `--ease-out` / `--ease-sheet`, durations
  `--dur-press/fast/base/sheet`. Nothing over 300ms except a sheet.

## Non-negotiable design rules
- NO `border-left`/`border-right` accent stripes wider than 1px. Anywhere. Ever.
- NO gradient text (`background-clip: text`), no glassmorphism, no grain, no parallax.
- Not everything is a card. A store is a row in a list; if a container is not
  communicating hierarchy, delete the container.
- One primary action at a time. Never a filled button repeated on every row.
- Tabular figures on all comparable numbers so two stores align column-for-column.
- Every interactive control needs hover, focus-visible, active and disabled states.
- Respect `prefers-reduced-motion` (already handled globally — don't fight it).

## Voice
Short, factual, a little blunt. "Target, 12 minutes, aisle W9, closes in 41."
Never "Great question!", never exclamation marks, never retail cheer.
