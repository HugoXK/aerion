// Geometry of a vector mark, measured without a renderer.
//
// The supplied vector marks are drawn on a square artboard while the wordmark
// occupies a thin band of it, so a plate that shows the whole artboard shows a
// mark a few pixels tall. The pack therefore reframes such a mark to the box
// its drawing occupies: only the `viewBox` changes, never a coordinate of the
// drawing and never a colour.
//
// Everything here is conservative. A file that uses anything this module does
// not measure exactly — a transform, a stroke, a shape other than a path, a
// path it cannot parse — is reported as unknown, and the caller ships it
// untouched. A loose frame is a smaller picture; a wrong frame would crop a
// mark, which is a data error.

const NUMBER = /^[+-]?(?:\d*\.\d+|\d+\.?)(?:[eE][+-]?\d+)?/;
const SEPARATOR = /[\s,]/;
const COMMAND = /[MmLlHhVvCcSsQqTtAaZz]/;

/** Constructs whose extent this module does not measure. */
const UNMEASURED = [
  /<(rect|circle|ellipse|line|polyline|polygon|text|image|use|foreignObject|pattern|mask|marker|symbol)\b/i,
  /\btransform\s*=/i,
  /\sstyle\s*=/i,
  /\bstroke\s*=/i,
  /\bstroke-width\s*=/i,
];

const TAU = Math.PI * 2;
const mod = (value, period) => ((value % period) + period) % period;

class Reader {
  constructor(text) {
    this.text = text;
    this.index = 0;
  }

  skip() {
    while (this.index < this.text.length && SEPARATOR.test(this.text[this.index])) this.index++;
  }

  atEnd() {
    this.skip();
    return this.index >= this.text.length;
  }

  /** The next command letter, or `null` when the next token is a number. */
  letter() {
    this.skip();
    const character = this.text[this.index];
    if (!character || !COMMAND.test(character)) return null;
    this.index++;
    return character;
  }

  number() {
    this.skip();
    const match = NUMBER.exec(this.text.slice(this.index));
    if (!match) return null;
    this.index += match[0].length;
    const value = Number(match[0]);
    return Number.isFinite(value) ? value : null;
  }

  /** An arc flag is a single digit and may be written without a separator. */
  flag() {
    this.skip();
    const character = this.text[this.index];
    if (character !== '0' && character !== '1') return null;
    this.index++;
    return character === '1' ? 1 : 0;
  }
}

function grow(box, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!box) return { x0: x, y0: y, x1: x, y1: y };
  if (x < box.x0) box.x0 = x;
  if (x > box.x1) box.x1 = x;
  if (y < box.y0) box.y0 = y;
  if (y > box.y1) box.y1 = y;
  return box;
}

/** Parameters in (0, 1) where a cubic reaches an extreme. */
function cubicExtrema(p0, p1, p2, p3) {
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = p1 - p0;
  const roots = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) roots.push(-c / b);
  } else {
    const discriminant = b * b - 4 * a * c;
    if (discriminant >= 0) {
      const root = Math.sqrt(discriminant);
      roots.push((-b + root) / (2 * a), (-b - root) / (2 * a));
    }
  }
  return roots.filter(t => t > 0 && t < 1);
}

function addCubic(box, x0, y0, x1, y1, x2, y2, x3, y3) {
  box = grow(box, x0, y0);
  box = grow(box, x3, y3);
  for (const t of cubicExtrema(x0, x1, x2, x3).concat(cubicExtrema(y0, y1, y2, y3))) {
    const m = 1 - t;
    const a = m * m * m;
    const b = 3 * m * m * t;
    const c = 3 * m * t * t;
    const d = t * t * t;
    box = grow(box, a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3);
  }
  return box;
}

function addQuadratic(box, x0, y0, x1, y1, x2, y2) {
  box = grow(box, x0, y0);
  box = grow(box, x2, y2);
  for (const [p0, p1, p2] of [[x0, x1, x2], [y0, y1, y2]]) {
    const denominator = p0 - 2 * p1 + p2;
    if (Math.abs(denominator) < 1e-12) continue;
    const t = (p0 - p1) / denominator;
    if (!(t > 0 && t < 1)) continue;
    const m = 1 - t;
    box = grow(box, m * m * x0 + 2 * m * t * x1 + t * t * x2, m * m * y0 + 2 * m * t * y1 + t * t * y2);
  }
  return box;
}

