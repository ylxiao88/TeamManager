import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDraftSession} from '../src/workspace/draft-store.ts';

const scope={groupId:'team',deviceId:'machine',userId:'member'};
const base={id:'task-1',progress:30,executionNote:'已安排'};
const edit={table:'tasks',rowId:base.id,field:'executionNote',view:'all',revision:7,base,
  original:{executionNote:'已安排'},value:{executionNote:'已经收到回函\n等候答复'}};

function storage(){
  const data=new Map();
  let fails=false;
  return {
    getItem:key=>data.get(key)??null,
    setItem:(key,value)=>{if(fails)throw new Error('quota');data.set(key,value);},
    removeItem:key=>{if(fails)throw new Error('quota');data.delete(key);},
    fail:next=>{fails=next;},
  };
}

test('debounces local persistence and restores the original field, revision and value',({mock})=>{
  mock.timers.enable({apis:['setTimeout']});
  const disk=storage();
  const session=createDraftSession(scope,()=>disk);
  const id=session.publish(edit,()=>{});
  mock.timers.tick(400);
  const updated={...edit,value:{executionNote:'进一步确认\n已补充材料'}};
  session.publish(updated,()=>{},id);
  mock.timers.tick(499);
  assert.equal(createDraftSession(scope,()=>disk).getSnapshot().recoverable.length,0);
  mock.timers.tick(1);
  assert.deepEqual(session.getSnapshot().stored,[id]);
  const reopened=createDraftSession(scope,()=>disk);
  assert.deepEqual(reopened.getSnapshot().recoverable.map(({updatedAt,id:storedId,...item})=>[storedId,item]),[[id,updated]]);
  const recovered=[];
  reopened.recover(id);
  reopened.register({matches:entry=>entry.view==='all',restore:entry=>recovered.push(entry)});
  assert.equal(recovered.length,1);
  assert.equal(reopened.text(recovered[0]),updated.value.executionNote);
  assert.equal(reopened.complete(id),true);
  assert.deepEqual(createDraftSession(scope,()=>disk).getSnapshot().recoverable,[]);
});

test('isolates workgroup, device, user and record fields including procurement children',()=>{
  const disk=storage();
  const session=createDraftSession(scope,()=>disk);
  session.publish(edit,()=>{});
  session.publish({...edit,field:'description'},()=>{});
  const child={...edit,table:'procurements',rowId:'purchase-1',field:'note'};
  session.publish({...child,childId:'node-1'},()=>{});
  session.publish({...child,childId:'node-2'},()=>{});
  session.flush();
  for(const key of Object.keys(scope))assert.equal(createDraftSession({...scope,[key]:'other'},()=>disk).getSnapshot().recoverable.length,0);
  const ids=createDraftSession(scope,()=>disk).getSnapshot().recoverable.map(entry=>entry.id);
  assert.equal(new Set(ids).size,4);
});

test('editing the same field a second time cannot erase a recoverable draft on Escape',()=>{
  const disk=storage();
  const session=createDraftSession(scope,()=>disk);
  const first=session.publish(edit,()=>{});
  session.flush();
  session.detach(first);
  let cancelled=false;
  const second=session.publish({...edit,value:{executionNote:'后打开的编辑'}},()=>{cancelled=true;});
  assert.notEqual(first,second);
  assert.equal(session.discard(second),true);
  assert.equal(cancelled,true);
  const reopened=createDraftSession(scope,()=>disk);
  assert.equal(reopened.getSnapshot().recoverable[0].id,first);
  assert.deepEqual(reopened.getSnapshot().recoverable[0].value,edit.value);
});

test('preserves the active edit when flushing or abandoning a draft fails',()=>{
  const disk=storage();
  const session=createDraftSession(scope,()=>disk);
  let cancelled=false;
  const id=session.publish(edit,()=>{cancelled=true;});
  disk.fail(true);
  assert.equal(session.flush(),false);
  assert.equal(session.discard(id),false);
  assert.equal(cancelled,false);
  assert.equal(session.getSnapshot().error,'本机草稿保存失败');
  assert.deepEqual(session.readActive()[0].value,edit.value);
  disk.fail(false);
  assert.equal(session.flush(),true);
  assert.equal(session.getSnapshot().error,null);
  assert.deepEqual(session.getSnapshot().stored,[id]);
});
