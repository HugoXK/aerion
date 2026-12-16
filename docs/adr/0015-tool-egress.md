# ADR-0015 · Network egress exists only for tools a traveller has enabled

Status: accepted
Date: 2026-12-16

## Context

The product's principle has been "no network egress". The browser talks to the
local service and to nothing else; the service binds loopback and, since
[ADR-0012](0012-github-identity.md), may reach exactly two GitHub hosts through
an allow-list checked before DNS.

The product plan read on 2026-12-16 needs external aviation data: a flight's
real operating carrier, its actual aircraft and registration, whether it was
diverted, and — later — real offers. The plan also says that an official API
existing does not mean the product may use the data, and that coverage, cost,
caching and redistribution terms must be verified before an integration is
written.

So the question is not whether to allow egress. It is what may leave, who
decides, and what the product does with what comes back.

## Decision

1. **Egress is a tool capability, not a product capability.** Only a tool in
   the aviation tool registry may cause an outbound request. There is no
   general fetcher, no proxy and no "fetch this URL" route.
2. **From the service, never the browser.** The request is made by the service
   process. A provider key never reaches the browser, and the browser's
   `connect-src 'self'` is unchanged.
3. **Allow-list before DNS.** The host is compared against an explicit list
   before resolution, then the address is checked; redirects and proxies are
   disabled, the timeout is bounded and the response is capped — the pattern
   of ADR-0012 §4, applied per provider.
4. **Off by default, per traveller and per provider.** A traveller enables a
   provider, sees which fields a tool sends, and can revoke it. Revocation
   stops calls and deletes that provider's cached results. Until a provider is
   enabled, its tools answer `not_configured` and the caller abstains.
5. **Minimum fields.** A tool's input schema is the contract. Nothing else from
   the archive is sent — no notes, no passenger name, no PNR, no frequent-flyer
   number.
6. **Terms are part of the adapter.** A retention limit in a provider's terms
   is a cache TTL in code and a visible limit in the product. Where a
   provider's terms forbid the product's use — for example a licence that
   requires deleting the data within 30 days while the product's purpose is a
   long-lived personal archive — the adapter is not written, and the report
   says why.
7. **Everything that comes back is evidence.** A response becomes an evidence
   record with source, retrieved-at and a content hash, and the raw response is
   kept no longer than the provider's terms allow.
8. **The Circle, the published profile and the share card are unchanged.** They
   involve no egress beyond the node, and nothing a traveller has not enabled
   is ever sent anywhere.

## Consequences

- "No network egress" becomes "no network egress except tools this traveller
  has enabled". The principle is narrower in one place and stronger in
  another: the enabled set is explicit, per person, and revocable.
- A provider integration is a licence decision as much as an engineering one,
  and the repository records the decision with its source and date.
- Verification can abstain honestly: without a provider, a field stays
  `Unknown` rather than being guessed.
- The service gains an outbound path, so its threat model changes: the
  allow-list, the response cap and the timeout are security controls, and they
  are tested.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| Call providers from the browser | Exposes the key, depends on each provider's CORS policy, and bypasses the allow-list. |
| A general "fetch URL" route for the agent | Any page becomes an egress target; the agent's inputs are untrusted. |
| One global switch for all providers | A traveller who wants flight status does not thereby agree to send itinerary data to an offers provider. |
| Cache provider data forever | Violates the terms of every provider researched so far. |
| Build the integration first, review the terms later | The plan's own warning; a written adapter under a licence that forbids the use is wasted work and a legal risk. |

## Revisit trigger

- A provider offers terms that allow a long-lived personal archive.
- A task needs a field that is not in a tool's input schema.
- A hosted multi-user node needs per-tenant provider credentials.
