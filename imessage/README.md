# Arrow over iMessage

The pitch was "imagine if the in-store checker was connected to iMessage so it's that
simple." This makes that literally true on a Mac.

A daemon watches your Messages database for new texts, hands each one to the exact same
brain the web app uses — `ask()` in `src/lib/assistant.ts` — and texts the answer back
through Messages.app. Nothing about the matching, ranking or wording is reimplemented
here. If the web app gets smarter, so does the text thread, in the same commit.

```
you        aa batteries
Arrow      Dimples — likely aisle 5, $11.09, 9 min door to door.
           1. Dimples
              $11.09 · 8 ct · $1.39 each · likely aisle 5 · last one
              ...
you        dir 1
Arrow      Walk in and head toward the back left for 35 ft ...
```

The shops are real shops from OpenStreetMap near the configured origin, and the drive times
are real road routes. The price and the aisle are modelled unless a retailer key is
configured, which is why the word "likely" is in that first line — see the root README.

It reads chat.db read-only, never replies to anyone outside an explicit allowlist, and
sends nothing at all until you pass `--live`.

---

## Setup, five minutes

### 1. Prove the brain works — no permissions needed

```sh
npm run imessage:demo
```

This plays a full scripted conversation — lookup, disambiguation, in-store directions,
re-rank, multi-item run, a miss, `STOP`/`START` — and prints the exact text that would be
sent, split into messages the way the real bridge splits them. It never opens chat.db and
never launches osascript, so it works before you grant anything. It does reach the network,
because `ask()` does: the shops, the drive times and the grocery catalog all live off this
machine now, so the answers are the answers a texter would really get.

It is not a mock. `demo.ts` calls `respond()` in `conversation.ts`, which is the same
function `bridge.ts` calls for every real inbound text, which calls the same `ask()` and
`replyToText()` the web app calls. There is no code path in the demo that the bridge does
not also take.

Your own queries:

```sh
npm run imessage:demo -- "aa batteries" "cheapest" "dir 1"
```

There is also `--test`, which runs turns through the bridge binary itself:

```sh
npx tsx imessage/bridge.ts --test "phone charger" --test "3" --test "dir 2"
```

And a self-test for the fiddly, safety-critical parts — the Apple-epoch conversion, the
AppleScript escaping (round-tripped through the real `osascript` parser, including
injection attempts), the allowlist comparison, the `attributedBody` decode, the message
splitter, and `STOP`:

```sh
npm run imessage:check
```

### 2. Grant Full Disk Access

`~/Library/Messages/chat.db` is protected by macOS. The grant goes to the **terminal
app** running the process, not to node and not to this folder.

Click path on **macOS 15 (Sequoia)**, which is what these steps were checked against:

1. Open **System Settings**. Straight to the pane:
   ```sh
   open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
   ```
2. **Privacy & Security** → **Full Disk Access**.
3. Click **+** below the list and authenticate with Touch ID or your password.
4. Add your terminal: Terminal, iTerm, Ghostty, Warp, or Visual Studio Code.
5. Make sure its toggle is **ON**.
6. **Quit the terminal completely** — Cmd-Q, not just closing the window — and reopen it.
   TCC permissions are only picked up by a freshly launched process. This step is the one
   everybody skips.

Check it:

```sh
sqlite3 -readonly ~/Library/Messages/chat.db "select count(*) from message;"
```

A number means you are set. The exact failure without the grant is:

```
Error: unable to open database "/Users/you/Library/Messages/chat.db": authorization denied
```

The bridge detects that and prints the instructions above instead of a stack trace. It also
tells that case apart from "there is no database at that path", which sqlite3 reports almost
identically but which is a typo in `dbPath`, not a permissions problem — and which no amount
of clicking in System Settings will fix.

### 3. Configure who can talk to it

```sh
cp imessage/config.example.json imessage/config.json
```

Edit `allowFrom`. **This list is the whole safety model.**

```json
{
  "allowFrom": ["+15555550123", "you@example.com"]
}
```

- Only these handles ever get a reply. Everyone else is logged and ignored.
- An empty or missing list means **nobody** gets a reply. That is the default, and it is
  a safe way to run the bridge while you watch the log.
- Phone numbers match on the last 10 digits, so `+1 (555) 555-0123`, `5555550123` and
  `15555550123` are all the same person.
- Group chats are never answered, at all, regardless of who is in them.

Don't know your own handle? Run the bridge with an empty `allowFrom`, text your Mac from
your phone, and it logs the exact address to copy:

