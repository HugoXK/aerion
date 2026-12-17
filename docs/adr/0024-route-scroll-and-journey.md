# ADR-0024 · A route change lands at the top at once, and the browser journey runs without scroll animation

Status: accepted
Date: 2026-12-17

## Context

`html { scroll-behavior: smooth }` (`src/style.css:17`) is a global style. Three
different things move the page, and one of them is a view transition.

**The route change.** `route()` mounts the new world inside `withViewTransition`
and then scrolls to the top (`src/workspace.mjs`). A view transition cross-fades
two still frames of the viewport, so a scroll that animates while the update runs
is in neither frame: it shows only when the fade ends, as a jump. Mounting a
taller world also moves the scroll position on its own — with the ledger page
scrolled to 82 px, the research page was at 906 px before the router's own
scroll ran. Measured against `230211a` (Chromium, 1440×1000,
`prefers-reduced-motion: no-preference`), after `location.hash = '#/research'`
from a scrolled ledger page `scrollY` was 906 at `hashchange`, 928 one frame
later, 928 two frames later, and 147–175 when `data-view-transition` cleared
about 250 ms later. With `prefers-reduced-motion: reduce` it was 0 from the
first frame.

**Two browser behaviours make the obvious fix insufficient.** Both were measured
in isolation on the same build:

- An inline `scroll-behavior: auto` on the root does not reach
  `window.scrollTo()` in the same task. The browser uses the computed style it
  already has and animates: 600 → 598 → 595 → 590 → 582 → 570 → 556 → 535 over
  eight frames. After a forced style flush, or with an explicit
  `behavior: 'instant'` argument, the scroll lands in the same frame.
- An instant scroll that interrupts a smooth scroll still in flight is left with
  a stable residual of 12–15 px, the running animation's last step. Asserting
  the target again on the next animation frame lands at 0; a `setTimeout(…, 0)`
  re-assert does not, and `scrollTop = 0` animates.

**The browser journey.** `npm run test:browser` failed intermittently at
`scripts/smoke.mjs:113` with `locator.fill: Timeout 30000ms exceeded` — the claim
input of a mission's evidence `<details>`. Against `230211a`: 48 failures in 204
probe rounds (9/40, 3/30, 12/60, 2/14, 22/60), and a pass on every immediate
re-run, so #101 recorded it as a flake. It is a race with a product animation. A
sheet rises 12 px into place while it enters the viewport (`aerion-rise`,
`animation-timeline: view()`, `animation-range: entry 0% entry 140px`): the
evidence summary's document position is 2169.95 px while `scrollY ≤ 800`,
2160.80 at 928 and 2157.95 at `≥ 1000`. Playwright measures the summary while
the smooth scroll is in flight and then scrolls on; the summary is 24 px tall
(`--size-target`), so a point computed 12 px early is its bottom edge (click at
y 846 against a summary spanning y 822–846), the hit test answers the mission
card and the `<details>` never opens. In every failing round the click's
`event.target` was `div.mission`, no `toggle` event fired, and the page never
re-rendered. Every passing round had already scrolled past the reveal range
(`scrollY` 1154); every failing round measured at `scrollY` 672.

## Decision

### The two scrolls that belong to a route change are explicit, and asserted

`src/workspace.mjs` scrolls with `behavior: 'instant'` — `window.scrollTo` for
the top of a new world and `scrollIntoView` for the `#/add` form — through one
helper, `atOnce`, that runs the scroll and runs it again on the next animation
frame. `withViewTransition` is unchanged: the transition still cross-fades two
still frames, and nothing inside it animates a scroll. The stylesheet keeps
`scroll-behavior: smooth` for the jumps a traveller makes inside a page, and
`prefers-reduced-motion: reduce` still collapses everything to `auto`.

### The browser journey runs with scroll animation off, and asserts it separately

`scripts/smoke.mjs` appends `html { scroll-behavior: auto !important; }` to every
stylesheet its contexts load, through a route handler, so the document's own
Content-Security-Policy is untouched. The product's real behaviour is asserted
at the end, in a context that keeps the stylesheet: `smooth` by default, `auto`
under `prefers-reduced-motion: reduce`, and `scrollY === 0` on a route change —
from a settled position, in the frame that mounts the new world, and during a
smooth jump.

## Consequences

- Measured: the probe passes 60/60 rounds with the journey's scroll animation
  off, against the same build that failed 22/60 with it on. `npm run
  test:browser` passed three times in a row.
- The regression check fails without the product fix: with `src/workspace.mjs`
  reverted, `npm run test:browser` stops at `scripts/smoke.mjs:276` with
  `a route change from a settled position starts at the top at once —
  actual: 82, expected: 0`.
- The route probe reads 0 at `hashchange`, one frame later, two frames later and
  when the transition clears, where it read 906 / 928 / 928 / 147–175 before.
- The first-visit bundle stays inside the 200 KB gzip budget: 50 files, 709.6 KB raw → 196.9 KB gzip
  (`npm run test:perf`, unchanged from `230211a` within 0.1 KB).

## Alternatives considered

- **An inline `scroll-behavior: auto` on the root for the duration of the
  update** (the first attempt). Rejected: measured not to reach `scrollTo` in
  the same task, and it only worked after a forced style flush, which makes the
  behaviour depend on a side effect of `getComputedStyle`.
- **Remove `scroll-behavior: smooth` from the stylesheet.** Rejected: in-page
  jumps — evidence links, the mark wall, the explore form — are the reason it
  exists, and removing it would change the feel of every page to fix a
  transition artefact.
- **Fix only the test.** Rejected: the product defect is visible; the route
  probe shows the page travelling during the fade.
- **Let the test wait for the reveal to settle** instead of turning scroll
  animation off. Possible, but slower, and a compositor-driven scroll is still
  in flight when the reveal has ended.
- **Stop the browser's own scroll on a fragment navigation** (ids, history,
  `scrollRestoration`). Not needed: the explicit instant scroll lands last.

## Known limits

- Chromium only: every measurement comes from the Playwright build CI uses. The
  next-frame assert is harmless on an engine without the residual.
- The scroll reveal (`aerion-rise`) is unchanged, so any future automated
  pointer action that scrolls with animation on has the same race; the journey's
  contexts are the mitigation.
- The next-frame assert cannot tell a traveller's scroll input in that one frame
  from the residual.
- The residual exists only while a smooth scroll is in flight — a traveller who
  follows an in-page jump with a route change within half a second.

## Revisit trigger

Re-open this ADR if a route change is animated differently (a shared-element
transition that keeps the scroll position), if another browser journey needs
scroll animation, if the reveal offset (12 px) or `--size-target` (24 px)
changes, or if another engine shows a different residual.
