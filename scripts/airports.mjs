import {readFile,writeFile,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
// Parse their CSV with Python standard library.
const file=process.argv[2];if(!file)throw Error('Pass downloaded OurAirports airports.csv');
const {spawnSync}=await import('node:child_process');
const script='import csv,json,sys\nrows={}\nfor r in csv.DictReader(open(sys.argv[1],encoding="utf-8-sig",newline="")):\n c=r["iata_code"]\n if len(c)==3 and c.isascii() and c.isalpha() and c.isupper() and r["type"]!="closed":\n  try:\n   lat,lon=float(r["latitude_deg"]),float(r["longitude_deg"])\n   if -90<=lat<=90 and -180<=lon<=180: rows.setdefault(c,[c,r["name"],lat,lon,r["iso_country"],r["type"]])\n  except ValueError: pass\nprint(json.dumps(sorted(rows.values())))';
const r=spawnSync('python3',['-c',script,file],{encoding:'utf8',maxBuffer:32*1024*1024});if(r.status!==0)throw Error(r.stderr);const rows=JSON.parse(r.stdout);if(rows.length<1000)throw Error('Reject incomplete airport snapshot');await writeFile('data/airports.json.tmp',JSON.stringify(rows));await rename('data/airports.json.tmp','data/airports.json');console.log('Airport snapshot:',rows.length);

const metadata={source:'https://davidmegginson.github.io/ourairports-data/airports.csv',terms:'https://ourairports.com/data/',license:'Public domain',retrieved:new Date().toISOString().slice(0,10),sha256:createHash('sha256').update(await readFile(file)).digest('hex'),records:rows.length,transform:'IATA code present, uppercase ASCII 3-letter, airport not closed, coordinates in range, first occurrence per code.'};await writeFile('data/airports.metadata.json.tmp',JSON.stringify(metadata,null,2)+'\n');await rename('data/airports.metadata.json.tmp','data/airports.metadata.json');
