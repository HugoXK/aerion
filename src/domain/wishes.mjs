// The wishlist domain.
//
// A wish is an intention the traveller writes down — "I want to fly a 787-10",
// "I want to sit in a lie-flat seat once" — and it is never evidence. It cannot
// unlock a collection, cannot stand in for a flight and is never exported as a
// fact. The achieved state is derived on every read from confirmed legs with
// the same predicate and the same alias resolution the collection uses, so a
// wish can never disagree with the Hangar about whether something was
// experienced, and a pending leg never counts as achieved.
//
// Nothing here touches the DOM, the network or storage.
import { activeAircraftRegistry, activeAirlineRegistry } from './registry.mjs';
import { experiencedAircraft, experiencedCarrier, experiencedEntity, isConfirmed } from './semantics.mjs';

export const WISH_KINDS = Object.freeze(['aircraft', 'airline', 'airport', 'cabin']);

export const WISH_KIND_LABELS = Object.freeze({
  aircraft: '机型',
  airline: '航司',
  airport: '机场',
  cabin: '舱位',
});

export const WISH_CABIN_LABELS = Object.freeze({ F: '头等舱', J: '公务舱', W: '超级经济舱', Y: '经济舱' });

export const WISH_STATE_LABELS = Object.freeze({
  achieved: '已达成',
  pending: '待确认',
  open: '未达成',
});

/**
 * The canonical code of a wished entity, as the active registry resolves it.
 *
 * A ledger row may name an aircraft by its IATA type code or a carrier by its
 * ICAO code; the Hangar resolves both through the registry, so a wish has to
 * resolve the same way or the two surfaces would disagree about the same leg.
 * An unknown code is returned unchanged: a wish for something outside the
 * current denominator is kept, never dropped and never invented.
 */
export function canonicalWishCode(kind, code) {
  const raw = String(code ?? '').trim().toUpperCase();
  if (!raw) return '';
  if (kind === 'aircraft') return activeAircraftRegistry().resolve(raw);
  if (kind === 'airline') return activeAirlineRegistry().resolve(raw);
  return raw;
}

/**
 * Does this leg count towards the wish?
 *
 * Aircraft, airline and airport use the strict collection predicate — the one
 * that decides what a traveller actually experienced — with both sides resolved
 * to canonical codes. A cabin is a property of a leg rather than an entity, so
 * it is compared on the recorded cabin code.
 */
export function wishMatches(flight, kind, code) {
  const wanted = canonicalWishCode(kind, code);
  if (!wanted) return false;
  if (kind === 'cabin') return String(flight.cabin || '').toUpperCase() === wanted;
  if (kind === 'airport') return experiencedEntity(flight, 'airport', wanted);
  if (kind === 'aircraft') return canonicalWishCode('aircraft', experiencedAircraft(flight)) === wanted;
  if (kind === 'airline') {
    const carrier = experiencedCarrier(flight);
    return Boolean(carrier.code) && canonicalWishCode('airline', carrier.code) === wanted;
  }
  return false;
}

/**
 * The derived state of one wish.
 *
 * `achieved` means at least one confirmed leg matches; `pending` means no
 * confirmed leg matches but a leg that can still become one does — an
 * unconfirmed (`unknown`) or a scheduled leg; `open` means the ledger records
 * nothing that can still count, which includes a wish whose only legs were
 * cancelled. `achievedAt` is the earliest confirmed date, so a wish can say
 * when it was met without storing a claim of its own.
 *
 * `assumed` counts the achieved legs whose operating carrier was never
 * recorded, so a codeshare match is visible instead of silent.
 */
export function wishState(wish, flights = []) {
  let confirmed = 0;
  let unknown = 0;
  let scheduled = 0;
  let cancelled = 0;
  let assumed = 0;
  let achievedAt = '';
  for (const flight of flights) {
    if (!wishMatches(flight, wish.kind, wish.code)) continue;
    if (isConfirmed(flight)) {
      confirmed++;
      if (!achievedAt || flight.date < achievedAt) achievedAt = flight.date;
      if (wish.kind === 'airline' && experiencedCarrier(flight).assumed) assumed++;
      continue;
    }
    if (flight.status === 'unknown') unknown++;
    else if (flight.status === 'scheduled') scheduled++;
    else cancelled++;
  }
  const state = confirmed ? 'achieved' : unknown || scheduled ? 'pending' : 'open';
  return { state, confirmed, pending: unknown + scheduled, unknown, scheduled, cancelled, assumed, achievedAt };
}

export function wishSummary(wishes = [], flights = []) {
  const counts = { achieved: 0, pending: 0, open: 0 };
  for (const wish of wishes) counts[wishState(wish, flights).state]++;
  return { total: wishes.length, ...counts };
}

/**
 * The wish a gap or an exhibit should suggest, or null when there is none.
 * A wish is keyed by kind and canonical code, so the same entity never appears
 * twice — `788` and `B788` are one wish, not two.
 */
export function findWish(wishes = [], kind, code) {
  const wanted = canonicalWishCode(kind, code);
  if (!wanted) return null;
  return wishes.find(wish => wish.kind === kind && canonicalWishCode(wish.kind, wish.code) === wanted) || null;
}

/** One sentence about a derived wish state, in the words the four states use. */
export function wishStateText(derived) {
  if (derived.state === 'achieved') {
    return (
      '已确认 ' + derived.confirmed + ' 段' +
      (derived.achievedAt ? ' · 最早 ' + derived.achievedAt : '') +
      (derived.assumed ? ' · 其中 ' + derived.assumed + ' 段未记录实际承运，按营销承运计' : '')
    );
  }
  if (derived.state === 'pending') {
    if (derived.unknown) return '有 ' + derived.unknown + ' 段待确认航段，确认后才算达成';
    return '有 ' + derived.scheduled + ' 段计划航段，执飞并确认后才算达成';
  }
  if (derived.cancelled) return '档案里只有已取消的航段，不计入达成';
  return '档案里还没有相关航段';
}
