import test from 'node:test';
import assert from 'node:assert/strict';
import { draftFields, draftInbox, existingLeg, duplicateReview } from '../src/next/flight-drafts.mjs';

test('a partial draft keeps editor values but never supplies identity, evidence or confirmed travel', () => {
  assert.deepEqual(draftFields({flightNumber:'AA1',seat:'4A',id:'forged',experience:'evidenced',status:'flown'}),
    {flightNumber:'AA1',seat:'4A',status:'unknown'});
  assert.throws(() => draftFields({date:'2026-01-01',status:'scheduled'}), /empty/);
  assert.throws(() => draftFields({note:'x'.repeat(501)}), /oversize/);
  assert.throws(() => draftInbox('viewer', {}), /unsupported/);
});

test('workspace drafts survive route changes in memory only and reject stale deletion', async () => {
  const workspace = {};
  const inbox = draftInbox('workspace', workspace);
  const first = await inbox.save({flightNumber:'MU5101'});
  const second = await draftInbox('workspace', workspace).save({flightNumber:'MU5102'}, first);
  assert.deepEqual(await draftInbox('workspace', {}).list(), []);
  await assert.rejects(inbox.remove(first), /stale/);
  await assert.rejects(inbox.save(first.fields, first), /stale/);
  assert.deepEqual(await inbox.list(), [second]);
  await inbox.remove(second);
  assert.deepEqual(await inbox.list(), []);
});

test('draft review catches padded duplicate numbers without blocking other segments', () => {
  const leg = {date:'2026-01-01',from:'PVG',to:'HKG',flightNumber:'CX367'};
  assert.equal(existingLeg({...leg,flightNumber:'cx 0367'},[leg]),leg);
  assert.equal(existingLeg({...leg,to:'JFK'},[leg]),undefined);
  assert.equal(existingLeg({...leg,date:'2026-01-02'},[leg]),undefined);
});

test('duplicate review excludes identity and facts and never picks between matches', () => {
  const original = { id:'a', date:'2026-01-01', from:'PVG', to:'HKG', flightNumber:'CX367', seat:'3A', status:'scheduled' };
  const incoming = {...original, flightNumber:'cx 0367', seat:'3C', status:'flown', marketingCarrier:'CX',
    note:'   ', experience:'confirmed', revision:'12', registration:'N12345'};
  assert.deepEqual(duplicateReview(incoming,[original]), {original,changes:['seat','registration']});
  assert.deepEqual(duplicateReview(incoming,[original,{...original,id:'b'}]), {ambiguous:true});
  assert.equal(duplicateReview({...incoming,to:'CAN'},[original]),undefined);
  assert.equal(duplicateReview({...incoming,flightNumber:''},[original]),undefined);
  assert.equal(duplicateReview({...incoming,flightNumber:''},[{...original,flightNumber:''}]).original.id,'a');
});
