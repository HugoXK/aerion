#!/usr/bin/env node
// Fail CI when a committed file looks like it contains a live credential.
// This is a small, dependency-free pre-filter, not a replacement for a real
// secret scanner. Patterns are intentionally narrow to keep false positives
// out of ordinary documentation (for example a literal "token" example).
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';

const patterns = [
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
];
const allowed = [/example/i, /placeholder/i, /redacted/i, /xxx+/i, /<token>/i];
const files = execFileSync('git', ['ls-files', '-z'], {encoding: 'utf8'}).split('\0').filter(Boolean);
const findings = [];
for (const file of files) {
  if (!/\.(mjs|js|cjs|ts|tsx|py|json|md|yml|yaml|html|css|txt|toml|ini|sh|env)$/i.test(file)) continue;
  let text;
  try { text = await readFile(file, 'utf8'); } catch { continue; }
  for (const [lineNumber, line] of text.split('\n').entries()) {
    for (const [label, pattern] of patterns) {
      if (!pattern.test(line) || allowed.some(rule => rule.test(line))) continue;
      findings.push(`${file}:${lineNumber + 1}: ${label}`);
    }
  }
}
if (findings.length) {
  console.error('secrets:check: possible credentials found');
  for (const finding of findings) console.error('  ' + finding);
  process.exit(1);
}
console.log(`secrets:check: ${files.length} tracked files, no credential patterns found`);
