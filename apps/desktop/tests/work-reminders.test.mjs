import assert from 'node:assert/strict';
import test from 'node:test';
import {buildWorkReminders} from '../src/workspace/work-reminders.ts';

const task=(id,dueDate,other={})=>({id,projectId:'project',title:id,ownerId:'me',collaboratorIds:[],status:'in_progress',progress:20,dueDate,...other});
const dispatch=(id,stage,other={})=>({id,stage,issuerId:'other',ownerId:'other',goal:id,mentions:[],...other});
const mention=(id,personId='me',at='2026-12-03T04:00:00Z')=>({id,personId,at});
const data={people:[],projects:[{id:'project',name:'项目'}],procurements:[],tasks:[
  task('overdue','2026-12-02',{executionMentions:[mention('task-tag'),mention('other-tag','other')]}),
  task('soon','2026-12-10',{ownerId:'other',collaboratorIds:['me']}),
  task('eight-days','2026-12-11'),
  task('archived','2026-12-01',{archived:true,executionMentions:[mention('archive-tag')]}),
  task('deleted','2026-12-01',{deletedAt:'2026-12-02',executionMentions:[mention('deleted-tag')]}),
  task('cancelled','2026-12-01',{status:'cancelled',progress:30}),
],dispatches:[
  dispatch('accept-many','pending',{ownerIds:['other','me'],mentions:[mention('dispatch-tag','me','2026-12-03T05:00:00Z')]}),
  dispatch('review-mine','review',{issuerId:'me'}),
  dispatch('review-others','review',{ownerId:'me'}),
  dispatch('archived','pending',{ownerId:'me',archivedAt:'2026-12-02'}),
  dispatch('deleted','pending',{ownerId:'me',deletedAt:'2026-12-02',mentions:[mention('dispatch-deleted-tag')]}),
]};

test('shared reminders group dispatch work, task deadlines and mentions by exact record identity',()=>{
  const reminders=buildWorkReminders(data,'me','2026-12-03',true,['task-tag','archive-tag']);
  assert.deepEqual(reminders.groups.accept.map(row=>row.targetId),['accept-many']);
  assert.deepEqual(reminders.groups.review.map(row=>row.targetId),['review-mine']);
  assert.deepEqual(reminders.groups.overdue.map(row=>row.targetId),['overdue']);
  assert.deepEqual(reminders.groups.soon.map(row=>row.targetId),['soon']);
  assert.equal(reminders.groups.overdue.some(row=>row.targetId==='cancelled'),false,'已取消任务不应计入逾期');
  assert.equal(reminders.groups.soon.some(row=>row.targetId==='cancelled'),false,'已取消任务不应计入临期');
  assert.deepEqual(reminders.mentionIds,['dispatch-tag','task-tag','archive-tag']);
  assert.equal(reminders.groups.mentions.at(-1).archived,true);
  assert.equal(reminders.unreadMentions,1);
  assert.equal(reminders.badgeCount,5);
});

test('dispatch reminders follow existing access and an unbound device has no reminders',()=>{
  const restricted=buildWorkReminders(data,'me','2026-12-03',false,[]);
  assert.deepEqual(restricted.groups.accept,[]);
  assert.deepEqual(restricted.groups.review,[]);
  assert.deepEqual(restricted.mentionIds,['task-tag','archive-tag']);
  const unbound=buildWorkReminders(data,undefined,'2026-12-03',true,[]);
  assert.equal(unbound.badgeCount,0);
  assert.deepEqual(unbound.mentionIds,[]);
});

test('free text and task links move an inline dispatch out of the acceptance reminder',()=>{
  const executions=[
    {kind:'note',text:'已开始'},
    {kind:'task',taskId:'overdue'},
    {kind:'mixed',parts:[{kind:'text',text:'跟进'},{kind:'task',taskId:'overdue'}]},
    undefined,
  ];
  for(const execution of executions){
    const record=dispatch('inline','pending',{ownerId:'me',execution});
    const reminders=buildWorkReminders({...data,dispatches:[record]},'me','2026-12-03',true,[]);
    assert.equal(reminders.groups.accept.length,execution?0:1);
  }
});
