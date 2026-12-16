// Comment and indentation stripping for the shipped copy.
//
// src/ keeps its comments and its indentation because a reader needs them; the
// browser does not. Removing the comments from dist/ is worth about 24 KB gzip
// on a 200 KB budget, and removing the indentation another 4 KB: together they
// are the difference between adding a feature and blowing the budget.
//
// The stripper is deliberately conservative: it removes only what it can prove
// is a comment or layout, it never touches a string, a template literal or a
// regular expression, it never joins two lines — a newline is what decides
// where a statement ends — and it returns the input untouched when it cannot
// tell. The build then refuses to ship a file whose stripped form does not
// parse.

const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '']);
const REGEX_KEYWORD = /^(return|typeof|instanceof|in|of|new|delete|void|do|else|case|yield|await)$/;

// Returns the index just past the closing slash, or -1 when the text from
// `start` is not provably a regular expression on one line.
function scanRegex(source, start) {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === '\n') return -1;
    if (char === '\\') { index += 2; continue; }
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return index + 1;
    index++;
  }
  return -1;
}

export function stripJsComments(source) {
  const out = [];
  // For every newline written, whether the writer was in code at that moment.
  // It tells the pass below which end of a line is layout and which is text.
  const lineEnds = [];
  let index = 0;
  let mode = 'code';
  let quote = '';
  const stack = [];
  let depth = 0;
  let lastChar = '';
  let word = '';
  let lastWord = '';

  const write = text => {
    out.push(text);
    for (const char of text) if (char === '\n') lineEnds.push(mode === 'code');
  };

  const remember = char => {
    if (/[A-Za-z_$]/.test(char)) {
      word += char;
    } else if (word) {
      lastWord = word;
      word = '';
    }
    lastChar = char;
  };

  while (index < source.length) {
    const char = source[index];

    if (mode === 'code') {
      if (char === '/' && source[index + 1] === '/') {
        const end = source.indexOf('\n', index);
        index = end === -1 ? source.length : end;
        continue;
      }
      if (char === '/' && source[index + 1] === '*') {
        const end = source.indexOf('*/', index + 2);
        if (end === -1) return source;
        // A removed block must never join two tokens: keep one separator.
        write(source.slice(index, end + 2).includes('\n') ? '\n' : ' ');
        index = end + 2;
        continue;
      }
      if (char === '/' && (REGEX_AFTER.has(lastChar) || REGEX_KEYWORD.test(lastWord))) {
        const end = scanRegex(source, index);
        if (end === -1) return source;
        write(source.slice(index, end));
        lastChar = '/';
        word = '';
        index = end;
        continue;
      }
      if (char === "'" || char === '"') {
        mode = char === "'" ? 'single' : 'double';
        quote = char;
        write(char);
        index++;
        continue;
      }
      if (char === '`') {
        mode = 'template';
        write(char);
        index++;
        continue;
      }
      if (char === '{') depth++;
      if (char === '}') {
        if (depth === 0 && stack.length) {
          depth = stack.pop();
          mode = 'template';
          write(char);
          index++;
          continue;
        }
        if (depth > 0) depth--;
      }
      write(char);
      if (!/\s/.test(char)) remember(char);
      index++;
      continue;
    }

    if (mode === 'single' || mode === 'double') {
      if (char === '\\') {
        write(char + (source[index + 1] ?? ''));
        index += 2;
        continue;
      }
      write(char);
      if (char === quote) mode = 'code';
      index++;
      continue;
    }

    // Inside a template literal every character is text, including `//`.
    if (char === '\\') {
      write(char + (source[index + 1] ?? ''));
      index += 2;
      continue;
    }
    if (char === '`') {
      mode = 'code';
      write(char);
      index++;
      continue;
    }
    if (char === '$' && source[index + 1] === '{') {
      stack.push(depth);
      depth = 0;
      mode = 'code';
      write('${');
      index += 2;
      continue;
    }
    write(char);
    index++;
  }

  // Layout pass. An end of line is layout only when the line was in code there,
  // and so is a start of line only when the line before it ended in code: the
  // indentation of a template literal is its text. Every newline between two
  // kept lines stays, so the automatic semicolon insertion sees the same line
  // breaks it saw in the source.
  const lines = out.join('').split('\n');
  const kept = [];
  for (let line = 0; line < lines.length; line++) {
    const startsInCode = line === 0 || lineEnds[line - 1];
    const endsInCode = line === lines.length - 1 ? mode === 'code' : lineEnds[line];
    if (!startsInCode && !endsInCode) {
      kept.push(lines[line]);
      continue;
    }
    let text = lines[line];
    if (startsInCode) text = text.replace(/^[ \t]+/, '');
    if (endsInCode) text = text.replace(/[ \t]+$/, '');
    if (startsInCode && endsInCode && text === '') continue;
    kept.push(text);
  }
  // A file that ended with a newline in code still ends with one; a file that
  // ended inside a template literal already carries that newline as text.
  const tail = source.endsWith('\n') && lineEnds[lineEnds.length - 1] ? '\n' : '';
  return kept.join('\n') + tail;
}

export function stripCssComments(source) {
  const out = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end === -1) return source;
      index = end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < source.length && source[end] !== char) {
        if (source[end] === '\\') end++;
        end++;
      }
      out.push(source.slice(index, end + 1));
      index = end + 1;
      continue;
    }
    out.push(char);
    index++;
  }
  // CSS is whitespace-insensitive outside a string, and a CSS string cannot
  // span lines, so trimming each line cannot change what the sheet means.
  return out.join('').split('\n').map(line => line.trim()).filter(Boolean).join('\n') + '\n';
}

export function stripHtmlComments(source) {
  return source
    .split('\n')
    .map(line => line.replace(/^[ \t]+/, '').replace(/<!--[\s\S]*?-->/g, ''))
    .filter(line => line !== '')
    .join('\n') + '\n';
}

export function minify(path, source) {
  if (path.endsWith('.mjs')) return stripJsComments(source);
  if (path.endsWith('.css')) return stripCssComments(source);
  if (path.endsWith('.html')) return stripHtmlComments(source);
  return source;
}
