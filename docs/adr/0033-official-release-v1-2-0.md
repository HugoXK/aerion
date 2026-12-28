# ADR-0033 · v1.2.0 is the first official (non-beta) release

Status: accepted
Date: 2026-12-21

## Context

`v1.1.0-beta.1` (2026-12-12) was the first tagged release, and
[`docs/plan/release-report.md`](../plan/release-report.md) for it recorded an
admission gate for the stable promotion: two-reviewer human evidence precision
and inter-annotator agreement for AviationBench, plus the security,
accessibility and production review of issue
[#4](https://github.com/HugoXK/aerion/issues/4). That gate was defined for
promoting the v1.1 beta to `v1.1.0` stable.

Since that tag, `main` merged roughly eighty pull requests: the Atelier shell
(a second, native interface), the hosted node kit with its operations surface,
the verification stack (engine, workbench, workflow runtime, evaluations), leg
attachments with a 25 MB cap, personal memory (archive schema v8), the
embeddable passport page, the native annual review and the native settings
surface. The product described by the beta README is no longer the product in
the tree, and the beta label no longer describes the state of the work.

On 2026-12-21 the maintainer decided (conversation, this repository's working
session): release the current state as the official version now; no further
beta iteration.

## Decision

- The next release is `v1.2.0`, an official (non-beta) release, cut from
  `main` at the merge commit of the release pull request.
- The version is a minor bump, not `v1.1.0`: the archive schema moved v3 → v8,
  the interface gained a second generation (Atelier) and the node gained a
  hosted mode since the beta, which is new capability under semantic
  versioning, not a stabilisation of the beta's scope.
- The #4 admission items (two-reviewer evidence admission, production review)
  are **not** claimed passed by this release. They remain open issues, are
  listed as known limitations in the release report, the changelog and the
  README, and the verification record says what was run instead.
- The release merge follows the standing rule: the pull request merges only
  when CI is green on its head.

## Consequences

- The beta label disappears from the version, the README badges and the
  documentation status lines; every "current" document names `v1.2.0`.
- The stable-promotion gate of the beta report is superseded by this decision
  for the release itself; issue #4 stays open as quality work, and closing it
  no longer gates a version number.
- `v1.1.0` is never issued; the roadmap records the beta as superseded by
  `v1.2.0` rather than promoted.
- Anyone reading the release notes can see that two-reviewer evidence
  admission was not performed, so the "official" label is a statement about
  scope and verification discipline, not a claim of completed human
  adjudication.

## Alternatives considered

- **Keep iterating betas.** Rejected by the maintainer decision of 2026-12-21.
- **Promote `v1.1.0` stable after completing #4.** Rejected: the tree has
  moved far past the v1.1 beta scope; the number would misstate the content.
- **Release `v2.0.0`.** Rejected: nothing shipped is a breaking removal for a
  user of the beta (older archives migrate forward; the classic interface
  remains), so a major bump would overstate the change.

## Revisit trigger

Re-open this ADR if the two-reviewer evidence admission of #4 is completed and
the project wants a quality-labelled release, if a breaking archive or API
change is planned (then semver forces a major bump), or if the maintainer
wants to return to pre-release channels for the hosted service.