```
[21:14:02] ignored +15555550123 — not in allowFrom
```

Other knobs — wake word, origin coordinates, poll interval, rate limits — are documented
inline in `config.example.json`. `config.json` is gitignored; it has real phone numbers in it.

### 4. Dry run

```sh
npx tsx imessage/bridge.ts
```

**Dry run is the default.** It reads messages and prints, in full, the reply it *would*
have sent. Nothing leaves the machine. Text yourself, read the log, and only move on when
the answers look right.

```
[21:14:31] <- +15555550123 (iMessage): hdmi cable
[21:14:31] -> +15555550123 via dry-run, 431 chars
     | Sean's Place — likely aisle 7, $29.99, 7 min door to door.
     | ...
```

Add `--verbose` to see the senders being ignored and an escaped inline AppleScript
equivalent of each send. That preview is a readable stand-in, not the script the live path
runs: the live path passes the message text to `osascript` as argv and never interpolates it
into a script at all.

Two things will make the bridge stay quiet on a message that looks fine:

- **It is older than `maxMessageAgeMinutes`** (default 15). A Mac that was asleep wakes up
  to a backlog, and "aa batteries" answered ninety minutes late is worse than silence for a
  product whose whole premise is the next sixty minutes. The log says `stale <handle> — sent
  N min ago`. `--replay` ignores the cutoff, because re-reading old messages is its job.
- **The message is joined to a group chat**, even if it also arrived in a one-to-one thread.
  Ambiguous means group, and groups are never answered.

### 5. Go live

```sh
npx tsx imessage/bridge.ts --live
```

The first send triggers a macOS prompt asking whether your terminal may control Messages.
Approve it. If you dismissed it, that's **Privacy & Security → Automation → your terminal
→ Messages**, which is a *different* permission from Full Disk Access. `tccutil reset
AppleEvents` puts the prompt back.

### npm scripts

```sh
npm run imessage         # dry run — reads, prints, sends nothing
npm run imessage:live    # actually texts people
npm run imessage:demo    # scripted conversation, no chat.db, no sending
npm run imessage:check   # self-test: epochs, escaping, allowlist, attributedBody,
                         #   message splitting, STOP
```

---

## What a texter can say

Mostly: whatever they want. Anything that isn't one of the commands below goes straight to
`ask()` as a natural-language query, which is the point of the product.

| Message | What happens |
| --- | --- |
| `aa batteries` | Ranked stores that have it — price, aisle, drive time, closing slack |
| `hdmi cable and a birthday card` | Multi-item run, flagged if no single store has everything |
| `tylenol before it closes` | Urgency parsed out of the sentence; ranking shifts accordingly |
| `2` | Answers the "which one did you mean?" question. After a store list, it means store 2 |
| `DIR 2` | Turn-by-turn walk inside store 2, aisle by aisle, ending at a register |
| `CHEAPEST` | Re-ranks the last answer by price |
| `CLOSEST` | Re-ranks by distance |
| `FASTEST` | Re-ranks by door-to-door time |
| `HELP` | The command list |
| `RESET` | Forgets the conversation |
| `STOP` | The bridge stops replying to that person. `START` turns it back on |

`DIRECTIONS 2`, `route 2`, `walk` and `#2` all work too. Everything is case-insensitive.
Conversation memory expires after 30 minutes of silence — after that, `DIR 2` has nothing
to point at and says so.

## Example transcript

Captured from the fallback origin (downtown Seattle) with no retailer keys configured:

```
you  ›  phone charger

     ‹  Which "phone charger"?
        1. Apple Lightning to USB-C Cable, 6 ft
        2. Anker USB-C to USB-C Cable, 6 ft
        3. Anker 30W USB-C Wall Charger
        4. Anker 10,000 mAh Power Bank

        Reply with a number.

you  ›  3

     ‹  Dimples — likely aisle 7, $27.79, 6 min door to door.

        1. Dimples
           $27.79 · likely aisle 7 · in stock
           0.2 mi · 6 min door to door · closes 11 PM

        2. Sean's Place
           $26.49 · likely aisle 7 · in stock
           0.3 mi · 7 min door to door · closes 11 PM

        3. Melange Market
           $29.39 · likely aisle 7 · only a few left
           0.3 mi · 7 min door to door · closes 11 PM

        Reply DIR 1 for walking directions inside that store.

you  ›  dir 2

     ‹  Sean's Place

        Aisle 7
         1. Walk in and head toward the back left for 35 ft
         2. Turn slight right and go 30 ft — you'll pass the coolers
         3. 30W USB-C Wall Charger — Aisle 7, right side, waist height

        Front register
         4. Head toward the front of the store for 35 ft
         5. Turn right and go 80 ft
         6. You're at Front register

        180 ft inside, 1 min walk.
        Aisle numbers here are our best guess — the sign hanging over the aisle wins.

you  ›  cheapest

     ‹  Target — likely aisle W9, $24.39, 10 min door to door.

        1. Target
           $24.39 · likely aisle W9 · last one
           0.3 mi · 10 min door to door · closes 10 PM — 34 min to spare

        2. Sean's Place
           $26.49 · likely aisle 7 · in stock
           0.3 mi · 7 min door to door · closes 11 PM

        3. Dimples
           $27.79 · likely aisle 7 · in stock
           0.2 mi · 6 min door to door · closes 11 PM

        Reply DIR 1 for walking directions inside that store.
```

