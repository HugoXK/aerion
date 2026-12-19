import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {ACCOUNT, WORLDS, ROUTES} from '../src/shell/worlds.mjs';

test('the deployment ledger covers every classic page and fragment destination', async () => {
  const doc = await readFile('docs/DEPLOY.md', 'utf8');
  const ledger = doc.split('### Route parity ledger')[1];
  const rows = [...ledger.matchAll(/^\| (\w+) \| ([^|]+) \| ([^|]+) \|$/gm)];
  const pages = new Set([...WORLDS, ACCOUNT].flatMap(world => world.pages));
  for (const page of Object.values(ROUTES)) pages.add(page);
  assert.deepEqual(rows.map(row => row[1]).sort(), [...pages].sort());
  for (const [, page, destination, reason] of rows) {
    assert.ok(destination.trim() && reason.trim(), page);
  }
});
