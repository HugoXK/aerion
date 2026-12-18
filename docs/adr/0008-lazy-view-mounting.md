# ADR-0008 · Lazy world mounting

Status: accepted
Date: 2026-12-14
Supersedes: ADR-0005

## Context

ADR-0005 kept vanilla ESM with hand-built DOM and named a revisit trigger:
"interactive views exceed roughly 1,200 DOM nodes on the reference viewport".
PR-51 measured 1,365–1,370 nodes at the default route, because `src/index.html`
shipped all thirteen pages at once and the router only toggled `hidden`.

Two defects followed from that:

- every page was painted until `route()` ran, so a deep link briefly showed
  thirteen stacked pages;
- the DOM budget measured the whole application, so the worlds still to come
  (Hangar, Explore) had no headroom against the 1,500-node budget.

`init()` also loaded every panel at start-up — workspace, sync, circle, billing
and catalogue — so a user who never opened those worlds paid for their requests.

## Decision

Mount one world at a time, and load a world's data when it is entered.

1. `src/shell/dom.mjs` owns mounting. `showPage(page)` attaches the routed
   `[data-page]` section in its original position and detaches the others.
   A detached section is never destroyed: state, listeners and ids survive.
2. An id resolves through a registry (`byId`) covering the document and the
   detached sections, and `queryAll` searches both. The existing renderers
   keep working unchanged.
3. Every page section ships `hidden`, so nothing paints before the router
   runs. A `<noscript>` stylesheet (`src/noscript.css`) reveals the pages when
   scripting is disabled, so the static markup stays readable.
4. Panel data loads on entry from `route()`, not at start-up. Wiring stays
   eager because it is local and cheap.
5. New worlds use the same contract: a section, a route, a mount. No framework
   is introduced; ADR-0005's "vanilla ESM, hand-built DOM, tokens only" still
   holds.

Measured on 2026-12-14 with `npm run test:perf`, `npm run test:visual`,
`npm run test:a11y` and `npm run test:browser`:

| Signal | Before | After |
| --- | --- | --- |
| DOM nodes at `#/` | 1,370 | 211 |
| First contentful paint | 92 ms | 48 ms |
| Bundle | 161.1 KB gzip | 162.4 KB gzip |
| Visual snapshots | 130 | 130, baseline unchanged |
| Accessibility | 13 pages × 5 viewports × 2 themes | same, green |

## Consequences

- The DOM budget now measures the active world. Hangar and Explore can add
  hundreds of nodes without raising a budget.
- A deep link paints only its own page.
- A detached page still renders in the background, because the global
  `render()` writes to every page. That keeps a page current when it is
  re-attached; splitting `render()` per view is a later step, not a
  prerequisite. Since 2026-12-18 the annual review is the first exception: its
  module is loaded on demand, so the view is built when the router opens its
  page and not while the page is detached.
- An overflow container inside a page loses its scroll position when the page
  is detached and re-attached.
- Cross-page DOM access must go through `byId` or `queryAll`;
  `document.getElementById` returns null for a detached page.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Move every page into a module and render on demand | The largest diff with the highest regression risk: the gates pin ids, counts and styles across thirteen pages. Detaching reaches the same budget with a fraction of the change. |
| Keep `hidden` and raise the DOM budget | The budget would measure pages the user cannot see, and the all-pages flash would remain. |
| Destroy and rebuild a page on entry | Loses form state, open disclosures and listener wiring for no measured gain. |
| Adopt a framework (React, Svelte) | Still rejected for the reasons in ADR-0005; nothing here needs a component model. |

## Revisit trigger

Re-open this ADR when any of the following is measured:

- a page needs its own lifecycle (timers, subscriptions) that a detached
  section cannot hold;
- rendering detached pages in the background measurably costs frame time;
- a world needs more than roughly 1,200 nodes while it is mounted;
- a list needs a keyed reconciler because it re-renders on every keystroke.
