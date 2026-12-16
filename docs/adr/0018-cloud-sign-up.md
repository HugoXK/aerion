# ADR-0018 · Self-service tenants on a hosted node: sign-up is a switch, an account opens one personal workspace, and the caps are counted where they can be reached

Status: accepted
Date: 2026-12-16

## Context

[ADR-0012](0012-github-identity.md) made a node reachable from the internet
signable, but only for people the operator already knew: a member who claimed
the first workspace with the bootstrap token, somebody holding a one-time
invite, or a GitHub account already bound to a member. An unbound account got
`identity_unbound` and nothing else. For a public service that means the
operator has to hand-create every tenant, which is not a service.

What the node already had, and what it lacked:

- `Registry.sign_in` resolves an existing binding and refuses everything else;
  it never creates a member, never matches an address and never guesses.
- `Registry.create_workspace` lets any signed-in actor open another workspace,
  with no limit of any kind.
- The browser gate could claim a node, accept an invite and re-enter by email,
  but had no way to ask for the bootstrap token a hosted node requires, so the
  first owner of a hosted node could only be created with `curl`.

Constraints this decision must respect:

- **Nothing is invented.** A member row carries an address. `read:user` returns
  at most a public address and often none; an address that is empty, guessed or
  copied from somebody else would be a fabricated fact in the control database.
- **The first workspace is the operator's.** A fresh node must not hand itself
  to whoever reaches it first.
- **A cap that is not enforced on the reachable path is not a cap.** Sign-up is
  one way to create a workspace; `POST /api/workspaces` is another.
- **No new abuse machinery without a threat.** The GitHub start and callback
  navigations are already limited to 20 per IP per minute.

## Decision

### The switch

`AERION_SIGNUP` is `invite` (default) or `open`, and is read only when the
identity layer is on. Any other value refuses to start the process. `invite`
keeps the ADR-0012 behaviour exactly: an unbound account gets
`identity_unbound`, no member and no session.

### `Registry.sign_up(provider, subject, login)`

One transaction, in this order:

1. Resolve an existing binding with the same query `sign_in` uses. A bound
   account signs in (`created: false`) and creates nothing, whatever the switch
   says.
2. If the switch is `invite`, refuse with `identity_unbound` — the same typed
   error as before, so a closed node leaks nothing about the open one.
3. If the node has no owner, refuse with `node_unclaimed` (403).
4. Otherwise create exactly one personal workspace named `<login> 的飞行档案`,
   one owner member, one identity row and one session.

The member's address is **derived, never read**: `<subject>+<login>@users.noreply.github.com`,
the account's own noreply address, built from the immutable account id and the
login GitHub returned. No address from the profile is stored, and the product
sends no mail, so the address is a label that is true rather than a mailbox that
is reachable. A provider without a noreply rule cannot be used to sign up
(`signup_closed`); there is one provider today.

The workspace file is a new database under the registry's workspace directory.
It is never the adopted main database: the operator's archive keeps its single
owner and its own data.

### The caps

| Variable | Default | Counts | Refusal |
| --- | --- | --- | --- |
| `AERION_MAX_WORKSPACES` | 5 | workspaces of one account | 403 `workspace_limit` |
| `AERION_MAX_TENANTS` | 0 (unlimited) | live workspaces on the node | 403 `node_full` |

Both are read only with the identity layer; a value that is not a whole number,
or is negative, refuses to start. The per-account cap is enforced in
`create_workspace`, where an account can actually reach it, and checked again in
`sign_up` so the first workspace of an account that already has its share cannot
be created by a path that forgot the rule. Accepting an invite adds a membership
and no workspace, so invites are exempt.

### The abuse bound

No second limiter. The existing per-IP limit on the two GitHub navigations (20
per minute) bounds how many sign-ups one address can start; the caps bound what
one account and one node can hold. This is stated as a known limit rather than
hidden behind a number nobody measured.

### The gate

- A hosted node without an owner shows the claim form with a **bootstrap token
  field**: a password input that is disabled and hidden unless the node is
  hosted and unclaimed, is never written to storage, and is cleared from the
  page on any failure.
- `GET /api/session` answers `claim: true` whenever the node has no owner — on
  a hosted node the claim is possible with the token — and reports `signup`.
