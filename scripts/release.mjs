#!/usr/bin/env node
// Guard a release before anything is published, and perform its mechanical part.
//
//   node scripts/release.mjs check   [--tag vX.Y.Z] [--base <ref>] [--no-base]
//                                   [--require-tag] [--json]
//   node scripts/release.mjs notes   [--tag vX.Y.Z]
//   node scripts/release.mjs prepare --version X.Y.Z [--date YYYY-MM-DD] [--dry-run]
//
// `check` refuses a tree whose tag, package version, changelog entry, version
// strings and release record disagree. `notes` prints the changelog section
// that becomes the release body. `prepare` bumps every version string, rolls
// `[Unreleased]` into the new section and rewrites the status lines, then
// prints what a release still needs written by hand. Nothing here uses the
// network: the workflow that publishes a release runs these checks first.
import { execFileSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const EMPTY_UNRELEASED = 'Nothing yet.';
export const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;
const SHELL_PATTERN = /aerion-shell-v\d+/g;
const IMAGE_PATTERN = /aerion:(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)/g;
const DOCKERFILE_LABEL = /org\.opencontainers\.image\.version="([^"]+)"/g;

// Every place that states the release version, with the capture that holds it
// and how a new version is written back.
const VERSION_SWAPS = [
  { file: 'package.json', pattern: /"version": "([^"]+)"/g, expected: 1, index: 0, render: (groups, version) => `"version": "${version}"` },
  { file: 'package-lock.json', pattern: /("name": "aerion",\s*\n\s*"version": ")([^"]+)(")/g, expected: 2, index: 1, render: (groups, version) => `${groups[0]}${version}${groups[2]}` },
  { file: 'Dockerfile', pattern: /(org\.opencontainers\.image\.version=")([^"]+)(")/g, expected: 1, index: 1, render: (groups, version) => `${groups[0]}${version}${groups[2]}` },
  { file: 'docker-compose.yml', pattern: /(image:\s*aerion:)([^\s]+)/g, expected: 1, index: 1, render: (groups, version) => `${groups[0]}${version}` },
  { file: 'deploy/hosted/docker-compose.yml', pattern: /(image:\s*aerion:)([^\s]+)/g, expected: 1, index: 1, render: (groups, version) => `${groups[0]}${version}` },
  { file: '.github/workflows/ci.yml', pattern: /(aerion:)(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)/g, expected: 2, index: 1, render: (groups, version) => `${groups[0]}${version}` },
];

export function parseVersion(value) {
  const match = VERSION_PATTERN.exec(String(value ?? ''));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? null };
}

export function parseTag(tag) {
  const text = String(tag ?? '');
  if (!text.startsWith('v')) return null;
  const parsed = parseVersion(text.slice(1));
  if (!parsed) return null;
  const version = `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ''}`;
  return { version, prerelease: parsed.prerelease };
}

