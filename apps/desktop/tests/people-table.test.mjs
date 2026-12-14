import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace} from '../src/workspace/domain.ts';
const fields={name:'验收人员',role:'研发',department:'测试组',email:'',active:true};
const who={userId:'site-user-a',email:'member@example.test'},at='2026-10-26T08:00:00.000Z';
const save=(data,payload,identity)=>mutateWorkspace(data,'save_person',payload,'验收',at,identity).data;
const setup=()=>save(emptyWorkspace(),fields);

test('person insertion preserves order and rejects invalid or update-only anchors',()=>{
  let data=setup();const a=data.people[0];data=save(data,{...fields,name:'末项',active:false});const b=data.people[1];
  data=save(data,{...fields,name:'插入',afterPersonId:a.id});assert.deepEqual(data.people.map(p=>p.name),['验收人员','插入','末项']);assert.deepEqual(data.people[0],a);assert.deepEqual(data.people[2],b);
  assert(!('afterPersonId' in data.people[1]));
  assert.throws(()=>save(data,{...a,afterPersonId:b.id}),/仅用于新建/);
  assert.throws(()=>save(data,{...fields,afterPersonId:crypto.randomUUID()}),/插入位置不存在/);
  data=save(data,{...fields,name:'停用项下新增',afterPersonId:b.id});assert.equal(data.people.at(-1).name,'停用项下新增');
});

test('planned account email is normalized, separate from contact, unique and never auto-linked',()=>{
  let data=save(emptyWorkspace(),{...fields,email:'contact@example.test',accountEmail:'  Member@Example.test  ',accountUserId:'forged',accountLinkedAt:at});
  assert.equal(data.people[0].accountEmail,who.email);assert.equal(data.people[0].email,'contact@example.test');assert.equal(data.people[0].accountUserId,'');assert.equal(data.people[0].accountLinkedAt,'');
  assert.throws(()=>save(data,{...fields,name:'重复预留',accountEmail:'MEMBER@example.test'}),/账号邮箱已关联或预留/);
  assert.throws(()=>save(data,{...fields,email:'CONTACT@example.test'}),/邮箱已登记/);
  assert.throws(()=>save(data,{...fields,accountEmail:'invalid-account'}));
  assert(!('accountAction' in data.people[0]));
});

test('only server identity links an account; mismatched login and duplicate stable IDs are rejected',()=>{
  let data=setup();const original=structuredClone(data),person=data.people[0];
  assert.throws(()=>save(data,{...person,accountAction:'link_current'}),/先登录/);
  assert.throws(()=>save(data,{...person,accountEmail:'other@example.test',accountAction:'link_current'},who),/不一致/);
  assert.deepEqual(data,original);
  data=save(data,{...person,accountEmail:who.email,accountAction:'link_current',accountUserId:'forged',accountLinkedAt:'forged'},who);
  assert.deepEqual({...data.people[0],accountEmail:'',accountUserId:'',accountLinkedAt:''},person);
  assert.equal(data.people[0].accountUserId,who.userId);assert.equal(data.people[0].accountLinkedAt,at);assert(!('accountAction' in data.people[0]));
  data=save(data,{...data.people[0],active:false});
  assert.throws(()=>save(data,{...fields,accountEmail:who.email}),/账号邮箱已关联或预留/);
  assert.throws(()=>save(data,{...fields,accountAction:'link_current'},{...who,email:'renamed@example.test'}),/账号已关联其他人员/);
});

test('ordinary and legacy edits preserve protected linkage and business references; contact is independent',()=>{
  let data=save(emptyWorkspace(),{...fields,accountAction:'link_current'},who),person=data.people[0];
  const projectId=crypto.randomUUID();
  data.projects.push({id:projectId,ownerId:person.id,memberIds:[person.id]});
  data.tasks.push({id:crypto.randomUUID(),ownerId:person.id,collaboratorIds:[person.id],updates:[{text:'保留任务历史'}]});
  data.procurements.push({id:crypto.randomUUID(),ownerId:person.id,steps:[{ownerId:person.id}],updates:[{text:'保留采购历史'}]});
  const before=structuredClone(data);
  data=save(data,{id:person.id,...fields,name:'新姓名',email:'other-contact@example.test',accountUserId:'forged',accountLinkedAt:'forged'});
  assert.equal(data.people[0].id,person.id);assert.equal(data.people[0].accountUserId,who.userId);assert.equal(data.people[0].accountEmail,who.email);assert.equal(data.people[0].accountLinkedAt,at);
  for(const key of ['projects','tasks','procurements'])assert.deepEqual(data[key],before[key]);
  assert.deepEqual(before.people[0],person,'original input remains immutable');
});

test('linked email changes require explicit unlink; changing to another identity requires a separate release',()=>{
  let data=save(emptyWorkspace(),{...fields,accountAction:'link_current'},who),person=data.people[0];
  assert.throws(()=>save(data,{...person,accountEmail:'new@example.test'}),/先解除/);
  assert.throws(()=>save(data,{...person,accountEmail:'',accountAction:'link_current'},{userId:'site-user-b',email:'other@example.test'}),/先解除原账号/);
  data=save(data,{...person,accountEmail:'other@example.test',accountAction:'unlink'});person=data.people[0];
  assert.equal(person.accountUserId,'');assert.equal(person.accountLinkedAt,'');assert.equal(person.accountEmail,'other@example.test');assert(!('accountAction' in person));
  data=save(data,{...person,accountAction:'link_current'},{userId:'site-user-b',email:'other@example.test'});assert.equal(data.people[0].accountUserId,'site-user-b');
});

test('new personnel can link atomically and never gain access-control fields from a payload',()=>{
  const data=save(emptyWorkspace(),{...fields,accountAction:'link_current',isAdmin:true,permissions:['all']},who);
  assert.equal(data.people[0].accountUserId,who.userId);assert.equal(data.people[0].accountEmail,who.email);
  assert(!('isAdmin' in data.people[0])&&!('permissions' in data.people[0]));
});
