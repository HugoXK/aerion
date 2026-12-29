// The release record is checked before anything is published, and the version
// strings are checked on every pull request: a deploy that names an image the
// release does not, or a tag whose notes are missing, is a defect in the
// release, not a surprise for the operator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  EMPTY_UNRELEASED,
  checkRelease,
  compareVersions,
  parseChangelog,
  parseTag,
  prepareRelease,
  releaseNotes,
  rollChangelog,
  shellGeneration,
  shellProblems,
  statusParagraph,
  unreleasedBody,
  versionProblems,
} from '../scripts/release.mjs';

const CHANGELOG = `# Changelog

## [Unreleased]

Nothing yet.

## [1.2.0] — 2026-12-21

The first official release.

### Added

- The Atelier shell.

## [1.1.0-beta.1] — 2026-12-12

The beta.
`;

function tree(overrides = {}) {
  return {
    packageJson: { version: '1.2.0' },
    packageLock: { version: '1.2.0', packages: { '': { version: '1.2.0' } } },
    dockerfile: 'LABEL org.opencontainers.image.version="1.2.0"',
    compose: '    image: aerion:1.2.0\n',
    hostedCompose: '    image: aerion:1.2.0\n',
    ci: '      aerion:1.2.0 -s -- --restore /data\n      aerion:1.2.0 -s -- --restore /data\n',
    changelog: CHANGELOG,
    report: '| Tag | `v1.2.0`, created on the merge commit |\n- Service worker cache: `aerion-shell-v47`\n',
    sw: "const VERSION = 'aerion-shell-v47';",
    ...overrides,
  };
}

test('a tag is vMAJOR.MINOR.PATCH with an optional prerelease', () => {
  assert.deepEqual(parseTag('v1.2.0'), { version: '1.2.0', prerelease: null });
  assert.deepEqual(parseTag('v1.2.0-beta.1'), { version: '1.2.0-beta.1', prerelease: 'beta.1' });
  for (const bad of ['1.2.0', 'v1.2', 'v1.2.3.4', 'vx.y.z', '', 'release/1.2.0']) {
    assert.equal(parseTag(bad), null, `${bad} must not parse as a release tag`);
  }
});

test('versions order like semver, and a prerelease precedes its release', () => {
  assert.equal(compareVersions('1.2.0', '1.2.1'), -1);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.2.0-beta.1', '1.2.0'), -1);
  assert.equal(compareVersions('1.2.0-beta.2', '1.2.0-beta.10'), -1);
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('1.2.0', 'nope'), null);
});

test('the changelog is read as sections, and the release notes are one of them', () => {
  const sections = parseChangelog(CHANGELOG);
  assert.deepEqual(sections.map(section => section.name), ['Unreleased', '1.2.0', '1.1.0-beta.1']);
  assert.equal(sections[1].date, '2026-12-21');
  assert.equal(unreleasedBody(CHANGELOG), EMPTY_UNRELEASED);
  assert.match(releaseNotes(CHANGELOG, '1.2.0'), /^The first official release\./);
  assert.match(releaseNotes(CHANGELOG, '1.2.0'), /- The Atelier shell\./);
  assert.doesNotMatch(releaseNotes(CHANGELOG, '1.2.0'), /The beta\./);
  assert.equal(releaseNotes(CHANGELOG, '9.9.9'), null);
});

test('a consistent tree is releasable', () => {
  assert.deepEqual(checkRelease({ tag: 'v1.2.0', files: tree() }), []);
});

test('the tag, the package version and the notes must agree', () => {
  assert.match(checkRelease({ tag: 'v1.3.0', files: tree() }).join('\n'), /the tag is v1\.3\.0 but package\.json says 1\.2\.0/);
  assert.match(checkRelease({ tag: 'v1.3.0', files: tree() }).join('\n'), /CHANGELOG\.md has no "## \[1\.3\.0\]" section/);
  assert.match(checkRelease({ tag: 'release', files: tree() }).join('\n'), /is not vMAJOR\.MINOR\.PATCH/);
  const empty = tree({ changelog: '## [Unreleased]\n\nNothing yet.\n\n## [1.2.0] — 2026-12-21\n\n## [1.1.0-beta.1] — 2026-12-12\n\nThe beta.\n' });
  assert.match(checkRelease({ tag: 'v1.2.0', files: empty }).join('\n'), /section is empty/);
});

