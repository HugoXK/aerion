import {auditEntry} from '../core.mjs';

export function auditChanges(previous,next){
 const at=new Date().toISOString(),entries=[],before=new Map((previous.flights||[]).map(f=>[f.id,f])),after=new Map((next.flights||[]).map(f=>[f.id,f]));
 const record=(kind,id,item)=>{const base=item?.source?.ref?(String(item.source.ref)+':'+id).slice(0,200):id;entries.push(auditEntry(kind,base,at))};
 for(const [id,item] of after){
  if(!before.has(id))record(item.source?.kind==='import'?'ledger.import':'ledger.add',id,item);
  else if(JSON.stringify(before.get(id))!==JSON.stringify(item))record(item.source?.kind==='import'?'ledger.import':'ledger.update',id,item);
 }
 for(const id of before.keys())if(!after.has(id))entries.push(auditEntry('ledger.delete',id,at));
 const oldMissions=new Map((previous.missions||[]).map(m=>[m.id,m])),newMissions=new Map((next.missions||[]).map(m=>[m.id,m]));
 const stable=m=>JSON.stringify({...m,runs:undefined,progress:undefined,status:undefined});
 for(const [id,m] of newMissions){
  if(!oldMissions.has(id))entries.push(auditEntry('mission.add',id,at));
  else if(stable(oldMissions.get(id))!==stable(m))entries.push(auditEntry('mission.update',id,at));
 }
 for(const id of oldMissions.keys())if(!newMissions.has(id))entries.push(auditEntry('mission.delete',id,at));
 // A wish is an intention, so the audit records that it was written or removed —
 // never that anything was experienced.
 const oldWishes=new Map((previous.wishes||[]).map(w=>[w.id,w])),newWishes=new Map((next.wishes||[]).map(w=>[w.id,w]));
 for(const id of newWishes.keys())if(!oldWishes.has(id))entries.push(auditEntry('wish.add',id,at));
 for(const id of oldWishes.keys())if(!newWishes.has(id))entries.push(auditEntry('wish.delete',id,at));
 // A draft records that a memory was written, changed or dropped. It never
 // records that anything was experienced: a draft is not a leg.
 const oldDrafts=new Map((previous.drafts||[]).map(d=>[d.id,d])),newDrafts=new Map((next.drafts||[]).map(d=>[d.id,d]));
 const memory=d=>JSON.stringify({...d,updatedAt:undefined});
 for(const [id,d] of newDrafts){
  if(!oldDrafts.has(id))entries.push(auditEntry('draft.add',id,at));
  else if(memory(oldDrafts.get(id))!==memory(d))entries.push(auditEntry('draft.update',id,at));
 }
 for(const id of oldDrafts.keys())if(!newDrafts.has(id))entries.push(auditEntry('draft.delete',id,at));
 const base=Array.isArray(next.audit)?next.audit:(previous.audit||[]);
 return entries.length?[...base,...entries].slice(-1000):base;
}
