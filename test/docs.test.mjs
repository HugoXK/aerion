// The documents in docs/ say whether they are current or a snapshot, and the
// order of precedence is stated once. A document that claims a property the
// code does not have is a bug in the document, so the two claims that were
// wrong when this gate was written are guarded by name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const RELEASE = 'v' + pkg.version;
const PRECEDENCE_LINK = 'plan/README.md#0-precedence';
const HEAD_LINES = 12;

async function topLevelDocs() {
  const entries = await readdir('docs', { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => 'docs/' + entry.name).sort();
}

test('every top-level document says whether it is current or a snapshot', async () => {
  const files = await topLevelDocs();
  assert.ok(files.length >= 13, `expected the top-level documents, found ${files.length}`);
  const today = new Date().toISOString().slice(0, 10);
  for (const file of files) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    const start = lines.findIndex(line => line.startsWith('Status: '));
    assert.ok(start >= 0 && start < HEAD_LINES, `${file} has no "Status:" line in its first ${HEAD_LINES} lines`);
    // A status may be one line or one paragraph; it ends at the next blank line.
    const end = lines.findIndex((line, index) => index > start && line.trim() === '');
    const status = lines.slice(start, end < 0 ? HEAD_LINES : end).join(' ');
    assert.ok(status.includes(PRECEDENCE_LINK), `${file} does not link to the order of precedence`);
    const snapshot = /^Status: snapshot dated (\d{4}-\d{2}-\d{2})\b/.exec(status);
    if (snapshot) {
      assert.ok(snapshot[1] <= today, `${file} is dated in the future (${snapshot[1]})`);
    } else {
      assert.ok(status.includes(RELEASE), `${file} is current but does not name ${RELEASE}: ${status}`);
    }
  }
});

test('the order of precedence is stated once and linked from the README', async () => {
  const plan = await readFile('docs/plan/README.md', 'utf8');
  assert.match(plan, /^## 0\. Precedence$/m);
  for (const row of ['A contract a gate enforces', 'An accepted decision of record', 'What was measured', 'Meaning and intent', 'What is planned', 'Dated snapshots']) {
    assert.ok(plan.includes(row), `the precedence table has no "${row}" row`);
  }
  const readme = await readFile('README.md', 'utf8');
  assert.ok(readme.includes('docs/plan/README.md#0-precedence'));
  assert.ok(readme.includes('CONTRIBUTING.md'));
  assert.ok(readme.includes('AGENTS.md'));
  const contributing = await readFile('CONTRIBUTING.md', 'utf8');
  const agents = await readFile('AGENTS.md', 'utf8');
  for (const [name, text] of [['CONTRIBUTING.md', contributing], ['AGENTS.md', agents]]) {
    assert.ok(text.includes(RELEASE), `${name} does not name ${RELEASE}`);
    assert.ok(text.includes('docs/plan/README.md#0-precedence'), `${name} does not link to the order of precedence`);
  }
});

test('the product document does not state what the code does not do', async () => {
  // Regression guards for the two claims corrected in #113. Neither property
  // exists in this release: there is no encryption in server/, and the hosted
  // node is merged but not deployed. Whitespace is collapsed first, so a
  // sentence that comes back re-wrapped across lines is still seen.
  const flat = text => text.replace(/\s+/g, ' ');
  const product = flat(await readFile('docs/PRODUCT.md', 'utf8'));
  assert.doesNotMatch(product, /It has no hosted accounts/);
  assert.doesNotMatch(product, /Per-workspace encryption keys are destroyed on deletion/);
  const verify = flat(await readFile('docs/VERIFY.md', 'utf8'));
  assert.doesNotMatch(verify, /the hosted multi-tenant service does not exist/);
});
