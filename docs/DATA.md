# Data

Where every number on screen comes from, source by source, and what is still modelled.

The rule the whole app is built around: a fact carries its `SourceRef` (`src/lib/types.ts`)
from the adapter that produced it all the way to the pixel that renders it, and a fallback
changes the label at the same instant it changes the number. `npm run check` audits every
`Inventory` row produced in a run against two invariants — nothing claims `live` without a
configured key behind it, and nothing modelled claims a real aisle.

| provenance | means |
| --- | --- |
| `live` | the retailer's or router's own answer, for this store, just now |
| `reported` | real data, but not per-store or not per-minute |
| `estimated` | modelled — directionally useful, not a promise |

## The shop index — OpenStreetMap

`src/lib/sources/osm.ts` → `src/lib/stores.ts`. Free, no key, community-maintained.
Provenance `reported`, always: the shop is real and somebody surveyed it, but the tags can
be years old and are never per-store-live. `source.url` points at the exact OSM feature, so
a sceptical user can check us.

- **One Overpass request per search**, never one per store. Ten shop types plus
  `amenity=pharmacy`: supermarket, department_store, convenience, chemist, pharmacy,
  hardware, doityourself, electronics, variety_store, greengrocer.
- **Mirrors** are tried in order on 429/502/503/504, 16 s per attempt inside a total
  failover budget the caller sets (`deadlineMs`). A regional extract is asked only when
  the search centre sits inside that extract; otherwise a continent-limited instance
  would return zero shops and look like an empty neighbourhood. Global instances follow.
  If all of them fail it throws `OverpassError` — and `engine.findStores` turns that into
  `StoreIndexUnavailable`, which `/api/ask` turns into a 503 naming OpenStreetMap. There
  is no path that invents a shop.
- **Caching, because Overpass is donated infrastructure.** Key is the centre rounded to
  ~100 m and the radius bucketed to 500 m, so GPS drift is still a hit; 3-hour TTL, 32
  entries, LRU. Concurrent identical searches share one in-flight request. Every successful
  fetch is also written to `.cache/osm/` (`AISLE_DISK_CACHE=off` disables it), and a total
  network failure serves the newest thing on disk however old it is — shop locations are not
  perishable, and the `SourceRef` still carries the original fetch time.
- **Set `AISLE_CONTACT`** in any deployment. It goes into the User-Agent, which is what
  Overpass asks for.

`stores.ts` turns a place into a `Store`:

- **Name, coordinates, address and phone** are the OSM tags. An unnamed shop is dropped —
  "go to the convenience store" helps nobody. Plenty of shops have no `addr:*` tags at all,
  and then the address is simply empty rather than invented.
- **Opening hours** are parsed from the `opening_hours` tag with the `opening_hours` library
  (`src/lib/hours.ts`), which is what makes `Su 10:00-18:00; PH off` mean something. When the
  tag is missing or unparseable, the week falls back to a per-format archetype
  (supermarket / convenience / pharmacy / bigbox / hardware / electronics) and
  **`hoursAreReal` is false**. Every surface that prints a closing time can see that flag:
  the row's provenance facts downgrade Hours to `Estimated`, and `SourceSummary` says
  "opening hours are assumed" when none of the shops on the board had a real tag.
- **De-duplication.** Big stores are often mapped twice, as a POI node inside their own
  building way. Same normalized name within 150 m is one shop, and the better-surveyed
  element (real hours > address > phone) wins.
- **Chain recognition** matches `brand`, `name` or `operator` against the seven chains in
  `retailers.ts`, with `brand:wikidata` as the precise fallback. A match sets `store.brand`
  and lets the UI paint that chain's mark and colour.
- **`retailerId` on a shop that is NOT a recognised chain is an assortment archetype, not a
  brand claim.** An independent corner store is costed against the nearest chain profile we
  have, because that is the only pricing and category model available — but
  `isKnownChain()` / `storeMark()` exist so that nothing renders CVS red on "Sean's Place".

