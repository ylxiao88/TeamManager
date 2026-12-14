import test from 'node:test';
import assert from 'node:assert/strict';
import { mutateWorkspace, emptyWorkspace } from '../src/workspace/domain.ts';
const project={name:'层级验收',code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};
const fields=projectId=>({projectId,title:'节点',description:'',ownerId:'',collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
const apply=(d,a,p)=>mutateWorkspace(d,a,p,'测试').data;
function setup(){const d=apply(emptyWorkspace(),'save_project',project);return {data:d,projectId:d.projects[0].id};}

test('reparenting moves the branch intact and preserves identities, dependencies and all tracking',()=>{
  let {data,projectId}=setup();
  for(const title of ['上级甲','上级乙'])data=apply(data,'save_task',{...fields(projectId),title,status:'in_progress'});
  const [a,b]=data.tasks;
  data=apply(data,'save_task',{...fields(projectId),title:'前置',status:'done'});const dependency=data.tasks.at(-1);
  data=apply(data,'save_task',{...fields(projectId),title:'移动分支',parentTaskId:a.id,status:'in_progress',progress:45,dependencyIds:[dependency.id],milestone:true});const branchId=data.tasks.at(-1).id;
  data=apply(data,'save_task',{...fields(projectId),title:'保留子项',parentTaskId:branchId});const childId=data.tasks.at(-1).id;
  for(const id of [branchId,childId])data=apply(data,'add_update',{kind:'task',id,text:'层级调整前历史'});
  const branch=structuredClone(data.tasks.find(t=>t.id===branchId)),child=structuredClone(data.tasks.find(t=>t.id===childId));
  for(const parentTaskId of [b.id,'',a.id]){
    const expectedProgress=parentTaskId===''?child.progress:data.tasks.find(t=>t.id===branchId).progress;
    data=apply(data,'save_task',{...data.tasks.find(t=>t.id===branchId),parentTaskId});
    const moved=data.tasks.find(t=>t.id===branchId);
    assert.equal(moved.progress,expectedProgress,'promotion to root derives progress; demotion retains its current value');
    assert.deepEqual({...moved,parentTaskId:branch.parentTaskId,updatedAt:branch.updatedAt,progress:branch.progress},branch);
    assert.deepEqual(data.tasks.find(t=>t.id===childId),child);
  }
  assert.throws(()=>apply(data,'save_task',{...data.tasks.find(t=>t.id===branchId),parentTaskId:childId}),/循环/);
  assert.throws(()=>apply(data,'save_task',{...data.tasks.find(t=>t.id===branchId),parentTaskId:dependency.id}),/完成或取消/);
});

test('row insertion keeps sibling order and rejects invalid anchors without altering existing tasks',()=>{
  let {data,projectId}=setup();
  for (const title of ['首项','末项']) data=apply(data,'save_task',{...fields(projectId),title});
  const [first,last]=data.tasks;
  data=apply(data,'save_task',{...fields(projectId),title:'插入项',afterTaskId:first.id});
  assert.deepEqual(data.tasks.map(t=>t.title),['首项','插入项','末项']);
  assert.deepEqual(data.tasks[0],first);assert.deepEqual(data.tasks[2],last);
  assert(!('afterTaskId' in data.tasks[1]));
  assert.throws(()=>apply(data,'save_task',{...first,afterTaskId:last.id}),/仅用于新建/);
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:first.id,title:'子甲'});const a=data.tasks.at(-1);
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:first.id,title:'子乙'});const b=data.tasks.at(-1);
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:first.id,title:'子插入',afterTaskId:a.id});
  assert.deepEqual(data.tasks.filter(t=>t.parentTaskId===first.id).map(t=>t.title),['子甲','子插入','子乙']);
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:first.id,title:'首个子项',beforeTaskId:a.id});
  assert.deepEqual(data.tasks.filter(t=>t.parentTaskId===first.id).map(t=>t.title),['首个子项','子甲','子插入','子乙']);
  assert(!('beforeTaskId' in data.tasks.find(t=>t.title==='首个子项')));
  assert.throws(()=>apply(data,'save_task',{...fields(projectId),beforeTaskId:a.id}),/同级/);
  assert.throws(()=>apply(data,'save_task',{...fields(projectId),parentTaskId:first.id,beforeTaskId:a.id,afterTaskId:b.id}),/只能选择一个/);
  assert.throws(()=>apply(data,'save_task',{...fields(projectId),afterTaskId:a.id}),/同级/);
  data=apply(data,'save_project',{...project,name:'其它项目'});
  assert.throws(()=>apply(data,'save_task',{...fields(data.projects.at(-1).id),afterTaskId:first.id}),/同一项目/);
  data=apply(data,'delete_task',{id:b.id});
  assert.throws(()=>apply(data,'save_task',{...fields(projectId),parentTaskId:first.id,afterTaskId:b.id}),/已删除/);
});
test('old flat tasks remain roots; nested updates retain identity and history',()=>{
  let {data,projectId}=setup();data=apply(data,'save_task',fields(projectId));const parent=data.tasks[0];
  delete parent.parentTaskId;
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:parent.id,title:'子条目'});const child=data.tasks[1];
  data=apply(data,'add_update',{kind:'task',id:child.id,text:'已核对条目'});
  data=apply(data,'save_task',{...data.tasks[1],title:'已编辑子条目',progress:45,status:'in_progress'});
  const olderClient={...data.tasks[1]};delete olderClient.parentTaskId;
  data=apply(data,'save_task',olderClient);
  assert.equal(data.tasks[1].id,child.id);assert.equal(data.tasks[1].parentTaskId,parent.id);assert.equal(data.tasks[1].updates[0].text,'已核对条目');
  assert.equal(data.tasks[0].parentTaskId,undefined);
});
test('hierarchy and prerequisites together cannot deadlock or cross project boundary',()=>{
  let {data,projectId}=setup();data=apply(data,'save_task',fields(projectId));const a=data.tasks[0];
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:a.id,title:'子任务'});const b=data.tasks[1];
  assert.throws(()=>apply(data,'save_task',{...a,parentTaskId:b.id}),/循环/);
  assert.throws(()=>apply(data,'save_task',{...b,dependencyIds:[a.id]}),/循环/);
  data=apply(data,'save_project',{...project,name:'另一项目'});const other=data.projects[1];
  assert.throws(()=>apply(data,'save_task',{...fields(other.id),parentTaskId:a.id}),/同一项目/);
  assert.throws(()=>apply(data,'save_task',{...a,status:'done'}),/子任务/);
  data=apply(data,'save_task',{...b,status:'done'});data=apply(data,'save_task',{...a,status:'done'});
  assert.throws(()=>apply(data,'save_task',{...data.tasks[1],status:'todo'}),/上级任务/);
});
test('delete never cascades, guards live references and preserves recoverable tracking',()=>{
  let {data,projectId}=setup();data=apply(data,'save_task',fields(projectId));const parent=data.tasks[0];
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:parent.id,title:'子任务'});const child=data.tasks[1];
  data=apply(data,'add_update',{kind:'task',id:child.id,text:'保留跟踪'});
  assert.throws(()=>apply(data,'delete_task',{id:parent.id}),/子任务/);
  data=apply(data,'save_task',{...fields(projectId),title:'引用任务',dependencyIds:[child.id]});const ref=data.tasks[2];
  assert.throws(()=>apply(data,'delete_task',{id:child.id}),/依赖/);
  data=apply(data,'delete_task',{id:ref.id});data=apply(data,'delete_task',{id:child.id});
  assert(data.tasks[1].deletedAt);assert.equal(data.tasks[1].updates[0].text,'保留跟踪');
  assert.throws(()=>apply(data,'save_task',{...data.tasks[1],title:'拒绝'}),/已删除/);
  assert.throws(()=>apply(data,'add_update',{kind:'task',id:child.id,text:'拒绝'}),/已删除/);
  data=apply(data,'delete_task',{id:parent.id});
  assert.throws(()=>apply(data,'restore_task',{id:child.id}),/上级任务/);
  data=apply(data,'restore_task',{id:parent.id});data=apply(data,'restore_task',{id:child.id});
  assert.equal(data.tasks[1].deletedAt,undefined);assert.equal(data.tasks[1].updates[0].text,'保留跟踪');
});
test('archive parent cascades; archived ancestors and projects remain read-only',()=>{
  let {data,projectId}=setup();data=apply(data,'save_task',fields(projectId));const a=data.tasks[0];
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:a.id,title:'子任务'});
  data=apply(data,'save_task',{...data.tasks[1],status:'done'});data=apply(data,'save_task',{...data.tasks[0],status:'done'});
  data=apply(data,'archive',{kind:'task',id:a.id});assert(data.tasks.every(t=>t.archived));
  assert.throws(()=>apply(data,'restore',{kind:'task',id:data.tasks[1].id}),/上级任务已归档/);
  data=apply(data,'restore',{kind:'task',id:a.id});data=apply(data,'restore',{kind:'task',id:data.tasks[1].id});
  data=apply(data,'save_project',{...data.projects[0],status:'completed'});data=apply(data,'archive',{kind:'project',id:projectId});
  assert.throws(()=>apply(data,'delete_task',{id:data.tasks[1].id}),/项目已归档/);
});
test('deleted unfinished tasks stop affecting completion, restore requires reopening parent/project',()=>{
  let {data,projectId}=setup();data=apply(data,'save_task',fields(projectId));const a=data.tasks[0];
  data=apply(data,'save_task',{...fields(projectId),parentTaskId:a.id});const child=data.tasks[1];
  data=apply(data,'delete_task',{id:child.id});data=apply(data,'save_task',{...a,status:'done'});
  assert.throws(()=>apply(data,'restore_task',{id:child.id}),/上级任务已完成/);
  data=apply(data,'save_project',{...data.projects[0],status:'completed'});
  assert.throws(()=>apply(data,'restore_task',{id:child.id}),/项目恢复为进行中/);
});
