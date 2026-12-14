import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace,mutationInput} from '../src/workspace/domain.ts';
import {rowGroup} from '../src/workspace/row-order.ts';
import {archiveTaskForest,archiveTreeRows} from '../src/workspace/archive-task-tree.ts';
const uid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const row=(n,extra={})=>({id:uid(n),...extra});
const task=(n,parent='',extra={})=>row(n,{title:`任务${n}`,projectId:uid(100),parentTaskId:parent,archived:false,deletedAt:undefined,progress:42,updates:[{id:uid(99),text:'原记录'}],...extra});
const ordered=data=>data.tasks.map(t=>t.id);
const move=(data,kind,id,targetId,placement='before')=>mutateWorkspace(data,'reorder_rows',{kind,id,targetId,placement},'排序验收','2026-10-27T12:00:00.000Z');
const byId=rows=>[...rows].sort((a,b)=>a.id.localeCompare(b.id));

test('every business collection reorders in both directions without changing any record fields or its input',()=>{
  for(const kind of ['projects','people','procurements','marketOpportunities']){
    const data={...emptyWorkspace(),[kind]:[row(1),row(2),row(3)]},before=structuredClone(data);
    const next=move(data,kind,uid(3),uid(1)).data;
    assert.deepEqual(next[kind].map(r=>r.id),[uid(3),uid(1),uid(2)]);assert.deepEqual(data,before);assert.deepEqual(byId(next[kind]),byId(before[kind]));
    assert.deepEqual(move(next,kind,uid(3),uid(2),'after').data[kind],before[kind]);
  }
});
test('moving a parent moves the entire four-level branch and preserves IDs, hierarchy, notes, progress and all other fields',()=>{
  const data={...emptyWorkspace(),tasks:[task(1),task(2,uid(1)),task(3,uid(2)),task(4,uid(3)),task(5),task(6,uid(5))]};
  const next=move(data,'tasks',uid(5),uid(1)).data;
  assert.deepEqual(ordered(next),[5,6,1,2,3,4].map(uid));assert.deepEqual(byId(next.tasks),byId(data.tasks));
  assert.deepEqual(move(next,'tasks',uid(5),uid(1),'after').data,data);
});
test('siblings can move while parent, hidden siblings and other branches keep their order',()=>{
  const data={...emptyWorkspace(),tasks:[task(1),task(2,uid(1)),task(3,uid(1)),task(4,uid(1)),task(5)]};
  const next=move(data,'tasks',uid(4),uid(2)).data;
  assert.deepEqual(ordered(next),[1,4,2,3,5].map(uid));assert.equal(next.tasks.find(t=>t.id===uid(4)).parentTaskId,uid(1));
});
test('different levels, archive states, missing or identical rows and malformed native payloads are rejected',()=>{
  const data={...emptyWorkspace(),tasks:[task(1),task(2,uid(1)),task(3,'',{archived:true})]};
  for(const [from,to] of [[1,2],[2,1],[1,3],[1,99],[1,1]])assert.throws(()=>move(data,'tasks',uid(from),uid(to)));
  for(const payload of [{kind:'devices',id:uid(1),targetId:uid(2),placement:'before'},{kind:'tasks',id:uid(1),targetId:uid(2),placement:'sideways'},{kind:'tasks',id:uid(1),targetId:uid(2),placement:'before',parentTaskId:''}])assert.throws(()=>mutateWorkspace(data,'reorder_rows',payload,'test'));
  assert(mutationInput.safeParse({revision:0,action:'reorder_rows',payload:{}}).success);
});
test('archived branches follow their frozen paths and historical project groups remain separate',()=>{
  const context={archivedAt:'2026-10-27T00:00:00.000Z',projectId:uid(100),projectName:'原项目',projectCode:'P1',ancestors:[]};
  const a=task(1,'',{archived:true,archiveContext:context}),child=task(2,uid(1),{archived:true,archiveContext:{...context,ancestors:[{id:a.id,title:a.title}]}}),b=task(3,'',{archived:true,archiveContext:context});
  const data={...emptyWorkspace(),tasks:[a,child,b]};const next=move(data,'tasks',b.id,a.id).data;
  assert.deepEqual(ordered(next),[3,1,2].map(uid));assert.deepEqual(byId(next.tasks),byId(data.tasks));
  assert.deepEqual(archiveTreeRows(archiveTaskForest(next.tasks,[])).filter(r=>r.node.task).map(r=>r.node.task.id),[3,1,2].map(uid));
  assert.notEqual(rowGroup('tasks',a),rowGroup('tasks',{...b,archiveContext:{...context,projectName:'改名后的另一份快照'}}));
});
