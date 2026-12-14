# ADR-0005 · Frontend view layer after the spike

Status: **superseded by [ADR-0008](0008-lazy-view-mounting.md)**
Date: 2026-12-12
Supersedes: ADR-0001

## Context

ADR-0001 deferred the view layer to a measured spike. The v1.1 scope now
exists, so the decision can be made against running behaviour rather than the
original brief.

Current implementation: vanilla ESM with hand-built DOM (`src/workspace.mjs`),
an SVG atlas (`src/atlas.mjs`), and shared design tokens (`design/tokens.json`,
`src/style.css`). The workspace service remains Python standard library. There
are no runtime npm dependencies; Playwright is a development dependency for the
test suite.

Measurements from the committed suite on 2026-12-12:

| Signal | Result | Source |
|---|---|---|
| Bundle | 299.2 KB raw → 88.6 KB gzip | `npm run test:perf` |
| DOM nodes at 5,000 synthetic routes | 629 | `npm run test:perf` |
| Visual regression | 48 page snapshots, mutation self-test | `npm run test:visual` |
| Accessibility | 6 pages × 4 viewports × 2 themes, token contrast and focus | `npm run test:a11y` |
| Token drift | 117 tokens × 2 themes checked | `npm run tokens:check` |
| Browser journeys | isolated demo, CRUD, import, research, mobile, zero page errors | `npm run test:browser` |
| Workspace journeys | onboarding, catalogue, research, coverage, observations, auth, mobile | `npm run test:workspace` |

The SVG atlas already handles the current observation and personal-route scale
inside the frame budget. A WebGL map engine would add a complex dependency
before a measured need exists.

## Decision

Keep vanilla ESM and SVG for v1.1.

1. **View layer:** vanilla ESM with small render helpers. No React, Vue or
   Svelte runtime is introduced.
2. **Map:** keep the layered SVG atlas. Do not adopt MapLibre or PMTiles until a
   measured frame or data-size failure requires it.
3. **Contracts stay typed at the boundary.** The server owns JSON contracts;
   the client validates `AgentResult` before rendering and shows an error state
   when validation fails.
4. **Tokens are the only styling source.** Colour, spacing and state styles come
   from `design/tokens.json` and `static`-equivalent generated CSS, not from
   one-off values.
5. **Tests are the guardrail.** Any view-layer change must keep the visual,
   accessibility, perf and browser suites green; a rewrite is not justified by
   preference alone.

## Consequences

- No framework migration cost during v1.1; the existing invariant suite keeps
  working.
- Hand-built DOM remains acceptable at the measured node count. Components must
  stay small and shared rather than copy-pasted.
- The SVG map caps practical route density. If the atlas needs continuous
  zooming, vector tiles or 3D, this ADR must be revisited with measurements.
- Bundle growth is visible; the perf budget fails the build rather than warning.
- Server and client remain separate contracts, so the Python service can be
  replaced later without rewriting the view.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| React + Vite | Adds a runtime and a second state model without a measured defect to fix |
| SvelteKit | Smaller bundle than React, but a new router/build stack for no current need |
| MapLibre GL + PMTiles | WebGL is not required at 629 DOM nodes and the current route scale |
| Full rewrite into a monorepo | Discards tested invariants and the Python service |
| Server-rendered pages | Poor fit for a map-first interactive workspace |

## Revisit trigger

Re-open this ADR when any of the following is measured:

- browser performance fails the budget at the committed route scale;
- the atlas needs continuous zoom, vector tiles, 3D or more than roughly
  20,000 simultaneous routes;
- interactive views exceed roughly 1,200 DOM nodes on the reference viewport;
- a second locale makes hand-built i18n plumbing larger than a framework;
- visual snapshots exceed roughly 120 pages and component state becomes
  unmanageable without a component model.
