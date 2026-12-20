# Roadmap

What this build is, honestly: a complete decision-and-navigation engine on real shops, real
road routing and real products, with per-store price and stock real for exactly two chains
and modelled — and labelled — everywhere else. The parts that are hard to get right (working
out what a person meant, deciding which shop is the best run, walking them to the shelf) are
finished. The parts that are expensive to get real (cross-retailer stock, planograms) are
behind adapters, and `DATA.md` says which is which.

This document is what I would build next and why, plus the things this build deliberately
skipped and the loose ends left in the code.

## Deliberately not built

**Inventory coverage beyond two chains.** Not a technical decision. There is no free
cross-retailer inventory API; going wider means per-chain commercial agreements. Kroger and
Best Buy are the two with a free public tier, and between them they prove both halves of the
claim: Kroger proves a real aisle is renderable end to end, Best Buy proves a live price with
a modelled position stays honest. Everything else is the deterministic model, stamped
`Estimated` on every row.

**Reserve and hold.** `Retailer` carries `supportsHold` and `supportsCurbside`, and nothing
reads either field. Holding an item is the obvious next thing a user wants after "aisle W9,
last one on the shelf", and it is also the point where the product stops being read-only and
starts needing accounts, per-retailer commerce APIs and a story for what happens when the hold
fails. That is a different product surface, not a feature.

**Multi-store split runs.** Today a basket that no single shop has completely is ranked by how
close to complete each shop gets. It never proposes "Target for the cable, the CVS next door
for the card". The machinery is closer than it looks — 2-opt ordering already exists in
`pathfinding.ts` and `complete` is already computed per store — but the honest version has to
rank a *sequence*: drive between two shops, park twice, queue twice. Usually the answer is
"just go to the one that has both", and shipping a feature that sends people on two-stop
errands to save $3 would be a bad product built on a good algorithm.

**Indoor positioning.** The floorplan animates a walker along the computed polyline, and
`ArrowNav` shows one instruction at a time that the person advances by hand. Neither knows
where you are. Live indoor position needs BLE beacons, UWB, Wi-Fi RTT or visual positioning,
all of which need hardware in the store or a per-store survey — and a compass heading on top
of a modelled floorplan would be a live-looking number over invented geometry. The navigator
says "Arrow can't see where you are" on screen, which is the honest version.

**Shared lists between friends.** "Grab ice on your way" is the obvious social feature, and it
is also the point where this becomes a product with accounts, a backend and a sync story.
Everything currently runs stateless; the first shared list ends that.

## What I would build next, in order

**1. Put the photo path back in front of a user.** `/api/vision` is built, constrained to real
catalog ids, re-verified on the way out — and has **no caller**: the current `SearchField` has
a mic button and no camera button, so nothing in the running app can reach it. Rebuilding the
capture control is half a day. The other half is the thing the old composer got wrong: it took
the top guess's *name*, put it in the text field and searched that string, so an answer the
model was specific about got re-derived by fuzzy matching over a name. Send
`productIds: [best.id]` instead, and let guesses two through four populate a clarify row — that
makes a photo of two similar cables ask the same question a typed "cable" asks, which is the
whole behaviour the ambiguity gate exists to produce.

**2. Render `reasons`, or delete them.** `scoreOptions()` writes a `runScore` and a list of
plain-language reasons for every option — "Cheapest — $0.70 less than the next one", "Stock for
X here is estimated, not checked — call ahead" — and **nothing in the app or the text channel
reads either field**. The urgent half is said again by the hours line, so what is actually
missing is the comparison: "CVS is 8 minutes sooner but its count is 3 hours old" is why the
second-place shop lost, and `scoreOptions()` already has every term in memory when it throws
them away. Either surface it or stop computing it; a ranking nobody can interrogate is a
ranking taken on faith, and nobody takes a store ranking on faith at 8:47 PM.

**3. Let the user pick the register.** The door half is built: `StoreMap` renders a button per
entrance on the two plans that have two doors, re-requests the route, and `ArrowNav` now reads
that same entrance so the walk and the plan cannot disagree. The register half is not.
`planRoute()` hardcodes `floorplan.checkouts[0]`, so `bigbox`'s self-checkout is defined, drawn
on the map and never routed to, even though self-checkout is usually the right answer for a
two-item run. The same `checkoutId`-shaped parameter that fixed the door fixes this, and it
changes a real number: the checkout leg is part of `totalMinutes`.

**4. "Leave by" instead of "closes in".** `ask()` already takes an injectable `now` and
`/api/ask` already forwards it; there is no UI for it. The question a user actually has is not
"how long does this take" but "how late can I leave and still make it", and that is
`minutesUntilClose − totalMinutes` solved for departure time — the numbers are all present.
This is the cheapest real feature on the list.

