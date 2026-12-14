import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planEditRetry,mergeLines,editHistory,historyPayload} from '../src/workspace/edit-recovery.ts';
import {cellHistory,cellEdit} from '../src/workspace/cell-history.ts';

test('distinct procurement steps merge by stable id without overwriting newer siblings',()=>{
  const old={id:'p',steps:[{id:'a',note:'x'},{id:'b',note:'y'}]};
  const latest={...old,steps:[{id:'b',note:'Y'},old.steps[0]]};
  const payload={...old,steps:[{id:'a',note:'X'},old.steps[1]]};
  const merge=planEditRetry({procurements:[old]},{procurements:[latest]},'save_procurement',payload);
  assert.deepEqual(merge.payload.steps,[{id:'b',note:'Y'},{id:'a',note:'X'}]);
  assert.equal(planEditRetry({procurements:[old]},{procurements:[{...old,steps:[]}]},'save_procurement',payload),null);
});
test('identical concurrent result is a no-op, undo only reverses own changed fields',()=>{
  const old={id:'t',progress:10,description:'x'};
  const next={...old,progress:20};
  const history=editHistory({tasks:[old]},{tasks:[next]},'save_task',next,12,'g');
  assert.equal(planEditRetry({tasks:[old]},{tasks:[next]},'save_task',next).noop,true);
  assert.equal(editHistory({tasks:[next]},{tasks:[next]},'save_task',next,13,'g'),null);
  assert.deepEqual(historyPayload({tasks:[{...next,description:'B'}]},history,13,'g',true),{...old,description:'B'});
});
test('three-way paragraph merge stops on ambiguous edits',()=>{
  assert.equal(mergeLines('一\n二','甲\n二','一\n乙'),'甲\n乙');
  assert.equal(mergeLines('一','甲','乙'),null);
});
test('cell restore uses fresh row and keeps account details out of history',()=>{
  const before={id:'a',name:'原名',accountEmail:'x',role:'R',active:true};
  const after={...before,name:'新名',accountEmail:'y'};
  const changes=cellHistory({people:[before]},{people:[after]},'save_person',{id:'a'});
  assert.deepEqual(changes.map(c=>c.field),['name']);
  const edit=cellEdit({people:[{...after,role:'新角色'}]},changes[0],before.name);
  assert.equal(edit.payload.role,'新角色');
  assert.equal(edit.payload.accountEmail,undefined);
  assert.equal(cellEdit({people:[{...after,deletedAt:'1'}]},changes[0],before.name),null);
});
