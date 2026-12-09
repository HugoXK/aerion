import {distance,catalogue} from './core.mjs';
// Illustrative catalogue, not a comprehensive ICAO type-designator registry.
export const types={
 A319:['Airbus','A320','A319'],A320:['Airbus','A320','A320'],A321:['Airbus','A320','A321'],A20N:['Airbus','A320neo','A320neo'],A21N:['Airbus','A320neo','A321neo'],A332:['Airbus','A330','A330-200'],A333:['Airbus','A330','A330-300'],A339:['Airbus','A330neo','A330-900'],A359:['Airbus','A350','A350-900'],A35K:['Airbus','A350','A350-1000'],A388:['Airbus','A380','A380-800'],BCS1:['Airbus','A220','A220-100'],BCS3:['Airbus','A220','A220-300'],
 B738:['Boeing','737 NG','737-800'],B739:['Boeing','737 NG','737-900'],B38M:['Boeing','737 MAX','737 MAX 8'],B39M:['Boeing','737 MAX','737 MAX 9'],B744:['Boeing','747','747-400'],B748:['Boeing','747','747-8'],B763:['Boeing','767','767-300'],B772:['Boeing','777','777-200'],B77W:['Boeing','777','777-300ER'],B788:['Boeing','787','787-8'],B789:['Boeing','787','787-9'],B78X:['Boeing','787','787-10'],
 C919:['COMAC','C919','C919'],E190:['Embraer','E-Jet','E190'],E195:['Embraer','E-Jet','E195'],E290:['Embraer','E2','E190-E2'],E295:['Embraer','E2','E195-E2']};
export const carriers={CA:'Air China',MU:'China Eastern',CZ:'China Southern',HU:'Hainan Airlines',MF:'XiamenAir',ZH:'Shenzhen Airlines',CX:'Cathay Pacific',SQ:'Singapore Airlines',NH:'ANA',JL:'Japan Airlines',KE:'Korean Air',BR:'EVA Air',UA:'United Airlines',AA:'American Airlines',DL:'Delta Air Lines',AS:'Alaska Airlines',AC:'Air Canada',BA:'British Airways',LH:'Lufthansa',AF:'Air France',KL:'KLM',EK:'Emirates',QR:'Qatar Airways',TK:'Turkish Airlines',QF:'Qantas',NZ:'Air New Zealand'};
export function aircraftFamilies(f){const result=new Map();for(const [code,n] of catalogue(f,'aircraft')){const [maker,family,model]=types[code]||['Unknown','未归类',code];const k=maker+' / '+family;if(!result.has(k))result.set(k,[]);result.get(k).push({code,model,n})}return [...result]}
export function gaps(f,airports,anchor,maxKm=2500,limit=8){
 const origin=airports.get(anchor);if(!origin)throw Error('请选择有效机场');
 if(!Number.isFinite(maxKm)||maxKm<100||maxKm>20000)throw Error('距离范围无效');
 const visited=new Set(f.flatMap(x=>[x.from,x.to]));
 return [...airports.values()].filter(a=>a[0]!==anchor&&!visited.has(a[0])&&(!a[5]||['large_airport','medium_airport'].includes(a[5]))).map(a=>({code:a[0],name:a[1],country:a[4],km:Math.round(distance(origin,a))})).filter(a=>a.km<=maxKm).sort((a,b)=>a.km-b.km||a.code.localeCompare(b.code)).slice(0,limit)
}
export function passport(f,airports){const years=new Map();for(const x of f){const year=x.date.slice(0,4);if(!years.has(year))years.set(year,[]);years.get(year).push(x)}return [...years].sort((a,b)=>b[0].localeCompare(a[0])).map(([year,rows])=>({year,flights:rows.length,km:Math.round(rows.reduce((s,x)=>s+distance(airports.get(x.from),airports.get(x.to)),0)),countries:new Set(rows.flatMap(x=>[airports.get(x.from)[4],airports.get(x.to)[4]])).size,aircraft:catalogue(rows,'aircraft')[0]?.[0]||'—'}))}
