#!/usr/bin/env node
// Validate the parity ledger v2 and keep docs/DEPLOY.md in sync.
//
// Usage:
//   node scripts/parity.mjs --check   fail on any gap or document drift
//   node scripts/parity.mjs --write   rewrite the DEPLOY.md ledger table
import { writeFile } from 'node:fs/promises';
import {
  DEPLOY_PATH,
  analyzeParity,
  loadRepositoryParity,
  updateParityDoc,
} from './parity-lib.mjs';

const write = process.argv.includes('--write');
const { ledger, deploy, sources } = await loadRepositoryParity();
const nextDeploy = write ? updateParityDoc(deploy, ledger) : deploy;
if (write) await writeFile(DEPLOY_PATH, nextDeploy);
const { errors, summary } = analyzeParity({ ledger, deploy: nextDeploy, sources });
if (errors.length) {
  console.error('parity:check: failed');
  for (const error of errors) console.error('  ' + error);
  process.exit(1);
}
console.log(
  `parity:check: ${summary.rows} capabilities on ${summary.pages} classic pages, ` +
  `${summary.retained} retained gaps, ${summary.exits} classic exits mapped`,
);
