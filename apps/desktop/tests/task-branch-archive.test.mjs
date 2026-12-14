import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace} from '../src/workspace/domain.ts';
const projectFields={name:'整支归档验收',code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};
const fields=projectId=>({projectId,title:'节点',description:'保留范围',executionNote:'保留执行情况',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:35,dependencyIds:[],milestone:false,parentTaskId:''});
const apply=(data,action,payload,at)=>mutateWorkspace(data,action,payload,'整支归档验收',at);
function setup(){const data=apply(emptyWorkspace(),'save_project',projectFields).data;return {data,projectId:data.projects[0].id};}
function add(state,title,parentTaskId='',extra={}){state.data=apply(state.data,'save_task',{...fields(state.projectId),title,parentTaskId,...extra}).data;return state.data.tasks.at(-1).id;}
const get=(data,id)=>data.tasks.find(t=>t.id===id);
const at='2026-10-27T10:11:12.000Z';

test('first- and second-level archive cascade over unfinished descendants, preserving every status/progress and unrelated records',()=>{
  for(const level of [1,2]){
    const state=setup(),root=add(state,'一级'),branch=add(state,'二级',root),leaf=add(state,'三级',branch,{status:'blocked',progress:27}),deep=add(state,'四级',leaf,{progress:42}),sibling=add(state,'兄弟项',root,{status:'todo',progress:0}),outside=add(state,'其他一级');
    state.data=apply(state.data,'add_update',{kind:'task',id:deep,text:'归档前跟踪'}).data;
    const before=structuredClone(state.data),target=level===1?root:branch,ids=level===1?[root,branch,leaf,deep,sibling]:[branch,leaf,deep];
    const result=apply(state.data,'archive',{kind:'task',id:target},at),data=result.data;
    assert.deepEqual(state.data,before,'mutator never changes its input');
    for(const id of ids){const previous=get(before,id),saved=get(data,id);assert(saved.archived);assert.equal(saved.archiveContext.archivedAt,at);assert.deepEqual({...saved,archived:previous.archived,archiveContext:previous.archiveContext,updatedAt:previous.updatedAt},{...previous,archiveContext:previous.archiveContext});assert.equal(saved.status,previous.status);assert.equal(saved.progress,previous.progress);}
    assert.deepEqual(get(data,outside),get(before,outside));
    if(level===2){assert.deepEqual(get(data,root),get(before,root));assert.deepEqual(get(data,sibling),get(before,sibling));}
    assert.deepEqual(get(data,deep).archiveContext.ancestors.map(p=>p.id),[root,branch,leaf]);
    assert(result.activity.target.includes(`含${ids.length-1}个子任务`));
  }
});

test('existing archived snapshots stay immutable and deleted children stay deleted',()=>{
  const state=setup(),root=add(state,'原一级'),old=add(state,'已归档',root,{status:'done'}),active=add(state,'未完成',root),deleted=add(state,'已删除',root,{status:'todo',progress:0});
  state.data=apply(state.data,'archive',{kind:'task',id:old},'2026-10-26T00:00:00.000Z').data;
  state.data=apply(state.data,'delete_task',{id:deleted}).data;
  state.data=apply(state.data,'save_task',{...get(state.data,root),title:'后来改名'}).data;
  const before=structuredClone(state.data),result=apply(state.data,'archive',{kind:'task',id:root},at);
  assert.deepEqual(get(result.data,old),get(before,old));assert.deepEqual(get(result.data,deleted),get(before,deleted));
  assert(get(result.data,active).archived);assert.deepEqual(get(result.data,active).archiveContext.ancestors,[{id:root,title:'后来改名'}]);
  assert(result.activity.target.includes('含1个子任务'));
});

test('unfinished leaf archive is reversible; restoring still requires ancestors first and keeps history',()=>{
  const state=setup(),root=add(state,'一级'),child=add(state,'子项',root),leaf=add(state,'独立末级','',{status:'blocked',progress:27});
  const before=structuredClone(get(state.data,leaf));state.data=apply(state.data,'archive',{kind:'task',id:leaf},at).data;
  assert.equal(get(state.data,leaf).status,'blocked');assert.equal(get(state.data,leaf).progress,27);
  state.data=apply(state.data,'restore',{kind:'task',id:leaf}).data;assert.deepEqual({...get(state.data,leaf),archiveContext:undefined,updatedAt:before.updatedAt},{...before,archiveContext:undefined});
  state.data=apply(state.data,'archive',{kind:'task',id:root},at).data;
  assert.throws(()=>apply(state.data,'restore',{kind:'task',id:child}),/上级任务已归档/);
  state.data=apply(state.data,'restore',{kind:'task',id:root}).data;assert(get(state.data,child).archived,'restore does not silently restore previously archived children');
  state.data=apply(state.data,'restore',{kind:'task',id:child}).data;assert.equal(get(state.data,child).parentTaskId,root);
});

test('invalid branches and archived projects reject the entire operation without partial changes',()=>{
  const state=setup(),root=add(state,'一级'),child=add(state,'子项',root);
  const invalid=structuredClone(state.data);get(invalid,child).projectId=crypto.randomUUID();const before=structuredClone(invalid);
  assert.throws(()=>apply(invalid,'archive',{kind:'task',id:root}),/同一项目/);assert.deepEqual(invalid,before);
  const cycle=structuredClone(state.data);get(cycle,root).parentTaskId=child;assert.throws(()=>apply(cycle,'archive',{kind:'task',id:root}),/循环/);
  const locked=structuredClone(state.data);locked.projects[0].archived=true;assert.throws(()=>apply(locked,'archive',{kind:'task',id:root}),/项目已归档/);
});

test('bounded iterative snapshots handle incremental branch sizes and reject oversized paths atomically',()=>{
  for(const count of [30,100,300]){
    const state=setup();let parentTaskId='';
    for(let i=0;i<count;i++){const id=crypto.randomUUID();state.data.tasks.push({...fields(state.projectId),id,title:`节点${i}`,parentTaskId,archived:false,updates:[],createdAt:at,updatedAt:at});parentTaskId=id;}
    const before=structuredClone(state.data),root=state.data.tasks[0].id;
    if(count===300){assert.throws(()=>apply(state.data,'archive',{kind:'task',id:root},at),/容量/);assert.deepEqual(state.data,before);}
    else{const archived=apply(state.data,'archive',{kind:'task',id:root},at).data;assert(archived.tasks.every(t=>t.archived));assert(new TextEncoder().encode(JSON.stringify(archived)).length<=2_000_000);}
  }
  const state=setup(),root=add(state,'宽分支');
  for(let i=0;i<1000;i++)state.data.tasks.push({...fields(state.projectId),id:crypto.randomUUID(),title:`子项${i}`,parentTaskId:root,archived:false,updates:[],createdAt:at,updatedAt:at});
  const archived=apply(state.data,'archive',{kind:'task',id:root},at).data;assert.equal(archived.tasks.filter(t=>t.archived).length,1001);
});
