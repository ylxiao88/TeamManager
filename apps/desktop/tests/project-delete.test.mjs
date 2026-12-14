import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyWorkspace,mutateWorkspace} from '../src/workspace/domain.ts';
const at='2026-10-27T11:22:33.000Z';
const apply=(data,action,payload,time)=>mutateWorkspace(data,action,payload,'删除验收',time);
const projectFields={name:'待删除项目',code:'DELETE-TEST',description:'项目说明',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:12.34};
const taskFields=projectId=>({projectId,title:'项目任务',description:'原说明',executionNote:'原进展',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:35,dependencyIds:[],milestone:false,parentTaskId:''});
function setup(){
  let data=apply(emptyWorkspace(),'save_project',projectFields).data;const projectId=data.projects[0].id;
  data=apply(data,'save_task',taskFields(projectId)).data;const taskId=data.tasks[0].id;
  data=apply(data,'add_update',{kind:'task',id:taskId,text:'原任务跟踪'}).data;
  data=apply(data,'save_task',{...taskFields(projectId),title:'已删除子项',parentTaskId:taskId}).data;const deletedTaskId=data.tasks.at(-1).id;
  data=apply(data,'delete_task',{id:deletedTaskId}).data;
  data=apply(data,'save_task',{...taskFields(projectId),title:'已归档子项',parentTaskId:taskId}).data;const archivedTaskId=data.tasks.at(-1).id;
  data=apply(data,'archive',{kind:'task',id:archivedTaskId}).data;
  data=apply(data,'save_procurement',{projectId,title:'采购记录',description:'采购说明',ownerId:'',supplier:'供方',amount:10.25,dueDate:'',status:'active',steps:[{name:'申请',ownerId:'',status:'pending',dueDate:'',note:'原节点记录'}]}).data;
  return {data,projectId,taskId,deletedTaskId,archivedTaskId,purchaseId:data.procurements[0].id};
}
test('project deletion changes only its lifecycle marker and preserves all associated records; restore keeps the original identity and position',()=>{
  const state=setup(),before=structuredClone(state.data),result=apply(state.data,'delete_project',{id:state.projectId},at),deleted=result.data;
  assert.deepEqual(state.data,before);assert.equal(deleted.projects[0].deletedAt,at);assert.equal(deleted.projects[0].id,state.projectId);
  assert.deepEqual(deleted.tasks,before.tasks);assert.deepEqual(deleted.procurements,before.procurements);assert.deepEqual(deleted.people,before.people);
  assert.deepEqual({...deleted.projects[0],deletedAt:undefined,updatedAt:before.projects[0].updatedAt},{...before.projects[0],deletedAt:undefined});assert.equal(result.activity.action,'删除项目');
  const restored=apply(deleted,'restore_project',{id:state.projectId},'2026-10-27T12:00:00.000Z');
  assert(!restored.data.projects[0].deletedAt);assert.equal(restored.activity.action,'恢复已删除项目');assert.deepEqual(restored.data.tasks,before.tasks);assert.deepEqual(restored.data.procurements,before.procurements);
  assert.deepEqual({...restored.data.projects[0],updatedAt:before.projects[0].updatedAt},before.projects[0]);
});
test('deleted projects keep project/procurement writes locked while task operations are independent',()=>{
  const state=setup(),data=apply(state.data,'delete_project',{id:state.projectId},at).data,before=structuredClone(data);
  const cases=[['save_project',{...data.projects[0],name:'不能编辑'}],['save_project',{...projectFields,code:'NEW',afterProjectId:state.projectId}],['save_procurement',{...data.procurements[0],amount:2}],['add_update',{kind:'procurement',id:state.purchaseId,text:'不能追加'}],['archive',{kind:'procurement',id:state.purchaseId}],['archive',{kind:'project',id:state.projectId}],['restore',{kind:'project',id:state.projectId}]];
  for(const [action,payload] of cases){assert.throws(()=>apply(data,action,payload),/已删除|不存在/);assert.deepEqual(data,before);}
});
test('retained tasks support editing, child creation, hierarchy, tracking, archive and restore without resurrecting the project',()=>{
  const state=setup();let data=apply(state.data,'delete_project',{id:state.projectId},at).data;const deleted=structuredClone(data.projects[0]),purchases=structuredClone(data.procurements);
  const change=(action,payload)=>{data=apply(data,action,payload).data;assert.deepEqual(data.projects[0],deleted);assert.deepEqual(data.procurements,purchases);assert(data.tasks.every(t=>t.projectId===state.projectId));};
  change('save_task',{...data.tasks[0],executionNote:'项目删除后继续编辑'});assert.equal(data.tasks[0].executionNote,'项目删除后继续编辑');
  change('restore_task',{id:state.deletedTaskId});change('restore',{kind:'task',id:state.archivedTaskId});
  change('save_task',{...taskFields(state.projectId),title:'三级新增',parentTaskId:state.deletedTaskId});const leaf=data.tasks.at(-1).id;
  change('add_update',{kind:'task',id:leaf,text:'保留追加的动态'});change('save_task',{...data.tasks.at(-1),parentTaskId:state.taskId});
  change('archive',{kind:'task',id:state.taskId});assert(data.tasks.every(t=>t.archived));assert.equal(data.tasks.at(-1).archiveContext.projectCode,deleted.code);
  assert.throws(()=>apply(data,'restore',{kind:'task',id:leaf}),/上级任务已归档/);assert.throws(()=>apply(data,'save_task',{...data.tasks.at(-1),title:'不能编辑档案'}),/上级任务已归档|任务已归档/);
  for(const task of [...data.tasks])change('restore',{kind:'task',id:task.id});
  change('delete_task',{id:leaf});change('restore_task',{id:leaf});assert.equal(data.tasks.find(t=>t.id===leaf).updates[0].text,'保留追加的动态');
  const current=structuredClone(data.tasks);data=apply(data,'restore_project',{id:state.projectId}).data;assert.deepEqual(data.tasks,current);assert(!data.projects[0].deletedAt);
});
test('retained task editing still enforces missing-project, completed-project and archived-project rules',()=>{
  let data=apply(emptyWorkspace(),'save_project',{...projectFields,status:'completed'}).data;const id=data.projects[0].id;
  data=apply(data,'save_task',{...taskFields(id),status:'done'}).data;const task=data.tasks[0];
  const archived=apply(data,'archive',{kind:'project',id}).data;assert.throws(()=>apply(archived,'save_task',{...task,executionNote:'只读'}),/项目已归档/);
  data=apply(data,'delete_project',{id}).data;data=apply(data,'save_task',{...task,executionNote:'完成项目的原任务仍可编辑'}).data;
  assert.throws(()=>apply(data,'save_task',{...task,status:'in_progress'}),/项目恢复为进行中/);assert.throws(()=>apply(data,'save_task',taskFields(crypto.randomUUID())),/项目不存在/);
});
test('deleted project numbers remain reserved, and repeated/invalid lifecycle operations never change the original',()=>{
  const state=setup();let data=apply(state.data,'delete_project',{id:state.projectId},at).data;const before=structuredClone(data);
  assert.throws(()=>apply(data,'save_project',{...projectFields,code:'delete-test'}),/已删除项目保留/);
  assert.throws(()=>apply(data,'delete_project',{id:state.projectId}),/已删除/);assert.throws(()=>apply(data,'restore_project',{id:crypto.randomUUID()}),/不存在/);assert.deepEqual(data,before);
  data=apply(data,'restore_project',{id:state.projectId}).data;assert.throws(()=>apply(data,'restore_project',{id:state.projectId}),/未删除/);
});
test('archived projects remain protected and deletion/restoration do not affect another project',()=>{
  const state=setup();let data=apply(state.data,'save_project',{...projectFields,name:'其他项目',code:'OTHER',status:'completed'}).data;const other=data.projects.at(-1);
  data=apply(data,'archive',{kind:'project',id:other.id}).data;
  assert.throws(()=>apply(data,'delete_project',{id:other.id}),/已归档/);
  const archived=structuredClone(data.projects.find(p=>p.id===other.id));data=apply(data,'delete_project',{id:state.projectId}).data;assert.deepEqual(data.projects.find(p=>p.id===other.id),archived);
  data=apply(data,'restore_project',{id:state.projectId}).data;assert.deepEqual(data.projects.find(p=>p.id===other.id),archived);
});
