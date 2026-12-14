import {test} from 'node:test';
import assert from 'node:assert/strict';
import {submitWithRebase,planEditRetry,editHistory,historyPayload} from '../src/workspace/edit-recovery.ts';

const base={projects:[{id:'p',name:'原名',budget:15}]};
const rename={id:'p',name:'改名',budget:15};
const latest={projects:[{id:'p',name:'原名',budget:20}]};
test('edit retry carries forward the latest untouched fields and identifies true conflicts',()=>{
  const retry=planEditRetry(base,latest,'save_project',rename);
  assert.deepEqual(retry,{payload:{...rename,budget:20},noop:false,conflicts:[]});
  const conflict=planEditRetry(base,{projects:[{...latest.projects[0],name:'另一人'}]},'save_project',rename);
  assert.deepEqual(conflict.conflicts,[{key:'name',field:'名称',before:'原名',current:'另一人',mine:'改名'}]);
  assert.equal(planEditRetry(base,{projects:[]},'save_project',rename),null);
});
test('undo and redo are revision and group bound and preserve concurrent edits',()=>{
  const saved={projects:[{...rename,budget:20}]};
  const h=editHistory(latest,saved,'save_project',saved.projects[0],42,'team');
  assert.deepEqual(historyPayload(saved,h,42,'team'),latest.projects[0]);
  assert.equal(historyPayload(saved,h,43,'team'),null);
  assert.equal(historyPayload(saved,h,42,'other'),null);
  assert.deepEqual(historyPayload(latest,{...h,redo:true,revision:43},43,'team'),saved.projects[0]);
});
test('structural procurement changes do not offer partial undo',()=>{
  const prior={id:'p',steps:[{id:'a'},{id:'b'}]};
  const next={id:'p',steps:[{id:'a'}]};
  assert.equal(editHistory({procurements:[prior]},{procurements:[next]},'save_procurement',next,3,'g'),null);
});
import {remember,advanceHistory} from '../src/workspace/edit-recovery.ts';
test('multiple saves undo and redo in order, new edit drops redo, bounded to 50',()=>{
  const saved={projects:[rename]};
  const entry=editHistory(base,saved,'save_project',rename,42,'team');
  let stack={past:[],future:[]};
  for(let i=0;i<52;i++)stack=remember(stack,{...entry,title:String(i)});
  assert.equal(stack.past.length,50);
  stack=advanceHistory(advanceHistory(stack,false,43),false,44);
  assert.equal(stack.future.at(-1).title,'50');
  assert.equal(stack.future.at(-1).redo,true);
  stack=advanceHistory(stack,true,45);
  assert.equal(stack.past.at(-1).title,'50');
  assert.equal(stack.past.at(-1).redo,false);
  assert.deepEqual(remember(stack,entry).future,[]);
  assert.deepEqual(remember(stack,null),{past:stack.past,future:[]});
});
test('history tolerates a checkpoint but refuses changed fields or another group',()=>{
  const saved={projects:[rename]};
  const entry=editHistory(base,saved,'save_project',rename,42,'team');
  assert.equal(historyPayload(saved,entry,43,'team',true).name,'原名');
  const preview={...entry,revision:2**52+1};
  assert.equal(historyPayload(saved,preview,44,'team',true).name,'原名');
  assert.equal(historyPayload(latest,preview,44,'team',true),null);
  assert.equal(historyPayload(base,{...preview,redo:true},45,'team',true).name,'改名');
  assert.equal(historyPayload(latest,entry,43,'team',true),null);
  assert.equal(historyPayload(saved,entry,43,'other',true),null);
});
test('dispatch edits can be reversed but not after archival',()=>{
  const original={dispatches:[{id:'d',goal:'原文'}]};
  const saved={dispatches:[{id:'d',goal:'新任务'}]};
  const change={operation:'set_goal',id:'d',goal:'新任务'};
  const entry=editHistory(original,saved,'change_dispatch',change,2,'team');
  assert.deepEqual(historyPayload(saved,entry,2,'team'),{...change,goal:'原文'});
  saved.dispatches[0].archivedAt='today';
  assert.equal(historyPayload(saved,entry,3,'team',true),null);
});

const rejected={code:'conflict',retryable:true};
test('task edit preserves both successive remote changes while saving the local note',async()=>{
  const row={id:'t',priority:'low',progress:0,executionNote:'待确认'};
  let data={tasks:[row]},payload={...row,executionNote:'已确认'};
  const sent=[];
  const result=await submitWithRebase(1,async revision=>{
    sent.push(revision);
    if(revision<3)throw rejected;
    return payload;
  },async(_,revision)=>{
    const fresh={tasks:[{...row,priority:'high',progress:revision===2?50:0}]};
    const plan=planEditRetry(data,fresh,'save_task',payload);
    assert.deepEqual(plan.conflicts,[]);
    data=fresh;
    payload=plan.payload;
    return revision+1;
  });
  assert.deepEqual(sent,[1,2,3]);
  assert.deepEqual(result,{...row,priority:'high',progress:50,executionNote:'已确认'});
});
test('retry stops at three rebases, on a repeated version or on ambiguous failures',async()=>{
  for(const [error,next,limit] of [
    [rejected,n=>n+1,4],[rejected,()=>1,1],
    [{code:'workgroup_timeout',retryable:true},n=>n+1,1],
    [{code:'conflict',retryable:false},n=>n+1,1],
  ]){
    let calls=0;
    await assert.rejects(submitWithRebase(1,async()=>{calls++;throw error;},async(_,n)=>next(n)),e=>e===error);
    assert.equal(calls,limit);
  }
});
test('same-field task edit requires a choice and a matching value needs no second write',async()=>{
  const row={id:'t',executionNote:'原文'},payload={...row,executionNote:'我的输入'};
  const data={tasks:[row]};
  const plan=planEditRetry(data,{tasks:[{...row,executionNote:'团队输入'}]},'save_task',payload);
  assert.equal(plan.conflicts[0].key,'executionNote');
  let writes=0;
  const result=await submitWithRebase(1,async()=>{writes++;throw rejected;},async()=>{
    assert.equal(planEditRetry(data,{tasks:[payload]},'save_task',payload).noop,true);
    return null;
  });
  assert.equal(result,null);
  assert.equal(writes,1);
});
