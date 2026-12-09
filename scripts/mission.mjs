import {readFile,writeFile,rename,open,unlink} from 'node:fs/promises';
import {restore,runMission} from '../src/core.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
const file=process.argv[2],flag=process.argv[3],interval=Number(process.argv[4]);
if(!file||(flag&&(flag!=='--interval'||!Number.isInteger(interval)||interval<60||interval>86400)))throw Error('Usage: npm run mission -- state.private.json [--interval seconds (60–86400)]');
const airports=new Map(JSON.parse(await readFile('data/airports.json')).map(a=>[a[0],a]));
let stopping=false;const controller=new AbortController();for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{stopping=true;controller.abort()});
async function run(){
 const lock=file+'.lock';let handle;let temp;
 try{handle=await open(lock,'wx',0o600);await handle.writeFile(String(process.pid));const state=restore(JSON.parse(await readFile(file)),airports);
 state.missions=state.missions.map(m=>runMission(m,state.flights,airports));
 temp=file+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(state,null,2),{mode:0o600,flag:'wx'});await rename(temp,file);temp=undefined;console.log(new Date().toISOString(),'Missions evaluated:',state.missions.length);
 }finally{if(temp)await unlink(temp).catch(()=>{});if(handle){await handle.close();await unlink(lock)}}
}
do{try{await run()}catch(e){console.error('Mission run failed:',e.code==='EEXIST'?'state lock already held':e.message);if(!flag)process.exitCode=1}if(!flag||stopping)break;try{await delay(interval*1000,undefined,{signal:controller.signal})}catch{break}}while(!stopping);