test('entries left in [Unreleased] are refused, because the notes would not carry them', () => {
  const pending = tree({ changelog: CHANGELOG.replace('Nothing yet.', '- A change nobody wrote down.') });
  assert.match(checkRelease({ tag: 'v1.2.0', files: pending }).join('\n'), /\[Unreleased\]" still carries entries/);
});

test('every version string must name the release', () => {
  const drifted = tree({ compose: '    image: aerion:1.1.0\n' });
  assert.deepEqual(versionProblems(drifted, '1.2.0'), ['docker-compose.yml names 1.1.0, package.json says 1.2.0']);
  assert.deepEqual(versionProblems(tree({ dockerfile: 'LABEL org.opencontainers.image.title="aerion"' }), '1.2.0'), ['Dockerfile does not declare the release version']);
  assert.match(checkRelease({ tag: 'v1.2.0', files: drifted }).join('\n'), /docker-compose\.yml names 1\.1\.0/);
});

test('the release record must name the tag and the cache generation the tree ships', () => {
  const stale = tree({ report: '| Tag | `v1.2.0` |\n- Service worker cache: `aerion-shell-v44`\n' });
  assert.deepEqual(shellProblems({ sw: stale.sw, report: stale.report, notes: releaseNotes(CHANGELOG, '1.2.0') }), [
    'the release record names aerion-shell-v44, the tree ships aerion-shell-v47',
  ]);
  // A record that states the shipped generation may keep the older ones it describes.
  const history = tree({ report: '| Tag | `v1.2.0` |\n- The release branch measured `aerion-shell-v44`; the tag ships `aerion-shell-v47`\n' });
  assert.deepEqual(shellProblems({ sw: history.sw, report: history.report, notes: releaseNotes(CHANGELOG, '1.2.0') }), []);
  // A generation named only in the changelog entry counts as stated.
  const inNotes = tree({
    report: '| Tag | `v1.2.0` |\n',
    changelog: CHANGELOG.replace('The first official release.', 'The interface cache is `aerion-shell-v47`.\n\nThe first official release.'),
  });
  assert.deepEqual(shellProblems({ sw: inNotes.sw, report: inNotes.report, notes: releaseNotes(inNotes.changelog, '1.2.0') }), []);
  const silent = tree({ report: '| Tag | `v1.2.0` |\n' });
  assert.match(checkRelease({ tag: 'v1.2.0', files: silent }).join('\n'), /states the interface cache generation \(aerion-shell-v47\)/);
  const unnamed = tree({ report: '- Service worker cache: `aerion-shell-v47`\n' });
  assert.match(checkRelease({ tag: 'v1.2.0', files: unnamed }).join('\n'), /docs\/plan\/release-report\.md does not name v1\.2\.0/);
  assert.match(checkRelease({ tag: 'v1.2.0', files: tree({ report: null }) }).join('\n'), /docs\/plan\/release-report\.md is missing/);
  assert.equal(shellGeneration("const VERSION = 'aerion-shell-v9';"), 'aerion-shell-v9');
  assert.deepEqual(shellProblems({ sw: 'const VERSION = 1;', report: 'x', notes: '' }), ['src/sw.js does not declare the shell cache generation']);
});

test('the tagged commit must be the checkout and must be on the base branch', () => {
  assert.match(checkRelease({ tag: 'v1.2.0', files: tree(), head: 'aaaaaaa', tagCommit: 'bbbbbbb' }).join('\n'), /HEAD is aaaaaaa but v1\.2\.0 points at bbbbbbb/);
  assert.match(checkRelease({ tag: 'v1.2.0', files: tree(), base: 'origin/main', onBase: false }).join('\n'), /v1\.2\.0 is not on origin\/main/);
  assert.deepEqual(checkRelease({ tag: 'v1.2.0', files: tree(), head: 'aaaaaaa', tagCommit: 'aaaaaaa', base: 'origin/main', onBase: true }), []);
});

test('rolling the changelog moves [Unreleased] into a dated section', () => {
  const pending = CHANGELOG.replace('Nothing yet.', '- A new capability.');
  const rolled = rollChangelog(pending, '1.3.0', '2026-12-29');
  assert.match(rolled.text, /## \[Unreleased\]\n\nNothing yet\.\n\n## \[1\.3\.0\] — 2026-12-29\n\n- A new capability\.\n\n## \[1\.2\.0\] — 2026-12-21/);
  assert.equal(unreleasedBody(rolled.text), EMPTY_UNRELEASED);
  assert.equal(releaseNotes(rolled.text, '1.3.0'), '- A new capability.');
  assert.equal(rollChangelog(CHANGELOG, '1.3.0', '2026-12-29').text, null);
  assert.equal(rollChangelog('no sections here', '1.3.0', '2026-12-29'), null);
});

function texts(overrides = {}) {
  return {
    'package.json': '{\n  "name": "aerion",\n  "version": "1.2.0",\n  "private": true\n}\n',
    'package-lock.json': '{\n  "name": "aerion",\n  "version": "1.2.0",\n  "packages": {\n    "": {\n      "name": "aerion",\n      "version": "1.2.0",\n      "devDependencies": {\n        "playwright": "1.58.2"\n      }\n    },\n    "node_modules/playwright": {\n      "version": "1.58.2"\n    }\n  }\n}\n',
    Dockerfile: 'LABEL org.opencontainers.image.version="1.2.0" \\\n',
    'docker-compose.yml': 'services:\n  aerion:\n    image: aerion:1.2.0\n',
    'deploy/hosted/docker-compose.yml': 'services:\n  aerion:\n    image: aerion:1.2.0\n',
    '.github/workflows/ci.yml': '      aerion:1.2.0 -s -- --restore /data\n      aerion:1.2.0 -s -- --restore /data\n',
    'CHANGELOG.md': CHANGELOG.replace('Nothing yet.', '- A new capability.'),
    'AGENTS.md': 'Status: current for `v1.2.0`. Precedence: [docs/plan/README.md](docs/plan/README.md#0-precedence).\n',
    'CONTRIBUTING.md': 'Status: current for `v1.2.0`. Precedence: [docs/plan/README.md](docs/plan/README.md#0-precedence).\n',
    'docs/PRODUCT.md': 'Status: current for `v1.2.0`. Precedence: [plan/README.md](plan/README.md#0-precedence).\n',
    'docs/ARCHITECTURE.md': 'Status: the **shipped** section describes `v1.2.0` and can\nbe verified in this repository.\n\nPrecedence: [plan/README.md](plan/README.md#0-precedence).\n',
    'docs/AUDIT.md': 'Status: snapshot dated 2026-12-01. Precedence: [plan/README.md](plan/README.md#0-precedence).\n',
    ...overrides,
  };
}

test('prepare writes the new version everywhere and leaves the rest alone', () => {
  const { problems, writes, notes } = prepareRelease({ texts: texts(), version: '1.3.0', date: '2026-12-29' });
  assert.deepEqual(problems, []);
  assert.equal(notes, '- A new capability.');
  const written = Object.fromEntries(writes.map(write => [write.file, write.text]));
  assert.match(written['package.json'], /"version": "1\.3\.0"/);
  assert.equal(written['package-lock.json'].match(/"version": "1\.3\.0"/g).length, 2);
  assert.match(written['package-lock.json'], /"playwright": "1\.58\.2"/);
  assert.match(written['package-lock.json'], /"node_modules\/playwright": \{\n      "version": "1\.58\.2"/);
  assert.match(written.Dockerfile, /org\.opencontainers\.image\.version="1\.3\.0"/);
  assert.match(written['docker-compose.yml'], /image: aerion:1\.3\.0/);
  assert.match(written['deploy/hosted/docker-compose.yml'], /image: aerion:1\.3\.0/);
  assert.equal(written['.github/workflows/ci.yml'].match(/aerion:1\.3\.0/g).length, 2);
  assert.match(written['AGENTS.md'], /Status: current for `v1\.3\.0`/);
  assert.match(written['CONTRIBUTING.md'], /Status: current for `v1\.3\.0`/);
  assert.match(written['docs/PRODUCT.md'], /Status: current for `v1\.3\.0`/);
  // A status that is not "current for" is rewritten where it names the version.
  assert.match(written['docs/ARCHITECTURE.md'], /the \*\*shipped\*\* section describes `v1\.3\.0` and can\nbe verified in this repository\./);
  assert.equal(written['docs/AUDIT.md'], undefined, 'a dated snapshot is left as it is');
  assert.match(written['CHANGELOG.md'], /## \[1\.3\.0\] — 2026-12-29/);
  assert.equal(unreleasedBody(written['CHANGELOG.md']), EMPTY_UNRELEASED);
  // A prerelease of the same version is not the version, and stays.
  const kept = prepareRelease({
    texts: texts({ 'docs/PRODUCT.md': 'Status: current for `v1.2.0`; `v1.2.0-beta.1` is superseded.\n' }),
    version: '1.3.0',
    date: '2026-12-29',
  });
  const keptText = Object.fromEntries(kept.writes.map(write => [write.file, write.text]))['docs/PRODUCT.md'];
  assert.match(keptText, /^Status: current for `v1\.3\.0`; `v1\.2\.0-beta\.1` is superseded\.$/m);
});

test('prepare refuses rather than write a release it cannot complete', () => {
  assert.match(prepareRelease({ texts: texts(), version: '1.2.0', date: '2026-12-29' }).problems.join('\n'), /1\.2\.0 is not newer than the current version 1\.2\.0/);
  assert.match(prepareRelease({ texts: texts(), version: 'v1.3.0', date: '2026-12-29' }).problems.join('\n'), /is not MAJOR\.MINOR\.PATCH/);
  assert.match(prepareRelease({ texts: texts({ 'CHANGELOG.md': CHANGELOG }), version: '1.3.0', date: '2026-12-29' }).problems.join('\n'), /\[Unreleased\]" is empty/);
  assert.match(prepareRelease({ texts: texts({ 'docker-compose.yml': 'services:\n  aerion:\n    image: aerion:1.1.0\n' }), version: '1.3.0', date: '2026-12-29' }).problems.join('\n'), /docker-compose\.yml: a version string is not the current version 1\.2\.0/);
  assert.match(prepareRelease({ texts: texts({ Dockerfile: 'FROM python:3.11\n' }), version: '1.3.0', date: '2026-12-29' }).problems.join('\n'), /Dockerfile: expected 1 version string\(s\), found 0/);
  assert.match(prepareRelease({ texts: texts({ 'docs/PRODUCT.md': 'Status: draft.\n' }), version: '1.3.0', date: '2026-12-29' }).problems.join('\n'), /docs\/PRODUCT\.md: the status paragraph does not name v1\.2\.0/);
  assert.match(prepareRelease({ texts: texts({ 'docs/PRODUCT.md': 'Status: current for `v1.1.0`.\n' }), version: '1.3.0', date: '2026-12-29' }).problems.join('\n'), /docs\/PRODUCT\.md: the status paragraph does not name v1\.2\.0/);
  const refused = prepareRelease({ texts: texts({ 'package-lock.json': null }), version: '1.3.0', date: '2026-12-29' });
  assert.match(refused.problems.join('\n'), /package-lock\.json is missing/);
  assert.deepEqual(refused.writes, [], 'nothing is written when one file cannot be updated');
});

test('this repository states one version, and the record names it', async () => {
  const read = async file => readFile(file, 'utf8');
  const [packageJson, packageLock, dockerfile, compose, hostedCompose, ci, changelog, report] = await Promise.all([
    read('package.json'), read('package-lock.json'), read('Dockerfile'), read('docker-compose.yml'),
    read('deploy/hosted/docker-compose.yml'), read('.github/workflows/ci.yml'), read('CHANGELOG.md'),
    read('docs/plan/release-report.md'),
  ]);
  const version = JSON.parse(packageJson).version;
  const files = {
    packageJson: JSON.parse(packageJson),
    packageLock: JSON.parse(packageLock),
    dockerfile,
    compose,
    hostedCompose,
    ci,
  };
  assert.deepEqual(versionProblems(files, version), []);
  assert.notEqual(releaseNotes(changelog, version), null, `CHANGELOG.md has no "## [${version}]" section`);
  assert.notEqual(unreleasedBody(changelog), null, 'CHANGELOG.md has no "## [Unreleased]" section');
  assert.ok(report.includes(`\`v${version}\``), `docs/plan/release-report.md does not name v${version}`);
});

test('the release is published by a tag push, after the gates, and nothing else writes', async () => {
  const [release, ci, pkg] = await Promise.all([
    readFile('.github/workflows/release.yml', 'utf8'),
    readFile('.github/workflows/ci.yml', 'utf8'),
    readFile('package.json', 'utf8').then(text => JSON.parse(text)),
  ]);
  // The tag is the decision: no other event publishes a release.
  assert.match(release, /^on:\n {2}push:\n {4}tags:\n {6}- 'v\*'\n/m);
  for (const event of ['pull_request', 'workflow_dispatch', 'schedule', 'repository_dispatch']) {
    assert.ok(!release.includes(event), `the release workflow must not run on ${event}`);
  }
  // The gates run on the tagged commit before anything is published.
  assert.match(release, /^ {2}verify:\n {4}uses: \.\/\.github\/workflows\/ci\.yml\n/m);
  assert.match(release, /^ {2}publish:\n {4}needs: verify\n/m);
  assert.match(ci, /^ {2}workflow_call:\n/m);
  // The push filter keeps every branch and drops only v* tags: a filter that
  // defines only tags-ignore would stop CI on branch pushes.
  assert.match(ci, /^ {4}branches:\n {6}- '\*\*'\n/m);
  assert.match(ci, /^ {4}tags-ignore:\n {6}- 'v\*'\n/m);
  // Only the publishing job may write, and it uses the workflow token alone.
  assert.match(release, /^permissions:\n {2}contents: read\n/m);
  assert.match(release, /^ {4}permissions:\n {6}contents: write\n/m);
  assert.ok(!release.includes('secrets.'), 'the release workflow reads no repository secret');
  assert.match(release, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  // It checks the record, publishes the changelog section and never rewrites.
  assert.match(release, /node scripts\/release\.mjs check --tag "\$\{GITHUB_REF_NAME\}" --base origin\/main --require-tag/);
  assert.match(release, /node scripts\/release\.mjs notes --tag "\$\{GITHUB_REF_NAME\}"/);
  assert.match(release, /gh release view "\$\{GITHUB_REF_NAME\}"/);
  assert.match(release, /gh release create "\$\{GITHUB_REF_NAME\}" "\$\{args\[@\]\}"/);
  assert.match(release, /--verify-tag/);
  for (const forbidden of ['gh release edit', 'gh release delete', 'git tag', 'npm publish', 'docker push']) {
    assert.ok(!release.includes(forbidden), `the release workflow must not run "${forbidden}"`);
  }
  // Two releases never run at once, and a re-run does not publish twice.
  assert.match(release, /^concurrency:\n {2}group: release-\$\{\{ github\.ref_name \}\}\n {2}cancel-in-progress: false\n/m);
  // The commands the workflow and the maintainer run are wired in package.json.
  assert.equal(pkg.scripts['release:check'], 'node scripts/release.mjs check');
  assert.equal(pkg.scripts['release:notes'], 'node scripts/release.mjs notes');
  assert.equal(pkg.scripts['release:prepare'], 'node scripts/release.mjs prepare');
});

test('a status paragraph runs from the Status line to the next blank line', () => {
  assert.deepEqual(statusParagraph('# Title\n\nStatus: current for `v1.2.0`; it spans\ntwo lines.\n\nBody.\n'), {
    start: 2,
    end: 4,
    text: 'Status: current for `v1.2.0`; it spans\ntwo lines.',
  });
  assert.deepEqual(statusParagraph('Status: the only line'), { start: 0, end: 1, text: 'Status: the only line' });
  assert.equal(statusParagraph('# Title\n\nNo status here.\n'), null);
});
