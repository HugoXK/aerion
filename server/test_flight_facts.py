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

    def test_lookup_is_scoped_read_only_and_rejects_forged_evidence(self):
        node = Node(self)
        token = node.local_token()
        path = '/api/flights/lookup'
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