/** Endpoint parameterisation of an elliptical arc, sampled plus its exact extremes. */
function addArc(box, x0, y0, rx, ry, rotation, large, sweep, x1, y1) {
  if (rx === 0 || ry === 0) return grow(grow(box, x0, y0), x1, y1);
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  const phi = (rotation * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x0 - x1) / 2;
  const dy = (y0 - y1) / 2;
  const xp = cos * dx + sin * dy;
  const yp = -sin * dx + cos * dy;
  const lambda = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }
  const numerator = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const denominator = rx * rx * yp * yp + ry * ry * xp * xp;
  const factor = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, numerator / denominator));
  const cxp = (factor * rx * yp) / ry;
  const cyp = (-factor * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x0 + x1) / 2;
  const cy = sin * cxp + cos * cyp + (y0 + y1) / 2;
  const angle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const length = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const value = Math.acos(Math.min(1, Math.max(-1, dot / length)));
    return ux * vy - uy * vx < 0 ? -value : value;
  };
  const theta1 = angle(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let delta = angle((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && delta > 0) delta -= TAU;
  else if (sweep && delta < 0) delta += TAU;
  const point = t => {
    const ct = Math.cos(t);
    const st = Math.sin(t);
    return [cos * rx * ct - sin * ry * st + cx, sin * rx * ct + cos * ry * st + cy];
  };
  box = grow(box, x0, y0);
  box = grow(box, x1, y1);
  const steps = Math.max(8, Math.ceil(Math.abs(delta) / (Math.PI / 90)));
  for (let step = 1; step < steps; step++) {
    const [px, py] = point(theta1 + (delta * step) / steps);
    box = grow(box, px, py);
  }
  // The extremes of a rotated ellipse sit where the derivative of x or y is
  // zero; they are added when the arc passes through them.
  const extremes = [Math.atan2(-ry * sin, rx * cos), Math.atan2(rx * sin, ry * cos)];
  for (const base of extremes) {
    for (const offset of [0, Math.PI]) {
      const t = base + offset;
      const from = sweep ? mod(t - theta1, TAU) : mod(theta1 - t, TAU);
      if (from <= Math.abs(delta) + 1e-9) {
        const [px, py] = point(t);
        box = grow(box, px, py);
      }
    }
  }
  return box;
}

/**
 * Bounding box of one path's geometry, or `null` when the data uses something
 * this module does not measure.
 */
export function pathBox(data) {
  const reader = new Reader(String(data));
  let box = null;
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let command = '';
  let previous = '';
  let cubicControl = null;
  let quadraticControl = null;
  while (!reader.atEnd()) {
    const letter = reader.letter();
    if (letter) command = letter;
    else if (!command) return null;
    else if (command === 'M') command = 'L';
    else if (command === 'm') command = 'l';
    const type = command.toUpperCase();
    const relative = command !== type;
    const ox = relative ? x : 0;
    const oy = relative ? y : 0;
    if (!letter && type === 'Z') return null;
    switch (type) {
      case 'M': {
        const nx = reader.number();
        const ny = reader.number();
        if (nx === null || ny === null) return null;
        x = nx + ox;
        y = ny + oy;
        startX = x;
        startY = y;
        box = grow(box, x, y);
        break;
      }
      case 'L': {
        const nx = reader.number();
        const ny = reader.number();
        if (nx === null || ny === null) return null;
        x = nx + ox;
        y = ny + oy;
        box = grow(box, x, y);
        break;
      }
      case 'H': {
        const nx = reader.number();
        if (nx === null) return null;
        x = nx + ox;
        box = grow(box, x, y);
        break;
      }
      case 'V': {
        const ny = reader.number();
        if (ny === null) return null;
        y = ny + oy;
        box = grow(box, x, y);
        break;
      }
      case 'C': {
        const values = [reader.number(), reader.number(), reader.number(), reader.number(), reader.number(), reader.number()];
        if (values.some(value => value === null)) return null;
        const [x1, y1, x2, y2, x3, y3] = values.map((value, index) => value + (index % 2 ? oy : ox));
        box = addCubic(box, x, y, x1, y1, x2, y2, x3, y3);
        x = x3;
        y = y3;
        cubicControl = [x2, y2];
        break;
      }
      case 'S': {
        const values = [reader.number(), reader.number(), reader.number(), reader.number()];
        if (values.some(value => value === null)) return null;
        const [x2, y2, x3, y3] = values.map((value, index) => value + (index % 2 ? oy : ox));
        const reflect = previous === 'C' || previous === 'S';
        const x1 = reflect && cubicControl ? 2 * x - cubicControl[0] : x;
        const y1 = reflect && cubicControl ? 2 * y - cubicControl[1] : y;
        box = addCubic(box, x, y, x1, y1, x2, y2, x3, y3);
        x = x3;
        y = y3;
        cubicControl = [x2, y2];
        break;
      }
      case 'Q': {
        const values = [reader.number(), reader.number(), reader.number(), reader.number()];
        if (values.some(value => value === null)) return null;
        const [x1, y1, x2, y2] = values.map((value, index) => value + (index % 2 ? oy : ox));
        box = addQuadratic(box, x, y, x1, y1, x2, y2);
        x = x2;
        y = y2;
        quadraticControl = [x1, y1];
        break;
      }
      case 'T': {
        const nx = reader.number();
        const ny = reader.number();
        if (nx === null || ny === null) return null;
        const reflect = previous === 'Q' || previous === 'T';
        const x1 = reflect && quadraticControl ? 2 * x - quadraticControl[0] : x;
        const y1 = reflect && quadraticControl ? 2 * y - quadraticControl[1] : y;
        const x2 = nx + ox;
        const y2 = ny + oy;
        box = addQuadratic(box, x, y, x1, y1, x2, y2);
        x = x2;
        y = y2;
        quadraticControl = [x1, y1];
        break;
      }
      case 'A': {
        const rx = reader.number();
        const ry = reader.number();
        const rotation = reader.number();
        const large = reader.flag();
        const sweep = reader.flag();
        const nx = reader.number();
        const ny = reader.number();
        if ([rx, ry, rotation, large, sweep, nx, ny].some(value => value === null)) return null;
        const x1 = nx + ox;
        const y1 = ny + oy;
        box = addArc(box, x, y, rx, ry, rotation, large, sweep, x1, y1);
        x = x1;
        y = y1;
        break;
      }
      case 'Z': {
        x = startX;
        y = startY;
        break;
      }
      default:
        return null;
    }
    if (!box) return null;
    if (type !== 'C' && type !== 'S') cubicControl = null;
    if (type !== 'Q' && type !== 'T') quadraticControl = null;
    previous = type;
  }
  return box;
}

/** The root `viewBox`, or `null` when the file has none that can be read. */
export function viewBoxOf(text) {
  const match = /<svg\b[^>]*\bviewBox\s*=\s*"([^"]*)"/i.exec(String(text));
  if (!match) return null;
  const numbers = match[1].trim().split(/[\s,]+/).map(Number);
  if (numbers.length !== 4 || numbers.some(value => !Number.isFinite(value))) return null;
  const [x, y, width, height] = numbers;
  if (!(width > 0) || !(height > 0)) return null;
  return { x, y, width, height };
}

