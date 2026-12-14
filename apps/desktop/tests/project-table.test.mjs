import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace} from '../src/workspace/domain.ts';
const fields={name:'项目',code:'',description:'保留说明',ownerId:'',memberIds:[],status:'active',priority:'high',startDate:'2026-10-01',dueDate:'2026-12-01',budget:12.34};
const apply=(data,action,payload)=>mutateWorkspace(data,action,payload,'项目表格测试').data;
test('project insertion keeps persistent order and excludes transport metadata',()=>{
  let data=emptyWorkspace();for(const name of ['首项目','末项目'])data=apply(data,'save_project',{...fields,name});
  const [a,b]=structuredClone(data.projects);
  data=apply(data,'save_project',{...fields,name:'行间项目',afterProjectId:a.id});
  assert.deepEqual(data.projects.map(p=>p.name),['首项目','行间项目','末项目']);assert.deepEqual(data.projects[0],a);assert.deepEqual(data.projects[2],b);
  assert(!('afterProjectId' in data.projects[1]));
  assert.throws(()=>apply(data,'save_project',{...a,afterProjectId:b.id}),/仅用于新建/);
  assert.throws(()=>apply(data,'save_project',{...fields,afterProjectId:crypto.randomUUID()}),/插入位置/);
  data=apply(data,'save_project',{...b,status:'completed'});data=apply(data,'archive',{kind:'project',id:b.id});
  assert.throws(()=>apply(data,'save_project',{...fields,afterProjectId:b.id}),/已归档/);
});
test('project row edits preserve identity, hidden fields and related task history',()=>{
  let data=apply(emptyWorkspace(),'save_project',fields);const id=data.projects[0].id;
  data=apply(data,'save_task',{projectId:id,title:'关联任务',description:'',ownerId:'',collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
  data=apply(data,'add_update',{kind:'task',id:data.tasks[0].id,text:'保留跟踪'});const tasks=structuredClone(data.tasks);
  data=apply(data,'save_project',{...data.projects[0],code:'ROW-01',budget:20.25});
  assert.equal(data.projects[0].id,id);assert.equal(data.projects[0].description,fields.description);assert.equal(data.projects[0].priority,fields.priority);assert.deepEqual(data.tasks,tasks);
  assert.throws(()=>apply(data,'save_project',{...fields,code:'row-01'}),/编号已存在/);
  assert.throws(()=>apply(data,'save_project',{...data.projects[0],status:'completed'}),/未完成/);
  assert.throws(()=>apply(data,'save_project',{...data.projects[0],budget:1.234}),/两位/);
  assert.throws(()=>apply(data,'save_project',{...data.projects[0],dueDate:'2026-01-01'}),/截止/);
});