`FALLBACK_ORIGIN` is downtown Seattle (47.6101, −122.3344), used when geolocation is denied
or unavailable, and the header says "Default area" instead of "Near you" so the user knows.

## Drive times — OSRM

`src/lib/sources/osrm.ts`. The public demo server, free, no key. `travelTimes()` scores
every candidate in ONE table request and returns per-destination minutes, road metres and a
per-destination `SourceRef`.

- A measured row is `{ id: 'osrm', label: 'Road routing', provenance: 'live' }`.
- A destination OSRM could not solve — or the whole request, when it times out or fails —
  degrades to `geo.ts`: haversine × a detour factor by distance band ÷ a time-of-day speed,
  plus a flat 2.5 min of getting-to-the-car. Those rows carry `MODEL_TRAVEL_SOURCE`,
  `Estimated from distance`. The number and the label move together; that is the whole
  contract of this module.
- `TravelTimes.source` (the batch-level ref) is only `live` when *every* entry was measured,
  because the batch ref is what gets printed at the top of a list.
- No traffic. OSRM's demo profile is free-flow driving, so a measured ETA is a real road
  route but not a real rush hour.

## Products — two tiers

`src/lib/catalog.ts`.

| tier | what | provenance |
| --- | --- | --- |
| curated | 71 hand-written products across 19 categories: chargers, cables, batteries, bulbs, medicine, nappies, cards, tape, poster board, propane, charcoal, jumper cables, umbrellas | `reported` — "Arrow catalog" |
| Open Food Facts | packaged food and drink, fetched on demand: real brands, real pack sizes, real barcodes, real photographs | `reported` — "Open Food Facts" |

There is no free open database of the non-grocery half, which is why tier 1 exists and is
hand-written. Its `keywords` field is the load-bearing one: it is what a stressed person
actually types or says, including the wrong word for the thing.

Open Food Facts publishes **no prices** (Open Prices is a separate, much sparser dataset), so
`msrpCents` on an OFF product is modelled and says so in its own `msrpSource`. The pack size
is real and carries `sizeSource`, which is why an "each" price derived from it is allowed.

`src/lib/sources/openfoodfacts.ts` tries Search-a-licious first, the v1 CGI search second and
the v2 barcode endpoint for an exact code, and fails soft in every direction: a timeout, a
503, an HTML error page or a parse error all become an empty list, and the caller carries on
with local results.

## Price, stock and aisle

`src/lib/inventory.ts` is a router, not a simulator. For each store × product it asks
whichever adapter could possibly be right about that shop, and falls back to a deterministic
model when none can.

**Kroger** (`KROGER_CLIENT_ID` + `KROGER_CLIENT_SECRET`, free tier, `product.compact` scope).
Covers Kroger, Fred Meyer, QFC, Ralphs, King Soopers, Smith's, Fry's, Dillons, Harris Teeter,
Mariano's, Pick 'n Save, Food 4 Less, City Market. This is **the only real aisle source in
the app**: `data[].aisleLocations[]` is planogram data for that specific store, and when it
is present the row is `live` with `aisleIsReal: true`. When it is absent the price is still
live and the aisle falls back to the modelled placement with `aisleIsReal: false`. A Kroger
location has to sit within 400 m of the OSM shop before we will call them the same building.

**Best Buy** (`BESTBUY_API_KEY`, free). Per-store price and availability for electronics.
Best Buy publishes no planogram, so **every** Best Buy row is `aisleIsReal: false`: the price
and "is it on the shelf" are real, the position inside the store is modelled. Those are
different claims and the type keeps them apart.

**Everything else — the model.** `modelInventoryFor()` generates a row from a single seed:

```
seed = FNV-1a("<storeId>:<productId>")   →   mulberry32(seed)   →   one row
```

FNV-1a because it is stable across processes, machines and runs. The same store and product
always yield the same quantity, price, aisle, shelf height and staleness — forever — which is
what makes screenshots stable and bugs reproducible. The store id is the OSM feature id, so a
given shop's modelled shelf stays put between searches.

What each row gets, in draw order:

