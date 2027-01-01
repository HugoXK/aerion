"""Build a read-only dated flight index from BTS reporting or licensed CSV files."""
import argparse
import contextlib
import csv
import datetime as dt
from functools import lru_cache
import io
import itertools
import json
import time
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import zipfile
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from schema_runtime import _is_zone_name

FIELDS = ('date', 'flightNumber', 'from', 'to', 'departureTime', 'arrivalTime', 'arrivalDate',
          'operatingCarrier', 'aircraftPlanned', 'aircraftActual', 'registration', 'operation',
          'actualDeparture', 'actualArrival', 'source', 'marketingCarrier', 'operatingFlightNumber',
          'departureZone', 'arrivalZone')
BTS = 'BTS · Reporting Carrier On-Time Performance'
MARKETING = 'BTS · Marketing Carrier On-Time Performance'


def number(value):
    if not isinstance(value, str) or len(value) > 16:
        raise ValueError('flight number')
    match = re.fullmatch(r'([A-Z][A-Z0-9]|[0-9][A-Z]|[A-Z]{3}) *([0-9]{1,4})', value.strip().upper())
    if not match or not int(match[2]):
        raise ValueError('flight number')
    return match[1] + str(int(match[2]))


def day(value):
    if not isinstance(value, str) or not re.fullmatch('[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
        raise ValueError('date')
    return dt.date.fromisoformat(value)


def clock(raw):
    if not raw:
        return ''
    if not re.fullmatch(r'(?:[01][0-9]|2[0-3]):?[0-5][0-9]', raw):
        raise ValueError('clock')
    return raw[:2] + ':' + raw[-2:]


def normalize(row, source):
    departure = day(row['date'])
    if row.get('arrivalDate') and abs((day(row['arrivalDate']) - departure).days) > 2:
        raise ValueError('arrival date')
    result = dict(date=row['date'], flightNumber=number(row['flightNumber']), source=source,
                  arrivalDate=row.get('arrivalDate', ''), operation=row.get('operation') or 'unknown')
    for key, pattern in [('from', '[A-Z]{3}'), ('to', '[A-Z]{3}'), ('operatingCarrier', '[A-Z0-9]{2,3}'),
                         ('marketingCarrier', '[A-Z0-9]{2,3}'), ('aircraftPlanned', '[A-Z0-9]{2,4}'), ('aircraftActual', '[A-Z0-9]{2,4}'),
                         ('registration', '[A-Z0-9-]{2,20}')]:
        value = row.get(key, '')
        if (value or key in ('from', 'to')) and not re.fullmatch(pattern, value):
            raise ValueError(key)
        result[key] = value
    for key in ('departureZone', 'arrivalZone'):
        zone = row.get(key)
        if zone:
            if len(zone) > 64 or not _is_zone_name(zone):
                raise ValueError('invalid time zone')
            try:
                ZoneInfo(zone)
            except ZoneInfoNotFoundError as error:
                raise ValueError('unknown time zone or missing tzdata') from error
            result[key] = zone
    if row.get('operatingFlightNumber'):
        result['operatingFlightNumber'] = number(row['operatingFlightNumber'])
        if not result['operatingCarrier'] or not result['operatingFlightNumber'].startswith(result['operatingCarrier']):
            raise ValueError('inconsistent operator')
    if result['from'] == result['to'] or result['operation'] not in ('unknown','scheduled','operated','cancelled','diverted'):
        raise ValueError('route or operation')
    for key in ('departureTime', 'arrivalTime', 'actualDeparture', 'actualArrival'):
        result[key] = clock(row.get(key))
    if result['operation'] not in ('operated', 'diverted'):
        for k in ('aircraftActual','registration','actualDeparture','actualArrival'):
            result[k] = ''
    elif departure > dt.datetime.now(dt.timezone(dt.timedelta(hours=14))).date():
        raise ValueError('future operation')
    return tuple(result.get(k, '') for k in FIELDS)


def bts_rows(path):
    with zipfile.ZipFile(path) as archive:
        files = [f for f in archive.infolist() if f.filename.lower().endswith('.csv')]
        if len(files) != 1 or files[0].file_size > 1_500_000_000:
            raise ValueError('expected one monthly BTS file')
        with archive.open(files[0]) as stream, io.TextIOWrapper(stream, encoding='utf-8-sig', newline='') as text:
            for row in csv.DictReader(text):
                marketed = 'IATA_Code_Marketing_Airline' in row
                carrier = row['IATA_Code_Operating_Airline'] if marketed else row['IATA_CODE_Reporting_Airline']
                marketing = row['IATA_Code_Marketing_Airline'] if marketed else ''
                code = (marketing + row['Flight_Number_Marketing_Airline'] if marketed
                        else carrier + row['Flight_Number_Reporting_Airline'])
                operating = row.get('Flight_Number_Operating_Airline')
                status = ('cancelled' if float(row['Cancelled']) else 'diverted' if float(row['Diverted'])
                          else 'operated' if row['WheelsOff'] else 'unknown')
                # BTS local clocks do not encode the arrival date. Do not infer rollover.
                def local(key):
                    return '' if row[key] == '2400' else row[key]
                tail = row['Tail_Number'].strip().upper()
                yield {'date': row['FlightDate'], 'flightNumber': code, 'marketingCarrier': marketing,
                       'operatingFlightNumber': carrier + operating if carrier and operating else '',
                       'from': row['Origin'], 'to': row['Dest'], 'operatingCarrier': carrier,
                       'departureTime': local('CRSDepTime'), 'arrivalTime': local('CRSArrTime'),
                       'operation': status, 'registration': tail if re.fullmatch('N[A-Z0-9]{1,5}', tail) else '',
                       'actualDeparture': local('DepTime'), 'actualArrival': local('ArrTime')}


def load_fleet(path):
    periods = {}
    if path:
        with path.open(encoding='utf-8-sig', newline='') as file:
            for row in csv.DictReader(file):
                tail, equipment = row['registration'], row['aircraftType']
                start, end = row['validFrom'], row['validThrough']
                if (not re.fullmatch('[A-Z0-9-]{2,20}', tail) or not re.fullmatch('[A-Z0-9]{2,4}', equipment)
                        or day(start) > day(end)):
                    raise ValueError('invalid fleet interval')
                periods.setdefault(tail, []).append((start, end, equipment))
        for entries in periods.values():
            entries.sort()
            if any(a[1] >= b[0] for a, b in zip(entries, entries[1:])):
                raise ValueError('ambiguous registration history')
    return periods


def enriched(rows, source, fleet, fleet_source):
    for row in rows:
        label = MARKETING if source == BTS and row.get('marketingCarrier') else source
        if row.get('operation') in ('operated', 'diverted') and row.get('registration'):
            for start, end, equipment in fleet.get(row['registration'], ()):
                if start <= row['date'] <= end:
                    if row.get('aircraftActual') and row['aircraftActual'] != equipment:
                        raise ValueError('aircraft conflicts with dated fleet record')
                    row['aircraftActual'] = equipment
                    label += ' · ' + fleet_source
                    break
        yield normalize(row, label)


def build(output, paths, source=None, fleet=None, fleet_source=None):
    if fleet and (not fleet_source or not fleet_source.isprintable() or len(fleet_source) > 90):
        raise ValueError('supply --fleet-source for a dated fleet file')
    fleet = load_fleet(fleet)
    target = Path(output).resolve()
    if target.exists():
        raise FileExistsError('Choose a new index path')
    with tempfile.TemporaryDirectory(dir=target.parent) as work:
        db = Path(work) / 'index.sqlite'
        with contextlib.closing(sqlite3.connect(db)) as cx:
            cx.execute('CREATE TABLE facts (' + ','.join('"' + k + '" TEXT NOT NULL' for k in FIELDS) + ')')
            for path in paths:
                with contextlib.ExitStack() as stack:
                    if path.suffix.lower() == '.zip':
                        rows, label = bts_rows(path), BTS
                    else:
                        if not source or len(source) > 90 or not source.isprintable():
                            raise ValueError('supply --source for licensed CSV')
                        rows = csv.DictReader(stack.enter_context(path.open(encoding='utf-8-sig', newline='')))
                        label = source
                    cx.executemany('INSERT INTO facts VALUES (' + ','.join('?' for _ in FIELDS) + ')',
                                   enriched(rows, label, fleet, fleet_source))
            cx.execute('CREATE INDEX occurrence ON facts(date,flightNumber)')
            cx.execute('CREATE INDEX operated ON facts(date,operatingFlightNumber)')
            cx.execute('CREATE INDEX route ON facts(date,"from","to",departureTime)')
            cx.execute('PRAGMA user_version=3')
            count = cx.execute('SELECT count(*) FROM facts').fetchone()[0]
            if not count:
                raise ValueError('empty index')
            cx.commit()
        os.link(db, target)
    return count


def occurrence_key(row):
    # An operating number can return several different marketing numbers.
    # Preserve each identity and never join two departure times or legs.
    return row[:5]


def reconcile(rows):
    """Combine a complete occurrence group only if every populated field agrees."""
    records = [{key: value for key, value in zip(FIELDS, row) if value} for row in rows]
    if len(records) < 2 or not records[0].get('departureTime'):
        return records
    states = {record['operation'] for record in records}
    if not states <= {'scheduled', 'unknown', 'operated'}:
        return records
    merged = {}
    for record in records:
        for key, value in record.items():
            if key in ('source', 'operation'):
                continue
            if key in merged and merged[key] != value:
                return records
            merged[key] = value
    merged['operation'] = next(state for state in ('operated', 'scheduled', 'unknown') if state in states)
    merged['source'] = ' + '.join(sorted({record['source'] for record in records}))
    return [merged]


def route_candidates(cursor):
    for _, group in itertools.groupby(cursor, occurrence_key):
        rows = list(itertools.islice(group, 17))
        if len(rows) > 16:
            # Never merge only a prefix when another record may contradict it.
            for row in itertools.chain(rows, group):
                yield from reconcile([row])
        else:
            yield from reconcile(rows)


def paired_codes(rows):
    """Only one-to-one pairs are useful for offering a different lookup."""
    options = {}
    for row in rows:
        iata, icao = row.get('code'), row.get('icao')
        if not (isinstance(iata, str) and isinstance(icao, str) and
                re.fullmatch('[A-Z][A-Z0-9]|[0-9][A-Z]', iata) and re.fullmatch('[A-Z]{3}', icao)):
            continue
        options.setdefault(iata, set()).add(icao)
        options.setdefault(icao, set()).add(iata)
    return {code: other for code, choices in options.items() if len(choices) == 1
            for other in choices if len(options[other]) == 1}


@lru_cache(maxsize=1)
def airline_pairs():
    path = Path(__file__).resolve().parents[1] / 'data' / 'catalogue' / 'airlines.json'
    try:
        return paired_codes(json.loads(path.read_text(encoding='utf-8'))['rows'])
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        # The optional directory must never disable exact or adjacent lookups.
        return {}


def alternate_number(code):
    # Keep digit-bearing IATA designators intact, e.g. U2 or 9C.
    size = 3 if code[:3].isalpha() else 2
    other = airline_pairs().get(code[:size])
    return other + code[size:] if other else None


def lookup(body, airports, connection=None, *, alternatives=False):
    if not isinstance(body, dict) or set(body) != {'date', 'flightNumber'}:
        raise ValueError('expected only date and flight number')
    date = day(body['date']).isoformat()
    code = number(body['flightNumber'])
    path = os.getenv('AERION_FLIGHT_INDEX')
    if not path:
        return {'status': 'unavailable', 'matches': []}
    with contextlib.nullcontext(connection) if connection is not None else open_index(path) as cx:
        if cx.execute('PRAGMA user_version').fetchone()[0] >= 2:
            rows = cx.execute('SELECT * FROM facts WHERE date=? AND flightNumber=? UNION '
                              'SELECT * FROM facts WHERE date=? AND operatingFlightNumber=? LIMIT 17',
                              (date, code, date, code)).fetchall()
        else:
            rows = cx.execute('SELECT DISTINCT * FROM facts WHERE date=? AND flightNumber=? LIMIT 17', (date, code)).fetchall()
        if not rows and alternatives:
            # Only interactive misses get hints. Never use another day's
            # facts to corroborate an archive entry or suggest equipment.
            covered = cx.execute('SELECT 1 FROM facts WHERE date=? LIMIT 1', (date,)).fetchone()
            adjacent = []
            for delta in (-1, 1):
                try:
                    other = (day(date) + dt.timedelta(days=delta)).isoformat()
                except OverflowError:
                    continue
                result = lookup({'date': other, 'flightNumber': code}, airports, cx)
                for match in result['matches']:
                    if match['operation'] not in ('operated', 'scheduled'):
                        continue
                    hint = {k: match[k] for k in ('date', 'from', 'to', 'departureTime') if match.get(k)}
                    if hint not in adjacent:
                        adjacent.append(hint)
            missing = {'status': 'missing', 'matches': [], 'dateAvailable': bool(covered), 'adjacent': adjacent}
            # A catalogue has no historical validity window. Offer an explicit
            # re-query, never a match, even for a single same-day occurrence.
            alternate = alternate_number(code) if covered else None
            if alternate:
                candidates = lookup({'date': date, 'flightNumber': alternate}, airports, cx)['matches']
                routes = sorted({(m['from'], m['to']) for m in candidates})
                if routes:
                    missing['alternate'] = {'flightNumber': alternate,
                                            'routes': [{'from': a, 'to': b} for a, b in routes]}
            return missing
    # Never turn one unsupported segment into a unique but wrong match.
    if len(rows) > 16 or any(row[2] not in airports or row[3] not in airports for row in rows):
        return {'status': 'ambiguous', 'matches': []}
    groups = {}
    for row in rows:
        groups.setdefault(occurrence_key(row), []).append(row)
    matches = [match for group in groups.values() for match in reconcile(group)]
    return {'status': 'found' if matches else 'missing', 'matches': matches}


def replacement_candidates(cursor, excluded):
    # Resolve exclusions across the whole route before pagination. A marketing
    # code may hide the same aircraft movement as a cancelled operating number.
    rows = list(itertools.islice(cursor, 5001))
    if len(rows) > 5000:
        raise ValueError('route too large')
    choices, operators = {}, {}
    blocked = set(excluded)
    for _, group in itertools.groupby(rows, occurrence_key):
        facts = reconcile(list(group))
        if len(facts) != 1 or facts[0]['operation'] not in ('scheduled', 'operated'):
            for fact in facts:
                blocked.update((fact['flightNumber'], fact.get('operatingFlightNumber', '')))
            continue
        fact = facts[0]
        operator = fact.get('operatingFlightNumber') or fact['flightNumber']
        operators.setdefault(fact['flightNumber'], set()).add(operator)
        choices.setdefault(operator, []).append(fact)
    for code, identities in operators.items():
        if len(identities) > 1:
            blocked.update(identities)
            blocked.add(code)
    for operator, records in choices.items():
        if operator in blocked or any(m['flightNumber'] in blocked for m in records):
            continue
        # Avoid choosing one marketing record arbitrarily when the published
        # details of a single operating flight disagree.
        shared = ('arrivalTime', 'arrivalDate', 'aircraftActual', 'aircraftPlanned',
                  'registration', 'operatingCarrier', 'departureZone', 'arrivalZone')
        if (len({m.get('departureTime') for m in records}) != 1 or
                any(len({m[k] for m in records if m.get(k)}) > 1 for k in shared)):
            continue
        yield next((m for m in records if m['flightNumber'] == operator), records[0])


def route_search(body, airports):
    required = {'date','from','to'}
    if not isinstance(body, dict) or not required <= set(body) <= required | {'offset','replacementFor'}:
        raise ValueError('route')
    original = number(body['replacementFor']) if 'replacementFor' in body else None
    date = day(body['date']).isoformat()
    start, end = body['from'], body['to']
    offset = body.get('offset', 0)
    if (type(offset) is not int or not 0 <= offset <= 1000 or offset % 10 or
            start not in airports or end not in airports or start == end):
        raise ValueError('invalid route query')
    path = os.getenv('AERION_FLIGHT_INDEX')
    if not path:
        return {'status':'unavailable','matches':[]}
    with open_index(path) as cx:
        if original:
            result = lookup({'date': date, 'flightNumber': original}, airports, cx)
            same = [m for m in result['matches'] if m['from'] == start and m['to'] == end]
            if len(same) != 1 or same[0]['operation'] != 'cancelled':
                return {'status':'stale','matches':[]}
            excluded = {original, same[0]['flightNumber'], same[0].get('operatingFlightNumber', '')}
        cursor = cx.execute('SELECT DISTINCT * FROM facts WHERE date=? AND "from"=? AND "to"=? '
                            'ORDER BY departureTime, flightNumber, source, registration',
                            (date,start,end))
        # Paginate logical choices, so a schedule and an operation straddling
        # a page boundary cannot be offered separately.
        candidates = replacement_candidates(cursor, excluded) if original else route_candidates(cursor)
        rows = list(itertools.islice(candidates, offset, offset + 11))
    return {'status':'found' if rows else 'missing', 'matches':rows[:10],
            'next':offset+10 if len(rows)>10 and offset<1000 else None}


def open_index(path):
    return contextlib.closing(sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, timeout=1))


