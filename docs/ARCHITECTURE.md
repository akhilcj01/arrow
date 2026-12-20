# Architecture

Arrow is a Next.js 16 app (App Router, Turbopack, React 19) with all of its logic in
`src/lib` as plain TypeScript modules that import nothing from Next and nothing from React.
Three API routes sit on top. Every one of them now talks to the outside world, because
every fact in an answer does: the shops come from OpenStreetMap, the drive times from OSRM,
the grocery products from Open Food Facts, and price/stock/aisle from a retailer API when a
key is configured. `src/lib/sources/` is the only layer that knows a URL.

The UI holds the search state and renders; it makes no decisions about which store wins.

## The request paths

**Asking a question.**

```
SearchField.onSubmit(text)
  → ArrowApp.runAsk()                POST /api/ask  { text, origin, mode }
  → app/api/ask/route.ts             clamps text to 400 chars, productIds to 12,
                                     falls back to FALLBACK_ORIGIN on a bad origin,
                                     drops a mode that is not one of the three
  → assistant.ask()                  warmStores(origin) starts the shop index early
                                     parseQuery → resolveTermsAsync (catalog + OFF)
                                     ambiguous term?  → return a clarify reply, stop here
                                     line refs ("3xice-10lb") carry how many were asked for
  → engine.findStores()              ONE Overpass request for the shops (≤14 candidates)
                                     ONE OSRM table request for all of their drive times
                                     ONE inventory fan-out (inventoryMatrix)
                                     pathfinding.planRoute() per surviving store
                                     hours.isOpen / minutesUntilClose
  → assistant.withCounts()           multiply the subtotal by the counts, re-score
  → rank.scoreOptions()              weighted score per mode, sorted, top 8
  → Reply[]                          [ say, results ] back to the client
  ← { replies, origin }              the route echoes the origin it actually used
  ← 503 { error, source }            a named source would not answer — the UI says which
```

Three deadlines bound this. `DEADLINE_MS` (6 s, `AISLE_DEADLINE_MS`) covers everything
that can degrade — routing and inventory — and anything past it falls back to the model
*and to the model's `SourceRef`*. `STORE_DEADLINE_MS` (12 s, `AISLE_STORE_DEADLINE_MS`)
covers the shop index, which cannot degrade: if Overpass does not answer,
`StoreIndexUnavailable` comes out and `/api/ask` answers 503 naming OpenStreetMap. An
empty list means the shops answered and none of them has it; it never means "we could not
look".

`findStores` asks for shops within `DEFAULT_RADIUS_M` (4 km, ~2.5 mi), costs at most
`MAX_CANDIDATES` (14) of them and returns at most 8. A store whose format does not carry
the product's category never produces an inventory row, so it falls out before any routing
is done for it.

**Asking for the walk.**

```
StoreRow tap
  → ArrowApp opens StoreDetail({ option, productIds, origin })
  → StoreMap                         POST /api/route-plan { storeId, productIds, origin,
                                                            entranceId? }
  → app/api/route-plan/route.ts
  → engine.routeInStore()            re-materializes the store from the shop index, looks
                                     the items up ONCE, converts fixture + bay to a
                                     stand-here point
  → pathfinding.planRoute()          all-pairs A*, 2-opt ordering, string-pull, turn-by-turn
  ← { route, store, retailer, floorplan, picks, entrances }
```

`routeInStore()` returns `{ route, store, picks }` — the inventory rows the route was
planned from. The API route attaches `retailer`, `floorplan` and `entrances`, and flattens
`picks` into the per-item aisle, side, shelf, price, quantity, `aisleIsReal` and `source`
the map pins and the step list label. It deliberately does **not** look inventory up a
second time: a second lookup could be answered by a different source than the one the route
was planned against, and then the pin and the price under it would describe two different
shelves.

The response carries the floorplan, so the map renders from a single request. It also
carries `entrances`, and `routeInStore` accepts an `entranceId`: on `bigbox` and `hardware`,
the two plans with two doors, `StoreMap` renders a button per entrance and re-requests the
route. A failed re-route leaves you looking at the map you already have.

**Walking it.** `StoreDetail`'s second button opens `ArrowNav` full-screen over the sheet.
It makes the same `/api/route-plan` request — with the entrance the map is currently
routing from, read off `MapControls.entranceId()` — flattens every leg's steps into one
list, and computes each step's turn as the signed angle between consecutive polyline
segments. The number on screen is *this step's* length, not a distance remaining, and the
person advances the steps: there is no indoor positioning here and the screen never implies
one. `DeviceOrientationEvent` is deliberately unused, because a compass heading on top of a
modelled floorplan would be a live-looking number over invented geometry.