- With `open`, the button reads 使用 GitHub 登录或注册 and the deck says that a
  first sign-in creates a personal workspace. With `invite` the copy is
  unchanged.
- The callback redirects to `/?github=created` for a new tenant,
  `/?github=signed_in` for a returning one, and to
  `/?github_error=node_unclaimed|workspace_limit|node_full` with no session
  cookie otherwise.

### What this does not do

- No mail, no address verification, no password, no second factor.
- No operator view of tenants, no suspension and no deletion: that is issue #88.
- No plan, price or payment.
- No second provider.

## Consequences

- New: `Registry.sign_up`, the `signup` / `max_workspaces` / `max_tenants`
  options, the environment parsing in `serve`, the gate's token field and copy,
  and `AuthRequiredError.signup`. `sign_in` is the same query and the same
  session, now shared with `sign_up`.
- Tests: `server/test_tenancy.py` 29 → 35 (sign-up creates one personal
  workspace and then signs in; closed node; unclaimed node; account limit;
  node limit on both creation paths; derived address, rejected identity shapes
  and no secret in the control database). `server/test_github_routes.py`
  16 → 23 (the hosted claim test now expects `claim: true` on a fresh node; the
  sign-up, invite-only and two limit classes run the real service against a fake
  GitHub and assert that no token, secret, code or state reaches the browser,
  the log or the control database). `npm run test:service` is 290 tests, all
  passing; `npm test` 421; `test:a11y` 278 audits; `test:visual` 278 snapshots;
  `test:perf` 199.2 KB gzip of 200.0 KB.
- `scripts/tenancy-smoke.mjs` starts a second, hosted node on port 4196 with a
  bootstrap token, `AERION_SIGNUP=open` and both caps, and drives it from two
  fresh browser contexts: the claim form with a wrong token (refused, field
  cleared) and the right one (the node has an owner), then a visitor who sees
  no claim form, no re-entry and the open sign-up deck.
- A node with `AERION_SIGNUP=open` lets any GitHub account open a workspace up
  to the caps. That is the operator's decision to make, and the default is
  closed.
- A workspace created by sign-up is an ordinary workspace: the same roles,
  invites, sessions, audit, export and delete. Nothing in the product treats a
  self-service tenant differently from an invited one.
- The first-visit bundle grew by 0.6 KB gzip for the gate. The budget is 200 KB
  and the branch measures 199.2 KB; the next page-sized feature needs the
  first-visit measurement the user approved, not more headroom.
- **Not verified: the real GitHub path.** Still no OAuth App, so the code
  exchange and the profile read have only run against a fake opener. The first
  live sign-in is the verification step, and it is also the first time a real
  account id and login pass through `sign_up`.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Open sign-up by default | A node that is reachable from the internet would create tenants for strangers without the operator ever deciding so |
| Read the address from the GitHub profile | `read:user` returns at most a public address, often empty, and it can change or belong to somebody else; the product sends no mail, so a derived noreply address is the honest record |
| Create the new member inside the operator's workspace | A stranger would become a member of the operator's archive |
| Let a fresh node accept sign-ups before it is claimed | Whoever reaches the node first would become its first tenant and the operator would have no owner |
| One workspace per account, enforced only in `sign_up` | The same account can open more through `POST /api/workspaces`; the cap lives on that path |
| A separate rate limiter for sign-up | The auth limiter already bounds the flow per IP; a second number would need a threat it answers |
| Invite-only for ever | Every tenant would need the operator by hand |
| A second provider now | Nothing is registered; the provider column is general and `sign_up` refuses a provider without an address rule |
| Count workspaces by address | An address is not an identity; two accounts may hold the same one and one account may change it |

## Known limits

- The per-IP limit is a bound on how fast sign-ups can start, not on how many
  tenants a node accumulates; `AERION_MAX_TENANTS` is the only total bound and
  it defaults to unlimited.
- A workspace created by sign-up cannot be removed by the operator yet.
- Sign-up state and pending authorization state are in memory: one process.
- The derived address is not verified and not deliverable by us.

## Revisit trigger

- Sign-ups from one address exceed what 20 per minute bounds, or tenants
  accumulate beyond what the node can serve: add a limiter and a tenant cap with
  measured numbers.
- The operator needs to suspend, export or delete a tenant (issue #88).
- A requirement for mail, passkeys or a second factor.
- A second identity provider.
- More than one process or replica.