def review(record, airports, connection=None, *, interactive=False):
    """Compare a persisted leg, never traveller-supplied verification flags."""
    result = lookup({'date': record['date'], 'flightNumber': record['flightNumber']}, airports, connection,
                    alternatives=interactive)
    same = [m for m in result['matches'] if all(m[k] == record[k] for k in ('from','to'))]
    report = {'id': record['id'], 'revision': record.get('revision'), 'travel': 'self_reported',
              'outcome': 'unverified', 'matched': [], 'conflicts': [], 'unsupported': []}
    if len(same) == 1:
        fact = same[0]
        report['matched'] = ['date', 'flightNumber', 'from', 'to']
        for key in ('operatingCarrier', 'marketingCarrier', 'aircraftPlanned', 'aircraftActual', 'registration',
                    'departureTime', 'arrivalTime', 'arrivalDate', 'departureZone', 'arrivalZone'):
            if record.get(key):
                group = ('unsupported' if not fact.get(key) else 'matched'
                         if record[key] == fact[key] else 'conflicts')
                report[group].append(key)
        operation, status = fact['operation'], record.get('status')
        # The archive normalizes a repeated date away. A dated reference
        # can supply it for this preview only when the arrival clock agrees.
        if (status == 'scheduled' and operation in ('scheduled', 'operated') and
                not record.get('arrivalDate') and fact.get('arrivalDate') == record['date'] and
                record.get('arrivalTime') and fact.get('arrivalTime') == record['arrivalTime'] and
                'arrivalZone' not in report['conflicts']):
            report['sameDayArrival'] = True
        # Show only reference values. The client displays the matching
        # revision's saved values and cannot promote a change to travel proof.
        changes = {key: fact[key] for key in report['conflicts']}
        if changes:
            report['differences'] = changes
        if (changes and operation == 'scheduled' and status == 'scheduled' and
                changes.keys() <= {'departureTime', 'arrivalTime', 'arrivalDate', 'aircraftPlanned'}):
            report['scheduleUpdate'] = True
        # Operational notices require a unique same-route observation. They
        # say nothing about whether this particular traveller was on board.
        if operation == 'cancelled':
            report['canSearchAlternatives'] = True
        if operation in ('cancelled', 'diverted') and operation != status:
            report['disruption'] = operation
        if ((operation == 'cancelled' and status in ('flown', 'diverted')) or
                (operation in ('operated', 'diverted') and status == 'cancelled')):
            report['conflicts'].append('status')
        if (fact.get('aircraftPlanned') and fact.get('aircraftActual') and
                fact['aircraftPlanned'] != fact['aircraftActual']):
            report['equipmentChange'] = {'planned': fact['aircraftPlanned'], 'actual': fact['aircraftActual']}
        report['outcome'] = 'conflict' if report['conflicts'] else 'route_matched'
        report['source'] = fact['source']
        if not report['conflicts'] and 'disruption' not in report and operation != 'cancelled' and status != 'cancelled':
            report['suggestions'] = {key: fact[key] for key in (
                'aircraftPlanned', 'aircraftActual', 'registration', 'departureTime', 'arrivalTime', 'arrivalDate',
                'departureZone', 'arrivalZone')
                if fact.get(key) and not record.get(key)
                and (key != 'arrivalDate' or fact[key] > record['date'])}
    elif result['status'] == 'ambiguous':
        report['outcome'] = 'ambiguous'
    elif result['matches']:
        report['outcome'] = 'ambiguous' if same else 'route_mismatch'
    return {**result, 'review': report}