**Asking with a photo.** Built, and currently unreachable from the UI.

```
(no caller today — the search field has a mic button and no camera button)
  → POST /api/vision { image }       a 1024 px-long-edge JPEG data URL is what it expects
  → app/api/vision/route.ts          the catalog is in the system prompt; a JSON schema
                                     constrains ids to an enum of real catalog ids, and
                                     every returned id is re-checked against PRODUCTS_BY_ID
  ← { guesses, label } | { unconfigured, reason }
```

The endpoint's guarantees still hold: the model can only ever name products that exist, the
server verifies that a second time on the way out, and a photo of something the catalog does
not carry returns zero guesses rather than the nearest category, because a wrong aisle wastes
a trip. What is gone is the composer that called it — the current `SearchField` is text and
voice only. Re-wiring it is item 2 in `ROADMAP.md`, and the honest version sends
`productIds: [best.id]` rather than re-deriving the answer from the guess's name.

Without `ANTHROPIC_API_KEY` the route returns `{ unconfigured: true }` with a reason string
and HTTP 200, so a missing key is a state a caller can render, not an error it has to handle.
Voice input needs no route at all — `src/lib/speech.ts` wraps the browser's own
`SpeechRecognition` and reports absence rather than failing.

## Provenance is part of the request path

Every number that reaches a component arrives with a `SourceRef`, and the label moves at the
same instant the number does:

- OSRM answers → `{ id: 'osrm', label: 'Road routing', provenance: 'live' }`, per destination.
  A destination it could not solve gets `MODEL_TRAVEL_SOURCE` — `Estimated from distance` —
  and the modelled minutes to go with it. `TravelTimes.source` is only `live` when *every*
  entry was measured.
- A retailer adapter answers → the row is `live`, and `aisleIsReal` is true only for a Kroger
  row that actually carried an `aisleLocations` entry. Everything the adapter does not
  publish (the shelf position, always) keeps the modelled placement.
- Nothing answers, or the cell misses its deadline → `MODEL_SOURCE`, `Estimated`,
  `aisleIsReal: false`. `inventoryMatrix` degrades a *cell*, never the matrix.
- `ProvenanceTag` (`src/components/Provenance.tsx`) renders the collapsed label, and
  `fact()` / `modelled()` build the list. `modelled(source)` is how a real feed we then
  modelled on top of stops wearing that feed's name.
- `ResultList`'s `SourceSummary` states it once for the whole list, counted rather than
  sampled: "some" is a word it is willing to say when only some rows are live, only some
  shops have surveyed hours, or only some drive times were measured.

`npm run check` collects every `Inventory` row produced in a run into a ledger and audits it:
nothing claims `live` without a configured key behind it, and nothing modelled claims a real
aisle.

## assistant.ts is the only brain

`ask()` takes an origin, a clock and either free text or a list of product ids, and returns
`Reply[]` — a discriminated union of `say`, `clarify`, `results`, `empty`. `replyToText()`
turns that same array into plain text. Both are async: everything underneath them is a
network call.

Everything routes through it. The web app renders replies as a list; the text channel renders
them as a message body. The text side has one module between it and `ask()` —
`imessage/conversation.ts`, and that module is the seam. `respond(session, cfg, text, store)`
turns one inbound message into one outbound string, and it is the only thing
`imessage/bridge.ts` (real chat.db, real sending), `imessage/demo.ts` (`npm run imessage:demo`,
no database and no sending) and `imessage/selftest.ts` (`npm run imessage:check`) call.
Neither channel contains any product resolution, ranking or formatting logic of its own.
That is the point: a second channel that re-implements "which store is best" is a second
product that drifts, and the drift always shows up as the text version being worse.

It also works as a design constraint. Because `replyToText()` has to produce something
readable with no interface at all, an answer that only makes sense as a chart is an answer
that has not been thought through. The plain-text form is the honesty check on the copy —
including the hedges: on screen "likely aisle 5" is a word next to a provenance tag, and in a
text message the word is all there is.

The clock is injectable (`now`), which is what makes the time-of-day parts of the model
testable: parking, checkout queue length and the closing-time buffer all depend on it.

## How many of each

"Three bags of ice" is two different numbers and `src/lib/quantity.ts` keeps them apart:

