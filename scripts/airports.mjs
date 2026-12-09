import {readFile,writeFile,rename} from 'node:fs/promises';import {parseCSV} from '../src/core.mjs';
// OurAirports data uses different required header fields; prepend sentinel columns for generic parser.
const file=process.argv[2];if(!file)throw Error('Pass downloaded OurAirports airports.csv');
const {spawnSync}=await import('node:child_process');
const script='import csv,json,sys\nrows={}\nfor r in csv.DictReader(open(sys.argv[1],encoding="utf-8-sig",newline="")):\n c=r["iata_code"]\n if len(c)==3 and c.isalpha() and r["type"]!="closed":\n  try:\n   lat,lon=float(r["latitude_deg"]),float(r["longitude_deg"])\n   if -90<=lat<=90 and -180<=lon<=180: rows.setdefault(c,[c,r["name"],lat,lon,r["iso_country"]])\n  except ValueError: pass\nprint(json.dumps(sorted(rows.values())))';
const r=spawnSync('python3',['-c',script,file],{encoding:'utf8',maxBuffer:32*1024*1024});if(r.status!==0)throw Error(r.stderr);const rows=JSON.parse(r.stdout);if(rows.length<1000)throw Error('Reject incomplete airport snapshot');await writeFile('data/airports.json.tmp',JSON.stringify(rows));await rename('data/airports.json.tmp','data/airports.json');console.log('Airport snapshot:',rows.length);
