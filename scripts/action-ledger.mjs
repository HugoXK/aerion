#!/usr/bin/env node
// Validate the action ledger and the temporary classic-exit ratchet.
import { analyzeActionLedger, loadRepositoryActionLedger } from './action-ledger-lib.mjs';

const { ledger, registry, sources } = await loadRepositoryActionLedger();
const { errors, summary } = analyzeActionLedger({ ledger, registry, sources });
if (errors.length) {
  console.error('action-ledger:check: failed');
  for (const error of errors) console.error('  ' + error);
  process.exit(1);
}
console.log(
  `action-ledger:check: ${summary.shipped} shipped, ${summary.planned} planned capabilities ` +
  `(${Object.entries(summary.byKind).map(([kind, count]) => `${count} ${kind}`).join(', ')}), ` +
  `${summary.routes} ROUTES destinations, ${summary.exits} classic exits registered`,
);