- **PACK COUNT** is a property of the product — the 8 in "8 ct" — parsed out of `size`, and
  the only thing a unit price may be derived from. A product whose pack size nobody publishes
  has no size and therefore no "each" price.
- **COUNT** is how many the person asked for. `search.ts` parses it off the sentence, and it
  travels as a LINE REF — `"3xice-10lb"` — so it survives a tap on a clarify row and a switch
  to the cheapest sort, neither of which carries a sentence. `getProduct` resolves either form.

The engine ranks shops for *products*; the counts are folded in afterwards by
`assistant.withCounts()`, which multiplies the subtotal, stamps each item's `count`, and
re-scores, so "cheapest" is cheapest for the basket you asked for. `shortfall()` is the other
half: a shelf that cannot cover the order says "Only 2 of 3 here" when the row carries a real
count, and "May not have 3 here" when the source publishes only a bucket ("LOW") and a number
would have to be invented.

## The floorplan model

Floorplans are declared in `src/lib/floorplans.ts` in whole meters on a grid: x to the right,
y downward, y = 0 is the back wall, entrances along the bottom edge. Four archetypes —
`bigbox` (106 × 76 m), `pharmacy` (54 × 42), `electronics` (68 × 50), `hardware` (118 × 72) —
and `src/lib/stores.ts` maps each OSM shop type onto one of them. The layout is a plausible
store of that format, never this store, and every surface that draws it says so.

The load-bearing decision is that **an `aisle` fixture is the walkable corridor, not the
shelving**. The gondola beside it is a separate `shelving` fixture, and shelving is blocked.
A `bank()` helper emits them alternating on a 5 m pitch: a 2 m shelving run, then a 3 m
corridor, closed off by a final run.

This is backwards from how you would model a store if you were drawing a picture of it, and
it is why routing falls out with almost no special-case code:

- The corridor is a rectangle of walkable cells, so A* enters "aisle W9" for free. There is
  no aisle-entrance node, no graph of aisle endpoints, no adjacency table to maintain.
- `Inventory.fixtureId` points at the corridor, and `bay` (0 to 1) says how far along it the
  product sits. `shelfPoint()` turns that into a single grid cell in the middle of the
  corridor. That cell is where a person actually stands to reach the item, which is exactly
  what a router needs and exactly what a shelf polygon is not.
- `side: 'left' | 'right'` never touches the pathfinder. It is only the last sentence:
  "30W USB-C Wall Charger — Aisle 7, right side, top shelf".
- The aisle code printed on the sign lives on the same fixture, so `directions()` can say
  "turn slight right into aisle W9" by reading the fixture the segment ends inside.

Departments, counters and checkouts are blocked instead, and `shelfPoint()` handles them by
walking the fixture's perimeter and taking the nearest open cell, biased toward the front of
the store. That is why an item in Coolers gets an approach point but no aisle code — and why
`isAisleCode()` in `format.ts` exists, so nothing says "aisle Coolers".

`blockedGrid()` rasterizes every blocking fixture into a cached `Uint8Array`, one byte per
square meter, keyed by floorplan id. Floorplans are static, so the cache is permanent. The
whole module is pure data with no server dependency, so a client component could import it
directly; `StoreMap` instead takes the floorplan out of the `/api/route-plan` response, which
keeps the map and the route it draws guaranteed to be the same version of the building and
keeps the floorplan data out of the client bundle.

## Pathfinding

`findPath()` is A* over that grid, 8-connected, with an octile heuristic and a binary heap
ordered on f-score. `gScore`/`fScore` are `Float32Array`, `cameFrom` is an `Int32Array`, the
closed set is a `Uint8Array` — one allocation each per call, no objects in the hot loop.

Two rules matter for the result looking sane:

- **No corner cutting.** A diagonal step is rejected if either of the two orthogonal cells it
  passes between is blocked. Without this, the route squeezes through the corner where two
  gondolas meet and the drawn line goes through a shelf.
- **Targets get snapped.** `snapToWalkable()` spirals outward up to 11 m for the nearest open
  cell, because a computed stand-point occasionally lands inside a fixture.

The raw result is a grid staircase, which is not how anyone walks. `simplify()` string-pulls
it: hold an anchor, extend forward while `clearLine()` — a Bresenham walk testing every cell
against the grid — still sees the far point, and drop a vertex when it does not. What comes
out is the three or four straight runs a person would actually take.

`directions()` turns those runs into `Step[]`:

- Segments shorter than about 4 m are folded into the previous run rather than emitted, since
  nobody says "in 8 feet turn left, then in 6 feet turn right". The final segment is never
  folded, because it is the one that ends at the product.
