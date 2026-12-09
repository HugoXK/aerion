import {readFile,writeFile,rename} from 'node:fs/promises';import {restore,runMission} from '../src/core.mjs';
const file=process.argv[2];if(!file)throw Error('Usage: npm run mission -- state.private.json');
const airports=new Map(JSON.parse(await readFile('data/airports.json')).map(a=>[a[0],a])),state=restore(JSON.parse(await readFile(file)),airports);state.missions=state.missions.map(m=>runMission(m,state.flights,airports));const temp=file+'.tmp';await writeFile(temp,JSON.stringify(state,null,2),{mode:0o600});await rename(temp,file);console.log('Missions evaluated:',state.missions.length);
