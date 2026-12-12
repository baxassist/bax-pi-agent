import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {ProjectOwner} from '../project-owner.js';
import {windowTitle} from '../project-commands.js';
import {registrationPaste} from '../registration.js';

test('archived pi is not selected by attach or restored by a different branch or executor; late requests do not change it',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'bax-owned-catalog-'));
  const config={agent:randomUUID(),install_id:randomUUID(),key_id:randomUUID(),url:'wss://test.invalid/agent'};
  let owner=new ProjectOwner(dir,config);t.after(async()=>{owner.close();await rm(dir,{recursive:true,force:true});});
  const A=randomUUID(),B=randomUUID(),route={branch:'original',executor:'fixture-a',turn:null};let a=owner.attach(A);
  owner.attach(B);owner.report(a,{...route,turn:'busy'});assert.equal(owner.archive(A,a,'first'),false);
  owner.report(a,route);const rid=randomUUID(),args=['archive',A,A];assert.equal(owner.rememberCommand(rid,args),'new');
  assert.equal(owner.archive(A,a,'first'),true);assert.equal(owner.list().selected,'');
  assert.equal(owner.select('',A),false);assert.equal(owner.select('',B),true);
  owner.close();owner=new ProjectOwner(dir,config);a=owner.attach(A);
  assert.equal(owner.list().selected,B);assert.equal(owner.rememberCommand(rid,args),'repeat');assert.equal(owner.rememberCommand(rid,['restore',A,B]),'conflict');
  assert.deepEqual(owner.archivePage('').map(x=>[x.session,x.title]),[[A,'first']]);
  for(const wrong of [{...route,executor:'other'},{...route,branch:'fork'},{...route,executor:null}]){owner.report(a,wrong);assert.equal(owner.select(B,A,true),false);}
  owner.report(a,route);assert.equal(owner.select('',A,true),false);assert.equal(owner.select(B,A,true),true);assert.equal(owner.archivePage('').length,0);
  const msg={client:randomUUID(),text:'task'};assert.equal(owner.enqueue(A,'next',msg),'queued');assert.equal(owner.archive(A,a,'first'),false);
  assert.ok(owner.claim(a,'next'));assert.equal(owner.archive(A,a,'first'),false,'unknown dispatch is not safe to archive');
});
test('only clean window names and intentional credential pastes qualify for a confirmation',()=>{
  const pair=`${randomUUID()}:${randomUUID()}:${'x'.repeat(43)} wss://fixture.invalid/agent`;
  assert.equal(windowTitle(' a '),'a');assert.equal(windowTitle('a\nb'),null);assert.equal(windowTitle('x'.repeat(101)),null);
  assert.equal(registrationPaste('продолжай'),undefined);assert.equal(registrationPaste('log: '+pair),null);
  assert.equal(registrationPaste(pair+' unexpected'),null);assert.equal(registrationPaste(pair.replace('wss:','ws:')),null);
  assert.deepEqual(registrationPaste('Подключи к Bax, пжлст:\n'+pair),registrationPaste(pair));assert.equal(registrationPaste(pair).url,'wss://fixture.invalid/agent');
});
