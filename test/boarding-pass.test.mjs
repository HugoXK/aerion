import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readLegs, parsePass, formats } from '../src/next/boarding-pass.mjs';
import { createDomain } from '../src/next/production-domain.mjs';
import { blank, isConfirmed } from '../src/core.mjs';
const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map((r) => [r[0], r]));
const head = 'M1' + 'PRIVATE'.padEnd(20) + 'E';
const leg = 'SECRET PVGPEKMU 5101 060Y012A00001100';
test('barcode evidence survives schema validation, approval remains unconfirmed', () => {
  const parsed = parsePass(head + leg, ['2025'], airports);
  const domain = createDomain(airports, {}),
    state = blank();
  const proposal = domain.file(state, domain.plan(state, parsed));
  const saved = domain.finalize(state, proposal.state);
  assert.doesNotMatch(JSON.stringify(saved), /SECRET|PRIVATE/);
  assert.equal(saved.flights.length, 0);
  assert.equal(saved.artifacts[0].kind, 'barcode');
  assert.equal(saved.drafts[0].dateHint, '2025-03-01');
  assert.equal(saved.drafts[0].seat, '012A');
  assert.deepEqual(saved.drafts[0].operatingCarrierHints, ['MU']);
  assert.equal(saved.drafts[0].flightNumberHint, '5101');
  for (const span of saved.drafts[0].provenance)
    assert.equal(saved.drafts[0].text.slice(span.start, span.end), span.quote);
  const final = domain.finalize(saved, domain.decide(saved, proposal.changeSet.id, 'approve').state);
  assert.equal(final.flights.length, 1);
  assert.equal(isConfirmed(final.flights[0]), false);
  assert.ok(!final.flights[0].marketingCarrier);
  assert.equal(domain.plan(final, parsed).items.length, 0);
});
test('variable sections are skipped; separate years are required', () => {
  const raw = head.replace('M1', 'M2') + leg.slice(0, -2) + '04NAME' + leg;
  assert.equal(readLegs(raw).length, 2);
  assert.throws(() => parsePass(raw, ['2024'], airports));
  const parsed = parsePass(raw, ['2024', '2025'], airports);
  assert.deepEqual(
    parsed.segments.map((x) => x.fields.date),
    ['2024-02-29', '2025-03-01'],
  );
  assert.doesNotMatch(JSON.stringify(parsed), /SECRET|PRIVATE|NAME/);
});
test('reject truncation, invalid day and unrecognised airport', () => {
  for (const input of [
    leg.slice(0, -1),
    leg.replace('060', '366'),
    leg.replace('PVG', 'ZZZ'),
    leg.slice(0, -2) + 'FF',
  ])
    assert.throws(() => parsePass(head + input, ['2025'], airports));
});
test('no detector falls back to manual entry', async () => assert.deepEqual(await formats(), []));
