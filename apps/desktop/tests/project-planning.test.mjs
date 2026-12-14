import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyWorkspace, mutateWorkspace } from '../src/workspace/domain.ts';
import { projectTemplateSchema } from '../src/workspace/project-planning.ts';
import { projectWorkspaceForSharing, validateWorkspace } from '../src/workspace/workspace-import.ts';

const today='2026-12-01';
const edit=(base,action,payload)=>mutateWorkspace(base,action,payload,'测试',today+'T08:00:00Z').data;
const project=(name,code)=>({name,code,startDate:'2026-11-26',dueDate:'2026-12-08',description:'项目说明',
  status:'active',priority:'medium',ownerId:'',memberIds:[],budget:1200});
const task=(projectId,title,fields={})=>({projectId,title,description:'任务说明',executionNote:'旧项目进展',startDate:'2026-11-28',dueDate:'2026-12-02',
  ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',progress:25,dependencyIds:[],milestone:false,...fields});

test('task batches from existing clients preserve nesting and reject invalid rows atomically',()=>{
  const initial=edit(emptyWorkspace(),'save_project',project('初始项目','P-01'));
  const [{id:projectId}]=initial.projects;
  const rows=[0,1,2,1,0].map((level,index)=>({title:`第 ${index} 行`,level,dueDate:'2026-12-05'}));
  const result=edit(initial,'add_tasks',{projectId,rows});
  const [root,child,leaf,sibling,last]=result.tasks;
  assert.deepEqual(result.tasks.map(task=>task.progress),[0,0,0,0,0]);
  assert.deepEqual([root.parentTaskId,child.parentTaskId,leaf.parentTaskId,sibling.parentTaskId,last.parentTaskId],['',root.id,child.id,root.id,'']);
  assert.throws(()=>edit(initial,'add_tasks',{projectId,rows:[rows[0],{...rows[1],level:2}]}),/缩进/);
  assert.throws(()=>edit(initial,'add_tasks',{projectId,rows:[rows[0],{...rows[1],startDate:'2026-12-08'}]}),/截止日期/);
  assert.equal(initial.tasks.length,0);
});

test('shared templates shift dates, remap hierarchy, prerequisites and purchase steps, and start with independent history',()=>{
  let base=edit(emptyWorkspace(),'save_project',project('原项目','P-01'));
  const [{id:sourceProjectId}]=base.projects;
  base=edit(base,'save_task',task(sourceProjectId,'父任务'));
  base=edit(base,'save_task',task(sourceProjectId,'独立前置',{status:'done',progress:100}));
  const [parent,predecessor]=base.tasks;
  base=edit(base,'save_task',task(sourceProjectId,'子任务',{parentTaskId:parent.id,dependencyIds:[predecessor.id],milestone:true}));
  base=edit(base,'save_procurement',{projectId:sourceProjectId,title:'设备采购',description:'采购说明',ownerId:'',supplier:'旧供应商',amount:500,dueDate:'2026-12-06',status:'active',steps:[{name:'验收',ownerId:'',status:'done',dueDate:'2026-12-04',note:'旧记录'}]});
  base=edit(base,'save_project_template',{sourceProjectId,name:'交付模板'});
  const [template]=base.projectTemplates;
  assert.deepEqual(projectWorkspaceForSharing(base).projectTemplates,[template]);
  assert.deepEqual(validateWorkspace(base).projectTemplates,[template]);
  assert.equal(projectTemplateSchema.safeParse({...template,tasks:template.tasks.map((row,index)=>index===2?{...row,dependencies:[0]}:row)}).success,false);
  assert.throws(()=>edit(base,'create_project_from_template',{templateId:template.id,name:'复制',code:'P-01',startDate:'2027-01-10'}),/项目编号已存在/);
  const copy=edit(base,'create_project_from_template',{templateId:template.id,name:'复制',code:'P-02',startDate:'2027-01-10'});
  const next=copy.projects.find(project=>project.code==='P-02');
  assert.equal(next.dueDate,'2027-01-22');
  assert.equal(next.budget,0);
  const [newParent,newPredecessor,newChild]=copy.tasks.filter(task=>task.projectId===next.id);
  assert.equal(newChild.parentTaskId,newParent.id);
  assert.deepEqual(newChild.dependencyIds,[newPredecessor.id]);
  assert.notEqual(newParent.id,parent.id);
  assert.equal(newChild.startDate,'2027-01-12');
  assert.equal(newChild.dueDate,'2027-01-16');
  assert.equal(newChild.milestone,true);
  assert.equal(newChild.executionNote,'');
  assert.deepEqual(newChild.updates,[]);
  const purchase=copy.procurements.find(item=>item.projectId===next.id);
  assert.equal(purchase.supplier,'');
  assert.equal(purchase.steps[0].dueDate,'2027-01-18');
  assert.equal(purchase.steps[0].status,'pending');
  assert.equal(edit(copy,'delete_project_template',{id:template.id}).projects.length,2);
});
