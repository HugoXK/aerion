# Roadmap

Status: current for `v1.2.0`. Precedence: [plan/README.md](plan/README.md#0-precedence).

Aerion ships in gates, not dates. A gate closes only when its acceptance
criteria and verification record are complete; a missed gate does not move the
next one.

## 1. Where we are

| Release | Scope | State |
| --- | --- | --- |
| v0.9 | Local-first foundation: ledger, atlas, catalogue, research, profile | Shipped |
| v1.0 | Contracts, data registry, observed pack, `AgentResult`, container, bench | Shipped |
| v1.1 beta | Observed intelligence, coverage console, passport v2, Horizon shell, durable runtime, optional loopback draft, Horizon v2 interface, annual review and local share cards | Superseded by v1.2.0 |
| **v1.2.0** | The Atelier shell, the hosted-node launch kit, the verification stack, leg attachments, personal memory, signed passport v4, archive schema v8 | **Current** (official, [ADR-0033](adr/0033-official-release-v1-2-0.md)) |
| Local identity (PR-44) | Multiple workspaces, owner/editor/viewer roles, opaque sessions and one-time invites, bounded audit, export-then-delete; invite/session revocation and ownership transfer (PR-50) | Shipped behind `--tenancy` |
| Local sync (PR-45) | JSON bundles of append-only operations, field-level merge, tombstones, conflict restore, read-only pairing tokens | Shipped locally |
| Local Circle (PR-46) | Passport v3/v4, two-sided follows, per-leg shared logbooks, flight twins, trip reports, blocks and moderation queue | Shipped locally (JSON files) |
| v1.1 stable gate | Two-reviewer evidence admission, production review | Open as [#4](https://github.com/HugoXK/aerion/issues/4); no longer gates the version number ([ADR-0033](adr/0033-official-release-v1-2-0.md)) |

The local product is complete enough to use, one machine can hold several
workspaces with real roles, two copies of a workspace can exchange a file
without a server, and two people can now exchange a signed passport v4 (or a
v3 document sealed with a content-consistency hash) and
an opt-in shared logbook. `v1.2.0` is the first official release; the
maintainer's live node still runs an older build pending redeployment
([#106](https://github.com/HugoXK/aerion/issues/106)). What the product still
lacks is reach: no hosted replication, no discovery server, and no way for a
friend to open your map without installing anything. That is the next chapter.

## 2. Horizons

### H1 · Make it usable (planned)

**Outcome.** A person can sign up, bring a logbook in, and see it on a second
device in under ten minutes.

| Workstream | Deliverable | Gate |
| --- | --- | --- |
| Identity | Email magic link, OIDC, passkeys, hosted sessions | Auth suite + session rotation tests |
| Tenancy | Postgres + RLS, `workspace_id` everywhere, isolation tests | Negative cross-tenant test in CI |
| Local identity (done) | Workspace databases, opaque sessions, one-time invites, roles, audit, export-then-delete; invite/session revocation and ownership transfer | `server/test_tenancy.py`, `scripts/tenancy-smoke.mjs` |
| Local sync (done) | Bundles, field-level LWW, tombstones, conflict restore, read-only pairing tokens | `server/test_sync.py`, `scripts/sync-smoke.mjs` |
| Cloud billing (done) | Tenant subscriptions, free-plan quota enforcement, optional self-cap, unpriced monthly invoices with reconciliation, loopback model key rotation, provider-neutral adapter | `server/test_billing.py`, `scripts/billing-smoke.mjs` |
| Sync | Hosted replication, vector ordering, PWA background sync, encrypted transport | Two-device replay test with forced conflicts |
| Onboarding | CSV/Flighty import, 60-second first run, sample archive | Activation funnel measured, not asserted |
| Client | Installable PWA and cached shell (done); offline write queue, background sync and mobile polish (planned) | Manifest audit + offline browser test |
| Operations | Single-region deploy, backups, PITR, SLOs, status page | Restore drill in the hosted environment |

**Explicitly not in H1:** live flight data, booking, direct messages, public
leaderboards.

**Cloud billing slice shipped (PR-48).** Cloud tenants start on a free plan with
an enforced monthly research quota; an optional owner self-cap can tighten it.
Subscriptions, plan snapshots and unpriced monthly invoices with reconciliation
are verifiable, and a provider-neutral adapter refuses paid plans until a
provider is connected. Still open in H1: hosted accounts, a real payment
provider, checkout/webhooks, tax and currency, background sync and the hosted
deployment itself.

**Offline shell shipped (PR-49).** The interface installs as a PWA, the service
worker caches the shell and data snapshots, and a single-user node mirrors its
last archive for read-only offline reading. A shared workspace is never mirrored
into browser storage. Writes while offline are refused with an explicit banner
rather than queued; background sync remains planned.

**Access review shipped (PR-50).** An owner can revoke a pending invite, review
active sessions in the workspace, revoke one device and transfer ownership
explicitly; a member can revoke their own other sessions. Every action is
audited. Hosted identity, device naming, remote wipe and session revocation
across workspaces remain planned with the hosted account system.

### H2 · Make it social (planned)

**Outcome.** A passport is worth opening, and a logbook is better when a friend
can see it.

| Workstream | Deliverable | Gate |
| --- | --- | --- |
| Passport v3 | Handle, avatar, month-level aggregates, custom domain | Snapshot contract + revocation tests |
| Circle | Follows, shared logbooks, “flight twins”, trip reports | Opt-in both sides; no ledger access |
| Sharing | Share cards, embeddable passport, Open Graph images | Card renders without JS |
| Safety | Block, report, moderation queue, content policy, age gate | Abuse-case review before launch |
| Trust | Privacy dashboard, export, real deletion, transparency report | Deletion drill within 30 days |

**Local slice shipped (PR-46).** A passport v3, two-sided follows, per-leg
shared logbooks, trip reports, blocks and an owner-only moderation queue are
verifiable on one machine through content-consistency-hash JSON files. Still open in H2: a custom
domain, embeddable passport and Open Graph images, hosted discovery and push,
a published content policy and transparency report, an age gate, and the
abuse-case/deletion drills that the hosted launch requires.

**Explicitly not in H2:** DMs, public follower counts as a ranking signal,
location tracking, automatic posting.

### H3 · Make it intelligent (planned)

**Outcome.** Research answers “what is plausible next?” with citations, and the
archive covers more of the world.

| Workstream | Deliverable | Gate |
| --- | --- | --- |
| Data | More open packs (EU/APAC where licences allow), fresher months | Manifest + coverage matrix updated |
| Research | Cited agent, evidence verifier, budgeted runs | Golden corpus + abstention tests |
| Personal model | Optional BYO local model for drafting only | No model output can become evidence |
| Analysis | Year in review, rarity with sample floor, route comparisons | Denominator visible on every number |

## 3. Sequencing

```text
v1.1 beta ──► H1 hosted identity + tenancy + replication ──► H2 passport + Circle ──► H3 data + research
                    │                                  │
                    └──── local node remains free ─────┘
```

H1 and H2 are sequential because sharing a private archive requires tenancy,
deletion and moderation to exist first. H3 can overlap H2 once the data licences
are settled.

## 4. Success and kill criteria

**H1 succeeds** when 40% of sign-ups record ten flights in the first session,
30% record a new flight within a week of it happening, and two-device sync has a
conflict rate below 1% with no data loss in the replay suite.

**H2 succeeds** when 25% of active workspaces have at least one follow edge and
fewer than 2% of published passports are revoked. **H2 is killed** if the
moderation load per thousand active users exceeds the support capacity for two
consecutive months, or if the passport cannot be made safe without hiding the
map that makes it worth sharing.

**H3 is killed** if an open-data pack cannot be licensed for hosted use, or if
research cannot state an honest “unknown” for more than 20% of briefs without
losing usefulness.

How the node measures what it can of these criteria, and which of them stay
`unmeasured`, is defined in [METRICS.md](METRICS.md). It changes no criterion
and no target stated here.

## 5. Documents

| Document | Purpose |
| --- | --- |
| [`AUDIT.md`](AUDIT.md) | Capability snapshot of 2026-12-13 with evidence; not current |
| [`PRODUCT.md`](PRODUCT.md) | Position, audience, model, metrics, risks |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Shipped topology and target multi-tenant design |
| [`BRAND.md`](BRAND.md) | Identity, logo system, voice, naming, governance |
| [`DESIGN.md`](DESIGN.md) | Interface language: states, type, space, motion |
| [`DATA.md`](DATA.md) | Sources, licences, transformations, freshness |
| [`DATA_FEASIBILITY.md`](DATA_FEASIBILITY.md) | What open data can and cannot support |
| [`WORKSPACE.md`](WORKSPACE.md) | Local workspace, research runtime and recovery |
| [`DEPLOY.md`](DEPLOY.md) | Local, container, hosted-node and widget deployment |
| [`VERIFY.md`](VERIFY.md) | Checks that ran and checks still open |
| [`METRICS.md`](METRICS.md) | The seven acceptance metrics: status rules, coverage map, reports |
| [`plan/prs.md`](plan/prs.md) | PR stack, merge order and review gates |
| [`plan/release-report.md`](plan/release-report.md) | Release gate evidence for the beta |
| [`adr/`](adr/) | Durable decisions: stack, routes, evidence, runtime, view layer |

## 6. Historical note

Issues #1–4 and draft PR #5 belong to the pre-audit foundation. They are kept
for traceability and are superseded by the plan in `docs/plan/`. Do not close
them until their content has been reconciled.

| Old | New |
| --- | --- |
| 01 Foundation | AER-001, AER-004 |
| 02 Atlas | AER-012 |
| 03 Collections | AER-013, AER-015 |
| 04 Import/export | AER-011 |
| 05 Mission | AER-030, AER-033 |
| 06 Quality | AER-005, AER-042 |
| 07 Global data | AER-020 … 026 |
| 08 v1.0 release | AER-040 … 045 |
