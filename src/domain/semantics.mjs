// One vocabulary for what a ledger row proves. Every surface — ledger, atlas,
// hangar, explore, passport — imports these predicates instead of re-deriving
// "was this flown?". Nothing here touches the DOM, the network or storage.

export const FLIGHT_STATUSES = Object.freeze(['flown', 'scheduled', 'cancelled', 'diverted', 'unknown']);

export const FLIGHT_STATUS_LABELS = Object.freeze({
  flown: '已飞',
  scheduled: '计划',
  cancelled: '取消',
  diverted: '备降',
  unknown: '待确认',
});

export const FLIGHT_STATUS_MEANING = Object.freeze({
  flown: '航段已执飞。',
  scheduled: '已计划但尚未执飞，不计入已完成经历。',
  cancelled: '已取消，未执飞，不计入已完成经历。',
  diverted: '已执飞但备降到其他机场，计入已完成经历。',
  unknown: '状态未确认，不计入已完成经历；确认后才解锁收藏。',
});

// A confirmed leg is one whose passenger experience the ledger can prove: the
// traveller said they were on it, or an artefact names them. A collection, a
// distance total and a public aggregate are built from confirmed legs only:
// "the flight operated" is not "I was on it", and counting an unconfirmed leg
// would light up a collection from a row nobody has verified. A leg that
// carries no experience yet — a v3 row read before the migration — falls back
// to the traveller's own status, which is exactly what the migration derives
// the experience from.
export const isConfirmed = flight => {
  const experience = flight?.experience;
  if (experience) return experience === 'confirmed_by_traveller' || experience === 'evidenced';
  return flight?.status === 'flown' || flight?.status === 'diverted';
};
export const isPending = flight => !isConfirmed(flight);
export const isUnknownStatus = flight => !FLIGHT_STATUSES.includes(flight.status) || flight.status === 'unknown';

// The airline that operated the leg is the one the traveller experienced. When
// the operating carrier was never recorded, the marketing carrier is used and
// the result says so (`assumed`), because a codeshare may be operated by a
// different company: the assumption is visible, never silent.
export function experiencedCarrier(flight) {
  if (flight.operatingCarrier) return { code: flight.operatingCarrier, assumed: false };
  if (flight.marketingCarrier) return { code: flight.marketingCarrier, assumed: true };
  return { code: '', assumed: false };
}

// The brands a traveller saw on the ticket and at the gate. This is the
// "booked with" dimension and is reported separately from the operator.
export const bookedCarriers = flight => (flight.marketingCarrier ? [flight.marketingCarrier] : []);

// The aircraft experienced is the one that actually flew. A planned type alone
// is a booking intention, not an experience.
export const experiencedAircraft = flight => flight.aircraftActual || '';
export const plannedAircraft = flight => flight.aircraftPlanned || '';
export const equipmentChanged = flight =>
  Boolean(flight.aircraftPlanned && flight.aircraftActual && flight.aircraftPlanned !== flight.aircraftActual);

// Every carrier code on the leg, whatever its role. Filters and detail pages
// use this; a collection uses the strict predicate below.
export const carriersOf = flight => [...new Set([flight.marketingCarrier, flight.operatingCarrier].filter(Boolean))];

// One matcher so the catalogue, the map and a detail page can never disagree
// about whether a leg involves an entity.
export function matchesEntity(flight, kind, code) {
  if (kind === 'airport') return flight.from === code || flight.to === code;
  if (kind === 'aircraft') return experiencedAircraft(flight) === code;
  if (kind === 'airline') return carriersOf(flight).includes(code);
  if (kind === 'marketing') return flight.marketingCarrier === code;
  return false;
}

// The strict predicate behind every collection: was this entity actually
// experienced on the leg?
export function experiencedEntity(flight, kind, code) {
  if (kind === 'airport') return flight.from === code || flight.to === code;
  if (kind === 'aircraft') return experiencedAircraft(flight) === code;
  if (kind === 'airline') return experiencedCarrier(flight).code === code;
  if (kind === 'marketing') return flight.marketingCarrier === code;
  return false;
}

export const EVIDENCE_SEMANTICS = Object.freeze(['observed', 'scheduled', 'announced', 'inferred', 'unknown']);

// Only an explicit airport pair changes the meaning of ordinary archive search.
export function searchArchive(flights, query) {
  const text = query.trim().toUpperCase();
  const pair = /^([A-Z]{3})\s*(?:->|→|[-–—])\s*([A-Z]{3})$/.exec(text);
  const rows = flights.filter(f => pair
    ? f.from === pair[1] && f.to === pair[2]
    : !text || [f.from, f.to, f.date, f.flightNumber, f.aircraftActual, f.operatingCarrier, f.marketingCarrier]
      .some(value => String(value || '').toUpperCase().includes(text)))
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!pair) return { rows, route: null };

  // Compute over the whole direction before pagination. A ticket alone does
  // not identify the operator. Keep missing values separate from known codes.
  const operators = new Set(), types = new Set();
  let confirmed = 0, unknownOperator = 0, unknownType = 0, changes = 0;
  for (const leg of rows) {
    if (!isConfirmed(leg)) continue;
    confirmed++;
    if (leg.operatingCarrier) operators.add(leg.operatingCarrier);
    else unknownOperator++;
    const actual = experiencedAircraft(leg);
    if (actual) types.add(actual);
    else unknownType++;
    if (equipmentChanged(leg)) changes++;
  }
  return { rows, route: {
    from: pair[1], to: pair[2], confirmed, changes, unknownOperator, unknownType,
    operators: [...operators].sort(), types: [...types].sort(),
  } };
}