PAGE = 250


def index_version(stat):
    return '%x-%x-%x-%x' % (stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size)


class PreparedReviews:
    """One workspace, one worker writer. Readers see immutable published pages."""
    MAX_BYTES = 512 * 1024
    MAX_PAGES = 8

    def __init__(self):
        self.clear()

    def clear(self):
        self.published = (None, ())
        self.finished = False
        self.due = 0

    def read(self, revision, index, offset):
        key, pages = self.published
        if key == (revision, index) and offset // PAGE < len(pages):
            return json.loads(pages[offset // PAGE])
        return None

    def advance(self, revision, snapshot, airports, clock=time.monotonic):
        # No thread per tenant. Process at most one page on each turn, never
        # retaining an archive, attachment, ticket, seat or passenger note.
        now = clock()
        if now < self.due:
            return
        self.due = now + 60  # back off on missing or unreadable reference files
        path = os.getenv('AERION_FLIGHT_INDEX')
        if not path:
            self.clear()
            return
        key = (revision(), index_version(os.stat(path)))
        previous, pages = self.published
        if previous != key:
            pages = ()
            self.published = (key, pages)
            self.finished = False
        elif self.finished:
            self.due = now + 5
            return
        offset = len(pages) * PAGE
        query = {'offset': offset, 'revision': key[0], 'index': key[1]}
        data = snapshot()
        if data['revision'] != key[0]:
            self.clear()
            return
        page = review_page(data, query, airports)
        if (page.get('index') != key[1] or revision() != key[0] or
                index_version(os.stat(path)) != key[1]):
            self.clear()
            return
        encoded = json.dumps(page, separators=(',', ':')).encode()
        if sum(map(len, pages)) + len(encoded) > self.MAX_BYTES:
            self.finished = True
        else:
            self.published = (key, pages + (encoded,))
            self.finished = page['next'] is None or len(pages) + 1 >= self.MAX_PAGES
        self.due = now + 5 if self.finished else 0


def scheduled_alerts(records, airports, cx, today):
    """Read a bounded window. Never treat the absence of service as cancellation."""
    earliest = (today - dt.timedelta(days=2)).isoformat()
    scheduled = sorted((leg for leg in records if leg.get('status') == 'scheduled'
                        and leg.get('flightNumber') and leg['date'] >= earliest),
                       key=lambda leg: (leg['date'], leg.get('departureTime') or ''))
    notices = []
    for leg in scheduled[:PAGE]:
        try:
            result = lookup({'date': leg['date'], 'flightNumber': leg['flightNumber']}, airports, cx)
        except ValueError:
            continue
        same = [m for m in result['matches'] if m['from'] == leg['from'] and m['to'] == leg['to']]
        if len(same) != 1:
            continue
        fact = same[0]
        alert = {'id': leg['id'], 'revision': leg.get('revision'), 'source': fact['source']}
        if fact['operation'] in ('cancelled', 'diverted'):
            alert['disruption'] = fact['operation']
        else:
            changes = {key: fact[key] for key in ('departureTime', 'arrivalTime', 'arrivalDate', 'aircraftPlanned')
                       if leg.get(key) and fact.get(key) and leg[key] != fact[key]}
            if (fact.get('aircraftActual') and leg.get('aircraftPlanned') and
                    leg['aircraftPlanned'] != fact['aircraftActual'] and leg.get('aircraftActual') != fact['aircraftActual']):
                changes['aircraftActual'] = fact['aircraftActual']
            if not changes:
                continue
            alert['changes'] = changes
        notices.append(alert)
    notices.sort(key=lambda notice: 'disruption' not in notice)
    return {'alerts': notices, 'limited': len(scheduled) > PAGE}


def review_page(snapshot, query, airports, prepared=None):
    """Review an ordered slice of one workspace. Never trust client flight values."""
    probe = isinstance(query, dict) and set(query) == {'probe'} and query['probe'] is True
    alerts = isinstance(query, dict) and set(query) == {'alerts'} and query['alerts'] is True
    if not probe and not alerts and (not isinstance(query, dict) or not set(query) <= {'offset', 'revision', 'index'}):
        raise ValueError('invalid review query')
    offset = query.get('offset', 0)
    records = snapshot['state']['flights']
    if type(offset) is not int or offset < 0 or offset > len(records) or offset % PAGE:
        raise ValueError('offset')
    path = os.getenv('AERION_FLIGHT_INDEX')
    if not path:
        return {'status': 'unavailable'}
    before = os.stat(path)
    with open_index(path) as cx:
        # A snapshot is installed by replacement, never by modifying an open
        # database. Reject a changed file or workspace between pages.
        stat = os.stat(path)
        if not os.path.samestat(before, stat):
            return {'status': 'stale'}
        index = index_version(stat)
        revision = snapshot['revision']
        if alerts:
            with cx:
                cx.execute('BEGIN')
                summary = scheduled_alerts(records, airports, cx, dt.datetime.now(dt.timezone.utc).date())
            if index_version(os.stat(path)) != index:
                return {'status': 'stale'}
            return {'status': 'ok', 'revision': revision, 'index': index, **summary}
        if probe:
            return {'status': 'ok', 'revision': revision, 'index': index, 'total': len(records)}
        if offset and (query.get('revision') != revision or query.get('index') != index):
            return {'status': 'stale'}
        if prepared is not None:
            cached = prepared.read(revision, index, offset)
            if cached is not None:
                return dict(cached, prepared=True)
        reports = []
        with cx:
            cx.execute('BEGIN')
            for record in records[offset:offset+PAGE]:
                try:
                    report = review(record, airports, cx)['review']
                except (KeyError, ValueError):
                    report = {'id': record['id'], 'revision': record.get('revision'), 'outcome': 'incomplete'}
                reports.append(report)
    end = offset + len(reports)
    return {'status': 'ok', 'revision': revision, 'index': index, 'total': len(records),
            'next': end if end < len(records) else None, 'reports': reports}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('inputs', type=Path, nargs='+')
    parser.add_argument('--source')
    parser.add_argument('--fleet', type=Path)
    parser.add_argument('--fleet-source')
    args = parser.parse_args()
    print(build(args.output, args.inputs, args.source, args.fleet, args.fleet_source), 'dated flights indexed')
