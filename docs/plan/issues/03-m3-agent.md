# M3 — Discovery agent

Outcome: one real, end-to-end research loop over real, bounded data — from a personal gap to a stored candidate with traceable evidence — that survives a restart and never claims more than the evidence supports.

The agent is **not** a chatbot. It is a planner over a typed mission, a typed tool registry, a typed evidence model, and a durable runtime. The LLM is optional and never on the correctness path.

## AER-030 · Mission DSL and intent compiler
<!-- meta
milestone: M3
labels: type/feature, area/agent, P0
deps: AER-013
pr: 14
-->

### Context

A mission is a title, a category, and a number (`src/core.mjs:46`). The research form accepts free text that is stored but ignored (`server/service.py:174`). There is no revision, no constraint, and no way to tell a hard requirement from a preference.

### Scope

`MissionSpec` v1:

```ts
type MissionSpec = {
  schemaVersion: 1;
  missionId: string;
  revision: number;
  goal: { kind: MissionKind; entityIds: string[]; text: string; completion: unknown };
  constraints: Array<{
    id: string;
    kind: 'budget'|'date'|'origin'|'destination'|'duration'|'transit'|'cabin'|'aircraft';
    op: 'eq'|'in'|'lte'|'gte'|'between';
    value: unknown;
    hard: boolean;
    provenance: 'explicit'|'default'|'inferred';
  }>;
  preferencesRevision: number;
  profileRevision: number;
  researchPolicy: { sourceIds: string[]; maxToolCalls: number; maxWallSeconds: number; maxModelTokens: number; maxFetchBytes: number };
  schedule?: { intervalSeconds: number; timezone: string; enabled: boolean };
};
```

- Kinds: `missing_aircraft_variant`, `airline_discovery`, `route_research`, `fleet_watch`, `custom_research`.
- Rule mode (no model) builds the same DSL from the form. The output must be identical in shape.
- Model mode is optional and compile-only: free text → DSL → schema validation → entity disambiguation → hard-constraint check.
- A revision bump invalidates cached candidates of the previous revision.

### Out of scope

- Open-web free research.
- Multi-turn conversation as a data model.

### Acceptance criteria

- [ ] A form-built mission and a text-built mission produce the same DSL shape.
- [ ] An invalid DSL is rejected before any tool call.
- [ ] Unknown entities are surfaced as `unresolved_entities`, not guessed.
- [ ] Editing a constraint bumps `revision` and marks prior candidates stale.
- [ ] Rule mode is fully usable with the model disabled.

### Test plan

- Golden DSL snapshots for each kind.
- Fuzz: malformed text must never produce a schema-valid but semantically empty mission.

### Risks and rollback

A too-rich DSL becomes a programming language. Mitigation: five kinds, a fixed constraint vocabulary, and no arbitrary expressions.

---

## AER-031 · Capability-aware planner and typed tool registry
<!-- meta
milestone: M3
labels: type/feature, area/agent, P0
deps: AER-022, AER-030
pr: 14
-->

### Context

The current worker always runs the same four steps (`server/service.py:248-255`) regardless of what data exists. That is why it always returns `unknown` for everything except distance. The system needs to choose a path based on real coverage.

### Scope

- Tool registry: `coverage.read`, `entity.resolve`, `route.observed`, `route.scheduled`, `taxonomy.completion`, `distance.compute`, `evidence.verify`, `candidate.rank`.
- Each tool: typed input/output, permission, timeout, cost, and a `coverageRequirement`.
- Planner: deterministic first. It consults `GET /api/coverage` (AER-022) and selects only tools whose requirements are met. If none are met, it returns `no_covered_path` with the reason.
- Optional model planner behind a flag; it may only choose from the registry and must respect the same budget.
- Re-planning is scoped: a budget or date change re-evaluates only affected candidates.

### Out of scope

- Unrestricted web fetching.
- Multi-agent negotiation.
- Self-modifying plans.

### Acceptance criteria

- [ ] The plan is a typed list of tool calls with inputs, not a prompt.
- [ ] The planner refuses a path that requires `not_covered` data and says why.
- [ ] Every tool call is bounded by timeout and budget.
- [ ] Re-running a plan with the same inputs is deterministic.
- [ ] The model planner cannot emit a tool not in the registry.

### Test plan

- Coverage fixture: US-touching, Taiwan-touching, and uncovered routes; assert selected tools.
- Budget exhaustion test.
- Determinism test: same mission, same dataset, identical plan.

### Risks and rollback

A planner over sparse data can loop. Mitigation: `no_covered_path` is terminal, budgets are hard, and there is no retry without a user action.