function comparePrerelease(left, right) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const a = left.split('.');
  const b = right.split('.');
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
      continue;
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// Semver ordering: a prerelease sorts before the release it leads to.
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function parseChangelog(text) {
  const lines = String(text ?? '').split('\n');
  const sections = [];
  for (let index = 0; index < lines.length; index += 1) {
    const heading = /^## \[([^\]]+)\](?:\s*[—-]\s*(.+))?$/.exec(lines[index]);
    if (!heading) continue;
    let cursor = index + 1;
    while (cursor < lines.length && !/^## \[/.test(lines[cursor])) cursor += 1;
    sections.push({ name: heading[1], date: heading[2] ?? null, body: lines.slice(index + 1, cursor).join('\n').trim() });
    index = cursor - 1;
  }
  return sections;
}

export function releaseNotes(changelog, version) {
  const section = parseChangelog(changelog).find(entry => entry.name === version);
  return section ? section.body : null;
}

export function unreleasedBody(changelog) {
  const section = parseChangelog(changelog).find(entry => entry.name === 'Unreleased');
  return section ? section.body : null;
}

function captures(text, pattern) {
  return [...String(text ?? '').matchAll(pattern)].map(match => match[1]);
}

// Every place that states the release version. Each one must agree with
// package.json, or a deploy would ship an image the release does not name.
export function versionSources(files) {
  const lock = files.packageLock ?? {};
  return [
    { file: 'package.json', versions: [files.packageJson?.version] },
    { file: 'package-lock.json', versions: [lock.version, lock.packages?.['']?.version] },
    { file: 'Dockerfile', versions: captures(files.dockerfile, DOCKERFILE_LABEL) },
    { file: 'docker-compose.yml', versions: captures(files.compose, IMAGE_PATTERN) },
    { file: 'deploy/hosted/docker-compose.yml', versions: captures(files.hostedCompose, IMAGE_PATTERN) },
    { file: '.github/workflows/ci.yml', versions: captures(files.ci, IMAGE_PATTERN) },
  ];
}

export function versionProblems(files, expected) {
  const problems = [];
  for (const { file, versions } of versionSources(files)) {
    if (!versions.length || versions.some(version => version === undefined || version === null)) {
      problems.push(`${file} does not declare the release version`);
      continue;
    }
    for (const version of versions) {
      if (version !== expected) problems.push(`${file} names ${version}, package.json says ${expected}`);
    }
  }
  return problems;
}

export function shellGeneration(sw) {
  const match = /'(aerion-shell-v\d+)'/.exec(String(sw ?? ''));
  return match ? match[1] : null;
}

// The release record must state the cache generation the tagged tree ships. A
// record written before the last merge onto the base branch names an older
// generation and no other, and that is the drift this catches. A record that
// states the shipped generation may also keep the older ones it describes.
export function shellProblems({ sw, report, notes }) {
  const shipped = shellGeneration(sw);
  if (!shipped) return ['src/sw.js does not declare the shell cache generation'];
  const named = new Set();
  for (const text of [report, notes]) {
    for (const match of String(text ?? '').matchAll(SHELL_PATTERN)) named.add(match[0]);
  }
  if (named.has(shipped)) return [];
  const others = [...named].sort();
  if (others.length) return [`the release record names ${others.join(', ')}, the tree ships ${shipped}`];
  return [`neither the release report nor the changelog entry states the interface cache generation (${shipped})`];
}

// files: { packageJson, packageLock, dockerfile, compose, hostedCompose, ci,
// changelog, report, sw }
export function checkRelease({ tag, files, head = null, tagCommit = null, base = null, onBase = null }) {
  const problems = [];
  const parsed = parseTag(tag);
  if (!parsed) {
    problems.push(`the tag "${tag}" is not vMAJOR.MINOR.PATCH[-prerelease]`);
    return problems;
  }
  const packageVersion = files.packageJson?.version ?? null;
  if (parsed.version !== packageVersion) problems.push(`the tag is ${tag} but package.json says ${packageVersion}`);
  const notes = releaseNotes(files.changelog, parsed.version);
  if (notes === null) problems.push(`CHANGELOG.md has no "## [${parsed.version}]" section`);
  else if (!notes) problems.push(`the "## [${parsed.version}]" section is empty`);
  const unreleased = unreleasedBody(files.changelog);
  if (unreleased === null) problems.push('CHANGELOG.md has no "## [Unreleased]" section');
  else if (unreleased !== EMPTY_UNRELEASED) problems.push('CHANGELOG.md "[Unreleased]" still carries entries; roll them into the release section');
  if (packageVersion === null) problems.push('package.json does not declare a version');
  else problems.push(...versionProblems(files, packageVersion));
  if (!files.report) problems.push('docs/plan/release-report.md is missing');
  else if (!files.report.includes(`\`${tag}\``)) problems.push(`docs/plan/release-report.md does not name ${tag}`);
  problems.push(...shellProblems({ sw: files.sw, report: files.report, notes: notes ?? '' }));
  if (head && tagCommit && head !== tagCommit) problems.push(`HEAD is ${head.slice(0, 7)} but ${tag} points at ${tagCommit.slice(0, 7)}`);
  if (base && onBase === false) problems.push(`${tag} is not on ${base}`);
  return problems;
}

export function rollChangelog(text, version, date) {
  const lines = String(text ?? '').split('\n');
  const start = lines.findIndex(line => /^## \[Unreleased\]/.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^## \[/.test(lines[end])) end += 1;
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body || body === EMPTY_UNRELEASED) return { text: null, body };
  const replacement = ['', EMPTY_UNRELEASED, '', `## [${version}] — ${date}`, '', body, ''];
  return { text: [...lines.slice(0, start + 1), ...replacement, ...lines.slice(end)].join('\n'), body };
}

// The status paragraph of a document: the "Status:" line and the lines up to
// the next blank one, which is how test/docs.test.mjs reads it.
export function statusParagraph(text) {
  const lines = String(text ?? '').split('\n');
  const start = lines.findIndex(line => line.startsWith('Status: '));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && lines[end].trim() !== '') end += 1;
  return { start, end, text: lines.slice(start, end).join('\n') };
}

