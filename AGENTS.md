# Working in this repository as an agent

Status: current for `v1.1.0-beta.1`. Precedence: [docs/plan/README.md](docs/plan/README.md#0-precedence).

Read this before changing anything. It is the short list of things that have
been broken, or nearly broken, by a well-meaning change. Each line has a gate
or a document behind it; if a change needs to cross one, stop and say so.

## Never

- **Never fabricate.** No invented flight, aircraft, fare, source, price,
  invoice, date, secret, host key, email address or progress report. `Unknown`
  is an answer, and a limit you did not test is written down.
- **Never light a collection from anything but a confirmed passenger
  experience.** A planned type, a schedule or "the flight operated" is not "I
  was on it" ([ADR-0013](docs/adr/0013-schema-v4-flight-facts.md)).
- **Never turn unknown into a number.** A percentage names its denominator; a
  missing value is shown as missing, not as zero.
- **Never generate entity artwork with AI**, and never let a missing image hide
  an entity or block a collection.
- **Never send a traveller's data off the node**, and never add an egress host
  without a decision ([ADR-0015](docs/adr/0015-tool-egress.md)).
- **Never cache a private API response in the service worker, and never mirror a
  shared workspace into browser storage.**
- **Never merge a pull request whose checks are not green.**
- **Never commit analysis material.** `.tmp/` is for screenshots, logs and
  drafts.
- **Never write an issue, a pull request or a commit message in a language
  other than English.** The maintainer's conversation is in Chinese; the
  repository's record is in English.

## Always

- Read the order of precedence before believing a document. A contract a gate
  enforces outranks an ADR, an ADR outranks the verification record, and a
  plan is not a statement about today.
- Run the gates and paste the measured result into the pull request. "It
  passes" without the command and the number is not evidence.
- State the known limits of a change in the pull request, including what you
  could not verify on this machine.
- Keep one concern per pull request, and keep the commit author as
  `HugoXK <87640074+HugoXK@users.noreply.github.com>`.
- Ask before deciding a product policy: a denominator, a state, a price, a
  registration rule, a login architecture. Those belong to the maintainer.

## Where things are

| Path | What it is |
|---|---|
| `schema/`, `design/`, `data/` | Contracts a gate enforces; edit the source and regenerate, never the generated file |
| `docs/adr/` | Decisions of record; a new one needs the sections `test/adr.test.mjs` requires |
| `docs/VERIFY.md` | What was measured, with its date |
| `docs/plan/README.md` | Precedence, labels, definition of ready and done |
| `src/`, `server/`, `scripts/`, `test/` | The product, the node, the gates, the tests |
| `.tmp/` | Evidence and scratch; never committed |
