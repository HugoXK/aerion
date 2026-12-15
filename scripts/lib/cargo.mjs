// The library is a passenger library. A traveller collects the airlines they
// have flown, so a cargo-only operator is not something the product lists and
// not something whose mark it ships. Neither source archive carries a cargo
// flag, so the list below is curated and every entry records why it is there.
//
// Two rules bound the list, and the generator enforces both:
//
//   1. Evidence wins. A code the active registry lists as an observed
//      passenger carrier is never excluded, whatever this file says.
//   2. A name that says cargo is excluded even when a directory of sellable
//      flights lists the code. Such a directory is not an authority on what an
//      operator is — Cargolux appears in one.
//
// A name match alone is not evidence in the other direction: an airline called
// "Express" may well carry passengers, so nothing is excluded for a vague name.
// An entry that was excluded by mistake is restored by deleting its line; a
// code that is no longer in the sources is reported so the list can be pruned.
//
// One operator can carry two codes: the sources file 748 Air Services under FE
// and the Wikidata mirror under H4, so the operator is listed under both. The
// mirror also files two DHL cargo subsidiaries with no cargo statement of
// their own — the description says "airline" and the name carries no freight
// word — so they are listed here under the codes the mirror gives them. A
// curated line names the operator it was written for, so the other airlines
// that share D5 and L3 in the mirror stay listed.

/** Operators that carry freight and no scheduled or charter passengers. */
export const CARGO_ONLY = Object.freeze({
  '2Q': ['Air Cargo Carriers', 'name: cargo'],
  '2Y': ['My Indo Airlines', 'cargo airline'],
  '3S': ['AeroLogic', 'cargo joint venture of Lufthansa Cargo and DHL'],
  '4L': ['LAS Cargo', 'name: cargo'],
  '5A': ['Alpine Air Express', 'cargo feeder'],
  '5M': ['Mel Air', 'cargo airline'],
  '5X': ['UPS Airlines', 'integrator cargo fleet'],
  '5Y': ['Atlas Air', 'cargo airline'],
  '6R': ['AeroUnion', 'cargo airline'],
  '7A': ['Express Air Cargo', 'name: cargo'],
  '8C': ['Air Transport International', 'cargo airline'],
  '8K': ['K-Mile Air', 'cargo airline'],
  '8V': ['Astral Aviation', 'cargo airline'],
  '9T': ['AirACT', 'cargo airline'],
  A8: ['Ameriflight', 'cargo feeder'],
  BO: ['Bluebird Nordic', 'cargo airline'],
  C3: ['Trade Air', 'cargo airline'],
  C8: ['Cargolux Italia', 'name: cargo'],
  CC: ['Air Atlanta Icelandic', 'cargo airline'],
  CF: ['China Postal Airlines', 'cargo airline'],
  CH: ['Bemidji Airlines', 'cargo feeder'],
  CK: ['China Cargo Airlines', 'name: cargo'],
  CV: ['Cargolux', 'name: cargo'],
  D0: ['DHL', 'integrator cargo fleet'],
  D5: ['DHL Aero Expreso', 'DHL cargo subsidiary the mirror files as a plain airline'],
  DJ: ['Maersk Air Cargo', 'name: cargo'],
  E7: ['Estafeta', 'cargo airline'],
  FE: ['748 Air Services', 'cargo airline'],
  FX: ['FedEx', 'integrator cargo fleet'],
  GB: ['ABX Air', 'cargo airline'],
  GG: ['Sky Lease Cargo', 'name: cargo'],
  GJ: ['Loong Air', 'cargo airline'],
  GO: ['ULS Airlines Cargo', 'name: cargo'],
  H4: ['748 Air Services', 'cargo airline'],
  I9: ['Central Airlines', 'cargo airline'],
  II: ['IBC Airways', 'cargo airline'],
  JK: ['AerCaribe', 'cargo airline'],
  K4: ['Kalitta Air', 'cargo airline'],
  K9: ['Kalitta Charters', 'cargo airline'],
  KD: ['Western Global Airlines', 'cargo airline'],
  KH: ['Aloha Air Cargo', 'name: cargo'],
  KJ: ['Air Incheon', 'cargo airline'],
  KO: ['Alaska Central Express', 'cargo airline'],
  KZ: ['Nippon Cargo Airlines', 'name: cargo'],
  L3: ['DHL de Guatemala', 'DHL cargo subsidiary the mirror files as a plain airline'],
  L7: ['LATAM Cargo Colombia', 'name: cargo'],
  M3: ['LATAM Cargo Brasil', 'name: cargo'],
  M4: ['Poste Air Cargo', 'name: cargo'],
  M6: ['Amerijet International', 'cargo airline'],
  M7: ['mas', 'cargo airline (MasAir)'],
  MP: ['Martinair Holland', 'cargo airline'],
  MT: ['RAF-Avia', 'cargo airline'],
  N8: ['National Airlines', 'cargo airline'],
  NC: ['National Jet Express', 'cargo airline'],
  O3: ['SF Airlines', 'cargo airline'],
  P8: ['SprintAir', 'cargo airline'],
  P9: ['Asia Pacific Airlines', 'cargo airline'],
  QT: ['Avianca Cargo', 'name: cargo'],
  RE: ['Airhub Airlines', 'cargo airline'],
  RH: ['Hong Kong Air Cargo', 'name: cargo'],
  RI: ['Rimbun Air', 'cargo airline'],
  RU: ['AirBridgeCargo Airlines', 'name: cargo'],
  S5: ['Star Air', 'cargo airline'],
  ST: ['Western Aircraft', 'cargo airline'],
  T7: ['Twin Jet', 'cargo airline'],
  TH: ['Raya Airways', 'cargo airline'],
  UC: ['LATAM Cargo Chile', 'name: cargo'],
  V8: ['Atran', 'cargo airline'],
  V9: ['Van Air Europe', 'cargo airline'],
  VI: ['Volga-Dnepr Airlines', 'cargo airline'],
  VM: ['Max Air', 'cargo airline'],
  W8: ['Cargojet Airways', 'name: cargo'],
  WT: ['Swiftair', 'cargo airline'],
  X7: ['Challenge Airlines', 'cargo airline'],
  XM: ['Zimex Aviation', 'cargo airline'],
  Y8: ['Suparna Airlines', 'cargo airline'],
  YG: ['YTO Cargo Airlines', 'name: cargo'],
  Z7: ['Camex Airlines', 'cargo airline'],
  ZR: ['Aviacon Zitotrans', 'cargo airline'],
  ZS: ['Solinair', 'cargo airline'],
});

