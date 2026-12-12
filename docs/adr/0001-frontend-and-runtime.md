# ADR-0001 · Frontend and runtime stack

Status: **superseded by [ADR-0005](0005-frontend-view-layer.md)** — the spike ran and the measured decision is recorded there.
Date: 2026-12-10

## Context

The application is vanilla ESM with hand-built DOM (`src/workspace.mjs:71-111`), a static SVG map (`src/index.html:9`), and a Python standard-library service (`server/service.py`). It has strong invariants: revision CAS, a snapshot ring, recovery files, token auth, CSP, and an allow-list public export (`docs/AUDIT.md` §3).

The v1.0 scope adds a layered map, a selection model shared with a list, a 30-component design system, typed agent output, i18n, and accessibility gates. Those are the areas where hand-built DOM is most expensive.

The product brief recommends React + Vite + MapLibre. The repository's own principle is "do not rewrite what already works". Both cannot be assumed.

## Decision

Defer the choice to a measured spike, then decide. The decision record will state:

1. **Kept:** the Python service remains the persistence and research backend until a demonstrated reason to replace it. It owns the invariants above and is cheap to operate.
2. **Map:** a WebGL engine is required for the layered, 5k-flight atlas. MapLibre GL + PMTiles is the default candidate; the spike must confirm bundle size, offline tiles, and label handling for CJK.
3. **View layer:** chosen by the spike between (a) vanilla ESM + TypeScript + Vite and (b) React + TypeScript + Vite. Criteria: state-consistency defects, glue-code volume, test effort, first-interaction latency.
4. **Contracts:** JSON Schema is the single source, with generated JS and Python validators (ADR-0004 depends on this).
5. **Migration is incremental:** new views are built on the chosen stack behind routes; old views are removed only when their replacement passes the same interaction tests.

## Consequences

- No big-bang rewrite. The invariant suite keeps running against whichever view layer is active.
- The bundle grows when the map engine lands; the performance budget (AER-042) must be set after the spike, not before.
- Two view stacks may coexist for one milestone. This is accepted to protect delivery.

## Alternatives considered

| Option | Why not chosen as the default |
|---|---|
| Stay vanilla forever | Component contracts, a11y state, and i18n become bespoke infrastructure |
| SvelteKit | Smaller bundle, but a smaller hiring and testing ecosystem for this team |
| Full rewrite into a new monorepo | Discards tested invariants and the Python service for no measured gain |
| Server-rendered pages | Poor fit for a map-first interactive workspace |

## Revisit trigger

Re-open if the spike shows the chosen view layer fails the interaction script, or if the map engine cannot meet the frame budget with the selected tile strategy.
