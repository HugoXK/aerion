# ADR-0032 · A quick sheet is a second door to the same form, and a share target lands in the paste channel

Status: accepted
Date: 2026-12-18

## Context

On a phone the only way to add a flight was the full form at `#/add`: date,
times, zones, airports, status, flight number, carriers, aircraft, cabin, seat,
registration and a note. The installed app's shortcut named 记录飞行 opened the
logbook list instead of the form (`src/manifest.webmanifest`), and nothing
accepted text shared from another app. Issue #110 asks for both, and for an
offline queue.

Three rules constrain the answer.

- **One save, one record.** A second form with its own validation and its own
  save would be a second way to write a leg, and the two could disagree.
- **The first-visit budget is 200 KB gzip** and is never raised to make room for
  a feature. After [ADR-0030](0030-leg-times.md) the entry graph measured
  203,082 bytes of 204,800.
- **A traveller's data never leaves the node** ([ADR-0015](0015-tool-egress.md)),
  and a shared workspace is never mirrored into browser storage. Text another
  app shares is the traveller's itinerary: a message with a name, a booking
  reference and a flight.

## Decision

**1. The record button opens a compact sheet, loaded on demand.** It shows four
fields — date (today), flight number, departure airport, arrival airport — and
nothing else. `src/quick.mjs` is reached with a dynamic `import()` from
`src/app.mjs`, so a first visit neither waits for it nor carries it.

**2. The sheet is a second door to the form that exists.** On submit it copies
its four values into the full form's own fields, sets the status the full form
would derive from the date, and calls the same `saveFlight` the full form calls.
There is no second parser, no second validation and no second save: the record
the sheet writes is the record the full form writes for the same four fields,
which `npm run test:browser` asserts by comparing the two. The full form lives
in the ledger's section, which is detached whenever another page is on screen;
the sheet reaches it through the shell's `byId`, which resolves an id in a
detached section too.

**3. The sheet never saves over the traveller's own work.** It refuses, with the
reason in the status line, for a read-only member, for an offline read-only
archive, and while a leg is being edited — saving another flight over a leg
being edited would replace it. When the full form holds content the traveller
typed and has not saved, the sheet opens, says so and disables its save; its
完整表单 control hands them the form, where their content is still there.
`formHasUnsavedContent` compares the form with what it held after its last
reset, so a form the traveller cleared by hand is a clean form again. A refused
save keeps the sheet open with its words and leaves the full form as it was.

**4. The installed shortcut opens the form.** 记录飞行 points at `#/add`.

**5. A Web Share Target lands in the paste channel, on the device.** The
manifest declares `POST /share` with `title`, `text` and `url`. The service
worker answers that POST itself: it takes the shell from the network, or from
the shell cache when there is none, and returns it with the shared words already
in the paste box — escaped, and clipped to the box's own 20,000 characters. The
words never reach the node, the answer is `Cache-Control: no-store`, and nothing
is written to a cache. The page then replaces the address bar with its own URL,
opens the paste panel and parses the words locally: masked first, written to
nothing, exactly as pasted text is ([ADR-0019](0019-pasted-itinerary-ingestion.md)).
A read-only member's share is dropped with a sentence that says so, and a shell
without the paste box is marked so the page says the words were lost rather than
dropping them quietly.

**6. The offline queue is not decided here.** Issue #110's queue — in memory,
encrypted, or opt-in — changes a standing rule about private data in the
browser, and is the maintainer's call. Offline writes are still refused rather
than queued, and the issue stays open for that half.

## Consequences

- `src/quick.mjs` is a new on-demand module. `src/app.mjs` gains a dynamic
  import, the record button's handler, `saveFlight` as the one save, and
  `formHasUnsavedContent` with the two listeners that feed it;
  `src/workspace.mjs` loses the record button's old focus-the-form handler. The
  first-visit graph measured on the tree it merges into (`main` with the
  first-visit headroom change, #155) goes from 200,530 to 200,803 gzip bytes
  (48 files, 3,997 bytes of headroom).
- The service worker is `aerion-shell-v25`: it precaches `./quick.mjs`, answers
  `POST /share`, and leaves every other request as it was. A GET share target
  was not chosen: its query string would carry the words to the node's access
  log and into the browser's history.
- `npm run test:pwa` posts a real form to `/share` and asserts the words, the
  mask, the spans, the unchanged archive, the cleaned address bar, the empty
  caches and the read-only refusal; `test/share-target.test.mjs` runs the worker
  in a sandbox for the escaping, the clip, the `no-store` answer, the lost-shell
  case and the offline cases.
- The sheet is Chinese-only, like the rest of the interface. It states no status
  of its own: a leg dated today or earlier is flown and a later one is planned,
  which is what the full form derives.
- A share needs the worker to be installed. Before it is, the POST reaches the
  node, which has no `/share` route and answers 404 without storing anything.
- A share that arrives while the sign-in gate is showing is lost: the page
  never boots, and the words are in a document the traveller leaves behind.
- The bottom bar keeps its five items; the sheet opens from the masthead's
  记录飞行 control, which is the record control on a phone. Issue #110 asked for
  the sheet "from the phone's bottom bar"; that would be a sixth item in a bar
  that is five ([ADR-0016](0016-six-spaces.md)).

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| A second form with its own save | Two ways to write a leg could disagree; the sheet would have to repeat every rule the full form owns |
| A sheet built into the entry document | It would be charged to the first visit for a surface the traveller opens by asking for it |
| A GET share target (`/?text=…`) | The words would reach the node's access log and stay in the browser's history |
| Keep the shared words in a cache or IndexedDB until the page reads them | Private data in browser storage, for a hand-off that lasts one navigation |
| A sixth item in the phone's bottom bar | The bar is five items without 探索 ([ADR-0016](0016-six-spaces.md)); the masthead already carries the record control |
| Make the shortcut open the sheet | The issue's acceptance is that the shortcut opens the form |
| Refuse to open the sheet while the full form holds unsaved content | The full form has no clear control: a traveller who typed half a flight and gave up could not get quick entry back |
| A "discard the unsaved content" tick box in the sheet | It would throw away content the traveller cannot see from the sheet, on a consent they cannot check |
| Queue an offline write now | It changes a standing rule about private data in the browser, and the maintainer has not chosen |

## Revisit trigger

- The maintainer chooses an offline queue for hosted workspaces: the refused
  write becomes a queued one, with the option's exposure stated.
- A device or browser is found where the POST share target is not delivered to
  the worker: the landing needs a second path, and it must keep the words off
  the node.
- The sheet grows a field: it must stay a view of the full form, or become a
  form of its own with its own record.
- The first-visit headroom is exhausted: the sheet stays on demand, and
  something else must move.