/** Entries that are not airlines at all. */
export const NON_AIRLINE = Object.freeze({
  '0Q': ['Hydro Quebec', 'not an airline: the aviation unit of a utility'],
});

/** A name that says freight is evidence enough; nothing else is inferred. */
export const nameSaysCargo = name => /cargo|freight/i.test(String(name || ''));

/**
 * Why a code is not part of the passenger library, or null when it is.
 * `evidence` is the set of codes the active registry lists as observed
 * passenger carriers; a code in it is never excluded.
 */
export function exclusionFor(code, name, evidence = new Set()) {
  const key = String(code || '').toUpperCase();
  if (evidence.has(key)) return null;
  const curated = curatedEntry(key);
  // A curated entry names the operator it was written for. When the sources
  // report another name the code has been reassigned or the sources carry two
  // operators under one code, so the curated line does not apply — but a name
  // that says freight still does.
  if (curated && curated[0].toLowerCase() === String(name || '').toLowerCase()) {
    return { kind: CARGO_ONLY[key] ? 'cargo' : 'non-airline', reason: curated[1] };
  }
  if (nameSaysCargo(name)) return { kind: 'cargo', reason: 'name: cargo' };
  return null;
}

/** The curated line for a code, if any. */
export function curatedEntry(code) {
  const key = String(code || '').toUpperCase();
  return CARGO_ONLY[key] || NON_AIRLINE[key] || null;
}
