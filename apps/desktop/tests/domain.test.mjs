import test from 'node:test';
import assert from 'node:assert/strict';
import { mutateWorkspace, emptyWorkspace } from '../src/workspace/domain.ts';
import { projectProgress } from '../src/workspace/model.ts';
import { projectWorkspaceForSharing } from '../src/workspace/workspace-import.ts';
const person = {name:'验收人员',role:'研发',department:'测试团队',email:'',active:true};
const project = {name:'隔离验收项目',code:'TEST-001',description:'仅测试',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'2026-10-20',dueDate:'2026-11-20',budget:1000};
const task = projectId => ({projectId,title:'验收节点',description:'',ownerId:'',collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
const purchase = projectId => ({projectId,title:'验收采购',description:'',ownerId:'',supplier:'',amount:50.25,dueDate:'',status:'active',steps:[{name:'申请',ownerId:'',status:'pending',dueDate:'',note:''},{name:'验收',ownerId:'',status:'pending',dueDate:'',note:''}]});
function setup() { return mutateWorkspace(emptyWorkspace(),'save_project',project,'测试').data; }
function change(data, action, payload) { return mutateWorkspace(data,action,payload,'验收人员').data; }
test('project progress keeps legacy defaults, survives other edits and is validated for sharing', () => {
  let data = setup();
  const {id} = data.projects[0];
  data = change(data,'save_task',{...task(id),status:'done'});
  data = change(data,'save_task',{...task(id),title:'待处理节点'});
  assert.equal(projectProgress(data.projects[0],data.tasks),50);
  for (const invalid of [-1,101,1.5,'42']) {
    assert.throws(()=>change(data,'set_project_progress',{id,progress:invalid}));
  }
  data = change(data,'set_project_progress',{id,progress:0});
  data = change(data,'save_project',{...project,id,name:'另行调整标题'});
  assert.equal(projectProgress(data.projects[0],data.tasks),0);
  assert.equal(projectWorkspaceForSharing(data).projects[0].progress,0);
  data = change(data,'set_project_progress',{id,progress:null});
  assert.equal('progress' in data.projects[0],false);
  assert.equal(projectProgress(data.projects[0],data.tasks),50);
  data = change(data,'delete_project',{id});
  assert.throws(()=>change(data,'set_project_progress',{id,progress:25}),/已删除/);
});
test('real entities keep identities, money/date validation and immutable original', () => {
  const initial = setup();
  let data = change(initial,'save_person',person);
  const p = data.people[0];
  data = change(data,'save_person',{...p,name:'已更新人员',active:false});
  assert.equal(data.people[0].id,p.id);
  assert.equal(initial.people.length,0);
  assert.throws(()=>change(data,'save_project',{...project,id:initial.projects[0].id,startDate:'2026-10-30',dueDate:'2026-10-01'}),/截止/);
  assert.throws(()=>change(data,'save_procurement',{...purchase(initial.projects[0].id),amount:1.235}),/两位/);
  assert.throws(()=>change(data,'save_task',{...task(initial.projects[0].id),ownerId:crypto.randomUUID()}),/人员不存在/);
});
test('task dependencies reject cycles and starting before predecessor completion', () => {
  let data = setup(); const projectId = data.projects[0].id;
  data=change(data,'save_task',task(projectId)); const a=data.tasks[0];
  data=change(data,'save_task',{...task(projectId),title:'后继',dependencyIds:[a.id]}); const b=data.tasks[1];
  assert.throws(()=>change(data,'save_task',{...b,status:'in_progress'}),/前置/);
  assert.throws(()=>change(data,'save_task',{...a,dependencyIds:[b.id]}),/循环/);
  data=change(data,'save_task',{...a,status:'done'});
  assert.equal(data.tasks[0].progress,100);
  data=change(data,'save_task',{...b,status:'in_progress',progress:40});
  assert.throws(()=>change(data,'save_task',{...data.tasks[0],status:'todo'}),/后续/);
});
test('purchase steps enforce ordered execution and complete before archive', () => {
  let data=setup(); const p=purchase(data.projects[0].id);
  assert.throws(()=>change(data,'save_procurement',{...p,steps:[p.steps[0],{...p.steps[1],status:'done'}]}),/顺序/);
  assert.throws(()=>change(data,'save_procurement',{...p,status:'completed'}),/全部/);
  data=change(data,'save_procurement',p); const saved=data.procurements[0];
  assert.throws(()=>change(data,'archive',{kind:'procurement',id:saved.id}),/完成或取消/);
  data=change(data,'save_procurement',{...saved,steps:saved.steps.map(s=>({...s,status:'done'})),status:'completed'});
  data=change(data,'archive',{kind:'procurement',id:saved.id});
  assert.throws(()=>change(data,'save_procurement',data.procurements[0]),/已归档/);
  data=change(data,'restore',{kind:'procurement',id:saved.id});
  assert.equal(data.procurements[0].archived,false);
});
test('project archive locks children and tracking; restore retains full history', () => {
  let data=setup(); const p=data.projects[0];
  data=change(data,'save_task',task(p.id)); const t=data.tasks[0];
  data=change(data,'add_update',{kind:'task',id:t.id,text:'已完成现场核查'});
  assert.throws(()=>change(data,'save_project',{...p,status:'completed'}),/未完成/);
  data=change(data,'save_task',{...data.tasks[0],status:'done'});
  data=change(data,'save_project',{...p,status:'completed'});
  data=change(data,'archive',{kind:'project',id:p.id});
  assert.throws(()=>change(data,'add_update',{kind:'task',id:t.id,text:'不应写入'}),/归档/);
  data=change(data,'restore',{kind:'project',id:p.id});
  assert.equal(data.tasks[0].updates[0].text,'已完成现场核查');
  assert.equal(data.projects[0].archived,false);
});
