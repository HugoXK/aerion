# Contributing

Status: current for `v1.2.0`. Precedence: [docs/plan/README.md](docs/plan/README.md#0-precedence).

Aerion is a public preview. Before a large change, open an issue with the
problem, the scope and the acceptance criteria. Keep changes small and
evidence-based:

- Add a regression check for a domain invariant.
- Never mark a claim `verified` without a source span and a passing check.
- Keep the passport independent of the raw archive.
- Do not add a paid API, telemetry or a runtime npm dependency without an
  explicit decision.
- Record the commands you ran and the limits you did not test.

## What a change may not break

These are the product's invariants. Each one has a gate or a document behind it.

| Invariant | Where it is enforced |
|---|---|
| A leg has four reported states plus `Unknown`; unknown is never rendered as zero or an empty list | `docs/DESIGN.md`, `test/design-language.test.mjs` |
| A collection unlocks only from a confirmed passenger experience; a planned type or an unconfirmed leg never lights it | [ADR-0013](docs/adr/0013-schema-v4-flight-facts.md), `src/domain/semantics.mjs` |
| Nothing is fabricated: no flight, aircraft, fare, source, price, invoice, date, secret, host key or address that is not known | `docs/DATA.md`, `docs/THREAT_MODEL.md` |
| Illustrations are labelled, original sources stay available, and missing images never hide an entity | `docs/BRAND.md`, `docs/DATA.md` |
| The browser never calls a third party; the node's egress is allow-listed | [ADR-0015](docs/adr/0015-tool-egress.md), `server/net_guard.py` |
| The service worker never caches a private API response; a shared workspace is never mirrored into browser storage | `src/sw.js`, `src/offline.mjs`, `npm run test:pwa` |
| The first visit stays within 200 KB gzip | `npm run test:perf` |

## Ready and done

The definition of ready and of done is in
[`docs/plan/README.md`](docs/plan/README.md) §4 and §5. In short: an issue states
its problem with evidence and its acceptance as checks; a pull request states
what changed, what was measured and what was not.

## Gates

`npm test` and `npm run test:service` are the minimum. CI runs the rest: the
data and contract checks, the build, accessibility, visual, performance, the
browser journey and the hosted smokes. The full list and the last recorded
result are in [`docs/VERIFY.md`](docs/VERIFY.md).

## Releases

A version is cut by a release pull request and published by pushing an
annotated `v*` tag on its merge commit: the release workflow verifies the
tagged commit and publishes the GitHub release from the changelog section. The
steps and the checks are in [`docs/RELEASING.md`](docs/RELEASING.md).

## Commits and pull requests

- Author every commit as `HugoXK <87640074+HugoXK@users.noreply.github.com>`.
- One concern per pull request. The body states what changed, the measured
  evidence and the known limits, in English.
- Merge only when every check is green, with a merge commit.
- Analysis material — screenshots, logs, drafts — stays in `.tmp/` and is never
  committed.

## Licence

Source code: **Apache-2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
Documentation: **CC BY 4.0**. Data: the licence declared in each source manifest.
The Aerion name, logo and brand assets are not covered by the source licence;
see [`TRADEMARK.md`](TRADEMARK.md).