/**
 * Bounding box of everything a vector mark draws, or `null` when the file
 * cannot be measured with certainty. A clip path is not drawn: it only removes
 * what is, so leaving it out can never make the box smaller than the picture.
 */
export function drawnBox(text) {
  const source = String(text);
  if (UNMEASURED.some(pattern => pattern.test(source))) return null;
  const body = source.replace(/<clipPath\b[\s\S]*?<\/clipPath>/gi, '');
  let box = null;
  let paths = 0;
  for (const match of body.matchAll(/<path\b[^>]*\sd\s*=\s*"([^"]*)"/gi)) {
    const part = pathBox(match[1]);
    if (!part) return null;
    box = box
      ? { x0: Math.min(box.x0, part.x0), y0: Math.min(box.y0, part.y0), x1: Math.max(box.x1, part.x1), y1: Math.max(box.y1, part.y1) }
      : part;
    paths++;
  }
  return paths ? box : null;
}

/** The frame to publish: the drawn box with a small margin, never outside the artboard. */
export function framedBox(box, artboard) {
  // The margin follows the shorter side, so a thin wordmark keeps its
  // proportions instead of gaining a margin that is large against its height.
  const pad = Math.max(0.05, 0.004 * Math.min(box.x1 - box.x0, box.y1 - box.y0));
  const x0 = Math.max(artboard.x, box.x0 - pad);
  const y0 = Math.max(artboard.y, box.y0 - pad);
  const x1 = Math.min(artboard.x + artboard.width, box.x1 + pad);
  const y1 = Math.min(artboard.y + artboard.height, box.y1 + pad);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** True when the drawing already fills its artboard, so a tighter frame would change nothing. */
export function fillsArtboard(box, artboard) {
  return box.x1 - box.x0 > artboard.width * 0.96 && box.y1 - box.y0 > artboard.height * 0.96;
}

const round = value => String(Number(value.toFixed(4)));

/** The same drawing under a new `viewBox`; `null` when the attribute could not be replaced. */
export function reframe(text, box) {
  const value = [box.x, box.y, box.width, box.height].map(round).join(' ');
  const replaced = String(text).replace(/(\bviewBox\s*=\s*")([^"]*)(")/i, `$1${value}$3`);
  return replaced === text ? null : replaced;
}
