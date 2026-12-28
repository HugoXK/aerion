import test from 'node:test';
import assert from 'node:assert/strict';
import {StateStore} from '../src/storage.mjs';
const memory=()=>{const map=new Map();return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v)}};
const validate=x=>{if(!x||!Number.isInteger(x.value))throw Error('invalid');return x};
test('stale tab cannot overwrite newer stored state',()=>{
 const storage=memory(),a=new StateStore(storage,'state',validate),b=new StateStore(storage,'state',validate);
 a.load();b.load();a.save({value:1});assert.throws(()=>b.save({value:2}),/另一个页面/);
 assert.equal(JSON.parse(storage.getItem('state')).value,1);
});
test('corrupt state recovers backup and preserves original',()=>{
 const storage=memory(),a=new StateStore(storage,'state',validate);
 a.load();a.save({value:1});a.save({value:2});storage.setItem('state','broken');
 assert.throws(()=>a.load());assert.equal(a.recover().value,1);
 assert.equal(storage.getItem('state.recovery-original'),'broken');
});
test('quota error on backup never destroys primary',()=>{
 const storage=memory(),a=new StateStore(storage,'state',validate);
 a.load();a.save({value:1});const set=storage.setItem;
 storage.setItem=(k,v)=>{if(k.endsWith('.previous'))throw Error('quota');set(k,v)};
 assert.throws(()=>a.save({value:2}),/quota/);assert.equal(JSON.parse(storage.getItem('state')).value,1);
});
test('previous backup never retains personal memory or entity facts after clear',()=>{
 const storage=memory(),a=new StateStore(storage,'archive',validate);
 a.load();
 a.save({value:1,memory:[{id:'m1',kind:'budget',value:'SECRET-BUDGET'}],entityFacts:[{id:'f1',entity:'QT'}]});
 a.save({value:2,memory:[],entityFacts:[]});
 const raw=storage.getItem('archive.previous');
 assert.equal(raw.includes('SECRET-BUDGET'),false);
 assert.deepEqual(JSON.parse(raw).memory,[]);
 assert.deepEqual(JSON.parse(raw).entityFacts,[]);
 assert.equal(JSON.parse(storage.getItem('archive')).value,2);
});
