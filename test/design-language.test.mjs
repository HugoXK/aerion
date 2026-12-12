import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const language = JSON.parse(await readFile('design/language.json', 'utf8'));
const tokens = JSON.parse(await readFile('design/tokens.json', 'utf8'));
const doc = await readFile('docs/DESIGN.md', 'utf8');
const galleryHtml = await readFile('src/gallery.html', 'utf8');
const galleryJs = await readFile('src/gallery.mjs', 'utf8');
const galleryCss = await readFile('src/gallery.css', 'utf8');
const styleCss = await readFile('src/style.css', 'utf8');
const plain = text => text.replaceAll('`', '').replace(/\s+/g, ' ');

function resolve(root, path) {
  return path.split('.').reduce((value, key) => value?.[key], root);
}

test('every personal state resolves to a token with a matching label and pattern', () => {
  assert.deepEqual(language.states.map(state => state.id).sort(), Object.keys(tokens.status).sort());
  for (const state of language.states) {
    const token = resolve(tokens, state.token);
    assert.ok(token, `${state.id} token must resolve`);
    assert.equal(token.label, state.label, `${state.id} label must match the token`);
    assert.equal(token.pattern, state.pattern, `${state.id} pattern must match the token`);
    assert.ok(state.meaning && state.meaning.length > 8, `${state.id} needs a meaning`);
    assert.match(doc, new RegExp(state.label));
    assert.ok(doc.includes(state.token), `DESIGN.md must cite ${state.token}`);
  }
});

test('data semantics keep the four reported states plus unknown', () => {
  assert.deepEqual(language.semantics.map(item => item.id).sort(),
                   ['announced', 'inferred', 'observed', 'scheduled', 'unknown']);
  assert.equal(new Set(language.semantics.map(item => item.label)).size, language.semantics.length);
  for (const item of language.semantics) {
    assert.ok(doc.includes(item.id), `DESIGN.md must name ${item.id}`);
    assert.ok(galleryCss.includes(`.semantics-${item.id}`) || styleCss.includes(`.semantics-${item.id}`),
              `gallery needs a semantic style for ${item.id}`);
  }
  const unknown = language.semantics.find(item => item.id === 'unknown');
  assert.match(unknown.meaning, /No trustworthy source/);
});

test('typography roles and scales resolve to real tokens', () => {
  assert.deepEqual(language.typography.map(item => item.role), ['display', 'title', 'body', 'meta', 'code']);
  for (const item of language.typography) {
    const token = resolve(tokens, item.token);
    assert.ok(token?.size && token?.line, `${item.token} needs size and line`);
    assert.ok(doc.includes(item.token), `DESIGN.md must cite ${item.token}`);
  }
  assert.equal(language.spacing.unit, 2);
  const spacing = language.spacing.tokens.map(path => resolve(tokens, path));
  assert.ok(spacing.every(Boolean));
  assert.deepEqual(spacing, [...spacing].sort((a, b) => parseFloat(a) - parseFloat(b)));
  for (const path of [...language.radius.tokens, ...language.elevation.tokens,
                      ...language.motion.tokens, language.motion.easing,
                      language.focus.width, language.focus.offset, language.targets.size]) {
    assert.ok(resolve(tokens, path), `${path} must resolve`);
  }
  assert.ok(doc.includes('space.1') && doc.includes('radius.xs') && doc.includes('motion.fast'));
});

test('the language keeps its principles and hard rules', () => {
  assert.ok(language.principles.length >= 5);
  assert.equal(new Set(language.principles.map(item => item.id)).size, language.principles.length);
  for (const item of language.principles) {
    assert.ok(doc.includes(item.title), `DESIGN.md must name the principle ${item.title}`);
    assert.ok(plain(doc).includes(plain(item.rule)), `DESIGN.md must state the rule for ${item.id}`);
  }
  assert.ok(language.rules.length >= 5);
  for (const rule of language.rules) assert.ok(plain(doc).includes(plain(rule)), `DESIGN.md must include: ${rule}`);
});

test('the gallery renders the language from the contract', () => {
  assert.match(galleryHtml, /id="language-grid"/);
  assert.match(galleryHtml, /design\/language\.json/);
  assert.match(galleryJs, /fetch\('design\/language\.json'\)/);
  assert.match(galleryJs, /languagePanel\(language\)/);
  for (const state of language.states) assert.ok(galleryJs.includes('status-${item.id}'));
  assert.match(galleryCss, /\.language-grid/);
  assert.match(galleryCss, /\.language-states/);
});
