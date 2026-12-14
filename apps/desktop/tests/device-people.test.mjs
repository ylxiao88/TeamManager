import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace} from '../src/workspace/domain.ts';
import {validateWorkspace,mergeWorkspace} from '../src/workspace/workspace-import.ts';
import {devicePersonId,workgroupDevicesByPerson} from '../src/workspace/device-people.ts';
const deviceA='A'.repeat(52),deviceB='B'.repeat(51)+'A',deviceC='C'.repeat(51)+'A';
const context={knownDeviceIds:[deviceA,deviceB]},at='2026-10-27T14:00:00.000Z';
const apply=(data,action,payload,ctx)=>mutateWorkspace(data,action,payload,'验收',at,undefined,ctx).data;
function setup(){let data=apply(emptyWorkspace(),'save_person',{name:'同名成员',role:'研发',department:'甲组',email:'',active:true});data=apply(data,'save_person',{name:'同名成员',role:'管理',department:'乙组',email:'',active:true});return data;}
const bind=(data,deviceId,personId)=>apply(data,'bind_device_person',{deviceId,personId},context);
test('binding is by immutable person ID, supports multiple devices and reflects rename without copying names',()=>{
  const original=setup(),person=original.people[0];let data=bind(original,deviceA,person.id);data=bind(data,deviceB,person.id);
  assert.deepEqual(original.deviceBindings,undefined);assert.equal(devicePersonId(data,deviceA),person.id);assert.equal(devicePersonId(data,deviceB),person.id);
  data=apply(data,'save_person',{...person,name:'新的姓名'});assert.equal(data.people.find(p=>p.id===devicePersonId(data,deviceA)).name,'新的姓名');
  assert.deepEqual(data.deviceBindings,[{deviceId:deviceA,personId:person.id},{deviceId:deviceB,personId:person.id}]);validateWorkspace(data);
  data=bind(data,deviceB,data.people[1].id);assert.equal(devicePersonId(data,deviceB),data.people[1].id);assert.equal(devicePersonId(data,deviceA),person.id);
});
test('only exact legacy member IDs infer a person; clearing persists and suppresses inference',()=>{
  const data=setup(),id=data.people[0].id;
  assert.equal(devicePersonId(data,deviceA,id),id);assert.equal(devicePersonId(data,deviceA,crypto.randomUUID()),'');
  const cleared=bind(data,deviceA,'');assert.equal(devicePersonId(cleared,deviceA,id),'');assert.deepEqual(cleared.deviceBindings,[{deviceId:deviceA,personId:''}]);
});
test('the personnel device list follows explicit team bindings and keeps offline version details',()=>{
  let data=setup();
  const [first,second]=data.people;
  const makeDevice=(device_id,member_id,connected,software_version,data_version)=>({
    device_id,member_id,connected,software_version,data_version,display_name:'同名设备',role:'member',revoked:false,address:null,operating_system:'Windows',
  });
  const online=makeDevice(deviceA,second.id,true,'0.2.40','20261203.2');
  const offline=makeDevice(deviceB,second.id,false,'0.2.39','20261202.1');
  const unbound=makeDevice(deviceC,first.id,false,null,null);
  data=bind(bind(data,deviceA,first.id),deviceB,first.id);
  const devices=workgroupDevicesByPerson(data,[online,offline,unbound]);
  assert.deepEqual([...devices],[[first.id,[online,offline]]]);
  assert.equal(devices.get(first.id)[1].data_version,'20261202.1');
  data=bind(data,deviceB,second.id);
  assert.deepEqual([...workgroupDevicesByPerson(data,[online,offline,unbound])],[[first.id,[online]],[second.id,[offline]]]);
  data=bind(data,deviceB,'');
  assert.deepEqual([...workgroupDevicesByPerson(data,[online,offline,unbound])],[[first.id,[online]]]);
});
test('caller cannot invent known devices or change authenticated member/trust/role fields',()=>{
  const data=setup(),id=data.people[0].id;
  assert.throws(()=>apply(data,'bind_device_person',{deviceId:deviceA,personId:id}),/尚未登记/);
  assert.throws(()=>bind(data,deviceC,id),/尚未登记/);
  assert.throws(()=>apply(data,'bind_device_person',{deviceId:deviceC,personId:id,knownDeviceIds:[deviceC]},context));
  for(const field of ['memberId','trust','role','deviceKey'])assert.throws(()=>apply(data,'bind_device_person',{deviceId:deviceA,personId:id,[field]:'admin'},context));
  assert.throws(()=>bind(data,deviceA,crypto.randomUUID()),/人员不存在/);assert.throws(()=>bind(data,'invalid',id));
  assert.equal(bind(data,deviceA.toLowerCase(),id).deviceBindings[0].deviceId,deviceA);
});
test('deleted persons keep historical bindings but cannot receive new bindings; restore and unbind remain available',()=>{
  let data=setup();const id=data.people[0].id;data=bind(data,deviceA,id);data=apply(data,'delete_person',{id});
  assert.equal(devicePersonId(data,deviceA),id);validateWorkspace(data);assert.throws(()=>bind(data,deviceB,id),/已删除/);
  data=bind(data,deviceA,'');data=apply(data,'restore_person',{id});data=bind(data,deviceB,id);assert.equal(devicePersonId(data,deviceB),id);
});
test('validation rejects duplicate devices and dangling persons; imports preserve local annotations',()=>{
  const data=setup(),id=data.people[0].id,dest=bind(data,deviceA,id);
  assert.throws(()=>validateWorkspace({...dest,deviceBindings:[...dest.deviceBindings,...dest.deviceBindings]}),/重复/);
  assert.throws(()=>validateWorkspace({...dest,deviceBindings:[{deviceId:deviceA,personId:crypto.randomUUID()}]}),/不存在/);
  const source=bind(data,deviceB,data.people[1].id),ids=source.people.map(p=>p.id);assert.deepEqual(mergeWorkspace(dest,source,ids).data.deviceBindings,dest.deviceBindings);
  assert.equal(mergeWorkspace(data,source,ids).data.deviceBindings,undefined);
});
