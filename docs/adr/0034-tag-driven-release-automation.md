# ADR-0034 · Tag-driven release automation

Status: accepted
Date: 2026-12-29

## Context

`v1.2.0` was merged as [pull request #259](https://github.com/HugoXK/aerion/pull/259)
on 2026-12-21 and never tagged: the last step — tag the merge commit, publish
the GitHub release — depended on a person remembering it, and the session that
merged the release ended first. Eight days later the repository still had one
tag, `v1.1.0-beta.1`, and one release.

The same release showed a second failure mode. Three pull requests (#256, #257,
#258) merged into `main` between the release branch and the release merge, so
the tagged tree contains them, while the release report and the changelog entry
— written on the branch — still named the interface cache generation the branch
had (`aerion-shell-v44`); the tagged tree ships `aerion-shell-v47`. No gate
compared the record with the tree, because the record was only ever read by
people.

Publishing a release is mechanical; the judgement is in the version number and
in the notes. The mechanical part should not depend on memory, and the record
should be checked against the tree it describes.

## Decision

- A release is published by pushing a `v*` tag on a commit that is on `main`;
  an annotated tag is the convention, because it records who tagged and when.
  The maintainer chooses the version and the moment; nothing tags itself.
- `.github/workflows/release.yml` runs on a `v*` tag. It calls the whole CI
  workflow (`.github/workflows/ci.yml`, now also `workflow_call`) on the tagged
  commit, runs `scripts/release.mjs check`, and creates the GitHub release from
  the changelog section — a prerelease when the tag carries a prerelease suffix,
  the latest release otherwise. Publishing an existing release is a no-op, so a
  re-run is safe. Only the publishing job holds `contents: write`.
- `scripts/release.mjs` is the one place that states the release rules. At tag
  time it requires: the tag is the `package.json` version; the changelog has a
  non-empty section for it and `[Unreleased]` is empty; every version string in
  the repository agrees; the release report names the tag and the record states
  the interface cache generation the tree ships; `HEAD` is the tagged commit and
  that commit is on `main`. `npm test` checks the parts that must hold on every
  pull request — one version, a changelog section, a report that names it.
- `npm run release:prepare` performs the mechanical part of a release (version
  strings, changelog roll, status lines) and refuses rather than write a release
  it cannot complete. The prose — report, roadmap, VERIFY, limitations — stays
  written by hand.
- CI no longer runs on a `v*` tag push: the release workflow runs the same
  gates on the same commit, and running both verified every release twice. The
  push filter keeps `branches: ['**']` beside `tags-ignore`, because a push
  filter that defines only a tag filter does not run on branch pushes at all.
- The automation never tags, never bumps a version, never edits a published
  release, never publishes a package or a container image and never deploys.

## Consequences

- A merged release cannot be forgotten: the tag is the only remaining manual
  step, and the workflow does the rest.
- A record that no longer describes the tagged tree blocks the release instead
  of shipping. The `v1.2.0` record would have been refused for naming
  `aerion-shell-v44`; it was published by hand before this decision, with the
  difference stated in the release notes and corrected on `main`.
- A tag push now costs one full gate run (about fifteen minutes) instead of
  two, and a release can only be published from a commit whose gates passed.
- The release body is the changelog section, so the notes and the repository
  cannot drift apart; anything the release must say that is not in the
  changelog is not published.
- The rules live in one script with unit tests, so a change to them is a
  reviewed change rather than an edit to a workflow.

## Alternatives considered

- **Publish on every merge to `main`.** Rejected: a version number is a
  statement about verified behaviour, and the maintainer decides when the
  product has earned one. Automatic tagging would also make every merged pull
  request a release.
- **Keep publishing by hand with `gh release create`.** Rejected: that is the
  step that was missed, and nothing checks the record against the tree.
- **A `workflow_dispatch` button.** Rejected as the trigger: it still needs a
  tag to attach the release to, and a tag push is the audit trail of who
  released what.
- **Publish the container image to a registry on release.** Deferred: the
  registry, the visibility and the retention are product decisions the
  maintainer has not made. The workflow builds and exercises the image in CI
  and stops there.

## Revisit trigger

Re-open this ADR when the maintainer decides to publish a package or a container
image, to deploy on release, or to attach an artifact beyond the source
tarball; or when a release needs something the changelog section cannot carry.