- Heading is one of eight compass points, using a 2:1 dominance ratio before a move counts as
  diagonal. Because y = 0 is the back wall, north is phrased as "toward the back of the store".
- Turns come from the sign of the cross product against the previous run's direction — under
  22° is straight, over 60° is a full turn, in between is a slight one. Screen y grows
  downward, so a positive cross product is a right turn.
- Distances are rounded to the nearest 5 ft, with a 5 ft floor, by `format.feetValue()`.
  The step list in the UI calls the same function, so the instruction text and the distance
  column beside it can never disagree. False precision in a walking instruction reads as a lie.
- A landmark within 7 m of the segment's end is appended, but only on turns, where it is
  actually useful for confirming you are in the right place.
- The arrival step is assembled from the aisle code, the side you face and the shelf height.

## Multi-stop ordering

`planRoute()` runs A* between every pair of nodes (the entrance plus each stop) and keeps both
the distances and the paths. `orderStops()` then seeds with nearest-neighbour from the
entrance and improves it with 2-opt until no reversal shortens the total or a guard of 40
passes trips.

Exact TSP is unnecessary here and would be the wrong engineering. A real shopping list is
under a dozen items; on that size 2-opt lands on the optimum or within a percent of it, and
the error term is dwarfed by the fact that we do not know which register will be open. The
all-pairs A* is the expensive part, and it is bounded the same way: n + 1 nodes means
n(n+1)/2 searches on a grid that is at most 118 × 72.

Every leg is simplified and given its own instructions, then a final leg to
`floorplan.checkouts[0]` is appended, because the trip is not over when you have the thing in
your hand. Leg time is path length at 1.05 m/s — in-store pace, not sidewalk pace — plus
25 seconds of dwell per product for actually spotting it on the shelf. The checkout leg gets
no dwell.

## The ranking model

`totalMinutes` is the number the whole product turns on, and it is a sum of four parts — one
measured, three modelled:

| component | source | what it is |
| --- | --- | --- |
| drive | `sources/osrm.ts` | a real road ETA from the OSRM table request. When OSRM cannot answer for a destination it falls back to `geo.driveMinutes()` — haversine × a detour factor (1.55 under 1.2 km down to 1.2 over 12 km) ÷ a time-of-day speed (17 mph in the weekday morning rush, 15 in the evening one, 32 mph between 10 PM and 6 AM, 24 otherwise), plus a flat 2.5 min — and that row is relabelled `Estimated from distance` |
| park | `geo.parkingMinutes()` | 1.5 min plus footprint ÷ 3000, capped at 3 — 4.2 min at a supercenter, 2.3 at a small-format store |
| in-store walk | `pathfinding.planRoute()` | the length of the A* route through this store's archetype floorplan, at 1.05 m/s, plus 25 s dwell per item |
| checkout | `engine.checkoutMinutes()` | 4 min base at a big-format store, 2.5 at a small one, × 1.6 in the after-work crush, × 1.5 on weekend afternoons, × 0.7 after 9 PM |

`closingBufferMinutes` is `minutesUntilClose − totalMinutes`: minutes between your projected
arrival at the register and the doors locking. Negative means you would not make it. When the
shop had no `opening_hours` tag, those closing times come off an assumed schedule for the
format, and `store.hoursAreReal` is false so every surface can say so.

`scoreOptions()` normalizes time, price and distance across the field — but the field is the
*reachable* subset: stores that are open now and have a positive buffer. Only if nothing is
reachable does it normalize across everything. So a store you cannot make never drags the
scale around for the stores you can.

Five terms, weighted per mode, each 0–1 and summing to 1 within a mode:

| | time | price | stock | buffer | distance |
| --- | --- | --- | --- | --- | --- |
| `urgent` (Fastest) | 0.42 | 0.12 | 0.24 | 0.16 | 0.06 |
| `cheapest` | 0.18 | 0.54 | 0.18 | 0.04 | 0.06 |
| `closest` | 0.18 | 0.08 | 0.14 | 0.04 | 0.56 |

The stock term is the mean confidence across requested items, so a fresh, deep count beats a
three-hour-old count of two units even when the times are equal — and provenance caps it, so a
modelled row can never score more trustworthy than a real one (`CONFIDENCE_CEILING`: live 0.99,
reported 0.85, estimated 0.70). The buffer term saturates at 45 minutes — past that, more slack
stops being information. A store missing an item scores a flat 0.35 on price, since a subtotal
for a partial basket is not comparable to a complete one.

