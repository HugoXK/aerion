# ADR-0017 · Ledger change sets: a proposal is not a leg

Status: accepted
Date: 2026-12-16

## Context

Schema v4 ([ADR-0013](0013-schema-v4-flight-facts.md)) separated a draft, a
flight occurrence and a passenger experience, and said that promoting a draft
"creates a leg through a change set, never by a silent write". No change set
existed. The only writer that was not the traveller's own form was the import,
and it wrote directly: `applyImport` replaced `state.flights` with the merged
projection of the file.

That is the shape the platform cannot grow on. The issue stack (#62 to #82)
adds an ingestion pipeline, a verification engine, a workflow runtime and an
agent team; every one of them produces candidate facts. If each of them writes
legs, then a file, a model or a background job can change the ledger, light a
collection and alter a share card without the traveller ever deciding. The two
failures the plan names are precise: a stale import overwriting a newer manual
edit, and a replay writing the same rows twice.

## Decision

### The contract (schema v5)

`changeSets` is a top-level collection. A change set is a proposal together
with the leg revisions it was computed against.

| Record | Fields |
| --- | --- |
| `changeSet` | `id`, `author` (`traveller \| import \| agent`), `status` (`proposed \| approved \| rejected \| applied \| conflicted`), `idempotencyKey` (16–128 chars), `source`, private `note`, `items`, `conflicts`, `createdAt`, `updatedAt`, `resolvedAt` |
| `changeItem` | `legId` (absent = a new leg), `base` (the leg revision the proposal was computed against), `status` (`proposed \| rejected`), `changes`, `evidenceIds`, `row` |
| `fieldChange` | `field`, `from`, `to`, `edited` (boolean) |
| `changeConflict` | `item`, `reason` (`stale_revision \| leg_missing \| leg_exists \| invalid`), `legId`, `revision`, `detail` |

- Limits: 2,000 sets per archive, 50,000 items per set — equal to the leg
  limit, so a whole import is one decision and one transaction — 30 changes per
  item, 20 evidence ids per item, 2,000 conflicts per set.
- Error codes: `change_without_items`, `change_item_empty`,
  `change_base_required`, `duplicate_change_set_id`, `duplicate_change_key`,
  `change_evidence_unknown`, `invalid_field` (an unknown field, or a meta field
  such as `revision`).
- Audit kinds: `change.propose`, `change.approve`, `change.reject`,
  `change.conflict`, `change.rebase`, `change.clear`, `change.exclude`,
  `change.include`, `change.edit`.
- Migration `4` adds `changeSets: []` and drops it on the way down. v4 → v5
  changes no leg, no fact and no collection state, and a v4 file exported from
  a v5 archive carries no queue at all.

### The engine (`src/changes.mjs`)

Nothing in the module writes a leg on its own. A proposal is filed, the
traveller decides, and the commit writes.

- **`decides()` mirrors `mergeFlight`.** A proposer never overwrites a value
  the traveller wrote (`source.kind === 'user'`), never erases a known status
  or fact with an unstated one, and never clears a field. A value the traveller
  edited in the queue (`edited: true`) carries the traveller's own authority: it
  is written as a manual edit would write it, and the leg is marked
  `source.kind: 'user'` so later imports cannot overwrite it.
- **An edit is checked before it is stored.** `editChange` normalises the typed
  value against the flight contract, so a value the approval would refuse is
  refused in the queue with its field and its reason. An item that proposes a new
  leg is still an incomplete record, so only an error the edit adds — or one
  about the edited field — is the traveller's; an error the item already carries
  is reported at approval, as before (#145, 2026-12-29).
- **A set is one transaction.** The commit is a compare-and-swap on the
  `revision` of every leg the set names. One conflicting item writes nothing,
  and the set records what stopped it (`stale_revision`, `leg_missing`,
  `leg_exists`, `invalid`).
- **Replay is free.** Filing a key that already exists returns the existing
  set; committing an applied set is a no-op.
- **Approval and commit are separate functions.** `approveChangeSet` records
  the decision and writes no leg; `commitChangeSet` writes. The interface's one
  "批准并写入" action is `approveAndCommit`, so a conflict leaves the approval
  recorded and the set conflicted rather than half-written.
- **Rebase re-reads the archive.** It states the value it would replace, drops
  what the rules would now refuse, and — when nothing is left — stays
  conflicted (`nothing_left`) instead of quietly becoming a write.
- **Rejected and excluded items are never written.**

### Import

- `previewImport` keeps its counts and gains `items` (the proposal) and
  `flights` (what the archive would become if every item were approved). It
  writes nothing.
- `applyImport` files one evidence artefact — `kind: 'file'`, the file name as
  `origin`, `receivedAt`, `contentSha256`, `bytes`, `retention: 'device'`, an
  id derived from the file hash so a replay reuses it — and ONE change set
  whose every item cites that artefact. Its `idempotencyKey` is
  `changeSetKey('import', source, items)`. It returns
  `{state, changeSet, artifactId, outcome, duplicate}` and writes no leg. An
  empty item list files nothing.
- The file's bytes are never stored in the archive; the digest identifies it.

### The interface

An approval queue lives in the ledger sheet beside the drafts: per set (author,
source, state, counts), per item (the target leg or "新航段", one input per
changed field showing the value it would replace), include/exclude per item,
approve-and-write, rebase, reject, and clear-resolved. It is hidden for
viewers, every action is audited, it is usable at 390 px, and every control is
a keyboard-reachable button or input.

### What this does not do

- **No sync.** `changeSets` is not transmitted between devices in this change:
  a sync merge preserves the local queue (`materialize()` carries it) but never
  sends it, so a proposal stays on the device that filed it. Sync of the v4 and
  v5 collections is tracked in #84.
- **No agent proposes yet.** The `agent` author exists so the contract does not
  have to change when the verification engine and the agent team land; the
  boundary stays [ADR-0014](0014-agent-boundary.md).
- **Nothing in a set can light a collection.** A collection is derived from the
  legs after the commit, from a confirmed or evidenced passenger experience. An
  item that turns a leg into an unconfirmed one removes the light, which is the
  AER-005 regression test.

## Consequences

- Nothing outside the traveller's own form can change a leg any more. A file,
  an agent or a background job can only file a proposal; the queue is the one
  write path, and every decision in it is audited.
- An import costs one more step — the traveller approves what the preview
  already showed — and gains the guarantee that the ledger, the collections and
  the share cards are unchanged until they do.
- A stale proposal cannot overwrite a newer manual edit: the commit is a
  compare-and-swap, and the queue says exactly which leg moved and to which
  revision. A replay writes nothing twice.
- The archive gains one bounded collection (`changeSets`, ≤ 2000 sets) and one
  evidence artefact per imported file. A file's bytes are never stored.
- Undo is the previous-save recovery, which is honest about its reach: it also
  undoes any other save made after it. A committed set cannot be rejected.
- A v4 archive loads unchanged, a v4 export from a v5 archive carries no queue,
  and no collection state, denominator or wall tile changes with the migration.
- The `agent` author is part of the contract but no agent uses it yet; the
  verification engine (#69) and the agent team (#75) inherit a write path that
  already refuses to act without a decision.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| Direct write plus an undo button | Undo is not consent: the archive, the collections and the share cards have already changed. |
| Per-field accept | 10,000 rows × 15 fields is not a decision a person can make. The unit is the item; the traveller can exclude an item or edit a field. |
| Last-writer-wins on commit | Exactly the stale-overwrite failure the compare-and-swap prevents. |
| Storing the whole import file in the archive | The archive is the traveller's ledger, not a file store; a digest identifies the file and the artefact records its provenance. |
| Chunking an import into many sets | A 50,000-row import must be one decision and one transaction, so the item limit was raised to the leg limit. |

## Known limits

- An archive holds at most 2,000 sets; a traveller who files more must clear
  the resolved ones.
- A committed set cannot be rejected afterwards. Undo is the previous-save
  recovery (`撤销上一次保存`), which also undoes any other save made after it.
- A rebase drops a change the rules would now refuse instead of proposing it
  again; the traveller sees a proposal that says what the archive would become.
- A rejected or applied set still occupies its idempotency key until it is
  cleared, so the identical file cannot be filed again before the clear.

## Revisit trigger

- Sets must sync: then #84 carries them as per-field rows, and a proposed set
  must never sync as a leg.
- An agent proposes in bulk: then the queue needs a per-set diff and a sampled
  review, not only paging.