// A version as a document names it: `v1.2.0`, never the prefix of
// `v1.2.0-beta.1` and never a bare number such as a design language version.
function versionToken(version) {
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w.])v${escaped}(?![\\w.-])`, 'g');
}

// The mechanical part of a release: every version string, the changelog roll
// and the status paragraphs. Returns the files to write, or the reasons to
// refuse. Nothing is written unless every replacement matched what this
// expects.
// texts: { 'package.json': …, 'CHANGELOG.md': …, 'docs/PRODUCT.md': … }
export function prepareRelease({ texts, version, date }) {
  const problems = [];
  const current = texts['package.json'] ? JSON.parse(texts['package.json']).version : null;
  if (!parseVersion(version)) return { problems: [`"${version}" is not MAJOR.MINOR.PATCH[-prerelease]`], writes: [] };
  if (current === null) problems.push('package.json does not declare a version');
  else {
    const order = compareVersions(version, current);
    if (order === null) problems.push(`cannot compare ${version} with the current version ${current}`);
    else if (order <= 0) problems.push(`${version} is not newer than the current version ${current}`);
  }

  const changelog = texts['CHANGELOG.md'] ?? '';
  if (releaseNotes(changelog, version) !== null) problems.push(`CHANGELOG.md already has a "## [${version}]" section`);
  const rolled = rollChangelog(changelog, version, date);
  if (!rolled) problems.push('CHANGELOG.md has no "## [Unreleased]" section');
  else if (rolled.text === null) problems.push('CHANGELOG.md "[Unreleased]" is empty; there is nothing to release');

  const writes = [];
  for (const swap of VERSION_SWAPS) {
    const text = texts[swap.file];
    if (text === undefined || text === null) {
      problems.push(`${swap.file} is missing`);
      continue;
    }
    const found = [];
    const updated = text.replace(swap.pattern, (match, ...groups) => {
      found.push(groups[swap.index]);
      return swap.render(groups, version);
    });
    if (found.length !== swap.expected) {
      problems.push(`${swap.file}: expected ${swap.expected} version string(s), found ${found.length}; update VERSION_SWAPS in scripts/release.mjs when the file legitimately changes`);
      continue;
    }
    if (found.some(value => value !== current)) {
      problems.push(`${swap.file}: a version string is not the current version ${current}`);
      continue;
    }
    writes.push({ file: swap.file, text: updated });
  }

  const statusFiles = Object.keys(texts)
    .filter(name => name === 'AGENTS.md' || name === 'CONTRIBUTING.md' || /^docs\/[^/]+\.md$/.test(name))
    .sort();
  for (const file of statusFiles) {
    const text = texts[file];
    const paragraph = statusParagraph(text);
    // A document without a status line, and a dated snapshot, are left alone.
    if (!paragraph || /^Status: snapshot dated /.test(paragraph.text) || !current) continue;
    if (!versionToken(current).test(paragraph.text)) {
      problems.push(`${file}: the status paragraph does not name v${current}; update it by hand`);
      continue;
    }
    const lines = text.split('\n');
    lines.splice(paragraph.start, paragraph.end - paragraph.start, paragraph.text.replace(versionToken(current), `v${version}`));
    writes.push({ file, text: lines.join('\n') });
  }

  if (rolled && rolled.text !== null) writes.push({ file: 'CHANGELOG.md', text: rolled.text });
  if (problems.length) return { problems, writes: [] };
  return { problems, writes, notes: rolled.body };
}

function run(args, root) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function tryRun(args, root) {
  try {
    return run(args, root).trim();
  } catch {
    return null;
  }
}

function isAncestor(commit, base, root) {
  try {
    run(['merge-base', '--is-ancestor', commit, base], root);
    return true;
  } catch (error) {
    return error.status === 1 ? false : null;
  }
}

async function readText(root, file) {
  try {
    return await readFile(path.join(root, file), 'utf8');
  } catch {
    return null;
  }
}

function parseJson(text, file, problems) {
  if (text === null) {
    problems.push(`${file} is missing`);
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    problems.push(`${file} is not valid JSON`);
    return null;
  }
}

async function readTree(root) {
  const names = {
    packageJson: 'package.json',
    packageLock: 'package-lock.json',
    dockerfile: 'Dockerfile',
    compose: 'docker-compose.yml',
    hostedCompose: 'deploy/hosted/docker-compose.yml',
    ci: '.github/workflows/ci.yml',
    changelog: 'CHANGELOG.md',
    report: 'docs/plan/release-report.md',
    sw: 'src/sw.js',
  };
  const entries = await Promise.all(Object.values(names).map(name => readText(root, name)));
  const files = Object.fromEntries(Object.keys(names).map((key, index) => [key, entries[index]]));
  const problems = [];
  files.packageJson = parseJson(files.packageJson, 'package.json', problems);
  files.packageLock = parseJson(files.packageLock, 'package-lock.json', problems);
  return { files, problems };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function resolveTag(args, packageVersion) {
  return option(args, '--tag') ?? process.env.GITHUB_REF_NAME ?? (packageVersion ? `v${packageVersion}` : '');
}

async function commandCheck(args, root) {
  const { files, problems } = await readTree(root);
  const packageVersion = files.packageJson?.version ?? null;
  const tag = resolveTag(args, packageVersion);
  const head = tryRun(['rev-parse', 'HEAD'], root);
  const tagCommit = tag ? tryRun(['rev-parse', `${tag}^{commit}`], root) : null;
  if (args.includes('--require-tag') && !tagCommit) problems.push(`the tag ${tag} does not exist in this checkout`);
  const base = args.includes('--no-base') ? null : option(args, '--base') ?? 'origin/main';
  let onBase = null;
  if (base && head) {
    if (tryRun(['rev-parse', '--verify', `${base}^{commit}`], root) === null) problems.push(`cannot resolve ${base}; fetch it first`);
    else {
      onBase = isAncestor(head, base, root);
      if (onBase === null) problems.push(`cannot tell whether ${head.slice(0, 7)} is on ${base}`);
    }
  }
  problems.push(...checkRelease({ tag, files, head, tagCommit, base, onBase }));
  if (args.includes('--json')) {
    console.log(JSON.stringify({ tag, packageVersion, ok: problems.length === 0, problems }, null, 2));
  } else if (problems.length) {
    console.error(`release:check: ${problems.length} problem(s) for ${tag}`);
    for (const problem of problems) console.error(`  ${problem}`);
  } else {
    const notes = releaseNotes(files.changelog, parseTag(tag).version);
    console.log(`release:check: ${tag} is releasable — package ${packageVersion}, ${notes.length} characters of notes, ${shellGeneration(files.sw)}, ${base ? `on ${base}` : 'ancestry not checked'}`);
  }
  if (problems.length) process.exitCode = 1;
}

async function commandNotes(args, root) {
  const { files } = await readTree(root);
  const tag = resolveTag(args, files.packageJson?.version ?? null);
  const parsed = parseTag(tag);
  if (!parsed) {
    console.error(`release:notes: "${tag}" is not vMAJOR.MINOR.PATCH[-prerelease]`);
    process.exitCode = 1;
    return;
  }
  const notes = releaseNotes(files.changelog, parsed.version);
  if (!notes) {
    console.error(`release:notes: CHANGELOG.md has no non-empty "## [${parsed.version}]" section`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${notes}\n`);
}

