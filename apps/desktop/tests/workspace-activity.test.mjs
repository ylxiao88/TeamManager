import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyWorkspace,mutateWorkspace} from '../src/workspace/domain.ts';
import {activitiesForProject,searchActivities} from '../src/workspace/workspace-activity.ts';
import {importActivities} from '../src/workspace/workspace-import.ts';

const at='2026-12-03T09:00:00.000Z';
const actor='测试成员';
const project={name:'同名项目',code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};
const newTask=projectId=>({projectId,title:'同名任务',description:'',ownerId:'',collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
const newProcurement=projectId=>({projectId,title:'采购事项',description:'',ownerId:'',status:'active',supplier:'',amount:0,dueDate:'',
  steps:[{name:'申请',ownerId:'',status:'pending',dueDate:'',note:''}]});

test('records from different projects are separated by stable IDs even when names match',()=>{
  let data=emptyWorkspace();
  const activities=[];
  function act(action,payload){
    const result=mutateWorkspace(data,action,payload,actor,at);
    data=result.data;activities.push(result.activity);
    return result.activity;
  }
  const first=act('save_project',project).record.id;
  const second=act('save_project',project).record.id;
  const firstTask=act('save_task',newTask(first)).record;
  const otherTask=act('save_task',newTask(second)).record;
  const firstPurchase=act('save_procurement',newProcurement(first)).record;
  assert.deepEqual(firstTask,{kind:'task',id:data.tasks[0].id,projectId:first});
  assert.deepEqual(otherTask,{kind:'task',id:data.tasks[1].id,projectId:second});
  assert.deepEqual(firstPurchase,{kind:'procurement',id:data.procurements[0].id,projectId:first});
  act('delete_task',{id:firstTask.id});
  act('restore_task',{id:firstTask.id});
  act('delete_project',{id:first});
  assert.deepEqual(activitiesForProject(activities,first).map(activity=>activity.record.kind),['project','task','procurement','task','task','project']);
  assert.deepEqual(activitiesForProject(activities,second).map(activity=>activity.record.kind),['project','task']);
  assert.equal(searchActivities(activitiesForProject(activities,first),' 同名任务 ').length,3);
});

test('activity import preserves typed references and leaves legacy activity searchable team-wide',()=>{
  const typed=mutateWorkspace(emptyWorkspace(),'save_project',project,actor,at).activity;
  const legacy={...typed,id:crypto.randomUUID(),target:'历史同名项目'};
  delete legacy.record;
  const imported=importActivities([typed,legacy]);
  assert.deepEqual(imported,[typed,legacy]);
  assert.deepEqual(activitiesForProject(imported,typed.record.id),[typed]);
  assert.deepEqual(searchActivities(imported,'历史'),[legacy]);
});
