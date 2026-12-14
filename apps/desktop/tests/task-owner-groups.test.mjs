import test from 'node:test';
import assert from 'node:assert/strict';
import {taskHierarchy,taskOwnerGroups,taskOwnerPath} from '../src/workspace/task-owner-groups.ts';
import {taskProgressRollups} from '../src/workspace/task-progress.ts';

const people=[{id:'a',name:'同名人员',department:'研发'},{id:'b',name:'同名人员',department:'测试'},{id:'old',name:'原成员',deletedAt:'2026-11-26'}];
const task=(id,ownerId,parentTaskId='',progress=0)=>({id,ownerId,parentTaskId,title:id,projectId:'p',progress,status:'in_progress',archived:false});

test('cross-owner hierarchy partitions each task exactly once by its own ID, keeping same-name personnel separate',()=>{
  const tasks=[task('root','a'),task('child','b','root',20),task('grandchild','a','child',80),task('blank','')],before=structuredClone(tasks);
  const groups=taskOwnerGroups(tasks,people);
  assert.deepEqual(groups.map(g=>[g.ownerId,g.tasks.map(t=>t.id)]),[['a',['root','grandchild']],['b',['child']],['',['blank']]]);
  assert.equal(groups[0].label,groups[1].label);assert.notEqual(groups[0].detail,groups[1].detail);
  assert.equal(groups.flatMap(g=>g.tasks).length,tasks.length);assert.deepEqual(tasks,before);
});

test('historical, unknown and empty owners remain visible without inventing a personnel assignment',()=>{
  const groups=taskOwnerGroups([task('old-task','old'),task('missing','missing-person'),task('empty','')],people);
  assert.deepEqual(groups.map(g=>g.label),['原成员（已删除）','原负责人','未指定负责人']);
  assert.equal(groups[1].ownerId,'missing-person');assert.deepEqual(taskOwnerGroups([],people),[]);
});

test('owner changes and filtering recalculate groups and counts without merging by name',()=>{
  const rows=[task('one','a'),task('two','a'),task('three','b')];
  const reassigned=rows.map(t=>t.id==='two'?{...t,ownerId:'b'}:t);
  assert.deepEqual(taskOwnerGroups(reassigned,people).map(g=>g.tasks.length),[1,2]);
  assert.deepEqual(taskOwnerGroups(reassigned.filter(t=>t.id==='two'),people).map(g=>g.ownerId),['b']);
  assert.equal(taskOwnerGroups(rows,[{...people[0],name:'已改名'},people[1]])[0].label,'已改名');
});

test('flat owner paths retain original project and all ancestors; grouping does not change recursive progress',()=>{
  const tasks=[task('root','a'),task('middle','b','root'),task('leaf','a','middle',80),task('sibling','b','root',20)];
  const progress=taskProgressRollups(tasks);
  assert.equal(progress.get('middle'),80);assert.equal(progress.get('root'),50);
  const byId=new Map(tasks.map(task=>[task.id,task]));
  assert.equal(taskOwnerPath(tasks[2],byId,'项目甲'),'项目甲 / root / middle');
  taskOwnerGroups(tasks,people);assert.deepEqual(taskProgressRollups(tasks),progress);
  assert.equal(taskOwnerPath({...tasks[0],parentTaskId:'root'},byId,''),'');
});

test('task indentation follows the full tree before applying an owner or search filter',()=>{
  const tasks=[task('leaf','a','middle'),task('root','a'),task('sibling','a','root'),task('middle','b','root'),task('separate','a')];
  const {ordered,depths}=taskHierarchy(tasks);
  assert.deepEqual(ordered.map(item=>item.id),['root','sibling','middle','leaf','separate']);
  assert.equal(depths.get('middle'),1);
  assert.equal(depths.get('leaf'),2);
  assert.deepEqual(taskOwnerGroups(ordered,people)[0].tasks.map(item=>item.id),['root','sibling','leaf','separate']);
  assert.deepEqual(taskOwnerGroups(ordered.filter(item=>item.id==='leaf'),people)[0].tasks.map(item=>depths.get(item.id)),[2]);
});

test('the owner view can traverse a task chain up to the workspace item limit',()=>{
  const tasks=Array.from({length:5000},(_,index)=>task(String(index),'a',index?String(index-1):''));
  const {ordered,depths}=taskHierarchy(tasks);
  assert.equal(ordered.length,5000);
  assert.equal(depths.get('4999'),4999);
});
