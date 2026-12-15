import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyWorkspace,mutateWorkspace} from '../src/workspace/domain.ts';
import {mergeWorkspace,projectWorkspaceForSharing,validateWorkspace} from '../src/workspace/workspace-import.ts';
import {PROJECT_TYPE_COLUMN_ID,tableRowKey} from '../src/workspace/table-fields.ts';

const mutate=(data,action,payload)=>mutateWorkspace(data,action,payload,'验收').data;
const column=(data,table,change)=>mutate(data,'change_table_column',{table,change});
const set=(data,table,id,columnId,value,childId)=>mutate(data,'set_table_cell',{table,id,columnId,value,...(childId?{childId}:{})});
const saveColumn=(data,table,title,kind)=>column(data,table,{operation:'save',config:{title,kind}});
const nativeJson=value=>JSON.parse(JSON.stringify(value,(_,entry)=>entry&&typeof entry==='object'&&!Array.isArray(entry)
  ?Object.fromEntries(Object.entries(entry).sort(([a],[b])=>a.localeCompare(b))):entry));
function fixture(){
  let data=mutate(emptyWorkspace(),'save_project',{name:'项目',code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const projectId=data.projects[0].id;
  data=mutate(data,'save_task',{projectId,title:'任务',description:'',ownerId:'',collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
  return mutate(data,'save_procurement',{projectId,title:'采购',description:'',ownerId:'',supplier:'',amount:0,dueDate:'',status:'active',steps:[
    {id:'original:step',name:'第一步',status:'pending',note:''}, {id:'retained',name:'第二步',status:'pending',note:''},
  ]});
}

test('shared column deletion and restore retain typed values and ordinary row edits',()=>{
  let data=saveColumn(fixture(),'projects','齐备','checkbox');
  const project=data.projects[0],id=data.tableFields.projects.columns[0].id;
  data=set(data,'projects',project.id,id,false);
  assert.throws(()=>set(data,'projects',project.id,id,'否'),/内容与表格设置不符/);
  data=mutate(data,'save_project',{...project,name:'改名'});
  data=column(data,'projects',{operation:'delete',id});
  assert.deepEqual(data.tableFields.projects.columns,[]);
  assert.throws(()=>set(data,'projects',project.id,id,true),/列不存在/);
  const shared=projectWorkspaceForSharing(data);
  assert.equal(shared.tableFields.projects.cells[project.id][id],false);
  data=column(nativeJson(shared),'projects',{operation:'restore',id});
  assert.equal(data.tableFields.projects.cells[project.id][id],false);
  assert.equal(data.projects[0].name,'改名');
  data=mutate(data,'delete_project',{id:project.id});
  assert.throws(()=>set(data,'projects',project.id,id,true),/已删除/);
});

test('project type options and values share a stable column and validate together with new projects',()=>{
  const initial=fixture(),id=PROJECT_TYPE_COLUMN_ID;
  const config={kind:'select',title:'项目分类',options:['研发','交付']};
  let data=column(initial,'projects',{operation:'save',id,config});
  const existing=data.projects[0];
  data=set(data,'projects',existing.id,id,'研发');
  const {id:previousId,...project}=existing;
  const added={...project,name:'新建交付项目',projectTypeValue:'交付'};
  data=mutate(data,'save_project',added);
  const shared=projectWorkspaceForSharing(data);
  assert.deepEqual(shared.tableFields.projects.columns,[{id,config}]);
  assert.equal(shared.tableFields.projects.cells[previousId][id],'研发');
  assert.equal(shared.tableFields.projects.cells[data.projects[1].id][id],'交付');
  assert(!('projectTypeValue' in shared.projects[1]));
  assert.throws(()=>mutate(data,'save_project',{...added,projectTypeValue:'未知'}),/内容与表格设置不符/);
  assert.throws(()=>column(data,'projects',{operation:'save',id,config:{...config,options:['交付']}}),/无法转换/);
  assert.equal(data.projects.length,2);
  assert.equal(data.tableFields.projects.cells[previousId][id],'研发');
});

test('populated custom columns convert losslessly and reject incompatible values atomically',()=>{
  const initial=fixture(),projectId=initial.projects[0].id,taskId=initial.tasks[0].id;
  let data=saveColumn(initial,'projects','估算','text');
  const projectColumn=data.tableFields.projects.columns[0].id;
  data=set(data,'projects',projectId,projectColumn,'42.5');
  data=column(data,'projects',{operation:'save',id:projectColumn,config:{kind:'number',title:'金额',format:'money',decimals:1}});
  assert.equal(data.tableFields.projects.cells[projectId][projectColumn],42.5);
  assert.throws(()=>column(data,'projects',{operation:'save',id:projectColumn,config:{kind:'number',title:'整数',format:'number',decimals:0}}),/无法转换/);
  assert.equal(data.tableFields.projects.cells[projectId][projectColumn],42.5);
  data=saveColumn(data,'tasks','核对','checkbox');
  const taskColumn=data.taskCustomColumns[0].id;
  data=mutate(data,'set_task_field',{id:taskId,columnId:taskColumn,value:false});
  const converted=column(data,'tasks',{operation:'save',id:taskColumn,config:{kind:'text',title:'核对结果'}});
  assert.equal(validateWorkspace(converted).tasks[0].customFields[taskColumn],'false');
  assert.equal(data.tasks[0].customFields[taskColumn],false);
});

test('task column tombstones keep old row data restorable without resurrecting a same-source reimport',()=>{
  const initial=fixture();
  let data=saveColumn(initial,'tasks','齐备','checkbox');
  const row=data.tasks[0].id,id=data.taskCustomColumns[0].id;
  data=mutate(data,'set_task_field',{id:row,columnId:id,value:false});
  const imported=mergeWorkspace(initial,data,initial.tasks.map(row=>row.id)).data;
  assert.equal(imported.tasks[0].customFields[id],false);
  const deleted=column(imported,'tasks',{operation:'delete',id});
  assert.equal(deleted.tasks[0].customFields,undefined);
  assert.equal(validateWorkspace(deleted).removedTaskColumns[0].values[row],false);
  const repeated=mergeWorkspace(deleted,imported,[row,id]);
  assert.equal(repeated.counts.tableFields,undefined);
  assert.equal(repeated.data.taskCustomColumns.length,0);
  assert.equal(column(nativeJson(repeated.data),'tasks',{operation:'restore',id}).tasks[0].customFields[id],false);
});

test('procurement child fields follow stable step IDs and skip children deleted from a known import',()=>{
  const initial=fixture(),purchase=initial.procurements[0];
  let remote=saveColumn(initial,'procurements','补充','text');
  const id=remote.tableFields.procurements.columns[0].id;
  remote=set(remote,'procurements',purchase.id,id,'旧节点',purchase.steps[0].id);
  remote=set(remote,'procurements',purchase.id,id,'保留节点',purchase.steps[1].id);
  const removed=mutate(initial,'save_procurement',{...purchase,steps:[purchase.steps[1]]});
  const merged=mergeWorkspace(removed,remote,[purchase.id]).data;
  assert.deepEqual(merged.tableFields.procurements.cells,{[tableRowKey(purchase.id,purchase.steps[1].id)]:{[id]:'保留节点'}});
  const cleared=mutate(remote,'save_procurement',{...purchase,steps:[purchase.steps[1]]});
  assert.equal(validateWorkspace(cleared).tableFields.procurements.cells[tableRowKey(purchase.id,purchase.steps[0].id)],undefined);
});

test('workspace import rejects duplicate procurement step ids instead of storing an uneditable record',()=>{
  const data=fixture(),purchase=data.procurements[0];
  const duplicate={...data,procurements:[{...purchase,steps:[...purchase.steps,{...purchase.steps[1],name:'重复节点'}]}]};
  assert.throws(()=>validateWorkspace(duplicate),/采购节点标识重复/);
});
