import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyWorkspace,MAX_WORKSPACE_BYTES,mutateWorkspace,workspaceBytes} from '../src/workspace/domain.ts';
import {mergeSharedMarket,projectWorkspaceForSharing,validateWorkspace} from '../src/workspace/workspace-import.ts';

test('sharing projects strips unknown fields at every nesting level and keeps the valid graph',()=>{
  const mutate=(data,action,payload)=>mutateWorkspace(data,action,payload,'original author').data;
  let data=mutate(emptyWorkspace(),'save_person',{name:'测试',email:'local@example.test',accountEmail:'account@example.test',role:'研发',department:'工程',active:true});
  const person=data.people[0];
  data=mutate(data,'save_project',{name:'共享项目',description:'保留业务说明',code:'GROUP',ownerId:person.id,memberIds:[person.id],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const projectId=data.projects[0].id;
  data=mutate(data,'save_task',{projectId,title:'任务',ownerId:person.id,collaboratorIds:[],status:'todo',priority:'medium',description:'',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
  data=mutate(data,'add_update',{kind:'task',id:data.tasks[0].id,text:'保留任务进展'});
  data=mutate(data,'save_procurement',{projectId,title:'采购流程',description:'',ownerId:person.id,supplier:'',amount:0,dueDate:'',status:'active',steps:[{name:'验收',ownerId:person.id,status:'pending',dueDate:'',note:''}]});
  for(const row of [data.people[0],data.projects[0],data.tasks[0],data.tasks[0].updates[0],data.procurements[0],data.procurements[0].steps[0]])row.localOnly='PRIVATE-EXTENSION';
  const projected=projectWorkspaceForSharing(data);
  assert(!JSON.stringify(projected).includes('PRIVATE-EXTENSION'));
  assert.equal(projected.people[0].email,'');
  assert.equal(projected.people[0].accountEmail,undefined);
  assert.equal(projected.tasks[0].ownerId,person.id);
  assert.equal(projected.tasks[0].updates[0].text,'保留任务进展');
  assert.equal(projected.tasks[0].updates[0].author,'原工作台');
  assert.equal(projected.procurements[0].steps[0].ownerId,person.id);
  assert.equal(data.people[0].email,'local@example.test');
});

test('market projection retains supported records and owners while dropping local metadata',()=>{
  const data=marketFixture();
  const shared=projectWorkspaceForSharing(data);
  assert.equal(shared.marketOpportunities[0].ownerIds[0],data.people[0].id);
  assert.equal(shared.marketOpportunities[0].requirement,'保留需求');
  assert.equal(shared.marketOpportunities[0].privateExtension,undefined);
  assert.equal(shared.people[0].email,'');
  assert.equal(shared.people[0].accountEmail,undefined);
});

test('device links have a separate bounded allowance and do not block an existing full workspace',()=>{
  const data=marketFixture();
  const record=data.marketOpportunities[0];
  record.requirement+='x'.repeat(MAX_WORKSPACE_BYTES-workspaceBytes(data));
  assert.equal(workspaceBytes(data),MAX_WORKSPACE_BYTES);
  const deviceId='A'.repeat(52);
  const bound=mutateWorkspace(data,'bind_device_person',{deviceId,personId:data.people[0].id},'验收',undefined,undefined,{knownDeviceIds:[deviceId]}).data;
  assert.equal(validateWorkspace(bound).deviceBindings[0].deviceId,deviceId);
  record.requirement+='x';
  assert.throws(()=>validateWorkspace(data),/2MB/);
});

test('market import fills only required people and never overwrites shared edits or tombstones',()=>{
  const local=marketFixture();
  const previous={...local.marketOpportunities[0],id:crypto.randomUUID(),status:'共享编辑',deletedAt:'2026-11-26T00:00:00Z',ownerIds:[]};
  delete previous.privateExtension;
  const initial={...emptyWorkspace(),marketOpportunities:[previous]};
  const sameKey=mergeSharedMarket(initial,local);
  assert.equal(sameKey.added,0);
  assert.equal(sameKey.skipped,1);
  assert.deepEqual(sameKey.data.marketOpportunities,[previous]);
  assert.deepEqual(sameKey.data.people,[]);
  const distinct={...local.marketOpportunities[0],id:crypto.randomUUID(),sourceKey:'other-source'};
  const added=mergeSharedMarket(initial,{...local,marketOpportunities:[...local.marketOpportunities,distinct]});
  assert.equal(added.added,1);
  assert.deepEqual(added.data.marketOpportunities.map(record=>record.id),[previous.id,distinct.id]);
  assert.equal(added.data.people.length,1);
  assert.equal(added.data.people[0].id,local.people[0].id);
  assert.equal(added.data.people[0].accountEmail,undefined);
  const repeated=mergeSharedMarket(added.data,{...local,marketOpportunities:[{...distinct,sourceKey:'another-key'}]});
  assert.equal(repeated.added,0);
  assert.equal(repeated.skipped,1);
  assert.deepEqual(repeated.data,added.data);
  assert.equal(local.people[0].email,'private@example.test');
});

function marketFixture(){
  const mutate=(data,action,payload)=>mutateWorkspace(data,action,payload,'验收').data;
  let local=mutate(emptyWorkspace(),'save_person',{name:'负责人',email:'private@example.test',accountEmail:'account@example.test',role:'研发',department:'工程',active:true});
  local=mutate(local,'save_person',{name:'无关人员',email:'',role:'研发',department:'工程',active:true});
  local=mutate(local,'save_market',{customer:'需求方',importance:4,requirement:'保留需求',ownerIds:[local.people[0].id],status:'对接',counterpart:'工程部门',requirementIncomplete:false});
  Object.assign(local.marketOpportunities[0],{sourceKey:'workbench-source-01',privateExtension:'local-metadata'});
  return local;
}
