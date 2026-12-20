# Arrow

You need a thing in the next hour — a charger, a birthday card, a bag of ice — and the
question is not "what should I buy", it is "which store do I drive to". Arrow takes one
sentence — typed or spoken — works out which shops near you have that thing on the shelf,
and ranks them by how long the whole run actually takes: drive, park, walk the aisles,
stand in line. Then it walks you to the spot inside the store, turn by turn, on a
floorplan and on a full-screen arrow.

## What is measured and what is modelled — read this first

Every fact on screen carries a `SourceRef` (`src/lib/types.ts`) with one of three
provenances, and the UI renders the label next to the number. Nothing is anonymous.

| provenance | what it means | where it comes from today |
| --- | --- | --- |
| `live` | the retailer's or router's own answer, for this store, just now | Kroger price + **real aisle**, Best Buy price + stock, OSRM drive time |
| `reported` | real data, but not per-store or not per-minute | OpenStreetMap shops and opening hours, Open Food Facts products, the hand-written catalog |
| `estimated` | modelled — directionally useful, not a promise | the floorplan and shelf position, price/stock with no retailer key, drive time with OSRM down |

**Real, off the network:**

- **Shops, addresses and opening hours** — OpenStreetMap via Overpass (`src/lib/sources/osm.ts`).
  Real places you can open on osm.org; `source.url` links the exact feature. Where a shop
  has no `opening_hours` tag, hours are assumed from the format and `hoursAreReal` is false.
- **Drive times and road distance** — OSRM, one table request for the whole candidate list
  (`src/lib/sources/osrm.ts`). Per-destination failure falls back to the distance model and
  relabels that row `Estimated from distance` as it goes.
- **Grocery products** — Open Food Facts: real brands, pack sizes, barcodes, photographs
  (`src/lib/sources/openfoodfacts.ts`). OFF publishes no prices, so the price on an OFF
  product is modelled and carries its own `msrpSource`.
- **Per-store price, stock and aisle** — Kroger (`KROGER_CLIENT_ID`/`KROGER_CLIENT_SECRET`)
  and Best Buy (`BESTBUY_API_KEY`). Kroger's `aisleLocations` is the only real aisle source
  in the app; a Kroger row with one sets `aisleIsReal: true`. Best Buy publishes no
  planogram, so its rows are live on price and stock and modelled on position.

**Still modelled, and labelled everywhere it shows:**

- **Price, stock and aisle for every shop no adapter covers** — with no retailer key
  configured that is all of them. Generated deterministically from a hash of
  `store id + product id`, so the same pair always yields the same row and the app is
  reproducible; every one of those rows is stamped `Estimated`.
- **Floorplans.** Four hand-built archetypes, mapped onto OSM shop types. The layout is a
  plausible store of that format, not this store. The map says so under the plan and the
  navigator says so under the arrow.
- **Shelf position** — "left side, eye level" — is modelled even on a live row, because no
  feed publishes it.
- **Parking and checkout queue time.** Nobody sells that data.

The decision and navigation layers are real code doing real work:

- **Search** — filler stripping, term splitting, a weighted scorer with Sørensen–Dice
  bigram fuzzy matching, quantity parsing, and an ambiguity gate that refuses to guess
  between a cable and a power bank (`src/lib/search.ts`, `src/lib/quantity.ts`).
- **Ranking** — a weighted model over drive time, parking, in-store walk, checkout queue,
  price, stock confidence and closing-time buffer (`src/lib/rank.ts`).
- **Pathfinding** — A* on an 8-connected occupancy grid, string-pulled with a Bresenham
  visibility check, then segmented into instructions a person can follow while walking
  (`src/lib/pathfinding.ts`).
- **Multi-stop ordering** — nearest-neighbour seed plus 2-opt, so a three-item list is
  picked up in one sweep instead of three trips down the same aisle.
- **The in-store walk time that feeds the ranking is the length of that actual A\* path**,
  not a guess. Two shops with the same drive time rank differently because one of them
  makes you walk further inside.

`docs/DATA.md` is the full accounting, source by source.

## A worked example

Captured from the fallback origin (downtown Seattle) with no retailer keys configured, so
every price and aisle below is modelled and labelled as such. The shops are real OSM
shops; run it yourself and you will get the shops around *you*, and different numbers.

You type **"3 bags of ice"**.

"ice" is ambiguous — bagged ice or ice cream — so instead of guessing, Arrow asks, and
carries the three through the question: whichever you pick, it is three of them.

You pick Bagged Ice. Arrow asks OpenStreetMap for every shop it understands within ~4 km,
drops the ones whose format does not stock the category, scores them all in one OSRM table
request, and returns the best runs:

```
Dimples          0.2 mi    7 min   $12.57    likely in Coolers   (3 × $4.19)
Sean's Place     0.3 mi    7 min   $16.47    likely in Coolers   (3 × $5.49)
Ethioblue        0.4 mi    8 min   $16.17    likely in Coolers   (3 × $5.39)
Target           0.3 mi   12 min   $14.07    likely aisle G4     Only 1 of 3 here
```

The subtotal is the count times the shelf price, the "cheapest" sort is cheapest for three
bags rather than for one, and a shop with fewer on the shelf than you asked for says so
instead of "In stock" — with the number when the row carries a real count, and "May not
have 3 here" when the source publishes only a bucket ("LOW") and a number would be
invented.