Real output, not a mockup — `npx tsx imessage/bridge.ts --test "phone charger" --test "3"
--test "dir 2" --test "cheapest"` printed exactly this. It will not print exactly this for
you: the shops are whatever OpenStreetMap has around *your* configured origin, the drive
times come from OSRM at the moment you ask, the prices and aisles are modelled per shop id,
and the closing slack is measured against the clock when you run it. The word "likely" in
front of an aisle is the tell that no retailer key was configured; with one, the rows that
chain answers for say "aisle" flat.

---

## How it works

| File | Job |
| --- | --- |
| `bridge.ts` | The daemon. Polls, allowlists, rate limits, logs, orchestrates a turn |
| `conversation.ts` | One turn: inbound string in, outbound string out. Calls `ask()`. No I/O |
| `chatdb.ts` | Reads chat.db through the `sqlite3` CLI. Apple epochs, `attributedBody`, state file |
| `session.ts` | Per-handle memory and command parsing. Expiry, mute list, rate-limit ledger |
| `send.ts` | osascript / Messages.app. Service fallback, escaping, message splitting |
| `demo.ts` | The scripted conversation. Same `respond()`, no database, no sending |
| `selftest.ts` | Checks for the parts that are hard to eyeball and expensive to get wrong |

**One brain, one turn.** `conversation.ts` exists so that the claim "the demo is the real
thing" is structural rather than aspirational. `respond()` takes a session and a string and
returns a string; it touches no database, no network and no Messages. `bridge.ts` wraps it in
polling, an allowlist and a rate limiter. `demo.ts` wraps it in nothing. Both get identical
output for identical input, and safety rules that must never be bypassed — the `STOP` list
in particular — live inside `respond()`, not in one of the two callers.

**Reading.** No native SQLite dependency — macOS ships `/usr/bin/sqlite3`, so the bridge
shells out with `-readonly -json` and parses the result. Read-only is not a formality: it
is the guarantee that a bug in here can never mutate your message history. If a WAL journal
blocks a read-only open, it falls back to an APFS copy-on-write clone in a temp directory
and reads that instead.

**Two failures that look the same.** `sqlite3` says `unable to open database "..."` both when
TCC denies you and when the file is not there. Before any query runs, the bridge stats the
path: a TCC-protected chat.db stats fine (metadata is not protected) but fails `access(R_OK)`
with `EPERM`, while a path that does not exist fails `stat` with `ENOENT` even inside the
protected directory. So the two get different messages, and nobody is sent into System
Settings to fix a typo.

**Apple epochs.** `message.date` counts from 2001-01-01, in *seconds* on old macOS and
*nanoseconds* on anything modern. Both turn up in the same database, because chat.db
survives OS upgrades and old rows keep their old units. Each row is converted based on its
own magnitude rather than on the host OS version: above 1e12 is nanoseconds, below it is
seconds. That line is ambiguous only for the first 16 minutes and 40 seconds of 2001, which
predates iMessage by a decade. `npm run imessage:check` converts four real instants from both
units and asserts they land on the same timestamp.

**Empty message text.** Since Ventura the body is often only in `attributedBody`, an
NSArchiver blob. It gets pulled out as hex and decoded — and only for rows where `text`
came back empty, because hexing every blob would drag megabytes through stdout.

**Sending.** Messages.app is driven by AppleScript. The message text is whatever a human
typed at you, so it never gets interpolated into a script: `osascript` passes trailing argv
to the `on run argv` handler as opaque strings, which nothing in the text can break out of.
`escapeAppleScript()` exists for the inline form shown in `--verbose` dry runs and handles
backslashes, quotes and newlines in the one order that works. Sending tries iMessage, then
the SMS relay, then the existing one-to-one thread, and reports which one carried it.