1. **Fixture.** Uniform choice among the fixtures in that store's floorplan whose
   `categories` include the product's category. `aisle` is copied off the fixture, so the code
   shown to the user ("W9", "7") is the one the router walks into — or a department name
   ("Coolers"), which is why `isAisleCode()` exists and nothing says "aisle Coolers".
2. **In stock or not.** Base 88%, minus 22 points if MSRP is over $150, minus 5 if the product
   is flagged `urgent` (the panic-buy items are the ones that run out), minus 10 on the
   `pharmacy` floorplan, which has less shelf space — that is now a property of the *format*
   the OSM shop type mapped onto, not of a chain.
3. **Quantity.** 10% chance of exactly one — the "last one on the shelf" case, which exists
   because it is the case the UI most needs to handle. 14% chance of 2–4. Otherwise 6–31.
4. **Price.** MSRP × the archetype chain's `priceIndex` (Walmart 0.93, Home Depot 0.98,
   Target 1.00, Best Buy 1.06, Walgreens 1.19, CVS 1.22, Whole Foods 1.31) × jitter 0.94 to
   1.08, rounded to end in 9. An 18% chance of a markdown of 12–28%, which sets
   `wasPriceCents` so the original can be shown struck through.
5. **Placement.** `bay` 0.12–0.88 along the corridor, `side` left or right, `shelf` one of
   top / eye / waist / bottom.
6. **Staleness.** `checkedMinutesAgo`, 4 to 240 minutes.

Every one of those rows carries `MODEL_SOURCE` — `Estimated` — and `aisleIsReal: false`.

One consequence of a single seeded stream: the draws are order-dependent, and step 3 consumes
a different number of draws depending on the branch. Insert a field, reorder a branch, or
change how many times `rand()` is called anywhere upstream, and every modelled row in the app
changes. That is fine — nothing depends on any specific value — but a diff that looks cosmetic
can move every number on screen, so re-run `npm run check` and `npx tsx scripts/smoke.ts`
after touching this file.

`retailer.carries` is applied before any of it: the archetype chain's category list decides
whether a shop can produce a row at all, so an electronics-format shop never produces a row
for nappies. It is absent from the results rather than shown as out of stock, which is the
right answer to "where can I get this".

**The fan-out.** `inventoryMatrix()` is the batch entry point and the only one the engine
uses; a loop of awaited `inventoryFor()` calls would serialise a dozen round trips. Six
lookups run at a time (free tiers have per-second limits, and a 429 would drop every row back
to the model). The deadline degrades a **cell**, never the matrix, and it degrades it to
exactly what the model would have produced — same row, same `MODEL_SOURCE`. A live answer
that arrives after the deadline is discarded rather than shown under a label that has already
been rendered.

### Staleness and confidence

A real inventory feed is not a fact. It is a batch export of a count that was correct at some
point, from a system that drifts through theft, mis-scans, misplaced units and the shopper who
is holding the last one while you read the screen. A product that renders "In stock" as though
it were a promise will eventually send someone across town for nothing.

So `confidence()` scores each row 0–1 from two things, under a ceiling set by provenance:

```
confidence = min(ceiling, 0.25 + 0.45 · e^(−age / 150) + 0.4 · min(1, quantity / 8))
ceiling:  live 0.99 · reported 0.85 · estimated 0.70
```

Age decays exponentially with a 150-minute time constant. Depth saturates at eight units —
beyond that, one more unit tells you nothing. The 0.25 floor says an existing row is always
worth something. The ceilings are the part that must stay monotonic: a modelled guess must
never be able to score more trustworthy than a real number, however fresh the guess looks.

Confidence is not a badge. It is a weighted term in the ranking (0.24 of the score in Fastest
mode), and it is why a store that is closer and sooner can still lose.

Stock levels are separate and blunt: 0 is out, 1 is "Last one", 2–5 is "Only a few left",
above that is "In stock". The last-one case is called out because it changes behaviour — you
go now, or you call. And when the shelf holds fewer than you asked for, `shortfall()` says the
number only where the number is real: a live row from a feed that publishes buckets ("LOW")
gets "May not have 3 here", because printing "only 2 left" off a word is inventing a count.