Tap a shop and the sheet shows the plan inside it; "Walk it" hands you the navigator —
one arrow, one instruction, one distance, advanced by you, because the app cannot see
where you are and does not pretend to.

## Quick start

Node 20.9 or newer.

```bash
npm install
npm run dev
```

Open http://localhost:3000. The app asks for geolocation on load. Allow it and the shops
are the ones actually around you — the header says "Near you". Deny it, or use a browser
that will not offer it, and it searches from downtown Seattle and says "Default area"
instead. No key is needed for any of this.

Try `phone charger` for the disambiguation path, `3 bags of ice` for quantities,
`bag of ice, charcoal and paper plates` for a multi-stop route inside one shop,
`aa bateries` to watch the fuzzy matcher work, or `tylenol` for a single confident hit.

You can also talk to it: the mic button uses the browser's own speech recognition
(`src/lib/speech.ts`), which works in Chrome and Safari and hides itself where it does not.

Checks and probes:

```bash
npm run check          # engine + provenance invariants (AISLE_SKIP_NETWORK=1 for offline only)
npm run test:cache     # the OSM cache: memory, disk, staleness
npm run test:sources   # adapter parsing against committed fixtures
npm run probe:osm      # what Overpass returns near a point
npm run probe:osrm     # OSRM against the distance model
npm run probe:off      # Open Food Facts search
npm run probe:retail   # which retailer keys are wired up, and what they answer
npm run shots          # headless screenshots at four device sizes, with overflow detection
npx tsx scripts/smoke.ts   # print-and-eyeball end-to-end run; no npm script, no assertions
```

## Text it instead

`ask()` in `src/lib/assistant.ts` is the only brain in the codebase, and `replyToText()`
renders the same answer as plain text with no interface at all — shop, price, aisle,
distance, closing time, and a `DIR 1` prompt for walking directions. `imessage/conversation.ts`
turns one inbound text into one outbound string on top of those two functions, and the bridge
polls the Messages database, hands each incoming text to it, and sends the answer back. The
bridge is plumbing, an allowlist and a rate limiter; there is no second product inside it.

The fastest way to see it is the offline demo. It opens no database and sends nothing — but
it does reach the network, because `ask()` does:

```bash
npm run imessage:demo                      # scripted conversation, prints only
npm run imessage:demo -- "aa batteries" "cheapest"
npm run imessage:check                     # asserts on epoch, escaping, handles, splitting, STOP
```

The bridge itself needs macOS — Full Disk Access to read the chat database, Automation access
to send:

```bash
npm run imessage                           # dry run, prints and sends nothing
npm run imessage -- --test "tylenol"
npm run imessage:live                      # actually texts people
```

`imessage/README.md` has the setup, and `imessage/config.example.json` the settings.

The text channel is also a design tool: if an answer does not read correctly as a message with
no interface around it, the copy is wrong.

## Configuration

Nothing is required, but everything is a network call: the shop index, road routing and
grocery search all run without a key, and the app is unusable offline.

| variable | what it buys | without it |
| --- | --- | --- |
| `KROGER_CLIENT_ID` / `KROGER_CLIENT_SECRET` | live per-store price and a real aisle at Kroger banners | those shops get modelled rows, labelled |
| `BESTBUY_API_KEY` | live per-store price and stock at Best Buy | same |
| `AISLE_CONTACT` | identifies this deployment to Overpass in the User-Agent | an anonymous UA on donated infrastructure |
| `ANTHROPIC_API_KEY` | `POST /api/vision` turns a photo into catalog ids | the route answers `{ unconfigured: true }` |

```bash
cp .env.example .env.local   # then paste what you have
npm run probe:retail         # prints exactly which sources are wired up
```

`/api/vision` currently has **no caller**: the photo path was built as an endpoint and the
search field has no camera button, so nothing in the running app reaches it. The endpoint
still works, still constrains the model to real catalog ids, and still re-checks every id
against the catalog before answering. Wiring it back into the UI is in `docs/ROADMAP.md`.

## Where things are

```
src/app/          routes and three API endpoints: ask, route-plan, vision
src/components/   ArrowApp · SearchField · ResultList · StoreRow · Disambiguation ·
                  EmptyState · StoreDetail · StoreMap · RouteSteps · ArrowNav · Provenance
src/lib/          the logic — assistant, engine, inventory, search, quantity, rank,
                  pathfinding, floorplans, stores, hours, geo, catalog, format
src/lib/sources/  the outside world — osm, osrm, kroger, bestbuy, openfoodfacts
scripts/          check.ts (invariants) · probes · shots.ts · smoke.ts · source tests
imessage/         the plain-text channel: conversation.ts is the turn, bridge.ts the
                  chat.db polling and sending, demo.ts an offline run of the same turn,
                  selftest.ts the assertions
```

- `docs/ARCHITECTURE.md` — how a request travels from the input box to a turn-by-turn walk.
- `docs/DATA.md` — every source, what it publishes, and what is modelled on top of it.
- `docs/ROADMAP.md` — what is worth building next, and what this build deliberately skips.
- `AGENTS.md` and `.impeccable.md` — the build contract and the design brief.