---

## AER-032 · Evidence model, verifier, and constraint solver
<!-- meta
milestone: M3
labels: type/feature, area/agent, P0
deps: AER-025, AER-026
pr: 14
-->

### Context

Evidence is `claim + https url + status` (`src/core.mjs:48-54`). It cannot represent observed vs scheduled, staleness, conflict, or which source produced a fact. Candidate eligibility is a distance filter (`server/service.py:240`).

### Scope

`EvidenceClaim`:

```ts
type EvidenceClaim = {
  id: string;
  subject: { kind: 'route'|'carrier'|'variant'|'airport'|'schedule'; id: string };
  predicate: string;
  value: unknown;
  verdict: 'user_confirmed'|'source_verified'|'historical'|'inferred'|'unsupported'|'stale'|'conflicted'|'unknown';
  source: { kind: 'open_dataset'|'operator_page'|'user_supplied'; id: string; url?: string };
  retrievedAt: string;
  observedAt?: string;
  validFrom?: string;
  validTo?: string;
  contentSha256?: string;
  staleAfter?: string;
  confidence: 'high'|'medium'|'low';
  supersedes?: string;
  conflictGroup?: string;
};
```

- The verifier is independent of generation: it re-checks that the cited record supports the claim.
- Constraint solver: a hard constraint that is `unknown` makes the candidate `ineligible`. Soft constraints only rank.
- Conflict handling: same subject + predicate with different values enters a `conflictGroup` and is shown as `conflicted`, never silently resolved.
- Staleness: past `staleAfter` the claim becomes `stale` automatically.

### Out of scope

- Legal or immigration conclusions.
- Fare verification.

### Acceptance criteria

- [ ] A candidate with any unknown hard constraint is never `eligible`.
- [ ] A fabricated citation is caught by the verifier in a test.
- [ ] Conflicting sources produce `conflicted`, not a hidden winner.
- [ ] A stale claim flips state without a code change.
- [ ] Every rendered fact links to a claim with a source and a retrieval time.

### Test plan

- Adversarial corpus: plausible but unsupported claim; two conflicting sources; an expired schedule.
- Property test: eligibility is monotone in hard-constraint evidence.

### Risks and rollback

Verification can become a second generator. Mitigation: the verifier only checks against stored dataset rows and user-supplied URLs; it never invents.

---

## AER-033 · Agent result protocol and workspace UI
<!-- meta
milestone: M3
labels: type/feature, area/agent, area/ui, P0
deps: AER-032
pr: 15
-->

### Context

The UI renders `steps[]` strings and `candidates[]` (`src/workspace.mjs:89-99`). There is no typed contract binding agent output to map layers, constraint checks, suggested actions, or unresolved questions. Any future agent would have to parse prose, which is exactly what must not happen.

### Scope

`AgentResult`:

```ts
interface AgentResult {
  schemaVersion: 1;
  missionId: string;
  missionRevision: number;
  runId: string;
  brief: ResearchBrief;
  candidates: Candidate[];
  claims: EvidenceClaim[];
  constraintChecks: ConstraintCheck[];
  mapLayers: MapLayer[];
  suggestedActions: ActionSuggestion[];
  unresolvedQuestions: UnresolvedQuestion[];
  executionStatus: ExecutionStatus;
}
```

- UI mapping: candidate → card; map layer → map; claim → evidence drawer; constraint check → satisfied / violated / unknown; suggestion → save / exclude / research / edit; status → real progress; unresolved → a prompt for the user.
- No business logic reads prose. Markdown is allowed only inside a `summary` field rendered as text.
- The workspace shows: plan, tool calls with outcomes, candidates, constraints, evidence, unresolved questions.

### Out of scope

- Conversational chat as the primary surface.
- Streaming token UI.

### Acceptance criteria

- [ ] The UI renders entirely from `AgentResult`; deleting `steps[]` does not break it.
- [ ] Each candidate shows its constraint checks and evidence badge.
- [ ] `unknown` is visually distinct from `violated` and from `satisfied`.
- [ ] Map layers come from `mapLayers`, not from a hardcoded rule.
- [ ] An invalid `AgentResult` is rejected and the UI shows an error state, not partial garbage.

### Test plan

- Contract test with a golden `AgentResult`.
- UI test: a candidate with an unknown hard constraint is shown but not selectable.
- Map test: a research layer renders and is in the list equivalent.

### Risks and rollback

A rigid contract slows iteration. Mitigation: `schemaVersion` and additive-only changes within a version. Rollback: keep the previous renderer behind a flag for one release.