## Modelled: floorplans

`src/lib/floorplans.ts` has four hand-built archetypes — `bigbox` (Supercenter, 106 × 76 m),
`pharmacy` (Neighborhood store, 54 × 42), `electronics` (Electronics store, 68 × 50) and
`hardware` (Home improvement, 118 × 72) — with aisle banks, departments, counters, registers,
entrances and named landmarks. `stores.ts` maps each OSM shop type onto one of them
(supermarket, department_store and variety_store → bigbox; convenience, chemist,
pharmacy and greengrocer → pharmacy; hardware and doityourself → hardware; electronics →
electronics), and a recognised
chain uses its own chain profile's plan instead.

**This is the one layer with no real source at all.** No free feed publishes store geometry,
so the plan is a plausible store of that format rather than this store. Everything that draws
it says so: the map carries "Modelled layout" in its provenance tag and "The sign in the shop
wins" under the plan, the navigator says "Directions are from a modelled layout", and the text
channel appends "Aisle numbers here are our best guess — the sign hanging over the aisle wins"
whenever a route's aisles are modelled.

Aisle numbering, aisle names and the category assigned to each aisle are invented, though
modelled on how these formats organize themselves. Each bank declares one category list per
corridor, index-aligned with the aisle number, and that list is the only thing that decides
where a product can be shelved. Every bank also carries a long sign name
(`W3 · Household & Hardware`); nothing renders it today — the map paints the code only.

`Retailer.fixtureLabels` renames fixtures a shared plan gets wrong — Whole Foods' profile
turns "Pharmacy" into "Prepared Foods" and "Photo" into "Bakery" — and `StoreMap` applies it
when it labels fixtures. It only bites on the plan those fixture ids belong to.

Three categories (beauty, toys, sporting) have shelf space in the floorplans and no products
in the curated catalog, so those aisles can never be a destination today.

## Still modelled, and why

| thing | why it is not real |
| --- | --- |
| the floorplan and the shelf position | nobody publishes planograms for free; even Kroger gives an aisle code with no map behind it, and "left side, eye level" comes from no feed anywhere |
| price and stock outside Kroger / Best Buy | cross-retailer inventory is a commercial arrangement, one chain at a time |
| parking minutes | no lot data exists to buy |
| checkout queue minutes | same, and it is the number every shopper feels most |
| drive time when OSRM is down | and it relabels itself when it happens |
| opening hours where OSM has no tag | `hoursAreReal: false` says so on every surface |

## What going further looks like

The seams are already cut and the shape is proven; what is left is coverage.

- **More inventory adapters.** `inventoryFor()` is the seam and it is already async, already
  concurrency-limited, already deadline-degraded. A new chain is a new file in
  `src/lib/sources/` that answers `canAnswer(store, product)` synchronously (so an unconfigured
  adapter never touches the network) and returns a row stamped with its own `SourceRef`.
  Expect per-chain schemas, partial coverage, and to say "we do not know" for chains you have
  not signed.
- **A better places layer.** OSM coverage varies by city; a commercial places API would add
  reliable hours and holiday exceptions. Hours need to be live, not annual — the closing-time
  gate is the most load-bearing number in the ranking, and a stale holiday schedule ruins it.
- **Traffic-aware routing.** OSRM's demo server is free-flow and rate-limited. A commercial
  directions API also gets you an ETA to the *parking lot* rather than to a centroid.
  `parkingMinutes()` stays a model either way.
- **Indoor floorplans with planogram data.** The genuinely hard one, and the moat. The
  realistic paths are a partnership with a chain for their internal maps, a mapping vendor
  with indoor coverage, or what this build does: aisle codes plus an archetype layout per
  format, which gets most of the value at a fraction of the fidelity. Planograms change
  seasonally and per store, so this is not a one-time ingest.
- **A shared cache in front of Overpass.** The OSM cache is per-process and in-memory plus a
  local disk copy, which on serverless means one cache per instance. A real deployment wants
  Redis/KV in front of it, or a nightly bulk import of the shop layer.
