import test from 'node:test';
import assert from 'node:assert/strict';
import {calendarItems,changedDates,deadline} from '../src/workspace/calendar-items.ts';

test('calendar shifts ranges across leap days and rejects reversed dates',()=>{
 const task={start:'2028-02-28',due:'2028-03-01'};
 assert.deepEqual(changedDates(task,'bar','2028-02-29','2028-03-01'),{start:'2028-02-29',end:'2028-03-02'});
 assert.equal(changedDates(task,'start',task.start,'2028-03-02'),null);
 assert.equal(changedDates(task,'end',task.due,'2028-02-27'),null);
 assert.equal(changedDates(task,'end',task.due,'2028-03-10').start,task.start);
 assert.equal(deadline(task,'2028-03-02').tone,'overdue');
});
test('calendar excludes archived or deleted work and preserves step siblings',async()=>{
 const p={id:'p',memberIds:[],progress:0};
 const t={id:'t',projectId:p.id,progress:20,collaboratorIds:[],title:'A'};
 const steps=[{id:'a',dueDate:''},{id:'b',dueDate:'2028-01-01'}];
 const data={projects:[p],tasks:[t,{...t,id:'gone',deletedAt:'x'},{...t,id:'old',archived:true}],
  procurements:[{projectId:p.id,id:'order',steps}],dispatches:[{id:'d',issuerId:'other',ownerId:'me'}]};
 const rows=calendarItems(data,'me',true,(a,v)=>v,()=>{throw Error()});
 assert.equal(rows.filter(i=>i.kind==='tasks').length,1);
 assert.equal(rows.find(i=>i.kind==='dispatches').move,undefined);
 const payload=await rows.find(i=>i.id==='order/a').move('','2028-01-02');
 assert.deepEqual(payload.steps,[{id:'a',dueDate:'2028-01-02'},steps[1]]);
 assert.equal(steps[0].dueDate,'');
});
