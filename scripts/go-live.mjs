#!/usr/bin/env node
// Usage: node scripts/go-live.mjs [origin] [--host <host>] [--json] [--atelier]
//                                  [--timeout <ms>] [--attempts <n>]
//
// Answers one question: does this public origin reach Aerion? The default
// origin is $AERION_ORIGIN, or the project's own hostname. `--host` sends a
// Host header, which is how the node on the machine itself is checked
// (http://127.0.0.1:4174 --host aerion.example). Exit status: 0 when every
// check passes, 1 when one fails, 2 for a usage error.
import {probeOrigin, formatReport} from './lib/go-live.mjs';

const DEFAULT_ORIGIN = process.env.AERION_ORIGIN || 'https://aerion.hugoxk.online';
const USAGE = `Usage: node scripts/go-live.mjs [origin] [--host <host>] [--json] [--atelier] [--timeout <ms>] [--attempts <n>]

  origin      the public origin to check (default: $AERION_ORIGIN, or ${DEFAULT_ORIGIN})
  --host      send this Host header, for a node reached on loopback
  --atelier   require the Atelier home and matching local dist entry modules
  --json      print the report as JSON instead of text
  --timeout   milliseconds per request (default 10000)
  --attempts  attempts for a network error (default 3; an HTTP answer is never retried)

The probe sends no credential and never follows a redirect.`;

function parse(argv) {
  const options = {origin: null, host: null, json: false, timeout: 10000, attempts: 3, help: false};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--atelier') options.atelier = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--host') options.host = argv[++index] ?? null;
    else if (argument === '--timeout') options.timeout = Number(argv[++index]);
    else if (argument === '--attempts') options.attempts = Number(argv[++index]);
    else if (argument.startsWith('--')) throw new Error(`unknown option ${argument}`);
    else if (options.origin === null) options.origin = argument;
    else throw new Error(`unexpected argument ${argument}`);
  }
  return options;
}

let options;
try {
  options = parse(process.argv.slice(2));
} catch (error) {
  console.error(`${error.message}\n\n${USAGE}`);
  process.exit(2);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
if (options.origin === null) options.origin = DEFAULT_ORIGIN;
if (!Number.isInteger(options.timeout) || options.timeout < 1) {
  console.error('--timeout must be a positive number of milliseconds');
  process.exit(2);
}
if (!Number.isInteger(options.attempts) || options.attempts < 1) {
  console.error('--attempts must be a positive integer');
  process.exit(2);
}

let origin;
try {
  const url = new URL(options.origin);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('give an origin, not a URL with a path, a query or a credential');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('the origin must be http or https');
  origin = url.origin;
} catch (error) {
  console.error(`${options.origin}: ${error.message}`);
  process.exit(2);
}

let bundle;
if (options.atelier) {
  const {readFile} = await import('node:fs/promises');
  const paths = ['index.html','classic.html','next.html','next/main.mjs','next/lounge.mjs',
    'next/airframe.mjs','next/preferences.mjs','next/lounge.css','next/experience.mjs','sw.js'];
  try {
    bundle = Object.fromEntries(await Promise.all(paths.map(async file =>
      [file === 'index.html' ? '/' : '/' + file, await readFile(new URL('../dist/' + file, import.meta.url), 'utf8')])));
    if (bundle['/'] !== bundle['/next.html']) throw Error('The local build selects classic.');
  } catch (error) {
    console.error(error.message, 'Run npm run build with AERION_ENTRY=atelier before checking the release.');
    process.exit(2);
  }
}
const report = await probeOrigin(origin, {bundle, host: options.host, timeout: options.timeout, attempts: options.attempts});
console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
process.exit(report.ok ? 0 : 1);
