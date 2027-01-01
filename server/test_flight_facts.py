import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import flight_facts as facts
from test_tool_routes import Node

QUERY = {'date':'2025-05-01', 'flightNumber':'CX 0367'}
AIRPORTS = {'HKG','PVG','JFK','LAX'}


class FlightFactsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.output = root / 'daily.db'
        source = root / 'airline.csv'
        source.write_text('date,flightNumber,from,to,operation,aircraftPlanned,aircraftActual,registration\n'
                          '2025-05-01,CX367,PVG,HKG,operated,A359,B77W,B-KPA\n'
                          '2025-05-02,CX367,PVG,HKG,cancelled,A359,B77W,B-KPA\n')
        package = root / 'bts.zip'
        with zipfile.ZipFile(package, 'w') as stream:
            stream.writestr('month.csv', 'FlightDate,IATA_CODE_Reporting_Airline,Flight_Number_Reporting_Airline,'
                            'Origin,Dest,CRSDepTime,CRSArrTime,DepTime,ArrTime,WheelsOff,Cancelled,Diverted,Tail_Number\n'
                            '2025-05-01,AA,1,JFK,LAX,0700,1020,0657,0954,0722,0,0,N117AN\n')
        self.assertEqual(facts.build(self.output, [package,source], 'Operator'), 3)
        env = patch.dict(os.environ, AERION_FLIGHT_INDEX=str(self.output))
        env.start()
        self.addCleanup(env.stop)

    def test_bts_clocks_and_tail_are_not_guessed_aircraft_or_travel(self):
        match, = facts.lookup(dict(QUERY, flightNumber='AA1'), AIRPORTS)['matches']
        self.assertEqual((match['departureTime'],match['actualDeparture'],match['registration']), ('07:00','06:57','N117AN'))
        for key in ('aircraftActual','aircraftPlanned','status','experience','arrivalDate'):
            self.assertNotIn(key, match)

    def test_compare_fields_without_certifying_a_passenger(self):
        record = {**QUERY, 'id':'leg', 'from':'PVG','to':'HKG','status':'flown','aircraftActual':'A359'}
        report = facts.review(record,AIRPORTS)['review']
        self.assertEqual(report['conflicts'], ['aircraftActual'])
        self.assertEqual(report['travel'],'self_reported')
        cancelled = facts.review(dict(record,date='2025-05-02'),AIRPORTS)
        self.assertNotIn('aircraftActual',cancelled['matches'][0])
        self.assertEqual(cancelled['review']['conflicts'], ['status'])
        self.assertEqual(facts.review(dict(record,to='LAX'), AIRPORTS)['review']['outcome'],'route_mismatch')

    def test_disruptions_and_equipment_changes_are_observations_only(self):
        record = {**QUERY, 'id':'leg', 'from':'PVG', 'to':'HKG', 'status':'scheduled'}
        operated = facts.review(record, AIRPORTS)['review']
        self.assertEqual(operated['equipmentChange'], {'planned':'A359','actual':'B77W'})
        self.assertNotIn('disruption', operated)
        self.assertEqual(facts.review(dict(record, status='cancelled'), AIRPORTS)['review']['conflicts'], ['status'])
        saved = dict(record, date='2025-05-02')
        cancelled = facts.review(saved, AIRPORTS)['review']
        self.assertEqual(cancelled['disruption'], 'cancelled')
        self.assertNotIn('equipmentChange', cancelled)
        self.assertNotIn('suggestions', cancelled)
        acknowledged = facts.review(dict(saved, status='cancelled'), AIRPORTS)['review']
        self.assertNotIn('disruption', acknowledged)
        self.assertTrue(acknowledged['canSearchAlternatives'])
        self.assertNotIn('disruption', facts.review(dict(saved, to='JFK'), AIRPORTS)['review'])
        with patch.object(facts, 'lookup', return_value={'matches':[
                {'from':'PVG','to':'HKG','operation':'diverted','source':'Operator','registration':'B-KPA'}]}):
            report = facts.review(saved, AIRPORTS)['review']
            self.assertEqual(report['disruption'], 'diverted')
            self.assertNotIn('suggestions', report)
        self.assertEqual(saved['status'], 'scheduled')

    def test_lookup_is_scoped_read_only_and_rejects_forged_evidence(self):
        node = Node(self)
        token = node.local_token()
        path = '/api/flights/lookup'
        check = '/api/next/session-check'
        self.assertTrue(node.call('GET',check,token=token).json()['datedAlerts'])
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=''):
            self.assertFalse(node.call('GET',check,token=token).json()['datedAlerts'])
        self.assertEqual(node.call('POST',path,QUERY).status,401)
        self.assertEqual(node.call('POST',path,dict(QUERY,verified=True),token).status,400)
        self.assertEqual(node.call('POST',path,{'id':'missing'},token).status,404)
        before = node.call('GET','/api/state',token=token).json()
        match, = node.call('POST',path,QUERY,token).json()['matches']
        self.assertEqual((match['aircraftPlanned'],match['aircraftActual']),('A359','B77W'))
        self.assertEqual(node.call('GET','/api/state',token=token).json(),before)
        self.assertNotIn('CX367',str(node.records))

    def test_unavailable_invalid_and_missing_are_distinct(self):
        self.assertEqual(facts.lookup(dict(QUERY,date='2025-05-03'),AIRPORTS)['status'],'missing')
        with self.assertRaises(ValueError):
            facts.lookup(dict(QUERY,date='2025-02-29'),AIRPORTS)
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=''):
            self.assertEqual(facts.lookup(QUERY,AIRPORTS)['status'],'unavailable')

    def test_same_day_context_needs_an_explicit_matching_arrival(self):
        leg = {**QUERY, 'from':'PVG','to':'HKG', 'status':'scheduled', 'id':'a', 'arrivalTime':'11:00'}
        fact = {'from':'PVG','to':'HKG','operation':'scheduled','source':'Operator',
                'arrivalTime':'11:00','arrivalDate':leg['date']}
        with patch.object(facts, 'lookup', return_value={'matches':[fact]}):
            self.assertTrue(facts.review(leg, AIRPORTS)['review']['sameDayArrival'])
            self.assertNotIn('arrivalDate', leg)
            for change in [{'arrivalTime':'10:00'}, {'arrivalDate':'2025-05-02'}, {'arrivalDate':''},
                           {'operation':'cancelled'}]:
                with patch.object(facts, 'lookup', return_value={'matches':[{**fact,**change}]}):
                    self.assertNotIn('sameDayArrival', facts.review(leg, AIRPORTS)['review'])

    def test_schedule_diff_never_authorizes_mixed_conflicts_or_unsupported_claims(self):
        leg = {**QUERY, 'from':'PVG','to':'HKG', 'status':'scheduled', 'id':'a',
               'departureTime':'08:00','aircraftPlanned':'A320','seat':'12A','registration':'B-TEST'}
        fact = {'from':'PVG','to':'HKG','operation':'scheduled','source':'Operator',
                'departureTime':'08:15','aircraftPlanned':'A321'}
        with patch.object(facts, 'lookup', return_value={'matches':[fact]}):
            report = facts.review(leg, AIRPORTS)['review']
            self.assertTrue(report['scheduleUpdate'])
            self.assertEqual(report['differences'], {'departureTime':'08:15','aircraftPlanned':'A321'})
            self.assertNotIn('scheduleUpdate', facts.review(dict(leg,status='flown'), AIRPORTS)['review'])
            fact['registration'] = 'B-OTHER'
            self.assertNotIn('scheduleUpdate', facts.review(leg, AIRPORTS)['review'])
            del fact['registration']
            for operation in ('unknown','diverted','cancelled','operated'):
                fact['operation'] = operation
                self.assertNotIn('scheduleUpdate', facts.review(leg, AIRPORTS)['review'])

    def test_scheduled_notices_are_bounded_private_and_require_a_unique_route(self):
        base = {**QUERY, 'from':'PVG','to':'HKG','revision':1,'status':'scheduled',
                'aircraftPlanned':'A321','note':'secret','seat':'1A'}
        rows = [dict(base,id='swap'), dict(base,id='cancel',date='2025-05-02'),
                dict(base,id='other',to='JFK'), dict(base,id='past',status='flown'),
                dict(base,id='invalid',flightNumber='?')]
        with facts.open_index(self.output) as cx:
            alerts = facts.scheduled_alerts(rows, AIRPORTS, cx, facts.day('2025-05-03'))
            self.assertEqual(alerts['alerts'], [
                {'id':'cancel','revision':1,'source':'Operator','disruption':'cancelled'},
                {'id':'swap','revision':1,'source':'Operator','changes':{'aircraftPlanned':'A359','aircraftActual':'B77W'}}])
            self.assertFalse(alerts['limited'])
            self.assertFalse(facts.scheduled_alerts(rows, AIRPORTS, cx, facts.day('2025-05-05'))['alerts'])
            self.assertTrue(facts.scheduled_alerts([rows[-1]]*251, AIRPORTS, cx, facts.day('2025-05-01'))['limited'])
            match = {'from':'PVG','to':'HKG','operation':'scheduled','source':'Timetable','departureTime':'10:10'}
            with patch.object(facts, 'lookup', return_value={'matches':[match,match]}):
                self.assertFalse(facts.scheduled_alerts(rows, AIRPORTS, cx, facts.day('2025-05-01'))['alerts'])
            with patch.object(facts, 'lookup', return_value={'matches':[match]}):
                result = facts.scheduled_alerts([dict(base,id='time',departureTime='10:00'),rows[0]], AIRPORTS,
                                               cx, facts.day('2025-05-01'))
                self.assertEqual([a['changes'] for a in result['alerts']], [{'departureTime':'10:10'}])
        snapshot = {'revision':7,'state':{'flights':[]}}
        page = facts.review_page(snapshot, {'alerts':True}, AIRPORTS)
        self.assertEqual(page['alerts'], [])
        self.assertNotIn('reports', page)
        for bad in [{'alerts':1},{'alerts':False},{'alerts':True,'offset':0},{'alerts':True,'id':'other'}]:
            with self.assertRaises(ValueError):
                facts.review_page(snapshot,bad,AIRPORTS)

    def test_archive_review_is_paged_snapshot_bound_and_read_only(self):
        leg = {**QUERY, 'from':'PVG', 'to':'HKG', 'revision':2, 'aircraftActual':'A359'}
        records = [dict(leg, id=str(i)) for i in range(250)] + [{'id':'last','revision':1}]
        snapshot = {'revision':7, 'state':{'flights':records}}
        first = facts.review_page(snapshot, {}, AIRPORTS)
        self.assertEqual(len(first['reports']),250)
        self.assertEqual(first['reports'][0]['conflicts'], ['aircraftActual'])
        self.assertEqual(first['reports'][0]['source'], 'Operator')
        self.assertEqual(records[0]['aircraftActual'],'A359')
        query = dict(offset=first['next'],revision=7,index=first['index'])
        with patch.object(facts, 'review', side_effect=AssertionError('unnecessary lookup')):
            meta = facts.review_page(snapshot, {'probe': True}, AIRPORTS)
        self.assertEqual(meta, {key:first[key] for key in ('status','index','revision','total')})
        for invalid in ({'probe':1}, {'probe':False}, {'probe':True,'offset':0}):
            with self.assertRaises(ValueError):
                facts.review_page(snapshot, invalid, AIRPORTS)
        last = facts.review_page(snapshot,query,AIRPORTS)
        self.assertIsNone(last['next'])
        self.assertEqual(last['reports'][0]['outcome'],'incomplete')
        for key in ('revision','index'):
            self.assertEqual(facts.review_page(snapshot,dict(query,**{key:0}),AIRPORTS)['status'],'stale')
        for bad in ({'offset':True},{'offset':-1},{'flights':[]},{'offset':1000}):
            with self.assertRaises(ValueError):
                facts.review_page(snapshot,bad,AIRPORTS)

    def test_review_route_refuses_client_supplied_legs(self):
        node = Node(self)
        path = '/api/flights/review'
        self.assertEqual(node.call('POST',path,{}).status,401)
        token = node.local_token()
        self.assertEqual(node.call('POST',path,{'flights':[]},token).status,400)
        self.assertEqual(node.call('POST',path,{},token).json()['reports'],[])

    def test_marketing_and_operating_codes_share_the_same_occurrence(self):
        source = self.output.parent / 'marketed.zip'
        with zipfile.ZipFile(source,'w') as z:
            z.writestr('month.csv', 'FlightDate,IATA_Code_Marketing_Airline,Flight_Number_Marketing_Airline,'
                       'IATA_Code_Operating_Airline,Flight_Number_Operating_Airline,Origin,Dest,CRSDepTime,'
                       'CRSArrTime,DepTime,ArrTime,WheelsOff,Cancelled,Diverted,Tail_Number\n'
                       '2025-05-30,UA,4816,C5,4816,AMA,IAH,1520,1717,1548,1720,1600,0,0,N16170\n')
        index = source.with_suffix('.db')
        facts.build(index,[source])
        ports = {'AMA','IAH'}
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            marketed, operated = [facts.lookup({'date':'2025-05-30','flightNumber':code},ports)
                                   for code in ('UA4816','C54816')]
            self.assertEqual(marketed,operated)
            match, = operated['matches']
            self.assertEqual((match['marketingCarrier'], match['operatingCarrier']),('UA','C5'))
            self.assertEqual(match['source'],facts.MARKETING)

    def test_historical_aircraft_from_unambiguous_dated_tail_evidence_only(self):
        fleet = self.output.parent / 'fleet.csv'
        source = fleet.parent / 'dated.csv'
        source.write_text('date,flightNumber,from,to,operation,registration\n'
                          '2023-05-01,AA1,JFK,LAX,operated,N123\n'
                          '2024-05-01,AA1,JFK,LAX,operated,N123\n'
                          '2025-05-01,AA1,JFK,LAX,operated,N123\n')
        fleet.write_text('registration,validFrom,validThrough,aircraftType\n'
                         'N123,2023-01-01,2023-05-01,A320\nN123,2024-05-01,2024-08-01,B789\n')
        index = fleet.with_suffix('.db')
        facts.build(index,[source],'Operator',fleet,'Dated registry')
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            for year, expected in [(2023,'A320'),(2024,'B789'),(2025,None)]:
                data = facts.lookup(dict(date=f'{year}-05-01',flightNumber='AA1'),AIRPORTS)
                self.assertEqual(data['matches'][0].get('aircraftActual'),expected)
                self.assertNotIn('aircraftPlanned',data['matches'][0])
        with fleet.open('a') as file:
            file.write('N123,2024-07-31,2025-01-01,A359\n')
        with self.assertRaises(ValueError):
            facts.load_fleet(fleet)

    def test_search_route_paginates_in_scheduled_order_and_rejects_unbounded_filters(self):
        source = self.output.parent / 'schedule.csv'
        source.write_text('date,flightNumber,from,to,departureTime\n' + ''.join(
            f'2025-05-01,AA{i},JFK,LAX,{i:02}:30\n' for i in range(12,0,-1)))
        index = source.with_suffix('.db')
        facts.build(index,[source],'Airline')
        query = {'date':'2025-05-01','from':'JFK','to':'LAX'}
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            page = facts.route_search(query,AIRPORTS)
            self.assertEqual(page['next'],10)
            self.assertEqual(page['matches'][0]['flightNumber'],'AA1')
            last = facts.route_search(dict(query,offset=10),AIRPORTS)
            self.assertEqual(len(last['matches']),2)
            self.assertIsNone(last['next'])
            for extra in [{'to':'JFK'},{'offset':-1},{'offset':True},{'name':'traveller'}]:
                with self.assertRaises(ValueError):
                    facts.route_search(dict(query,**extra),AIRPORTS)

    def test_missing_airport_cannot_turn_multiple_legs_into_one_match(self):
        import service
        self.assertIn('PBI', service.AIRPORTS)
        source = self.output.parent / 'stops.csv'
        source.write_text('date,flightNumber,from,to\n2025-05-01,AA1,JFK,LAX\n2025-05-01,AA1,LAX,PBI\n')
        index = source.with_suffix('.db')
        facts.build(index,[source],'Airline')
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            query = dict(QUERY,flightNumber='AA1')
            self.assertEqual(facts.lookup(query,AIRPORTS), {'status':'ambiguous','matches':[]})
            self.assertEqual(len(facts.lookup(query,service.AIRPORTS)['matches']),2)

    def test_worker_prepares_saved_flight_without_a_review_request(self):
        import threading
        import time
        node = Node(self)
        token = node.local_token()
        data = node.call('GET','/api/state',token=token).json()
        data['state']['flights'] = [{'id':'leg1', 'from':'PVG', 'to':'HKG', 'date':'2025-05-01',
            'flightNumber':'CX367', 'status':'unknown', 'note':'private-note'}]
        ready = threading.Event()
        original = facts.review
        def observed(record, airports, connection):
            result = original(record, airports, connection)
            if record['id'] == 'leg1':
                ready.set()
            return result
        with patch.object(facts, 'review', observed):
            response = node.call('POST','/api/state',data,token)
            self.assertEqual(response.status,200)
            before = node.call('GET','/api/state',token=token).json()
            self.assertTrue(ready.wait(12))
            # Wait for publication, not just completion of the final lookup.
            deadline = time.monotonic() + 5
            while True:
                page = node.call('POST','/api/flights/review',{},token).json()
                if page.get('prepared'):
                    break
                self.assertLess(time.monotonic(),deadline)
                time.sleep(.05)
        self.assertEqual(page['reports'][0]['suggestions']['aircraftActual'],'B77W')
        self.assertEqual(node.call('GET','/api/state',token=token).json(),before)
        self.assertNotIn('private-note',str(page))
        self.assertNotIn('private-note',str(node.records))

    def test_prepared_pages_are_isolated_bounded_and_never_bypass_validation(self):
        def archive(name):
            leg = dict(QUERY, **{'from':'PVG','to':'HKG','revision':1,'note':'private-note'})
            return {'revision':8,'state':{'flights':[dict(leg,id=name+str(n)) for n in range(251)]}}
        one, two = archive('first'), archive('second')
        a, b = facts.PreparedReviews(), facts.PreparedReviews()
        for queue, data in ((a, one), (b, two)):
            queue.advance(lambda:8,lambda:data,AIRPORTS)
        first = facts.review_page(one,{},AIRPORTS,a)
        self.assertEqual(first['reports'][0]['id'],'first0')
        self.assertEqual(facts.review_page(two,{},AIRPORTS,b)['reports'][0]['id'],'second0')
        self.assertNotIn('private-note',str(a.published))
        first['reports'].clear()
        self.assertEqual(len(facts.review_page(one,{},AIRPORTS,a)['reports']),250)
        query = {'offset':250,'revision':8,'index':first['index']}
        self.assertNotIn('prepared',facts.review_page(one,query,AIRPORTS,a))
        a.advance(lambda:8,lambda:one,AIRPORTS)
        with patch.object(facts,'review',side_effect=AssertionError('unexpected lookup')):
            self.assertTrue(facts.review_page(one,query,AIRPORTS,a)['prepared'])
            self.assertEqual(facts.review_page(one,dict(query,revision=7),AIRPORTS,a)['status'],'stale')
            with self.assertRaises(ValueError):
                facts.review_page(one,{'flights':[]},AIRPORTS,a)
            a.advance(lambda:8,lambda:self.fail('read unchanged archive'),AIRPORTS,lambda:1e12)
        b.MAX_BYTES = 1
        b.clear()
        b.advance(lambda:8,lambda:two,AIRPORTS)
        self.assertTrue(b.finished)
        self.assertNotIn('prepared',facts.review_page(two,{},AIRPORTS,b))

    def test_revision_and_atomic_index_replacement_discard_old_results(self):
        import shutil
        data = {'revision':1,'state':{'flights':[dict(QUERY, **{'from':'PVG','to':'HKG','id':'one'})]}}
        queue = facts.PreparedReviews()
        def refresh():
            queue.advance(lambda:data['revision'],lambda:data,AIRPORTS,lambda:0)
        refresh()
        page = facts.review_page(data,{},AIRPORTS,queue)
        self.assertTrue(page['prepared'])
        data['revision'] += 1
        self.assertNotIn('prepared',facts.review_page(data,{},AIRPORTS,queue))
        queue.clear()
        refresh()
        copy = self.output.with_suffix('.new')
        shutil.copyfile(self.output,copy)
        os.replace(copy,self.output)
        self.assertNotIn('prepared',facts.review_page(data,{},AIRPORTS,queue))
        queue.clear()
        revisions = iter([2,3])
        queue.advance(lambda:next(revisions),lambda:data,AIRPORTS)
        self.assertFalse(queue.published[1])
        with patch.object(facts,'review_page',side_effect=OSError('offline')):
            with self.assertRaises(OSError):
                refresh()
            refresh()  # suppressed during backoff
        queue.advance(lambda:2,lambda:data,AIRPORTS,lambda:61)
        self.assertTrue(facts.review_page(data,{},AIRPORTS,queue)['prepared'])

    def test_schedule_and_operated_row_complete_one_leg_in_lookup_archive_and_search(self):
        schedule = self.output.parent / 'schedule.csv'
        schedule.write_text('date,flightNumber,from,to,operation,departureTime,arrivalTime,aircraftPlanned\n'
                            '2025-05-01,AA1,JFK,LAX,scheduled,07:00,10:20,A321\n')
        fleet = self.output.parent / 'fleet.csv'
        fleet.write_text('registration,aircraftType,validFrom,validThrough\nN117AN,A21N,2025-01-01,2025-12-31\n')
        index = schedule.with_suffix('.db')
        facts.build(index,[schedule,schedule.parent/'bts.zip'],'Schedule',fleet,'Fleet')
        route = {'date':'2025-05-01','from':'JFK','to':'LAX'}
        saved = dict(route,id='one',revision=1,flightNumber='AA1',status='unknown')
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            result = facts.review(saved,AIRPORTS)
            self.assertEqual(result['matches'],facts.route_search(route,AIRPORTS)['matches'])
            match, = result['matches']
            self.assertEqual(match['operation'],'operated')
            for source in (facts.BTS,'Schedule','Fleet'):
                self.assertIn(source,match['source'])
            report = result['review']
            self.assertEqual(report['travel'],'self_reported')
            self.assertEqual(report['suggestions'],dict(aircraftPlanned='A321',aircraftActual='A21N',
                registration='N117AN',departureTime='07:00',arrivalTime='10:20'))

    def test_conflicting_sources_never_merge_partial_evidence(self):
        schedule = self.output.parent / 'other.csv'
        schedule.write_text('date,flightNumber,from,to,operation,departureTime,arrivalTime,registration,aircraftPlanned\n'
                            '2025-05-01,AA1,JFK,LAX,scheduled,07:00,10:20,,A321\n'
                            '2025-05-01,AA1,JFK,LAX,operated,07:00,10:20,N99999,\n')
        index = schedule.with_suffix('.db')
        facts.build(index,[schedule,schedule.parent/'bts.zip'],'Schedule')
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            saved = {'date':'2025-05-01','from':'JFK','to':'LAX','flightNumber':'AA1','id':'leg'}
            result = facts.review(saved,AIRPORTS)
            self.assertEqual(len(result['matches']),3)
            self.assertEqual(result['review']['outcome'],'ambiguous')
            self.assertNotIn('suggestions',result['review'])

    def test_cancelled_replacements_filter_before_paging_and_exclude_codeshares(self):
        source = self.output.parent / 'recovery.csv'
        source.write_text('date,flightNumber,from,to,operation,departureTime,operatingCarrier,operatingFlightNumber\n'
                          '2025-05-01,AA1,JFK,LAX,cancelled,07:00,BA,BA1\n'
                          '2025-05-01,AA2,JFK,LAX,scheduled,07:00,BA,BA1\n'
                          '2025-05-01,AA3,JFK,LAX,diverted,08:00,,\n'
                          '2025-05-01,AA4,JFK,LAX,unknown,09:00,,\n'
                          '2025-05-01,AA5,JFK,LAX,scheduled,09:00,,\n'
                          '2025-05-01,AA5,JFK,LAX,cancelled,09:00,,\n'
                          '2025-05-01,AA6,JFK,LAX,scheduled,10:00,BA,BA2\n'
                          '2025-05-01,AA8,JFK,LAX,scheduled,10:00,BA,BA3\n'
                          '2025-05-01,AA9,JFK,LAX,scheduled,10:30,BA,BA3\n'
                          '2025-05-01,AA7,JFK,LAX,scheduled,10:00,BA,BA2\n' +
                          ''.join(f'2025-05-01,AA{i},JFK,LAX,operated,{i:02}:30,,\n' for i in range(11,21)))
        index = source.with_suffix('.db')
        facts.build(index,[source],'Operator')
        query = {'date':'2025-05-01','from':'JFK','to':'LAX','replacementFor':'AA01'}
        with patch.dict(os.environ, AERION_FLIGHT_INDEX=str(index)):
            first = facts.route_search(query, AIRPORTS)
            self.assertEqual(first['next'], 10)
            last = facts.route_search(dict(query,offset=10), AIRPORTS)
            self.assertIsNone(last['next'])
            self.assertEqual([m['flightNumber'] for m in first['matches'] + last['matches']],
                             ['AA6'] + [f'AA{i}' for i in range(11,21)])
            self.assertEqual(facts.route_search(dict(query,replacementFor='AA6'), AIRPORTS)['status'], 'stale')
            with self.assertRaises(ValueError):
                facts.route_search(dict(query,replacementFor=''), AIRPORTS)

    def test_route_pagination_counts_combined_choices_and_keeps_unresolved_candidates(self):
        schedule = self.output.parent / 'multiple.csv'
        schedule.write_text('date,flightNumber,from,to,operation,departureTime,aircraftPlanned,aircraftActual\n' +
            ''.join(f'2025-05-01,AA{i},JFK,LAX,scheduled,{i:02}:00,A321,\n' for i in range(1,13)) +
            '2025-05-01,AA10,JFK,LAX,operated,10:00,,A21N\n'
            '2025-05-01,AA11,JFK,LAX,cancelled,11:00,,\n'
            '2025-05-01,AA12,JFK,LAX,operated,,,A21N\n')
        index = schedule.with_suffix('.db')
        facts.build(index,[schedule],'Schedule')
        query = {'date':'2025-05-01','from':'JFK','to':'LAX'}
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(index)):
            first = facts.route_search(query,AIRPORTS)
            last = facts.route_search(dict(query,offset=first['next']),AIRPORTS)
            self.assertIsNone(last['next'])
            choices = first['matches'] + last['matches']
            self.assertEqual(len(choices),14)
            combined, = [m for m in choices if m['flightNumber']=='AA10']
            self.assertEqual(combined['aircraftActual'],'A21N')
            self.assertEqual(combined['aircraftPlanned'],'A321')
            for code in ('AA11','AA12'):
                self.assertEqual(len([m for m in choices if m['flightNumber']==code]),2)

    def test_alternative_code_requires_a_separate_same_day_lookup(self):
        query = dict(QUERY, flightNumber='CPA 0367')
        hint = facts.lookup(query, AIRPORTS, alternatives=True)
        self.assertEqual(hint['matches'], [])
        self.assertEqual(hint['alternate'], {'flightNumber':'CX367', 'routes':[{'from':'PVG','to':'HKG'}]})
        self.assertNotIn('alternate', facts.lookup(QUERY, AIRPORTS, alternatives=True))
        self.assertNotIn('alternate', facts.lookup(dict(query, date='2025-04-30'), AIRPORTS, alternatives=True))
        saved = dict(query, id='saved', **{'from':'PVG','to':'HKG'})
        self.assertNotIn('alternate', facts.review(saved, AIRPORTS))
        result = facts.review(saved, AIRPORTS, interactive=True)
        self.assertEqual(result['alternate'], hint['alternate'])
        self.assertEqual(result['review']['outcome'], 'unverified')
        self.assertNotIn('suggestions', result['review'])

    def test_reverse_code_and_ambiguous_catalogue_pairs(self):
        pairs = facts.paired_codes([{'code':'CX','icao':'CPA'}, {'code':'CX','icao':'ABC'},
                                    {'code':'ZZ','icao':'ABC'}, {'code':'U2','icao':'EZY'},
                                    {'code':'AA','icao':None}])
        self.assertEqual(pairs, {'U2':'EZY','EZY':'U2'})
        with patch.object(facts, 'airline_pairs', return_value=pairs):
            self.assertEqual(facts.alternate_number('U2123'), 'EZY123')
            self.assertEqual(facts.alternate_number('EZY123'), 'U2123')
            self.assertIsNone(facts.alternate_number('CPA367'))

    def test_interactive_miss_offers_only_adjacent_dates_without_equipment(self):
        query = dict(QUERY, date='2025-04-30')
        hint = facts.lookup(query,AIRPORTS,alternatives=True)
        self.assertFalse(hint['dateAvailable'])
        self.assertEqual(hint['matches'],[])
        self.assertEqual(hint['adjacent'],[{'date':'2025-05-01','from':'PVG','to':'HKG'}])
        self.assertEqual(facts.lookup(query,AIRPORTS),{'status':'missing','matches':[]})
        cancelled = facts.lookup(dict(QUERY,date='2025-05-03'),AIRPORTS,alternatives=True)
        self.assertEqual(cancelled['adjacent'],[])
        other = facts.lookup(dict(QUERY,date='2025-05-02',flightNumber='AA1'),AIRPORTS,alternatives=True)
        self.assertTrue(other['dateAvailable'])
        self.assertEqual(other['adjacent'],[{'date':'2025-05-01','from':'JFK','to':'LAX','departureTime':'07:00'}])
        saved = facts.review(dict(query,id='saved',**{'from':'PVG','to':'HKG'}),AIRPORTS)
        self.assertNotIn('adjacent',saved)
        self.assertEqual(saved['review']['outcome'],'unverified')
        self.assertNotIn('suggestions',saved['review'])

    def test_adjacent_hints_are_not_returned_to_unauthenticated_clients(self):
        node = Node(self)
        query = dict(QUERY,date='2025-04-30')
        path = '/api/flights/lookup'
        self.assertEqual(node.call('POST',path,query).status,401)
        response = node.call('POST',path,query,node.local_token()).json()
        self.assertEqual(response['adjacent'][0]['date'],'2025-05-01')
        self.assertEqual(response['matches'],[])

    def test_explicit_time_zones_survive_lookup_and_are_reviewed_independently(self):
        source = self.output.parent / 'zoned.csv'
        source.write_text('date,flightNumber,from,to,departureTime,arrivalTime,arrivalDate,departureZone,arrivalZone\n'
                          '2025-05-01,AA1,JFK,LAX,07:00,10:20,2025-05-01,America/New_York,America/Los_Angeles\n')
        target = source.with_suffix('.db')
        facts.build(target, [source], 'Schedule')
        leg = dict(QUERY, id='one',flightNumber='AA1',**{'from':'JFK','to':'LAX'})
        with patch.dict(os.environ,AERION_FLIGHT_INDEX=str(target)):
            report = facts.review(leg,AIRPORTS)['review']
            self.assertEqual(report['suggestions'],dict(departureTime='07:00',arrivalTime='10:20',
                departureZone='America/New_York',arrivalZone='America/Los_Angeles'))
            report = facts.review(dict(leg,arrivalZone='America/New_York'),AIRPORTS)['review']
            self.assertEqual(report['conflicts'],['arrivalZone'])
            self.assertNotIn('suggestions',report)
        for bad in ['UTC+8', '+08:00', 'Earth/Missing']:
            with self.assertRaises(ValueError):
                facts.normalize(dict(leg, departureZone=bad), 'Schedule')
        original = facts.lookup(dict(QUERY,flightNumber='AA1'),AIRPORTS)['matches'][0]
        self.assertNotIn('departureZone',original)
        self.assertNotIn('arrivalZone',original)
