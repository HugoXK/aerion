"""Publish a complete local flight feed without changing the running node."""
import argparse
import contextlib
import csv
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import zipfile

import flight_facts


class ReleaseError(ValueError):
    """Operator-facing errors with no feed rows or file contents."""


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def unique_fields(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'duplicate manifest field')
    return result


def inventory(manifest):
    with manifest.open('rb') as stream:
        raw = stream.read(1024 * 1024 + 1)
    require(len(raw) <= 1024 * 1024, 'manifest too large')
    data = json.loads(raw, object_pairs_hook=unique_fields)
    required = {'generation', 'rows', 'first', 'last', 'files'}
    require(isinstance(data, dict) and required <= data.keys() <= required | {'source', 'fleet'}, 'manifest fields')
    for key in ('generation', 'rows'):
        require(type(data[key]) is int and 0 < data[key] < 2**63, 'invalid count or generation')
    require(flight_facts.day(data['first']) <= flight_facts.day(data['last']), 'invalid dates')
    require(isinstance(data['files'], dict) and data['files'], 'no files')
    if 'source' in data:
        require(isinstance(data['source'], str) and data['source'].strip(), 'invalid source')
    if 'fleet' in data:
        fleet = data['fleet']
        require(isinstance(fleet, dict) and set(fleet) == {'file', 'source'}
                and isinstance(fleet['file'], str) and fleet['file'].endswith('.csv')
                and fleet['file'] in data['files'] and isinstance(fleet['source'], str)
                and fleet['source'].strip(), 'invalid fleet')
    for name, digest in data['files'].items():
        require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.(csv|zip)', name)
                and isinstance(digest, str) and re.fullmatch('[0-9a-f]{64}', digest), 'invalid file entry')
    return data, hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def stage(directory, work, files):
    # Build only from the bytes we verified, even if an importer changes a source.
    for name, expected in files.items():
        source = directory / name
        require(not source.is_symlink() and source.is_file(), 'missing or unsafe input')
        digest = hashlib.sha256()
        with source.open('rb') as src, (work / name).open('xb') as dst:
            while chunk := src.read(1024 * 1024):
                digest.update(chunk)
                dst.write(chunk)
        require(digest.hexdigest() == expected, 'input checksum mismatch')


def check_database(cx):
    require(cx.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'database integrity check failed')
    return cx.execute('SELECT count(*),min(date),max(date) FROM facts').fetchone()


def metadata(path, verify=False):
    if not path.exists():
        return None
    with flight_facts.open_index(path) as cx:
        cx.row_factory = sqlite3.Row
        row = dict(cx.execute('SELECT * FROM flight_release').fetchone())
        cx.row_factory = None
        if verify:
            require(check_database(cx) == (row['rows'], row['first'], row['last']), 'release mismatch')
        return row


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def replace_link(source, dest, work):
    link = work / 'pending'
    os.link(source, link)
    os.replace(link, dest)
    sync_directory(dest.parent)


def refresh(directory, manifest=None, rollback=False):
    directory.mkdir(parents=True, exist_ok=True)
    current, previous, rejected = (directory / (name + '.sqlite') for name in ('current', 'previous', 'rejected'))
    with contextlib.ExitStack() as stack:
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        stack.callback(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for path in (current, previous, rejected):
            require(not path.is_symlink() and (not path.exists() or path.is_file()), 'unsafe release path')
        active = metadata(current)
        if not manifest and not rollback:
            require(active, 'no active release')
            return dict(active, status='active')
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=directory)))
        if rollback:
            backup = metadata(previous, verify=True)
            require(active and backup and backup['generation'] < active['generation'], 'no earlier release')
            replace_link(current, rejected, work)
            replace_link(previous, current, work)
            return dict(backup, status='rolled_back')
        data, digest = inventory(manifest)
        if active and digest == active['digest']:
            return dict(active, status='unchanged')
        for old in (active, metadata(rejected)):
            require(not old or data['generation'] > old['generation'], 'generation must increase')
        stage(manifest.parent, work, data['files'])
        fleet = data.get('fleet', {})
        inputs = [work / name for name in data['files'] if name != fleet.get('file')]
        candidate = work / 'release.sqlite'
        flight_facts.build(candidate, inputs, data.get('source'), work / fleet['file'] if fleet else None,
                           fleet.get('source'))
        with contextlib.closing(sqlite3.connect(candidate, uri=True)) as cx:
            require(check_database(cx) == (data['rows'], data['first'], data['last']), 'unexpected coverage')
            if active:
                cx.execute('ATTACH DATABASE ? AS old', (current.resolve().as_uri() + '?mode=ro',))
                missing = cx.execute('SELECT date FROM old.facts EXCEPT SELECT date FROM main.facts LIMIT 1')
                require(missing.fetchone() is None, 'existing service date missing')
            cx.execute('CREATE TABLE flight_release(generation INTEGER,digest TEXT,rows INTEGER,first TEXT,last TEXT)')
            cx.execute('INSERT INTO flight_release VALUES (?,?,?,?,?)',
                       (data['generation'], digest, data['rows'], data['first'], data['last']))
            cx.commit()
        release = metadata(candidate)
        candidate.chmod(0o440)
        with candidate.open('rb') as stream:
            os.fsync(stream.fileno())
        saved = work / 'saved'
        if active:
            if previous.exists():
                os.link(previous, saved)
            replace_link(current, previous, work)
        try:
            os.replace(candidate, current)
        except OSError:
            if saved.exists():
                os.replace(saved, previous)
            raise
        sync_directory(directory)
        return dict(release, status='published')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument('--manifest', type=Path)
    actions.add_argument('--rollback', action='store_true')
    actions.add_argument('--status', action='store_true')
    args = parser.parse_args()
    try:
        result = refresh(args.directory, args.manifest, args.rollback)
    except ReleaseError as error:
        parser.exit(1, 'Flight update failed: %s\n' % error)
    except BlockingIOError:
        parser.exit(1, 'Another flight update is running\n')
    except (ValueError, OSError, TypeError, KeyError, sqlite3.Error, csv.Error, zipfile.BadZipFile) as error:
        parser.exit(1, 'Flight update failed (%s)\n' % type(error).__name__)
    print(json.dumps(result, sort_keys=True))