**5. Widen the free-tier adapters.** Kroger and Best Buy are wired. Walmart, Target and Home
Depot have no free public availability tier, but several chains expose store-level stock on
their own product pages, and commerce data vendors syndicate more. Each new adapter is one
file in `src/lib/sources/` with a synchronous `canAnswer` and its own `SourceRef`; the
interesting question each one answers is what happens to the ranking when one chain's feed is
live and its neighbours' are modelled, which the confidence ceilings already handle in theory
and nobody has watched in practice.

**6. Calibrate the model against something.** The ranking weights, the detour factors, the
queue multipliers and the confidence curve are hand-set from judgement. They are plausible and
internally consistent and nobody has checked them against reality. A real product logs which
shop the user chose, whether they arrived, and whether the item was there, and fits the
confidence curve to actual feed error rates per retailer. Until then the ranking is an
opinion, and it should be described as one.

**7. Scale the search.** 71 curated products in a linear scan with a hand-tuned scorer beats a
vector index at this size, and the ambiguity gate is the best thing in that module. Open Food
Facts already pushes the grocery half out to a remote search; at 100,000 local SKUs neither
holds: the scan needs an inverted index, and the gate needs a real notion of product class
rather than a hardcoded set of ambiguous words. The behaviour to preserve is the refusal to
guess — a system that confidently picks the wrong charger is worse than one that asks.

**8. Cache the in-store routing.** `findStores()` runs a full `planRoute()` for every candidate
shop on every query, and `planRoute()` runs A* between every pair of stops. For a three-item
list across fourteen shops that is a few hundred grid searches per question. It is fast enough
today at 118 × 72 and it will not be at a hundred shops with real floorplans. The fix is cheap:
rank on a straight-line estimate first, route properly only for the top few.

**9. A shared cache in front of Overpass.** The shop index is the one layer with no fallback,
and its cache is per-process memory plus a local disk copy — which on serverless means one
cache per instance and a cold start at the mercy of a donated service. Redis/KV in front of
it, or a nightly import of the shop layer, is the difference between "usually fast" and
"reliably fast".

## Loose ends in the current code

Not features — things that are already slightly wrong or half-connected.

- **`runScore` and `reasons` are computed and thrown away.** See item 2 above. They are
  the only outputs of the ranking that nothing consumes.
- **A parsed ranking mode never wins in the browser.** `parseQuery()` reads "cheapest" and
  "nearest" out of the wording, but `ArrowApp` always sends an explicit `mode`, and
  `assistant.ask()` prefers the explicit one. So "where's the cheapest HDMI cable" ranks by
  Fastest on the first ask, and the user has to press the Cheapest tab to get what they asked
  for. The text bridge, which sends no mode, behaves correctly. Either stop sending a mode on
  a fresh query, or have the results reply tell the client which mode the text implied.
- **Unused exports.** `bankWidth`, `aisleFixtures` and `findAisle` in `floorplans.ts`, and
  `getRetailer` and `carries` in `retailers.ts`, have no callers anywhere in `src`, `imessage`
  or `scripts`. Delete them or use them.
- **Data nothing reads.** Each aisle carries a long sign name in `floorplans.ts`
  (`W3 · Household & Hardware`) and the map paints only the code. `Step.landmark` is written by
  `directions()` and only ever consumed as part of `Step.text`. `Store.phone` comes off the OSM
  tags when a shop has one and is rendered nowhere — which is awkward, because "call ahead" is
  one of the ranking's own (also unrendered) reasons.
- **`findStores` options nothing sets.** `maxMeters`, `limit` and `requireComplete` are
  implemented and no caller passes them; `/api/ask` has no way to reach them. Either expose
  them or delete them.
- **Three empty categories.** `beauty`, `toys` and `sporting` have aisles and shelf space in
  the floorplans and zero products in the curated catalog, so those aisles can never be a
  destination. Open Food Facts does not cover them either.
- **A shop with no `addr:*` tags shows an empty address line.** `stores.ts` correctly refuses
  to invent one; `StoreDetail` renders the empty string anyway rather than dropping the line.
- **One runnable script still has no npm script.** `scripts/smoke.ts` is invoked with a bare
  `npx tsx` while everything else in `scripts/` has an entry. One line in `package.json` fixes
  it.
- **`scripts/smoke.ts` is a print-and-eyeball script.** It has no assertions. That mattered
  more when it was the only end-to-end run; `npm run check` now asserts thousands of
  invariants across the engine, the search, the quantity parsing, the provenance ledger and
  the rendered sentences, with an offline half (`AISLE_SKIP_NETWORK=1`) that still means
  something on a plane. What is still missing is golden-file coverage of the *modelled* rows:
  they are deterministic, so the exact ranking order and turn-by-turn text for a fixed store
  set could be frozen, and that is the test that would catch an accidental change to the draw
  order in `inventory.ts`.
