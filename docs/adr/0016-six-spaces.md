# ADR-0016 · Six worlds stay; the plan's six spaces are the target, and the decision is deferred

Status: accepted
Date: 2026-12-16

## Context

The product has six worlds: Journey, Atlas, Logbook, Hangar, Explore,
Passport. A phone shows five of them in a bottom tab bar — Journey, Atlas,
Logbook, Hangar, Passport — and Explore is reached from the Hangar gaps, the
command palette and the Journey shortcuts, because a sixth tab at 390 px drops
below the 44 px target and Explore is an agent surface rather than a place to
browse. Every earlier hash keeps working as an alias.

The product plan read on 2026-12-16 proposes six spaces: Journal, Atlas,
Hangar, Agent, Radar, Passport. Journal absorbs Journey and Logbook, Agent is
the renamed Explore, and Radar is new: long-lived watches and notifications.
The plan also wants the agent to exist as a contextual capability on every
page, not only as a page of its own.

The maintainer has not chosen between the two. The plan's spaces depend on
what the agent and the watch surfaces turn out to be, and neither exists yet.

## Decision

1. **No navigation change now.** The six worlds, their labels, the five phone
   tabs and every alias stay exactly as they are.
2. **The plan's six spaces are recorded as the target**, with the mapping
   Journal = Journey + Logbook, Atlas = Atlas, Hangar = Hangar, Agent =
   Explore, Radar = new, Passport = Passport.
3. **The decision is deferred until the agent surfaces exist** — capture
   (issue #65), verification (issues #69 and #70) and watches (issue #78).
   When it is taken it is a rename with aliases, not a re-architecture: no
   world gains or loses a route, and no hash stops working.
4. **Constraints that hold either way.**
   - Five phone tabs, with text labels, at 390 px.
   - The agent surface is never a phone tab.
   - Six worlds at most.
   - The command palette and the Hangar gaps reach the agent surface.
   - The agent is available in the context of the page the traveller is
     looking at, not only as a page.

## Consequences

- Work on capture, verification and watches can start without an information
  architecture decision that would have to be revisited.
- The route table stays the single place where worlds are declared, so the
  rename later is one table and a set of aliases.
- The plan's home page — a journal that opens with what the agent found — is
  not built now. It is a consequence of the deferred decision, not a separate
  feature.
- A reader of the plan will not find Journal or Radar in the product yet; this
  ADR is the reason, and it says when the question comes back.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| Rename to the plan's six spaces now | Renaming surfaces that do not exist yet, on a decision the maintainer has not taken. |
| Add Radar as a seventh world now | Breaks "six worlds at most" and puts a watch list at the same weight as the traveller's own flights before it has a single watch. |
| Put the agent on the phone tab bar | A sixth tab fails the 44 px target, and the agent is not a place to browse. |
| Decide by vote among the editions | The three editions are visual grammars, not information architectures. |

## Revisit trigger

- The first agent surface ships and the maintainer chooses the names.
- A watch surface needs a home of its own.
- A world would otherwise need a seventh route.
