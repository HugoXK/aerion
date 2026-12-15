# ADR-0012 · Sign in with GitHub: the account id is the identity, an email is not, and a public origin is a different node

Status: accepted
Date: 2026-12-15

## Context

The identity layer (`server/tenancy.py`, PR-44) was built for one machine: a
name and an email claimed on loopback, no password, an HttpOnly session and one
SQLite file per workspace. Two things follow from that, and both are wrong for a
node that is reachable from the internet:

- **An email is not a person.** A member of two workspaces is recognised by the
  same address, owner re-entry needs only an email, and a local session may
  switch to any workspace where that email is a member. Behind a proxy none of
  those statements identifies the caller.
- **The client address is not the operator.** `claim` and `reenter` are refused
  outside loopback, which is the right answer for a public node: the request
  arrives from the proxy, and whoever reaches the proxy first would otherwise
  become the owner.

The product needs one sign-in that works on a public origin, and the request was
GitHub. The service had no outbound HTTP at all; `server/net_guard.py` validated
evidence URLs at write time but nothing was fetched at request time, so the
egress path has to be an allow-list rather than a general fetcher.

This PR is the backend only. The interface is being refactored on a separate
branch, so no `src/` file changes here; the sign-in button follows.

## Decision

1. **Aerion is an OAuth web application with PKCE.** `GET
   /api/auth/github/start?intent=link|signin` redirects to
   `https://github.com/login/oauth/authorize` with `client_id`, `redirect_uri`,
   `scope=read:user`, a single-use `state` and an S256 `code_challenge`. The
   callback exchanges the code at
   `https://github.com/login/oauth/access_token` with the client secret and the
   verifier, reads `https://api.github.com/user`, and redirects to
   `/?github=linked` or `/?github=signed_in`. The scope is `read:user`: the
   product needs the account, not its repositories or its address.
2. **The access token lives for one callback.** It is dropped in a `finally`
   block and is never stored, logged, audited or returned; a `refresh_token` is
   ignored. What is kept is the immutable numeric account id and, for display
   only, the login.
3. **The state is bound to the browser.** A pending request holds a nonce that
   is set as an HttpOnly `SameSite=Lax` cookie on `/api/auth/github`. The
   callback consumes the state only when the query `state` and the cookie nonce
   both match, in constant time, within ten minutes. A state presented without
   its nonce is destroyed, an aborted flow (`error=`) discards it, a malformed
   request is refused before the store is touched, and the redirect carries only
   a fixed error code — never `code`, `state` or `error_description`.
4. **Egress is a two-host allow-list, checked before DNS.**
   `validate_allowed_url(url, {"github.com", "api.github.com"}, resolver)`
   compares the host against the list first, then resolves, and refuses any
   non-public address. Redirects and proxies are disabled; the timeout is five
   seconds and a response is capped at 64 KB.
5. **The identity is the account id; an email never is.** Sign-in resolves an
   existing binding and nothing else: it never creates a member, never matches
   by email, and answers `identity_unbound` otherwise. Linking needs the live
   session that opened the flow and replaces it with an identity session. A
   member has at most one account per provider, an account is bound to at most
   one member per workspace, and the same account may bind members of several
   workspaces — that is what a workspace switch is.
6. **A session records what it proved, not which row it points at.**
   `sessions.auth` is `local` or `github` and `sessions.auth_subject` is the
   provider and numeric id; authorization reads those two columns. A binding
   that disappears (member removed, member left, workspace deleted or discarded)
   therefore leaves an identity session with nowhere to switch, never an
   email-based local session.
7. **Unlinking ends what the binding minted** (`POST
   /api/session/identity/github/unlink`). The member's other sessions from that
   binding are revoked, the current session is downgraded to local, and on a
   hosted node the last owner of a workspace is refused
   (`last_owner_identity`) so a workspace cannot lose its only way in. A
   session that switched workspaces points at the binding of the workspace it
   is in, so an unlink never ends a session in another workspace.
8. **A public origin makes a hosted node, and a hosted node has no loopback
   conveniences.** `AERION_PUBLIC_ORIGIN` (an `https` origin with no path and no
   credentials, not a private or loopback name) requires `--tenancy`; cookies
   gain `Secure`, responses gain HSTS, the public host joins the trusted hosts
   and the per-IP limiters key on the right-most `X-Forwarded-For`. `reenter` is
   refused. `claim` is refused unless the node has no owner and the request
   carries a matching `AERION_BOOTSTRAP_TOKEN` (environment, at least 32
   characters, constant-time comparison). A local session cannot switch to, list
   or delete another workspace; only an identity session can.