## Safety

Every one of these is on by default.

- **Dry run unless `--live`.** No flag, no messages.
- **Allowlist or nothing.** No `allowFrom` entry, no reply. There is no wildcard.
- **Never answers you.** `is_from_me = 0` is enforced in SQL, not in JavaScript, because
  answering your own outgoing messages is how you build a loop that texts someone forever.
- **Never answers a group chat.**
- **Rate limited per handle** — one reply per 3 seconds, 20 per hour, configurable. Two
  texts inside one poll window are coalesced: the newer one is the real question.
- **`STOP` works**, survives a restart, and is enforced inside `respond()` — the shared path
  — so no caller can forget it. Only an exact `START` reopens the channel; a message that
  merely begins with the word does not.
- **Stale messages are not answered.** Anything older than `maxMessageAgeMinutes` is logged
  and skipped, so waking the Mac does not fire off a burst of late answers.
- **Every send is logged** to stdout with a timestamp, the handle, the service that carried
  it, and the full text.
- The bridge logs the *handle* of an unknown sender so you can allowlist them, but never
  their message text.

## Limitations

Be blunt about these.

- **macOS only.** It reads an Apple-private SQLite file and drives an Apple app. There is
  no Linux, Windows, or cloud version of this, and there is no supported API underneath it.
- **Your Mac has to be awake, signed into Messages, and running the daemon.** If the lid is
  shut, nobody gets an answer. This is a personal bridge, not a service.
- **Polling, not push.** There is no notification hook for chat.db, so latency is up to one
  poll interval — about 3 seconds by default, plus a second or two for Messages to deliver.
- **Two separate macOS permissions**, and both are easy to get wrong: Full Disk Access to
  read, Automation to send.
- **Conversation memory is in-process.** Restart the bridge and `DIR 2` has nothing to point
  at until the next query. The `STOP` list and last-seen position do persist.
- **`attributedBody` decoding is a best-effort read of an undocumented format.** It works
  on current macOS. Apple could change it without telling anyone.
- **Sending to an unknown number can fail** with green-bubble handles if Text Message
  Forwarding is not set up on the Mac; the error says so.
- **Price, stock and aisle are modelled for every shop no retailer adapter covers.** The
  shops, their opening hours and the drive times are real; with no `KROGER_*` or
  `BESTBUY_API_KEY` configured, every price and aisle in a reply is a labelled estimate, and
  the text says "likely aisle" because a text message has no room for a provenance tag. The
  floorplan behind `DIR n` is always a modelled archetype of that store format. See the root
  README and `docs/DATA.md`.
- **Every answer needs the network.** The brain calls Overpass, OSRM and Open Food Facts.
  With no connection the bridge answers "I could not reach the shop map just now" rather
  than inventing a shop.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `authorization denied` on chat.db | Full Disk Access, step 6. Quit the terminal with Cmd-Q and reopen |
| `found no Messages database at that path` | Not a permissions problem. `dbPath` is wrong, or Messages has never been opened on this Mac |
| A text you just sent is logged as `stale` | Its `message.date` is older than `maxMessageAgeMinutes`. Raise it in `config.json` |
| `Not authorized to send Apple events` | Automation permission. Privacy & Security → Automation → your terminal → Messages |
| Nothing happens when you text | `allowFrom` is empty or the number does not match. The log names the handle it saw |
| Replies are silent but the log looks fine | You are in dry run. Add `--live` |
| `Messages could not reach ... on any service` | No iMessage account signed in, or no SMS relay for a non-iMessage number |
| Old messages get re-answered | Delete `imessage/.state.json` to resync to the newest message |

## Flags

```
npx tsx imessage/bridge.ts [options]

  --live            actually send messages. Without it, nothing is sent.
  --test "<text>"   run one turn through the brain and print the reply. No chat.db,
                    no sending. Repeat the flag to play out a whole conversation.
  --once            poll once and exit.
  --replay <n>      re-read the last n inbound messages. Dry run only.
  --config <path>   default: imessage/config.json
  --state <path>    default: imessage/.state.json
  --verbose         log ignored senders and the equivalent inline AppleScript.
  --help
```

Every flag is validated. An unknown option, or one missing its value, prints the reason and
this list rather than starting up in a configuration you did not ask for. `--config <path>`
naming a file that is not there is a hard error — the default `config.json` being absent is
fine and means "answer nobody", but a path you typed is a typo.

Ctrl-C stops at the next poll boundary immediately; a second Ctrl-C exits at once.
