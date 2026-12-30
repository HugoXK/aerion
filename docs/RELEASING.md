# Releasing

Status: current for `v1.2.0`. Precedence: [plan/README.md](plan/README.md#0-precedence).

A version is a statement about verified behaviour. This document says how one
is cut, what the automation checks before it publishes, and what it never
does. The decision is [ADR-0034](adr/0034-tag-driven-release-automation.md).

## The shape of a release

1. **Write the entry.** On a release branch, put the changes under
   `[Unreleased]` in `CHANGELOG.md`, including the known limitations.
2. **Prepare.** `npm run release:prepare -- --version X.Y.Z` (add
   `--date YYYY-MM-DD` when the release is not cut today, `--dry-run` to see
   the plan). It bumps every version string — `package.json`,
   `package-lock.json`, the image label, both compose files and the image tags
   in CI — rolls `[Unreleased]` into a dated `## [X.Y.Z]` section, resets
   `[Unreleased]` to `Nothing yet.` and rewrites every `Status: current for`
   line. It refuses rather than write a release it cannot complete: an empty
   `[Unreleased]`, a version that is not newer, a section that already exists,
   a version string that does not match, or a status line it cannot rewrite.
3. **Write the record.** Still by hand: `docs/plan/release-report.md` (what
   shipped, the measured evidence, the known limits), the release table in
   `docs/ROADMAP.md`, the `docs/VERIFY.md` section for this version, and an ADR
   when a decision changed.
4. **Open the pull request** with the measured table and the known limits, and
   merge it when every check is green.
5. **Tag the merge commit** and push the tag:
   `git tag -a vX.Y.Z <merge commit> -m "Aerion vX.Y.Z"` then
   `git push origin vX.Y.Z`. The tag is the release decision.
6. **The workflow publishes.** `.github/workflows/release.yml` runs on a `v*`
   tag: it runs the whole CI workflow (verification and container) on the
   tagged commit, runs `release:check`, and creates the GitHub release from the
   changelog section — a prerelease when the tag carries a prerelease suffix,
   the latest release otherwise.

## What the automation refuses

`npm run release:check` (the workflow runs it with `--require-tag --base
origin/main`) refuses a tree when any of these does not hold:

- the tag is `vMAJOR.MINOR.PATCH` with an optional prerelease, and it is the
  version in `package.json`;
- `CHANGELOG.md` has a non-empty `## [X.Y.Z]` section, and `[Unreleased]` is
  `Nothing yet.` — entries left behind would ship without notes;
- every version string agrees with `package.json`: the lock file, the image
  label, both compose files and the image tags CI restores;
- `docs/plan/release-report.md` names the tag, and the record — the report or
  the changelog entry — states the interface cache generation the tree ships,
  so a report written before the last merge onto `main` cannot be published;
- `HEAD` is the tagged commit, and the tagged commit is on `main`.

Before the tag exists, run `npm run release:check -- --no-base` on the release
branch; `npm run release:notes` prints the body the release will carry. On
`main` between two releases the check refuses, because `main` is ahead of the
last tag — that is the drift it exists to catch, and it is only meaningful on
the commit a tag points at.

`npm test` checks the parts that must hold on every pull request: one version
across the repository, a changelog section for it, and a release report that
names it.

## What it never does

- It never creates a tag, never bumps a version and never edits an existing
  release.
- It never publishes a package or a container image, and never deploys: the
  operator deploys the image the release names.
- It never publishes a release whose gates did not pass on the tagged commit.

## Recovering

A tag pushed by mistake is deleted on the remote and locally; the workflow run
is then irrelevant. A release published with the wrong notes is corrected by
editing it on GitHub — the automation does not rewrite a published release.
