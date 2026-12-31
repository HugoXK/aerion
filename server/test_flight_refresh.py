import fcntl
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import flight_facts as facts
from flight_refresh import refresh


class RefreshTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dest = self.root / 'published'
        self.db = self.dest / 'current.sqlite'
        self.manifest = self.root / 'feed.json'
        self.feed = self.root / 'airline.csv'
        env = patch.dict(os.environ, AERION_FLIGHT_INDEX=str(self.db))
        env.start()
        self.addCleanup(env.stop)
        self.publish(1)

    def prepare(self, generation, days=(1,2,3)):
        self.feed.write_text('date,flightNumber,from,to,operation,registration\n' + ''.join(
            '2025-05-%02d,AA1,JFK,LAX,operated,N10%d\n' % (d, generation) for d in days))
        return dict(generation=generation, rows=len(days), first='2025-05-01', last='2025-05-03',
                    files={self.feed.name: hashlib.sha256(self.feed.read_bytes()).hexdigest()}, source='Operator')

    def apply(self, data):
        self.manifest.write_text(json.dumps(data))
        return refresh(self.dest, self.manifest)

    def publish(self, generation):
        return self.apply(self.prepare(generation))

    def registration(self):
        return facts.lookup({'date':'2025-05-01','flightNumber':'AA1'}, {'JFK','LAX'})['matches'][0]['registration']

    def test_readers_keep_their_snapshot_and_a_rollback_cannot_reinstall_a_bad_feed(self):
        inode = self.db.stat().st_ino
        self.assertEqual(self.publish(1)['status'], 'unchanged')
        self.assertEqual(self.db.stat().st_ino, inode)
        with facts.open_index(self.db) as old:
            self.assertEqual(self.publish(2)['status'], 'published')
            self.assertEqual(old.execute('SELECT registration FROM facts LIMIT 1').fetchone()[0], 'N101')
            self.assertEqual(self.registration(), 'N102')
        self.assertEqual(refresh(self.dest, rollback=True)['generation'], 1)
        with self.assertRaises(ValueError):
            self.publish(2)
        self.assertEqual(self.registration(), 'N101')
        self.publish(3)
        self.assertEqual(refresh(self.dest)['rows'], 3)
        self.assertEqual(self.registration(), 'N103')

    def test_rejects_truncation_unsafe_paths_and_missing_interior_dates(self):
        original = self.db.stat().st_ino
        data = self.prepare(2)
        for changes in ({'generation':1}, {'rows':30}, {'first':'2025-04-30'},
                        {'files':{'../airline.csv':'0'*64}}, {'files':{'airline.csv':'1'*64}}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.apply(dict(data, **changes))
        with self.assertRaisesRegex(ValueError, 'service date'):
            self.apply(self.prepare(2,(1,3)))
        self.feed.unlink()
        self.feed.symlink_to(self.db)
        with self.assertRaises(ValueError):
            self.apply(data)
        self.assertEqual(self.db.stat().st_ino,original)
        self.assertEqual(self.registration(),'N101')

    def test_lock_and_failed_publication_leave_active_readable(self):
        fd = os.open(self.dest, os.O_DIRECTORY | os.O_RDONLY)
        try:
            fcntl.flock(fd,fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.publish(2)
        finally:
            os.close(fd)
        replace = os.replace
        def fail(source, dest):
            if dest == self.db:
                raise OSError('publication interrupted')
            return replace(source,dest)
        with patch('flight_refresh.os.replace',fail), self.assertRaises(OSError):
            self.publish(2)
        self.assertEqual(self.registration(),'N101')
        self.assertEqual(self.publish(2)['generation'],2)

    def test_dated_fleet_is_part_of_the_verified_release(self):
        data = self.prepare(2)
        fleet = self.root / 'fleet.csv'
        fleet.write_text('registration,aircraftType,validFrom,validThrough\nN102,A321,2025-05-01,2025-05-01\n')
        data['fleet'] = {'file':fleet.name,'source':'Fleet'}
        data['files'][fleet.name] = hashlib.sha256(fleet.read_bytes()).hexdigest()
        self.apply(data)
        with facts.open_index(self.db) as cx:
            self.assertEqual(cx.execute('SELECT aircraftActual FROM facts ORDER BY date').fetchall(),
                             [('A321',),('',),('',)])

    def test_failed_third_release_preserves_the_first_as_rollback(self):
        self.publish(2)
        replace = os.replace
        def fail(source, dest):
            if dest == self.db:
                raise OSError('interrupted')
            return replace(source, dest)
        with patch('flight_refresh.os.replace', fail), self.assertRaises(OSError):
            self.publish(3)
        self.assertEqual(self.registration(),'N102')
        refresh(self.dest, rollback=True)
        self.assertEqual(self.registration(),'N101')

    def test_duplicate_keys_and_unmanaged_databases_are_refused(self):
        self.manifest.write_text('{"generation":1,"generation":2}')
        with self.assertRaisesRegex(ValueError,'duplicate'):
            refresh(self.dest,self.manifest)
        self.assertEqual(self.registration(),'N101')
        import sqlite3
        unmanaged = self.root / 'other'
        unmanaged.mkdir()
        database = unmanaged / 'current.sqlite'
        database.write_bytes(b'not an index')
        self.manifest.write_text(json.dumps(self.prepare(3)))
        with self.assertRaises(sqlite3.DatabaseError):
            refresh(unmanaged,self.manifest)
        self.assertEqual(database.read_bytes(),b'not an index')

    def test_bts_month_and_operator_csv_can_ship_together(self):
        import zipfile
        data = self.prepare(2)
        package = self.root / 'monthly.zip'
        with zipfile.ZipFile(package,'w') as z:
            z.writestr('bts.csv','FlightDate,IATA_CODE_Reporting_Airline,Flight_Number_Reporting_Airline,'
                       'Origin,Dest,CRSDepTime,CRSArrTime,DepTime,ArrTime,WheelsOff,Cancelled,Diverted,Tail_Number\n'
                       '2025-05-01,AA,1,JFK,LAX,0700,1020,0657,0954,0722,0,0,N117AN\n')
        data['files'][package.name] = hashlib.sha256(package.read_bytes()).hexdigest()
        data['rows'] += 1
        self.assertEqual(self.apply(data)['rows'], 4)
        matches = facts.lookup({'date':'2025-05-01','flightNumber':'AA1'}, {'JFK','LAX'})['matches']
        self.assertEqual({m['registration'] for m in matches},{'N117AN','N102'})
