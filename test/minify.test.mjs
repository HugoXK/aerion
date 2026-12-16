import test from 'node:test';
import assert from 'node:assert/strict';
import { stripJsComments, stripCssComments, stripHtmlComments, minify } from '../scripts/minify.mjs';

test('a JavaScript comment is removed and the code around it survives', () => {
  const source = `// leading note\nconst a = 1; /* trailing */\n/*\n * block\n */\nconst b = a + 1;\n`;
  const out = stripJsComments(source);
  assert.ok(!out.includes('leading note'));
  assert.ok(!out.includes('block'));
  assert.match(out, /const a = 1;/);
  assert.match(out, /const b = a \+ 1;/);
});

test('a comment-looking line inside a string or a template is text, not a comment', () => {
  const source = 'const url = "https://example.com/a";\nconst tpl = `line one\n// not a comment\n/* nor this */\n${1 + 1}`;\n';
  assert.equal(stripJsComments(source), source);
});

test('a regular expression containing slashes is copied whole', () => {
  const source = 'const re = /https?:\\/\\/[^/]+/g; // strip the scheme\n';
  const out = stripJsComments(source);
  assert.ok(out.includes('/https?:\\/\\/[^/]+/g'));
  assert.ok(!out.includes('strip the scheme'));
});

test('a template expression may hold a comment and still closes correctly', () => {
  const source = 'const s = `a${ /* mid */ 1 }b${ `c${2}` }d`;\n';
  const out = stripJsComments(source);
  assert.ok(!out.includes('mid'));
  assert.equal(out.replace(/\s+/g, ''), 'consts=`a${1}b${`c${2}`}d`;');
});

test('an unterminated block comment is left alone rather than guessed at', () => {
  const source = 'const a = 1; /* never closed\n';
  assert.equal(stripJsComments(source), source);
});

test('indentation and blank lines are layout, and a template literal is text', () => {
  const source = 'const a = 1;\n\n  // note\n  const tpl = `one\n    two\n  `;\n  const b = a + 1;\n';
  assert.equal(stripJsComments(source), 'const a = 1;\nconst tpl = `one\n    two\n  `;\nconst b = a + 1;\n');
});

test('a line that opens or closes a template keeps the half that is text', () => {
  const source = 'const t = `one   \n  two`;   \nconst u = 1;   \n';
  assert.equal(stripJsComments(source), 'const t = `one   \n  two`;\nconst u = 1;\n');
});

test('a string continued on the next line keeps its own whitespace', () => {
  const source = 'const s = "one\\\n  two";\nconst t = 1;\n';
  assert.equal(stripJsComments(source), source);
});

test('layout removal never joins two lines, so a statement still ends where it did', () => {
  const source = 'function f() {\n  return\n\n  1;\n}\n';
  const out = stripJsComments(source);
  assert.equal(out, 'function f() {\nreturn\n1;\n}\n');
  assert.equal(new Function(out)(), undefined, 'the returned value is still undefined');
});

test('a file that ends with a newline in code still ends with one', () => {
  assert.equal(stripJsComments('const a = 1;\n'), 'const a = 1;\n');
  assert.equal(stripJsComments('const a = 1;\n\n\n'), 'const a = 1;\n');
  assert.equal(stripJsComments('const a = 1;'), 'const a = 1;');
});

test('CSS comments go, quoted content stays', () => {
  const source = '/* header */\n.a { color: red; content: "/* keep */"; }\n';
  const out = stripCssComments(source);
  assert.ok(!out.includes('header'));
  assert.ok(out.includes('"/* keep */"'));
  assert.ok(out.includes('.a { color: red;'));
});

test('HTML keeps its line structure and loses comments and indentation', () => {
  const source = '<div>\n  <!-- note -->\n  <span>a</span>\n\n  <span>b</span>\n</div>\n';
  const out = stripHtmlComments(source);
  assert.ok(!out.includes('note'));
  assert.equal(out, '<div>\n<span>a</span>\n<span>b</span>\n</div>\n');
});

test('minify dispatches on the file name and leaves other files alone', () => {
  assert.equal(minify('data.json', '{"a":1}'), '{"a":1}');
  assert.equal(minify('sw.js', '// keep'), '// keep');
  assert.ok(!minify('a.mjs', '// drop\nconst a=1;\n').includes('drop'));
});
