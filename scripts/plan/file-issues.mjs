#!/usr/bin/env node
// File the Aerion backlog from docs/plan/issues/*.md.
//
// The markdown is the source of truth. Each issue is a level-2 heading
// "## AER-001 · Title" followed by a "<!-- meta ... -->" block and a body.
//
// Default is a dry run. Nothing is written unless --apply is passed.
// The script is idempotent on the exact title: an existing issue with the
// same title is skipped, never edited, never closed.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ISSUE_DIR = join(ROOT, 'docs', 'plan', 'issues');

function usage(code = 0) {
  console.log(`Usage: node scripts/plan/file-issues.mjs [options]

  --apply                 create issues (default: dry run)
  --repo <owner/name>     target repository (required with --apply)
  --only <ids>            comma-separated ids, e.g. AER-001,AER-010
  --strict                fail if a milestone or label is missing
  --help                  show this message`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = { apply: false, repo: '', only: null, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--strict') out.strict = true;
    else if (a === '--help' || a === '-h') usage(0);
    else if (a === '--repo') out.repo = argv[++i] ?? '';
    else if (a === '--only') out.only = new Set((argv[++i] ?? '').split(',').map(s => s.trim()).filter(Boolean));
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (out.apply && !/^[^/]+\/[^/]+$/.test(out.repo)) throw new Error('--apply requires --repo owner/name');
  return out;
}

function parseIssues() {
  const files = readdirSync(ISSUE_DIR).filter(f => f.endsWith('.md')).sort();
  const issues = [];
  for (const file of files) {
    const text = readFileSync(join(ISSUE_DIR, file), 'utf8');
    const lines = text.split(/\r?\n/);
    let current = null;
    const flush = () => {
      if (!current) return;
      issues.push({ ...current, body: current.raw, file });
      current = null;
    };
    for (const line of lines) {
      const m = /^##\s+(AER-\d{3})\s+·\s+(.+?)\s*$/.exec(line);
      if (m) {
        flush();
        current = { id: m[1], title: m[2], meta: {}, body: [], raw: '' };
        continue;
      }
      if (current) current.raw += line + '\n';
    }
    flush();
  }

  for (const issue of issues) {
    const metaMatch = /<!--\s*meta\s*\r?\n([\s\S]*?)-->/.exec(issue.raw);
    if (!metaMatch) throw new Error(`${issue.file}: ${issue.id} has no meta block`);
    for (const rawLine of metaMatch[1].split(/\r?\n/)) {
      const kv = /^\s*([a-z]+)\s*:\s*(.*?)\s*$/.exec(rawLine);
      if (!kv) continue;
      issue.meta[kv[1]] = kv[2];
    }
    for (const key of ['milestone', 'labels', 'deps', 'pr']) {
      if (!issue.meta[key]) throw new Error(`${issue.file}: ${issue.id} meta is missing "${key}"`);
    }
    issue.labels = issue.meta.labels.split(',').map(s => s.trim()).filter(Boolean);
    issue.body = issue.body.replace(/<!--\s*meta\s*[\s\S]*?-->/, '').trim();
    if (!issue.body) throw new Error(`${issue.file}: ${issue.id} has an empty body`);
  }

  const ids = new Set(issues.map(i => i.id));
  if (ids.size !== issues.length) throw new Error('Duplicate issue id across files');

  return issues;
}

function gh(args, input) {
  return execFileSync('gh', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function ghJson(args) {
  const out = gh(args);
  return out.trim() ? JSON.parse(out) : [];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const all = parseIssues();
  const issues = opts.only ? all.filter(i => opts.only.has(i.id)) : all;

  if (opts.only) {
    const missing = [...opts.only].filter(id => !all.some(i => i.id === id));
    if (missing.length) throw new Error(`Unknown ids: ${missing.join(', ')}`);
  }

  let existingTitles = new Set();
  let milestones = new Set();
  let labels = new Set();

  if (opts.repo) {
    existingTitles = new Set(ghJson(['issue', 'list', '--repo', opts.repo, '--state', 'all', '--limit', '1000', '--json', 'title']).map(i => i.title));
    milestones = new Set(ghJson(['api', `repos/${opts.repo}/milestones?state=all&per_page=100`, '--paginate']).map(m => m.title));
    labels = new Set(ghJson(['label', 'list', '--repo', opts.repo, '--limit', '200', '--json', 'name']).map(l => l.name));
  }

  const problems = [];
  let created = 0;
  let skipped = 0;

  for (const issue of issues) {
    const title = `${issue.id} · ${issue.title}`;
    const missingLabels = issue.labels.filter(l => opts.repo && !labels.has(l));
    const missingMilestone = opts.repo && !milestones.has(issue.meta.milestone);

    if (missingLabels.length) problems.push(`${issue.id}: missing labels ${missingLabels.join(', ')}`);
    if (missingMilestone) problems.push(`${issue.id}: missing milestone ${issue.meta.milestone}`);
    if (opts.strict && (missingLabels.length || missingMilestone)) continue;

    console.log(`${opts.apply ? 'create' : 'would create'} ${title}`);
    console.log(`  milestone: ${issue.meta.milestone}`);
    console.log(`  labels:    ${issue.labels.join(', ')}`);
    console.log(`  deps:      ${issue.meta.deps}   pr: ${issue.meta.pr}   body: ${issue.body.length} chars`);

    if (existingTitles.has(title)) {
      console.log('  skip: an issue with this exact title already exists');
      skipped++;
      continue;
    }
    if (!opts.apply) continue;

    const args = ['issue', 'create', '--repo', opts.repo, '--title', title, '--body-file', '-'];
    if (issue.labels.length) args.push('--label', issue.labels.join(','));
    if (!missingMilestone) args.push('--milestone', issue.meta.milestone);
    try {
      const url = gh(args, issue.body).trim();
      console.log(`  created: ${url}`);
      created++;
    } catch (error) {
      const detail = (error.stderr || error.message || '').toString().trim();
      problems.push(`${issue.id}: ${detail}`);
    }
  }

  console.log(`\n${opts.apply ? 'created' : 'dry run'}: ${created}, skipped: ${skipped}, planned: ${issues.length}`);
  if (problems.length) {
    console.error('\nProblems:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exitCode = 1;
  }
  if (!opts.apply) console.log('\nNothing was written. Pass --apply --repo owner/name to create issues.');
}

try {
  main();
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(1);
}