Then closing time gates the result, as multipliers on the finished score: × 0.72 if the store
does not have everything, × 0.12 if it is closed right now, × 0.18 if you would arrive after
it locks, × 0.82 if you would arrive with under 12 minutes to spare. Those are deliberately
brutal. The failure this product cannot afford is sending someone across town to a dark
parking lot, so an unmakeable run has to fall below a slower makeable one no matter how cheap
it is or how good its stock looks.

The same pass writes `runScore` and `reasons` — "Cheapest — $0.70 less than the next one",
"Closes at 9 PM — 17 min to spare, go now", "Stock for AA Batteries here is estimated, not
checked — call ahead". **Nothing renders either of them today**: the list shows the ranking by
its order, and the urgent half of `reasons` is said again by `StoreRow`'s hours line and
`StoreDetail`'s closing phrase. They are computed and thrown away; see `ROADMAP.md`.

## Module graph

```
  app/layout.tsx → app/page.tsx
        │
        ▼
  components/ArrowApp.tsx ──── SearchField ──▶ lib/speech.ts
        │                 ├─── ResultList ─ StoreRow
        │                 ├─── Disambiguation · EmptyState
        │                 └─── StoreDetail ─┬─ StoreMap ─ RouteSteps
        │                                   └─ ArrowNav
        │                                          (all four use Provenance)
        │ POST /api/ask         │ POST /api/route-plan     POST /api/vision
        ▼                       ▼                          (no caller today)
  app/api/ask/route.ts    app/api/route-plan/route.ts            │
        │                       │                                ▼
        │                       │                      app/api/vision/route.ts
        ▼                       │                                │
  lib/assistant.ts ◀── imessage/conversation.ts                  │
   ask() · replyToText()        ▲   respond()                    │
        │        │              │                                │
        │        │        imessage/bridge.ts · demo.ts · selftest.ts
        │        │              │                                │
        │        └──▶ lib/search.ts ──▶ lib/catalog.ts ◀─────────┘
        │                       │              │
        └────▶ lib/engine.ts ◀──┴──── imessage/conversation.ts
                    │
    ┌──────────┬────┴───────┬─────────────┬───────────────┬────────┐
    ▼          ▼            ▼             ▼               ▼        ▼
 stores.ts   geo.ts     hours.ts    inventory.ts   pathfinding.ts  rank.ts
    │  │       ▲                      │      │            │  │       │
    │  └───────┘                      │      ▼            ▼  └───┬───┘
    └──▶ retailers.ts ◀───────────────┘   floorplans.ts ◀────┘   ▼
                                                             format.ts

  lib/sources/ is the only layer that knows a URL:
    stores.ts   ──▶ sources/osm.ts          (Overpass; throws OverpassError)
    engine.ts   ──▶ sources/osrm.ts         (falls back to geo.ts, relabelling)
    inventory.ts──▶ sources/kroger.ts · sources/bestbuy.ts
    catalog.ts  ──▶ sources/openfoodfacts.ts
  Nothing above that layer constructs a URL, and nothing below it knows about ranking.

  types.ts imports nothing and is imported by every module above except format.ts
  and speech.ts, which import nothing either.
  engine.ts also reaches catalog.ts, floorplans.ts and retailers.ts directly;
  route-plan/route.ts reaches floorplans.ts and retailers.ts to attach the floorplan
  and the chain profile — never inventory, which comes back out of routeInStore().
  pathfinding.ts reaches format.ts for `feetValue`, so the walking distance in an
  instruction and the one in the UI's step list come out of the same rounding.
  vision/route.ts touches only catalog.ts and the Anthropic SDK — it never
  reaches the engine, because a photo is just another way to make a search term.
  imessage/conversation.ts imports assistant.ts, engine.ts and format.ts and
  nothing from src/app or src/components; imessage/bridge.ts imports it, plus
  stores.ts for the fallback origin.
  quantity.ts sits at the leaf end — it imports only types.ts and format.ts —
  and search.ts, catalog.ts, assistant.ts and three components import it, so
  "8 ct" and "3 bags of ice" are parsed in exactly one place each.
```

The dependency direction never reverses. `format.ts` makes no decisions and imports nothing;
`types.ts` is the leaf; nothing in `src/lib` imports from `src/components` or `src/app`.
That is what makes the text bridge possible: `imessage/conversation.ts` runs the entire
decision layer in a plain Node process with no framework attached, importing the same modules
the API routes do.