9. **The binding is not a second account system.** Bindings are deleted when a
   member is removed or leaves and when a workspace is deleted or discarded; a
   workspace created by an identity session is bound to that identity at once.
10. **Abuse is bounded where it starts.** Start and callback share a budget of
    20 per minute per client, a client may hold eight pending states, and at the
    global cap of 256 the oldest state is evicted rather than the newest
    refused. Pending state is in memory, so a node is one process.
11. **The interface is told, and does not assume.** `GET /api/session` reports
    `github` (`configured`, `clientId`, `startPath`, `callbackPath`, `scope`,
    `reason`) and `hosted`; `GET /api/session/identity` lists the caller's own
    bindings. A node without the identity layer has no GitHub routes at all, and
    a node without the two client variables answers `unconfigured`.

## Consequences

- New: `server/github_auth.py` (the client, the state store, the origin check)
  with `server/test_github_auth.py` and `server/test_github_routes.py`.
  Extended: `server/net_guard.py` (`validate_allowed_url`), `server/tenancy.py`,
  `server/service.py`, `server/test_net_guard.py`, `server/test_tenancy.py` and
  `scripts/tenancy-smoke.mjs`. No `src/` file changes.
- The route tests run the real service on a loopback socket against a fake
  GitHub that answers the two allow-listed endpoints and raises on anything
  else, so a third host is a test failure rather than a surprise. 277 Python
  tests pass (23 client, 19 net guard, 29 tenancy, 16 HTTP routes, 190
  elsewhere); `npm run test:tenancy` exercises the start redirect and the state
  gate with no network.
- A loopback node with no GitHub variables is unchanged: the routes answer
  `/?github_error=unconfigured`, and no session, table or cookie differs.
- An existing control database gains the `identities` table and the additive
  `sessions.auth`, `sessions.identity_id` and `sessions.auth_subject` columns on
  first start; existing sessions stay `local`.
- Setting a public origin changes local behaviour deliberately: no owner
  re-entry by email, no loopback claim, no email-based workspace switch, and the
  first owner needs the bootstrap token. An operator who sets the origin and
  leaves the token unset can still start the node; nobody can claim it.
- **Not verified: the real GitHub path.** No OAuth App is registered, so the
  code exchange and the profile read have only been exercised against the fake
  opener. Registering the app and running the flow once against GitHub is the
  first thing to do before a hosted node is trusted.
- The service still terminates no TLS. A hosted node needs a reverse proxy that
  preserves `Host`, overwrites `X-Forwarded-For` and is the only hop.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Treat the GitHub email as the identity | `read:user` returns at most a public address, which is often empty; an address can change and be reused, and two tenants can legitimately hold the same one. The numeric id is the value that does not move |
| Sign in by email match and auto-create the member | The first person to sign in with an invited address would silently take over a membership that was granted to somebody else |
| Keep the access token for later GitHub calls | Nothing in the product calls the GitHub API; a stored token would be a liability with no use |
| GitHub App user authorization | It adds a private key and an installation model to a flow that reads one profile and throws the token away |
| Magic links, passkeys or a second OIDC provider now | Each needs a mail service or a relying-party stack; the provider column is already general, so a second provider is an addition rather than a rewrite |
| A signed cookie instead of database sessions | Sessions are already revocable rows; a second mechanism would not be revocable in the same way |
| Loopback `claim` on a hosted node | Behind a proxy the client address is the proxy's, so whoever reaches the node first becomes the owner |
| A bootstrap token with no expiry | It is only useful while the node has no owner, an operator can remove it after the first claim, and nothing else in the node trusts it |
| Let the last hosted owner unlink | The workspace would keep its data and lose every way back in |
| A shared state store for several processes | Nothing is deployed that way yet; the in-memory store states the limit instead of hiding it |

## Revisit trigger

- An OAuth App is registered and the flow has been run against GitHub: replace
  the "not verified" consequence with what was observed.
- A second provider, or a hosted requirement for email, passkeys or a second
  factor.
- More than one process or replica: the pending state needs a shared store.
- More than one trusted proxy hop, or a proxy that cannot preserve `Host`.
- GitHub changes the OAuth token lifetime, PKCE support or the `read:user`
  scope.
- The interface refactor lands and the sign-in button is added: the front end
  then reads the `/?github=…` and `/?github_error=…` redirects.
