import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {flight,mergeFlights,parseCSV,toCSV,arc,distance,stats,mission,runMission,restore,blank,isFlown,isConfirmed,airlineCodesOf,aircraftOf,equipmentChanged,matchesEntity} from '../src/core.mjs';import {buildSnapshot} from '../src/profile.mjs';
const airports=new Map(JSON.parse(readFileSync('data/airports.json')).map(x=>[x[0],x]));const row={date:'2025-01-01',from:'pvg',to:'SFO',airline:'MU',aircraft:'B789',number:'MU1',registration:'private',note:'secret'};
test('validate and normalize',()=>{assert.equal(flight(row,airports).from,'PVG');for(const date of ['2025-02-30','bad','2025-13-01'])assert.throws(()=>flight({...row,date},airports));assert.throws(()=>flight({...row,to:'ZZZZ'},airports));assert.throws(()=>flight({...row,to:'PVG'},airports))});
test('import deduplicates and reports bad rows',()=>{const r=mergeFlights([], [row,row,{...row,to:'ZZZZ'}],airports);assert.equal(r.added,1);assert.equal(r.duplicates,1);assert.equal(r.errors[0].row,3)});
test('CSV quoted multiline and formula escaping',()=>{const x=parseCSV('date,from,to,note\r\n2025-01-01,PVG,SFO,"a,b\n""quote"""');assert.equal(x[0].note,'a,b\n"quote"');assert.match(toCSV([{...row,note:'=1+2'}]),/"'=1\+2"/);assert.throws(()=>parseCSV('date,from,to\na,b'));assert.throws(()=>parseCSV('date,from,to\na,b,"c'))});
test('Pacific arc crosses antimeridian without long jumps',()=>{const a=airports.get('PVG'),b=airports.get('SFO');assert.ok(distance(a,b)>9000&&distance(a,b)<11000);const seg=arc(a,b);assert.equal(seg.length,2);for(const line of seg)for(let i=1;i<line.length;i++)assert.ok(Math.abs(line[i][0]-line[i-1][0])<=180)});
test('aggregate profile does not leak personal fields',()=>{const f=flight(row,airports);const p=buildSnapshot([f],airports,{now:'2026-01-01T00:00:00.000Z'});assert.equal(p.aggregates.flights,1);assert.equal(p.aggregates.airports,2);assert.deepEqual(p.airlines,[['MU',1]]);for(const x of ['secret','private','MU1','PVG','2025-01-01'])assert.ok(!JSON.stringify(p).includes(x));assert.equal(stats([],airports).km,0)});
test('mission evidence, completion, bounded history',()=>{let m=mission({title:'Collect 2 airports',category:'airports',target:2});for(let i=0;i<55;i++)m=runMission(m,[flight(row,airports)],airports,'2025-02-01T00:00:00Z');assert.equal(m.status,'completed');assert.equal(m.runs.length,50);assert.equal(m.progress,2);assert.throws(()=>mission({title:'bad',category:'other',target:2}))});
test('restore rejects malformed, duplicate and unsupported data',()=>{const f=flight(row,airports);assert.deepEqual(restore({...blank(),flights:[f]},airports).flights,[f]);assert.throws(()=>restore({...blank(),flights:[f,f]},airports));assert.throws(()=>restore({...blank(),version:3},airports));assert.throws(()=>restore({version:1,flights:[]},airports))});
test('discovery suggestions exclude visited airports and report distances only',async()=>{const {gaps,aircraftFamilies,passport}=await import('../src/discovery.mjs');const f=flight(row,airports);const result=gaps([f],airports,'PVG',2500);assert.ok(result.length);assert.ok(result.every(x=>x.code!=='PVG'&&x.code!=='SFO'&&x.km<=2500&&!('flight' in x)));assert.equal(aircraftFamilies([f])[0][0],'Boeing / 787');assert.equal(passport([f],airports)[0].flights,1)});
test('airport-specific goal is evaluated on its exact airport',()=>{const f=flight(row,airports);const a=mission({title:'Research PVG',category:'airport',airport:'PVG',target:1}),b=mission({title:'Research JFK',category:'airport',airport:'JFK',target:1});assert.equal(runMission(a,[f],airports).status,'completed');assert.equal(runMission(b,[f],airports).status,'active');assert.throws(()=>mission({title:'bad',category:'airport',airport:'PVG',target:2}))});
test('research evidence requires HTTPS and never claims automatic verification',async()=>{const {addEvidence}=await import('../src/core.mjs');const m=mission({title:'Research',category:'airports',target:2});const next=addEvidence(m,{claim:'User note',url:'https://example.org/source'});assert.equal(next.evidence[0].status,'pending');assert.equal(restore({...blank(),missions:[next]},airports).missions[0].evidence[0].claim,'User note');assert.throws(()=>addEvidence(m,{claim:'bad',url:'javascript:alert(1)'}));assert.equal(addEvidence(m,{claim:'checked',url:'https://example.org/source',status:'user-verified'}).evidence[0].status,'user-verified')});

test('confirmed, airline, aircraft and equipment semantics stay shared',()=>{
 const planned=flight({...row,status:'scheduled'},airports);
 const pending=flight({...row,status:'unknown'},airports);
 const flown=flight({...row,status:'flown',operatingCarrier:'MU',aircraftPlanned:'B77W'},airports);
 const diverted=flight({...row,status:'diverted'},airports);
 assert.equal(isFlown(planned),false);assert.equal(isFlown(pending),true);
 assert.equal(isConfirmed(pending),false);assert.equal(isConfirmed(flown),true);assert.equal(isConfirmed(diverted),true);
 assert.deepEqual(airlineCodesOf(flown),['MU']);
 assert.equal(aircraftOf(flown),'B789');
 assert.equal(equipmentChanged(flown),true);
 assert.equal(equipmentChanged(flight({...row,status:'flown'},airports)),false);
 assert.equal(matchesEntity(flown,'airport','PVG'),true);
 assert.equal(matchesEntity(flown,'airport','SFO'),true);
 assert.equal(matchesEntity(flown,'airport','JFK'),false);
 assert.equal(matchesEntity(flown,'aircraft','B789'),true);
 assert.equal(matchesEntity(flown,'aircraft','B77W'),false);
 assert.equal(matchesEntity(flown,'airline','MU'),true);
});
test('marketing and operating carriers both count as the experienced airline',()=>{
 const codeshare=flight({...row,status:'flown',airline:'MU',operatingCarrier:'FM'},airports);
 assert.deepEqual(airlineCodesOf(codeshare),['MU','FM']);
 assert.equal(matchesEntity(codeshare,'airline','FM'),true);
 const same=flight({...row,status:'flown',airline:'MU',operatingCarrier:'MU'},airports);
 assert.deepEqual(airlineCodesOf(same),['MU']);
});
