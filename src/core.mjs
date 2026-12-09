export const VERSION=1;
export const fields=['date','from','to','airline','aircraft','number','registration','note'];
export const blank=()=>({version:VERSION,flights:[],missions:[]});
const text=(v,max=120)=>typeof v==='string' ? v.trim().slice(0,max):'';
export function flight(input, airports) {
 if(!input||typeof input!=='object')throw Error('记录格式错误');
 const f=Object.fromEntries(fields.map(k=>[k,text(input[k],k==='note'?500:120)]));
 f.from=f.from.toUpperCase();f.to=f.to.toUpperCase();f.airline=f.airline.toUpperCase();f.aircraft=f.aircraft.toUpperCase();
 if(!/^\d{4}-\d{2}-\d{2}$/.test(f.date)||Number.isNaN(Date.parse(f.date))||new Date(f.date).toISOString().slice(0,10)!==f.date)throw Error('日期无效');
 if(f.airline&&!/^[A-Z0-9]{2,3}$/.test(f.airline))throw Error('航司代码应为 2–3 位字母或数字');
 if(f.aircraft&&!/^[A-Z0-9]{2,4}$/.test(f.aircraft))throw Error('机型代码应为 2–4 位字母或数字');
 if(!airports.has(f.from)||!airports.has(f.to)||f.from===f.to)throw Error('机场代码无效或相同');
 f.id=text(input.id,100)||globalThis.crypto?.randomUUID?.()||Math.random().toString(36).slice(2)+Date.now();
 return f;
}
export const key=f=>[f.date,f.from,f.to,f.number.toUpperCase(),f.airline,f.aircraft].join('|');
export function mergeFlights(old,rows,airports){
 const seen=new Set(old.map(key)),ids=new Set(old.map(x=>x.id)),accepted=[],errors=[];let duplicates=0;
 rows.forEach((r,i)=>{try{const f=flight(r,airports);if(seen.has(key(f))){duplicates++;return}if(ids.has(f.id))throw Error('重复 ID');seen.add(key(f));ids.add(f.id);accepted.push(f)}catch(e){errors.push({row:i+1,error:e.message})}});
 return {flights:[...old,...accepted],added:accepted.length,duplicates,errors};
}
export function parseCSV(raw){
 const rows=[];let row=[],v='',quoted=false,closed=false;
 for(let i=0;i<raw.length;i++){const c=raw[i];if(quoted){if(c==='"'){if(raw[i+1]==='"'){v+='"';i++}else{quoted=false;closed=true}}else v+=c}
 else if(c===','||c==='\n'||c==='\r'){row.push(v);v='';closed=false;if(c!==','){if(c==='\r'&&raw[i+1]==='\n')i++;if(row.some(Boolean))rows.push(row);row=[]}}
 else if(c==='"'&&!v&&!closed)quoted=true;else if(closed||c==='"')throw Error('CSV 引号格式错误');else v+=c}
 if(quoted)throw Error('CSV 引号未闭合');row.push(v);if(row.some(Boolean))rows.push(row);
 const head=rows.shift()?.map(x=>x.replace(/^\uFEFF/,'').trim());if(!head||new Set(head).size!==head.length||!['date','from','to'].every(k=>head.includes(k)))throw Error('CSV 必须包含 date,from,to');
 return rows.map(r=>{if(r.length!==head.length)throw Error('CSV 列数不一致');return Object.fromEntries(head.map((k,i)=>[k,r[i]]))});
}
export function toCSV(rows){return [fields.join(','),...rows.map(r=>fields.map(k=>'"'+String(r[k]??'').replace(/^[\s]*[=+@-]/,"'$&").replaceAll('"','""')+'"').join(','))].join('\r\n')}
const radians=x=>x*Math.PI/180,deg=x=>x*180/Math.PI;
function vector(a){let lat=radians(a[2]),lon=radians(a[3]);return [Math.cos(lat)*Math.cos(lon),Math.cos(lat)*Math.sin(lon),Math.sin(lat)]}
export function distance(a,b){const x=vector(a),y=vector(b);return 6371*Math.acos(Math.min(1,Math.max(-1,x.reduce((s,v,i)=>s+v*y[i],0))))}
export function arc(a,b,n=64){const x=vector(a),y=vector(b),w=distance(a,b)/6371;let segments=[[]];
 for(let i=0;i<=n;i++){let t=i/n,v;if(Math.abs(Math.sin(w))<1e-9){let axis=Math.abs(x[2])<.9?[0,0,1]:[0,1,0],z=[x[1]*axis[2]-x[2]*axis[1],x[2]*axis[0]-x[0]*axis[2],x[0]*axis[1]-x[1]*axis[0]],norm=Math.hypot(...z);v=x.map((k,j)=>k*Math.cos(w*t)+z[j]/norm*Math.sin(w*t))}else v=x.map((k,j)=>(k*Math.sin((1-t)*w)+y[j]*Math.sin(t*w))/Math.sin(w));
 let point=[deg(Math.atan2(v[1],v[0])),deg(Math.atan2(v[2],Math.hypot(v[0],v[1])))];let last=segments.at(-1).at(-1);if(last&&Math.abs(last[0]-point[0])>180){let edge=last[0]>0?180:-180,shift=point[0]+2*edge,lat=last[1]+(point[1]-last[1])*(edge-last[0])/(shift-last[0]);segments.at(-1).push([edge,lat]);segments.push([[-edge,lat]])}segments.at(-1).push(point)}
 return segments;
}
export function stats(f,airports){
 const unique=k=>new Set(f.map(x=>x[k]).filter(Boolean)).size;
 return {flights:f.length,airports:new Set(f.flatMap(x=>[x.from,x.to])).size,airlines:unique('airline'),aircraft:unique('aircraft'),km:Math.round(f.reduce((s,x)=>s+distance(airports.get(x.from),airports.get(x.to)),0))};
}
export function catalogue(f,k){const map=new Map();for(const x of f)if(x[k])map.set(x[k],(map.get(x[k])||0)+1);return [...map].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))}
export function publicProfile(f,airports){return {version:1,kind:'aerion-public',summary:stats(f,airports),airlines:catalogue(f,'airline'),aircraft:catalogue(f,'aircraft')}}
export const categories=['airports','airlines','aircraft','flights','airport'];
export function mission(input){const title=text(input.title,100),category=input.category,target=Number(input.target);if(!title||!categories.includes(category)||!Number.isInteger(target)||target<1||target>100000)throw Error('任务要求无效');const airport=text(input.airport,3).toUpperCase();if(category==='airport'&&(!/^[A-Z]{3}$/.test(airport)||target!==1))throw Error('机场任务需要有效代码');return {airport:category==='airport'?airport:undefined,id:text(input.id,100)||globalThis.crypto?.randomUUID?.()||String(Math.random()),title,category,target,runs:[],evidence:[],status:'active'}}
export function evidence(input){
 const claim=text(input?.claim,500),raw=text(input?.url,1500);let url;
 try{url=new URL(raw)}catch{throw Error('证据 URL 无效')}
 if(!claim||url.protocol!=='https:'||url.username||url.password)throw Error('需要研究摘要和 HTTPS 公开来源');
 const at=typeof input.at==='string'&&!Number.isNaN(Date.parse(input.at))?input.at:new Date().toISOString();
 return {claim,url:url.href,at,status:input.status==='user-verified'?'user-verified':'pending'};
}
export function addEvidence(m,input){const e=evidence(input);return {...m,evidence:[...(m.evidence||[]),e].slice(-100)}}
export function runMission(m,f,airports,now=new Date().toISOString()){
 const progress=m.category==='airport'?Number(f.some(x=>x.from===m.airport||x.to===m.airport)):stats(f,airports)[m.category],status=progress>=m.target?'completed':'active';
 return {...m,progress,status,runs:[...(m.runs||[]),{at:now,progress,status,source:'local flight ledger'}].slice(-50)};
}
export function restore(input,airports){if(input?.version!==1||!Array.isArray(input.flights)||!Array.isArray(input.missions))throw Error('不支持的存档版本');
 const r=mergeFlights([],input.flights,airports);if(r.errors.length||r.duplicates)throw Error('存档包含无效或重复记录');
 const ids=new Set();const missions=input.missions.map(x=>{const m=mission(x);if(m.category==='airport'&&!airports.has(m.airport))throw Error('任务机场不存在');if(ids.has(m.id))throw Error('重复任务 ID');ids.add(m.id);return {...m,evidence:Array.isArray(x.evidence)?x.evidence.slice(-100).map(evidence):[],runs:Array.isArray(x.runs)?x.runs.slice(-50).filter(z=>typeof z.at==='string'&&Number.isInteger(z.progress)&&z.progress>=0&&['active','completed'].includes(z.status)).map(z=>({at:z.at,progress:z.progress,status:z.status,source:'local flight ledger'})):[],progress:Number.isInteger(x.progress)?x.progress:0,status:x.status==='completed'?'completed':'active'}});
 return {version:1,flights:r.flights,missions};
}
