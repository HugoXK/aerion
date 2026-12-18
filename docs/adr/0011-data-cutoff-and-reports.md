# ADR-0011 · A cutoff date, never a version label; a data report leaves the page only when the traveller sends it

Status: accepted
Date: 2026-12-15
Amended by: [ADR-0031](0031-node-report-queue.md) (a node with an operator may receive the same five words)

## Context

The product printed `分类版本 2026.12.1` wherever it named its dataset. A
version label is a build label: it tells a maintainer which artefact is on
disk, and it tells a traveller nothing about how old the data is. The taxonomy
version `2026.12.1` and the curated directory's date `2026-12-10` even look
alike, which is exactly why a surface must not derive one from the other.

The same surfaces used the pipeline's word for a counted set, 分母. That is a
mathematician's word for the number under a fraction; a product that collects
aircraft and airlines talks about what its Hangar counts.

The data itself is assembled from several sources with different dates: a
curated directory, an observation window that ends in a month, an identity
pack. A traveller looking at a wrong or stale entry had no way to say so.

## Decision

1. **A surface prints a date, never a version string, as the age of its data.**
   `taxonomyVersion` stays a field of the public snapshot contract (v3) and of
   the registry objects, because a signed snapshot has to say what it was built
   against; no surface prints it as a date or as a label.
2. **The date comes from the source manifests, through one generated table.**
   `scripts/build-freshness.mjs` reads `data/sources/*.json` and writes
   `src/freshness-data.mjs`: per source, `latestAvailable` when the source says
   how current it is, `retrievedAt` otherwise. `npm run freshness:check` fails
   when the table is stale, and `test/freshness.test.mjs` runs it.
3. **A registry with an observation window is as current as the window's last
   month; without a window it is as current as its oldest dated input.** Two
   registries shown together report the older of the two. The basis is printed
   next to the date (`观测窗口末月`, `精选目录核对`, `来源标注日期`); a source
   that declares no date contributes none, and the surface says the date is
   unknown rather than inventing one.
4. **A version that travelled inside a signed snapshot is mapped, or left
   alone.** A version this build knows maps to its source's date; a pack
   version maps to the month of the window dataset it names; anything else is
   printed as the version it is. A version string is never parsed as a date.
5. **The product says the rule in its own words.** `datasetCopy()` in
   `src/domain/copy.mjs` rewrites the known dataset phrases at render time; the
   datasets are not edited, because their hashes are pinned. No surface prints
   分母 or 分类版本, and `test/copy.test.mjs` fails when one does.
6. **A data report is text the traveller sends, and nothing else.** The in-app
   block (`src/report.mjs`, `src/domain/report.mjs`) builds a title, a body and
   a pre-filled issue link from the entity, the reason, the note and the cutoff
   of the data on screen. It calls no network, keeps no local record and
   carries no flight data. A cutoff that is not a date is dropped rather than
   printed. On a node that has an operator console the block also offers to
   hand those same words to the node, with a receipt
   ([ADR-0031](0031-node-report-queue.md)); the words, the absence of flight
   data and the two ways out are unchanged.

## Consequences

- `src/domain/freshness.mjs` is pure: `sourceDate`, `registryFreshness`,
  `earliestFreshness`, `versionFreshness`, `versionLabel`. The registry objects
  carry `freshness`; the Hangar entrance, the scope disclosure, the catalogue
  summary, the detail page, the passport line, the profile preview and the
  widget footer print the label.
- The snapshot contract is unchanged: `taxonomyVersion` is still signed and
  still validated; only the words around it changed.
- A report reaches the maintainers only if the traveller copies it or opens the
  issue. The product therefore cannot promise that a report was received, and
  says so in the block.
- The bundle grows by the date table and two small modules; the perf gate
  measured 186.2 KB gzip against the 200 KB budget with this change in.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Parse the version string into a date | `2026.12.1` is not `2026-12-01` and the directory was checked on `2026-12-10`; a guess is worse than a label |
| Print the newest source date | A list is only as current as its stalest input; the newest date would overstate what the page knows |
| Edit the datasets to say what the product says | Their hashes are pinned in the observation index and two tests pin their sentences; the rewrite belongs at render time |
| Keep 分母 and explain it | A product word is not a glossary; nothing on the page needs the fraction's vocabulary |
| Add `POST /api/reports` now | There is no hosted service and no operator to receive it; a form that silently fails is worse than a link the traveller controls |
| Store reports in `localStorage` | A record of what a traveller reported is data the product would then have to keep private, export and delete |

## Revisit trigger

- The hosted multi-tenant service exists and has an operator who can act on a
  report: then the issue link becomes an endpoint, with the same text, the same
  absence of flight data and an explicit receipt.
- A source manifest gains a field that states a date more precisely than
  `latestAvailable` (a revision, a release date), or a source stops declaring
  one.
- A surface needs the age of a single entity rather than of a registry, which
  the registry-level date cannot answer.