async function commandPrepare(args, root) {
  const version = option(args, '--version');
  const date = option(args, '--date') ?? new Date().toISOString().slice(0, 10);
  const dryRun = args.includes('--dry-run');
  if (!version) {
    console.error('release:prepare: --version X.Y.Z is required');
    process.exitCode = 1;
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error(`release:prepare: --date must be YYYY-MM-DD, not "${date}"`);
    process.exitCode = 1;
    return;
  }
  let docs = [];
  try {
    docs = (await readdir(path.join(root, 'docs'), { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
      .map(entry => `docs/${entry.name}`)
      .sort();
  } catch {
    console.error(`release:prepare: cannot read ${path.join(root, 'docs')}`);
    process.exitCode = 1;
    return;
  }
  const names = ['package.json', 'package-lock.json', 'Dockerfile', 'docker-compose.yml', 'deploy/hosted/docker-compose.yml', '.github/workflows/ci.yml', 'CHANGELOG.md', 'AGENTS.md', 'CONTRIBUTING.md', ...docs];
  const entries = await Promise.all(names.map(name => readText(root, name)));
  const texts = Object.fromEntries(names.map((name, index) => [name, entries[index]]));
  const dirty = tryRun(['status', '--porcelain'], root);
  if (dirty && !args.includes('--allow-dirty')) {
    console.error('release:prepare: the working tree has uncommitted changes; commit them first or pass --allow-dirty');
    process.exitCode = 1;
    return;
  }
  const { problems, writes, notes } = prepareRelease({ texts, version, date });
  if (problems.length) {
    console.error(`release:prepare: ${problems.length} problem(s) for v${version}`);
    for (const problem of problems) console.error(`  ${problem}`);
    process.exitCode = 1;
    return;
  }
  if (!dryRun) for (const write of writes) await writeFile(path.join(root, write.file), write.text);
  console.log(`release:prepare: ${dryRun ? 'would update' : 'updated'} ${writes.length} file(s) for v${version} (${date})`);
  for (const write of writes) console.log(`  ${write.file}`);
  console.log('release:prepare: still written by hand — the release report (docs/plan/release-report.md), the roadmap release table, the VERIFY section for this version, the known limitations in the changelog and, when a decision changed, an ADR.');
  if (notes) console.log(`release:prepare: the rolled changelog entry is ${notes.length} characters; read it before tagging.`);
}

async function main(argv) {
  const [command, ...args] = argv;
  const root = option(args, '--root') ?? process.cwd();
  if (command === 'check') return commandCheck(args, root);
  if (command === 'notes') return commandNotes(args, root);
  if (command === 'prepare') return commandPrepare(args, root);
  console.error('usage: node scripts/release.mjs <check|notes|prepare> [options]');
  process.exitCode = 1;
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
