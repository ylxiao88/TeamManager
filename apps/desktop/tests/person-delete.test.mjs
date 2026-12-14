import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace,mutationInput} from '../src/workspace/domain.ts';
import {validateWorkspace,mergeWorkspace} from '../src/workspace/workspace-import.ts';
const at='2026-10-27T12:00:00.000Z',fields={name:'人员甲',role:'研发',department:'测试',email:'contact@example.test',active:true,accountEmail:'account@example.test'};
const change=(data,action,payload)=>mutateWorkspace(data,action,payload,'验收',at).data;
function setup(){
  let data=change(emptyWorkspace(),'save_person',fields);const person=data.people[0];
  data=change(data,'save_person',{...fields,name:'人员乙',email:'',accountEmail:'',active:false});const other=data.people[1];
  data=change(data,'save_project',{name:'项目',code:'',description:'原描述',ownerId:person.id,memberIds:[person.id,other.id],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});const project=data.projects[0];
  data=change(data,'save_task',{projectId:project.id,parentTaskId:'',title:'任务',description:'原描述',executionNote:'原进展',ownerId:person.id,collaboratorIds:[other.id],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:35,dependencyIds:[],milestone:false});
  data=change(data,'save_procurement',{projectId:project.id,title:'采购',description:'原描述',ownerId:person.id,supplier:'供应方',amount:10,dueDate:'',status:'active',steps:[{name:'申请',ownerId:person.id,status:'pending',dueDate:'',note:'原节点'}]});
  data=change(data,'save_market',{customer:'需求方',importance:3,requirement:'需求',ownerIds:[person.id],status:'对接',counterpart:'',requirementIncomplete:false});
  return {data,person,other};
}
test('soft delete and restore retain every reference, account field, history, order and original active state',()=>{
  for(const active of [true,false]){
    const state=setup();state.data.people[0].active=active;const before=structuredClone(state.data),id=state.person.id;
    const deleted=change(state.data,'delete_person',{id});assert.equal(deleted.people[0].deletedAt,at);assert.equal(deleted.people[0].active,active);
    assert.deepEqual({...deleted.people[0],deletedAt:undefined},{...before.people[0],deletedAt:undefined});
    for(const key of ['projects','tasks','procurements','marketOpportunities'])assert.deepEqual(deleted[key],before[key]);
    validateWorkspace(deleted);assert.deepEqual(state.data,before);
    assert.deepEqual(change(deleted,'restore_person',{id}),before);
  }
});
test('deleted people cannot be edited, used as insertion anchors, repeatedly deleted, or claimed by another account record',()=>{
  const {data,person}=setup(),deleted=change(data,'delete_person',{id:person.id});
  assert.throws(()=>change(deleted,'save_person',{...person,name:'篡改'}),/先恢复/);
  assert.throws(()=>change(deleted,'save_person',{...fields,email:'',accountEmail:'',afterPersonId:person.id}),/已删除/);
  assert.throws(()=>change(deleted,'delete_person',{id:person.id}),/无需重复/);
  assert.throws(()=>change(data,'restore_person',{id:person.id}),/未删除/);
  assert.throws(()=>change(data,'delete_person',{id:crypto.randomUUID()}),/不存在/);
  assert.throws(()=>change(data,'delete_person',{id:person.id,removeReferences:true}));
  assert.throws(()=>change(deleted,'save_person',{...fields,email:'',accountEmail:person.accountEmail}),/已关联或预留/);
});
test('existing project, task, purchase, step and market assignments remain editable after deleting a person',()=>{
  const {data,person}=setup();let deleted=change(data,'delete_person',{id:person.id});
  for(const [action,key] of [['save_project','projects'],['save_task','tasks'],['save_procurement','procurements'],['save_market','marketOpportunities']]){
    const old=deleted[key][0];deleted=change(deleted,action,{...old,...(key==='marketOpportunities'?{status:'新的进展'}:{description:'新的进展'})});
    assert.deepEqual(deleted[key][0].ownerIds||[deleted[key][0].ownerId],old.ownerIds||[old.ownerId]);
  }
  validateWorkspace(deleted);
});
test('new assignments and transfers to a new role or purchase node reject deleted people',()=>{
  const {data,person,other}=setup(),deleted=change(data,'delete_person',{id:person.id});
  for(const [action,key] of [['save_project','projects'],['save_task','tasks'],['save_procurement','procurements'],['save_market','marketOpportunities']]){
    const {id,...input}=deleted[key][0];assert.throws(()=>change(deleted,action,input),/人员已删除/);
  }
  assert.throws(()=>change(deleted,'save_task',{...deleted.tasks[0],ownerId:other.id,collaboratorIds:[person.id]}),/人员已删除/);
  assert.throws(()=>change(deleted,'save_procurement',{...deleted.procurements[0],steps:[{...deleted.procurements[0].steps[0],id:crypto.randomUUID()}]}),/人员已删除/);
  const unassigned=change(deleted,'save_task',{...deleted.tasks[0],ownerId:'',collaboratorIds:[]});
  assert.throws(()=>change(unassigned,'save_task',{...unassigned.tasks[0],ownerId:person.id}),/人员已删除/);
  const restored=change(unassigned,'restore_person',{id:person.id});assert.equal(change(restored,'save_task',{...restored.tasks[0],ownerId:person.id}).tasks[0].ownerId,person.id);
});
test('market import never silently reassigns a deleted person and repeat workspace imports do not restore them',()=>{
  const {data,person}=setup(),deleted=change(data,'delete_person',{id:person.id});
  assert.throws(()=>change(deleted,'import_market',{rows:[{customer:'新增',importance:3,requirement:'需求',status:'',counterpart:'',sourceKey:'new',ownerNames:[person.name]}]}),/已删除/);
  const ids=[data.people,data.projects,data.tasks,data.procurements,data.marketOpportunities].flat().map(item=>item.id);
  assert.deepEqual(mergeWorkspace(deleted,data,ids).data,deleted);
  assert(mutationInput.safeParse({revision:0,action:'delete_person',payload:{id:person.id}}).success);
  assert.throws(()=>validateWorkspace({...deleted,people:[{...deleted.people[0],deletedAt:'bad-date'},deleted.people[1]]}));
});
