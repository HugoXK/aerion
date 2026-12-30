import { t } from './messages.mjs';
import { imageAccepted } from './selection.mjs';
import { sha256Hex } from '../profile-schema.mjs';

// IATA BCBP Implementation Guide v7, mandatory fields only. Never retain
// the original string, PNR, passenger name, conditional or security data.
const invalid = () => {
  throw Error(t('条码结构不完整或格式不支持，请手动录入。'));
};
export function readLegs(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^M[1-4][ -~]{20}[E ]/.test(raw)) invalid();
  let cursor = 23;
  const legs = [];
  for (let i = 0; i < Number(raw[1]); i++) {
    const block = raw.slice(cursor, cursor + 37);
    if (block.length !== 37 || !/^[ -~]{35}[0-9A-F]{2}$/.test(block)) invalid();
    cursor += 37 + parseInt(block.slice(35), 16);
    if (cursor > raw.length) invalid();
    const from = block.slice(7, 10),
      to = block.slice(10, 13);
    const carrier = block.slice(13, 16).trim(),
      number = block.slice(16, 21).trim();
    const day = block.slice(21, 24),
      compartment = block[24].trim();
    const seat = block.slice(25, 29).trim(),
      sequence = block.slice(29, 34).trim();
    if (
      !/^[A-Z]{6}$/.test(from + to) ||
      !/^[A-Z0-9]{2,3}$/.test(carrier) ||
      !/^\d{1,4}[A-Z]?$/.test(number) ||
      !/^\d{3}$/.test(day) ||
      +day < 1 ||
      +day > 366 ||
      !/^[A-Z]?$/.test(compartment) ||
      !/^[A-Z0-9]*$/.test(seat) ||
      !/^[A-Z0-9]*$/.test(sequence)
    )
      invalid();
    legs.push({ from, to, carrier, number, day, compartment, seat, sequence });
  }
  if (raw.slice(cursor).trim() && raw[cursor] !== '^') invalid();
  return legs;
}

export function parsePass(raw, years, airports) {
  return fromLegs(readLegs(raw), years, airports);
}
export function departureDate(day, year) {
  if (!/^(19|20)\d{2}$/.test(year)) throw Error(t('请按票面逐段填写四位出发年份。'));
  const date = new Date(Date.UTC(+year, 0, +day)).toISOString().slice(0, 10);
  if (!date.startsWith(String(year))) throw Error(t('该年份没有第 366 天，请核对年份。'));
  return date;
}

function fromLegs(legs, years, airports) {
  const segments = legs.map((leg, i) => {
    const date = departureDate(leg.day, years?.[i]);
    const { from, to, carrier, number, seat, sequence, compartment } = leg;
    if (!airports.has(from) || !airports.has(to) || from === to)
      throw Error(t('机场代码无法确认，请手动核对。'));
    const fields = {
      date,
      from,
      to,
      operatingCarrier: carrier,
      flightNumber: number,
      proposedStatus: 'unknown',
    };
    if (seat && seat !== '0000') fields.seat = seat;
    // Compartment cannot establish a booking class or a flown cabin.
    let text = 'BCBP';
    const spans = [];
    for (const [field, value] of Object.entries({
      date,
      from,
      to,
      operatingCarrier: carrier,
      flightNumber: number,
      seat: fields.seat,
      compartment,
      sequence,
    })) {
      if (!value) continue;
      text += ' ' + field + '=';
      const start = text.length;
      text += value;
      spans.push({ field, value, start, end: text.length, quote: value });
    }
    return {
      index: i + 1,
      text,
      fields,
      spans,
      choices: {},
      blockers: [],
      problems: [],
      warnings: [t('年份由你提供。条码不证明实际乘坐、实际舱位或航班执行。')],
      status: 'ready',
      hints: {
        dateHint: date,
        fromCandidates: [from],
        toCandidates: [to],
        operatingCarrierHints: [carrier],
        flightNumberHint: number,
      },
    };
  });
  const text = segments.map((s) => s.text).join('\n');
  const sha = sha256Hex(text);
  return {
    format: 'barcode',
    segments,
    text,
    redactions: [],
    warnings: [],
    artifact: {
      kind: 'barcode',
      id: 'barcode-' + sha.slice(0, 32),
      origin: 'BCBP · 脱敏字段与手填年份',
      receivedAt: new Date().toISOString(),
      contentSha256: sha,
      bytes: new TextEncoder().encode(text).length,
      retention: 'device',
    },
  };
}

export async function formats() {
  try {
    const supported = await globalThis.BarcodeDetector.getSupportedFormats();
    return ['pdf417', 'aztec', 'qr_code', 'data_matrix'].filter((f) => supported.includes(f));
  } catch {
    return [];
  }
}

export async function scan(file, supported) {
  if (!imageAccepted(file)) throw Error(t('请选择 8 MB 以内的 PNG、JPEG 或 WebP。'));
  let image, codes;
  try {
    image = await createImageBitmap(file);
    if (image.width * image.height <= 16000000)
      codes = await new BarcodeDetector({ formats: supported }).detect(image);
  } catch {
    // Browser and detector exceptions may contain details from the source.
    throw Error(t('识别失败，请裁剪图片或手动录入。'));
  } finally {
    image?.close();
  }
  if (!codes) throw Error(t('图片过大，请裁剪到条码区域。'));
  // A pass may be shown beside an unrelated QR link. Never choose between
  // two different passes, even if they describe the same flight.
  const candidates = new Set(codes.map(code => code.rawValue).filter(raw =>
    typeof raw === 'string' && /^M[1-4]/.test(raw)));
  if (candidates.size !== 1) throw Error(t('请裁剪至一个清晰的登机牌条码，或手动录入。'));
  return scanResult(readLegs(candidates.values().next().value));
}

function scanResult(legs) {
  return {
    count: legs.length,
    routes: legs.map(({ from, to, carrier, number, day }) => ({ from, to, carrier, number, day })),
    parse: (years, airports) => fromLegs(legs, years, airports),
  };
}
