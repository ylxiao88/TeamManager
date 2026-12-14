import assert from 'node:assert/strict';
import test from 'node:test';
import {emptyWorkspace,mutateWorkspace} from '../src/workspace/domain.ts';
import {dispatchDisplayStage,dispatchesInOrder,dispatchOwnerIds,dispatchRisks,dispatchStepStatus,resolveDispatchExecution} from '../src/workspace/dispatch.ts';
import {editExecutionLine,executionFromLine,executionLine,executionQuery,insertExecutionTask} from '../src/workspace/dispatch-execution-input.ts';
import {mergeSharedMarket,validateWorkspace} from '../src/workspace/workspace-import.ts';
import {elapsedShanghaiDays} from '../src/workspace/task-deadline.ts';

const at='2026-12-02T06:00:00Z',deadline='2026-12-31';
const uuid=()=>crypto.randomUUID();
const devices=['A'.repeat(52),'B'.repeat(52),'C'.repeat(52)];
const edit=(data,action,payload,actorPersonId,knownDeviceIds=devices)=>
  mutateWorkspace(data,action,payload,'测试成员',at,undefined,{actorPersonId,knownDeviceIds}).data;
const change=(data,actor,operation,payload,roster)=>edit(data,'change_dispatch',{operation,...payload},actor,roster);
const task=(projectId,title)=>({projectId,title,description:'',ownerId:'',collaboratorIds:[],startDate:'',dueDate:'2026-12-10',
  status:'in_progress',priority:'medium',progress:30,dependencyIds:[],milestone:false});
function fixture(){
  let data=emptyWorkspace();
  for(const name of ['发起人','总负责人','旁观成员'])
    data=edit(data,'save_person',{name,role:'研发',department:'项目组',email:'',active:true});
  const [issuer,owner,other]=data.people.map(person=>person.id);
  data.deviceBindings=devices.map((deviceId,index)=>({deviceId,personId:data.people[index].id}));
  for(const code of ['A','B'])data=edit(data,'save_project',{name:`项目 ${code}`,code,description:'',ownerId:issuer,memberIds:[],
    status:'active',priority:'medium',startDate:'',dueDate:deadline,budget:0});
  const [projectId,secondProject]=data.projects.map(project=>project.id);
  data=edit(data,'save_task',task(projectId,'接口联调'));
  return {data,projectId,secondProject,issuer,owner,other,source:data.tasks[0]};
}
const issue=(id,ownerId,mentionIds=[])=>({id,ownerId,mentionIds,goal:'月底前交付 Demo',criteria:'演示通过',dueDate:deadline});
const step=(ownerId,title,reference)=>({id:uuid(),ownerId,title,reference,startDate:'',dueDate:deadline,milestone:true});
const ref=(id,role='delivery')=>({kind:'task',role,id});

test('the issuer can set, change and clear the deadline on a published dispatch',()=>{
  const {data:initial,issuer,owner,source}=fixture();
  const id=uuid();
  let data=change(initial,issuer,'issue',{...issue(id,owner),dueDate:''});
  const setDeadline=(actor,dueDate)=>change(data,actor,'set_deadline',{id,dueDate});
  assert.throws(()=>setDeadline(owner,'2026-12-15'),/只有发起人/);
  assert.throws(()=>setDeadline(issuer,'2026-02-30'),/日期无效|Invalid/);
  data=setDeadline(issuer,'2026-12-15');
  assert.equal(data.dispatches[0].dueDate,'2026-12-15');
  data=setDeadline(issuer,'2026-12-18');
  assert.equal(data.dispatches[0].dueDate,'2026-12-18');
  data=setDeadline(issuer,'');
  assert.equal(data.dispatches[0].dueDate,'');
  assert.equal(data.dispatches[0].stage,'pending');
  assert.deepEqual(data.tasks[0],source);
  const archived=change(data,issuer,'archive',{id});
  assert.throws(()=>change(archived,issuer,'set_deadline',{id,dueDate:deadline}),/先恢复/);
  data=change(data,issuer,'mark_complete',{id});
  assert.throws(()=>setDeadline(issuer,deadline),/未关闭/);
});

test('dispatch insertion keeps the displayed order and appends only from the bottom entrance',()=>{
  const {data:initial,issuer,owner}=fixture();
  const first=issue(uuid(),owner),second={...issue(uuid(),owner),dueDate:'2026-12-05'};
  let data=change(initial,issuer,'issue',first);
  data=change(data,issuer,'issue',second);
  const middle={...issue(uuid(),owner),dueDate:'',afterDispatchId:second.id};
  data=change(data,issuer,'issue',middle);
  assert.equal(validateWorkspace(data).dispatchManualOrder,true);
  assert.deepEqual(data.dispatches.map(item=>item.id),[second.id,middle.id,first.id]);
  const last={...issue(uuid(),owner),dueDate:'2026-12-01',afterDispatchId:''};
  data=change(data,issuer,'issue',last);
  assert.deepEqual(data.dispatches.map(item=>item.id),[second.id,middle.id,first.id,last.id]);
  data=change(data,issuer,'archive',{id:middle.id});
  assert.throws(()=>change(data,issuer,'issue',{...issue(uuid(),owner),afterDispatchId:middle.id}),/插入位置不存在/);
});

test('dispatch age advances at Shanghai midnight and counts calendar dates',()=>{
  assert.equal(elapsedShanghaiDays('2026-12-31T15:59:59Z','2026-12-31'),0);
  assert.equal(elapsedShanghaiDays('2026-12-31T15:59:59Z','2027-01-01'),1);
  assert.equal(elapsedShanghaiDays('2026-12-31T16:00:00Z','2027-01-01'),0);
  assert.equal(elapsedShanghaiDays('2024-02-28T23:59:59+08:00','2024-03-02'),3);
  assert.equal(elapsedShanghaiDays('2026-12-31T16:00:00Z','2026-12-31'),0);
  assert.equal(elapsedShanghaiDays('','2027-01-01'),null);
  assert.equal(elapsedShanghaiDays('2026-12-31T16:00:00Z','2027-02-30'),null);
});

test('all assigned owners share one lifecycle and legacy records keep their single owner',()=>{
  const {data:initial,issuer,owner,other}=fixture();
  const legacy=issue(uuid(),owner),shared={...issue(uuid(),owner),ownerIds:[owner,other]};
  let data=change(initial,issuer,'issue',legacy);
  assert.deepEqual(dispatchOwnerIds(data.dispatches[0]),[owner]);
  assert.throws(()=>change(data,issuer,'issue',{...shared,ownerIds:[other,owner]}),/数据不一致/);
  assert.throws(()=>change(data,issuer,'issue',{...shared,ownerIds:[owner,owner]}),/不能重复/);
  data=change(data,issuer,'issue',shared);
  assert.deepEqual(validateWorkspace(data).dispatches,data.dispatches);
  assert.throws(()=>change(data,issuer,'plan',{id:shared.id,steps:[step(issuer,'未承接')]}),/负责人/);
  data=change(data,other,'set_inline_execution',{id:shared.id,execution:{kind:'note',text:'共同执行'}});
  data=change(data,other,'plan',{id:shared.id,steps:[step(other,'联调')]});
  data=change(data,owner,'submit',{id:shared.id,text:'已交付'});
  assert.throws(()=>change(data,other,'confirm',{id:shared.id}),/发起人/);
  data=change(data,issuer,'confirm',{id:shared.id});
  assert.deepEqual(data.dispatches.map(row=>row.stage),['pending','closed']);
  assert.deepEqual(dispatchOwnerIds(data.dispatches[1]),[owner,other]);
});

test('an active person can be assigned before connecting a device',()=>{
  const {data:initial,issuer,owner,other}=fixture();
  const [person]=initial.people.filter(person=>person.id===other);
  const knownDevices=devices.slice(0,2);
  const newDispatch={...issue(uuid(),owner),ownerIds:[owner,other]};
  const data=change(initial,issuer,'issue',newDispatch,knownDevices);
  assert.deepEqual(dispatchOwnerIds(data.dispatches[0]),[owner,other]);
  assert.throws(()=>change(data,other,'plan',{id:newDispatch.id,steps:[step(other,'联调')]},knownDevices),/关联有效的工作组成员/);
  assert.throws(()=>change(initial,issuer,'issue',{...newDispatch,mentionIds:[other]},knownDevices),/提及的成员不可用/);
  const inactive=edit(initial,'save_person',{...person,active:false});
  assert.throws(()=>change(inactive,issuer,'issue',newDispatch,knownDevices),/人员管理/);
  const deleted=edit(initial,'delete_person',{id:other});
  assert.throws(()=>change(deleted,issuer,'issue',newDispatch,knownDevices),/人员管理/);
  const connected=change(data,other,'plan',{id:newDispatch.id,steps:[step(other,'联调')]});
  assert.equal(connected.dispatches[0].stage,'active');
});

test('the issuer can edit a published dispatch and reassign responsibility without changing delivery records',()=>{
  const {data:initial,issuer,owner,other,source}=fixture();
  const id=uuid();
  let data=change(initial,issuer,'issue',issue(id,owner,[other]));
  data=change(data,owner,'plan',{id,steps:[step(owner,'联调',ref(source.id))]});
  data=change(data,owner,'set_inline_execution',{id,execution:{kind:'task',taskId:source.id}});
  const previous=structuredClone(data.dispatches[0]);
  assert.throws(()=>change(data,owner,'set_goal',{id,goal:'无权修改'}),/只有发起人/);
  assert.throws(()=>change(data,other,'set_owners',{id,ownerIds:[other]}),/只有发起人/);
  assert.throws(()=>change(data,issuer,'set_owners',{id,ownerIds:[uuid()]}),/人员管理/);
  assert.throws(()=>change(data,issuer,'set_owners',{id,ownerIds:[]}));
  data=change(data,issuer,'set_goal',{id,goal:'更新联调目标'});
  data=change(data,issuer,'set_owners',{id,ownerIds:[other,owner]});
  assert.deepEqual(dispatchOwnerIds(data.dispatches[0]),[other,owner]);
  data=change(data,issuer,'set_owners',{id,ownerIds:[other]});
  assert.deepEqual(data.dispatches[0],{...previous,goal:'更新联调目标',ownerId:other});
  assert.deepEqual(data.tasks,initial.tasks);
  assert.throws(()=>change(data,owner,'set_inline_execution',{id,execution:null}),/发起人和负责人/);
  const archived=change(data,issuer,'archive',{id});
  assert.throws(()=>change(archived,issuer,'set_goal',{id,goal:'修改档案'}),/已归档/);
  data=change(data,other,'submit',{id,text:'已交付'});
  data=change(data,issuer,'confirm',{id});
  assert.throws(()=>change(data,issuer,'set_owners',{id,ownerIds:[owner]}),/未关闭/);
});

test('two independent dispatches can reference one task across projects and archive preserves references',()=>{
  const {data:initial,secondProject,issuer,owner,other,source}=fixture();
  const first=uuid(),second=uuid(),linked=step(owner,'联调',ref(source.id)),fresh=step(owner,'脚本');
  let data=change(initial,issuer,'issue',issue(first,owner,[other]));
  data=change(data,other,'issue',issue(second,owner));
  assert.deepEqual(data.dispatches[0].mentions.map(row=>row.personId),[other]);
  assert.throws(()=>change(data,other,'plan',{id:first,steps:[linked]}),/负责人/);
  data=change(data,owner,'plan',{id:first,steps:[linked,fresh]});
  data=change(data,owner,'plan',{id:second,steps:[step(owner,'第二个引用',ref(source.id))]});
  data=change(data,owner,'plan',{id:first,steps:[linked,{...fresh,startDate:'2026-12-04',dueDate:'2026-12-20'}]});
  assert.deepEqual(data.dispatches[0].steps.map(row=>row.id),[linked.id,fresh.id]);
  assert.equal(data.dispatches[0].steps[1].dueDate,'2026-12-20');
  const linkedInput={id:first,stepId:fresh.id,taskAction:'save_task',task:task(secondProject,'演示脚本')};
  assert.throws(()=>change(data,owner,'create_task',{...linkedInput,task:{...linkedInput.task,projectId:uuid()}}),/新增任务的项目/);
  assert.equal(data.tasks.length,1);
  data=change(data,owner,'create_task',linkedInput);
  assert.equal(data.tasks.length,2);
  assert.deepEqual(data.tasks[0],source);
  assert.equal(data.dispatches[0].steps[1].reference.id,data.tasks[1].id);
  assert.throws(()=>change(data,owner,'create_task',linkedInput),/已有关联/);
  data=edit(data,'save_task',{...source,dueDate:'2027-01-03'});
  assert(dispatchRisks(data,data.dispatches[0],deadline).includes('关联记录排期已调整'));
  assert(dispatchRisks(data,data.dispatches[1],deadline).includes('关联记录晚于交办截止日期，请协调'));
  data=edit(data,'archive',{kind:'task',id:source.id});
  assert(dispatchRisks(data,data.dispatches[0],deadline).includes('关联记录已归档'));
  assert.throws(()=>change(data,owner,'plan',{id:first,steps:[{...linked,reference:ref(source.id,'prerequisite')}]}),/仍可使用/);
  data=change(data,owner,'submit',{id:first,text:'演示记录'});
  data=change(data,owner,'submit',{id:second,text:'第二份成果'});
  assert.throws(()=>change(data,owner,'confirm',{id:first}),/发起人/);
  assert.throws(()=>change(data,issuer,'confirm',{id:second}),/发起人/);
  const before=structuredClone(data);
  data=change(data,issuer,'confirm',{id:first});
  assert.equal(data.dispatches[0].stage,'closed');
  assert.deepEqual(data.dispatches[1],before.dispatches[1]);
  assert.deepEqual(data.tasks,before.tasks);
  data=change(data,other,'confirm',{id:second});
  assert.deepEqual(data.dispatches.map(item=>item.stage),['closed','closed']);
  assert.deepEqual(mergeSharedMarket(data,emptyWorkspace()).data.dispatches,validateWorkspace(data).dispatches);
});

test('unknown sources remain redacted and block only prerequisites until the actual done state arrives',()=>{
  const {data:initial,issuer,owner,other,source}=fixture();
  const id=uuid(),prerequisite=step(owner,'等待联调',ref(source.id,'prerequisite'));
  let data=change(initial,issuer,'issue',issue(id,owner));
  assert.throws(()=>change(data,owner,'plan',{id,steps:[step(owner,'外组记录',ref(uuid()))]}),/暂不可用/);
  data=change(data,owner,'plan',{id,steps:[prerequisite]});
  let cached={...data,tasks:[]};
  const missing=dispatchStepStatus(cached,data.dispatches[0].steps[0],deadline);
  assert.deepEqual(missing,{source:undefined,blocked:true,notices:['关联记录暂不可用','前置未满足']});
  assert.throws(()=>change(data,owner,'submit',{id,text:'未满足'}),/前置未满足/);
  data=edit(data,'save_task',{...source,status:'done',progress:100});
  assert.equal(dispatchStepStatus(data,data.dispatches[0].steps[0],deadline).blocked,false);
  assert.equal(data.dispatches[0].stage,'active');
  data=change(data,owner,'submit',{id,text:'可以验收'});
  assert.throws(()=>change(data,issuer,'confirm',{id},devices.slice(1)),/有效的工作组成员/);
  assert.throws(()=>change(data,issuer,'issue',{...issue(uuid(),owner),issuerId:other}),/Unrecognized|unrecognized|无效/);
  assert.throws(()=>change(data,issuer,'issue',issue(source.id,owner)),/与已有记录冲突/);
});

test('the issuer can archive and restore a closed dispatch without changing its references',()=>{
  const {data:initial,issuer,owner,source}=fixture();
  const id=uuid(),otherId=uuid(),archiveAt='2026-12-03T12:30:00Z';
  let data=change(initial,issuer,'issue',issue(id,owner));
  data=change(data,issuer,'issue',issue(otherId,owner));
  data=change(data,owner,'plan',{id,steps:[step(owner,'联调',ref(source.id))]});
  data=change(data,owner,'submit',{id,text:'联调演示已完成'});
  data=change(data,issuer,'confirm',{id});
  const before=structuredClone(data);
  assert.throws(()=>change(data,owner,'archive',{id}),/只有发起人/);
  data=mutateWorkspace(data,'change_dispatch',{operation:'archive',id},'发起人',archiveAt,undefined,
    {actorPersonId:issuer,knownDeviceIds:devices}).data;
  assert.deepEqual(data.dispatches[0],{...before.dispatches[0],archivedAt:archiveAt,updatedAt:archiveAt});
  assert.deepEqual(data.dispatches[1],before.dispatches[1]);
  assert.deepEqual(data.tasks,before.tasks);
  assert.deepEqual(validateWorkspace(data).dispatches,data.dispatches);
  assert.throws(()=>change(data,issuer,'archive',{id}),/已归档/);
  assert.throws(()=>change(data,owner,'restore_archive',{id}),/只有发起人/);
  data=change(data,issuer,'restore_archive',{id});
  assert.deepEqual(data.dispatches,before.dispatches);
  assert.throws(()=>change(data,issuer,'restore_archive',{id}),/尚未归档/);
});

test('only the issuer can mark a new dispatch complete and then archive it',()=>{
  const {data:initial,issuer,owner,other,source}=fixture();
  const id=uuid(),second=uuid();
  let data=change(initial,issuer,'issue',issue(id,owner));
  data=change(data,other,'issue',issue(second,owner));
  assert.throws(()=>change(data,owner,'mark_complete',{id}),/只有发起人/);
  assert.throws(()=>change(data,other,'mark_complete',{id}),/只有发起人/);
  assert.throws(()=>change(data,issuer,'mark_complete',{id},devices.slice(1)),/有效的工作组成员/);
  const before=structuredClone(data);
  data=change(data,issuer,'mark_complete',{id});
  assert.deepEqual(data.dispatches[0],{...before.dispatches[0],stage:'closed',confirmedAt:at});
  assert.deepEqual(data.dispatches[1],before.dispatches[1]);
  assert.throws(()=>change(data,issuer,'mark_complete',{id}),/已完成/);
  data=change(data,issuer,'archive',{id});
  assert.equal(data.dispatches[0].archivedAt,at);
  assert.deepEqual(data.tasks,[source]);
});

test('archive and recoverable deletion preserve an open dispatch and block edits until restored',()=>{
  const {data:initial,issuer,owner,source}=fixture();
  const id=uuid();
  let data=change(initial,issuer,'issue',issue(id,owner));
  data=change(data,owner,'plan',{id,steps:[step(owner,'联调',ref(source.id))]});
  const original=structuredClone(data.dispatches[0]);
  assert.throws(()=>change(data,owner,'archive',{id}),/只有发起人/);
  data=change(data,issuer,'archive',{id});
  assert.deepEqual(validateWorkspace(data).dispatches[0],{...original,archivedAt:at});
  assert.throws(()=>change(data,issuer,'delete',{id}),/先恢复已归档/);
  assert.throws(()=>change(data,owner,'submit',{id,text:'提交成果'}),/先恢复已归档/);
  data=change(data,issuer,'restore_archive',{id});
  assert.throws(()=>change(data,owner,'delete',{id}),/只有发起人/);
  data=change(data,issuer,'delete',{id});
  assert.deepEqual(validateWorkspace(data).dispatches[0],{...original,deletedAt:at});
  assert.throws(()=>change(data,owner,'restore_deleted',{id}),/只有发起人/);
  assert.throws(()=>change(data,issuer,'archive',{id}),/先恢复已删除/);
  assert.throws(()=>change(data,issuer,'mark_complete',{id}),/先恢复已删除/);
  data=change(data,issuer,'restore_deleted',{id});
  assert.deepEqual(data.dispatches,[original]);
  assert.deepEqual(data.tasks,[source]);
});

test('mark complete preserves legacy dependencies and submitted results',()=>{
  const {data:initial,issuer,owner,source}=fixture();
  const id=uuid(),prerequisite=step(owner,'等待联调',ref(source.id,'prerequisite'));
  let data=change(initial,issuer,'issue',issue(id,owner));
  data=change(data,owner,'plan',{id,steps:[prerequisite]});
  assert.throws(()=>change(data,issuer,'mark_complete',{id}),/前置未满足/);
  data=edit(data,'save_task',{...source,status:'done',progress:100});
  const planned=data;
  const incompleteReview={...planned,dispatches:[{...planned.dispatches[0],stage:'review'}]};
  assert.throws(()=>change(incompleteReview,issuer,'mark_complete',{id}),/缺少已提交的交付成果/);
  data=change(planned,issuer,'mark_complete',{id});
  const completed={...planned.dispatches[0],stage:'closed',confirmedAt:at};
  assert.deepEqual(data.dispatches[0],completed);
  data=change(planned,owner,'submit',{id,text:'保留原成果'});
  const submission=data.dispatches[0].submission;
  data=change(data,issuer,'mark_complete',{id});
  assert.deepEqual(data.dispatches[0],{...completed,submission});
});

test('an issue may omit both details and unscheduled issues still surface real dependency risks',()=>{
  const {data:initial,issuer,owner,source}=fixture();
  const undatedId=uuid(),datedId=uuid();
  let data=change(initial,issuer,'issue',{id:undatedId,goal:'无固定排期',ownerId:owner,mentionIds:[]});
  data=change(data,issuer,'issue',issue(datedId,owner));
  const undated=()=>data.dispatches.find(item=>item.id===undatedId);
  assert.equal(undated().dueDate,'');
  assert.equal(undated().criteria,'');
  assert.deepEqual(dispatchesInOrder(data.dispatches).map(item=>item.id),[datedId,undatedId]);
  assert.deepEqual(dispatchRisks(data,undated(),deadline),[]);
  data=change(data,owner,'plan',{id:undatedId,steps:[step(owner,'外部条件',ref(source.id,'prerequisite'))]});
  assert.deepEqual(dispatchRisks(data,undated(),deadline),['前置未满足']);
  assert.deepEqual(validateWorkspace(data).dispatches,data.dispatches);
  assert.throws(()=>change(data,issuer,'issue',{...issue(uuid(),owner),dueDate:'2026-02-30'}),/日期无效/);
});

test('execution notes and live task references leave the source and dispatch lifecycle independent',()=>{
  const {data:initial,issuer,owner,other,source}=fixture();
  const id=uuid();
  let data=change(initial,issuer,'issue',issue(id,owner));
  const note={id,execution:{kind:'note',text:'  已完成接口梳理  '}};
  assert.throws(()=>change(data,other,'set_execution',note),/发起人和负责人/);
  data=change(data,issuer,'set_execution',note);
  assert.deepEqual(data.dispatches[0].execution,{kind:'note',text:'已完成接口梳理'});
  assert.throws(()=>change(data,owner,'set_execution',{id,execution:{kind:'task',taskId:uuid()}}),/仍可使用/);
  data=change(data,owner,'set_execution',{id,execution:{kind:'task',taskId:source.id}});
  assert.deepEqual(data.tasks,[source]);
  assert.equal(data.dispatches[0].stage,'pending');
  data=edit(data,'save_task',{...source,status:'done',progress:100});
  assert.equal(resolveDispatchExecution(data,source.id).progress,100);
  assert.equal(data.dispatches[0].stage,'pending');
  data=edit(data,'archive',{kind:'task',id:source.id});
  assert.equal(resolveDispatchExecution(data,source.id).archived,true);
  assert.equal(resolveDispatchExecution({...data,tasks:[]},source.id),undefined);
  assert.deepEqual(validateWorkspace(data).dispatches,data.dispatches);
  data=change(data,issuer,'set_execution',{id,execution:null});
  assert.equal(data.dispatches[0].execution,undefined);
  data=change(data,owner,'plan',{id,steps:[step(owner,'已交付')]});
  data=change(data,owner,'submit',{id,text:'已提交'});
  data=change(data,issuer,'confirm',{id});
  assert.throws(()=>change(data,issuer,'set_execution',note),/未关闭/);
});

test('mixed execution stores ordered parts and preserves old links without changing acceptance workflow',()=>{
  const {data:initial,issuer,owner,other,source}=fixture();
  const id=uuid();
  let data=change(initial,issuer,'issue',issue(id,owner));
  const item=()=>data.dispatches[0];
  assert.equal(dispatchDisplayStage(item()),'pending');
  const mixed={kind:'mixed',parts:[{kind:'text',text:'已更新 '},{kind:'task',taskId:source.id},{kind:'text',text:'，等待确认'}]};
  assert.throws(()=>change(data,other,'set_inline_execution',{id,execution:mixed}),/负责人/);
  assert.throws(()=>change(data,owner,'set_inline_execution',{id,execution:{kind:'mixed',parts:[...mixed.parts,{kind:'task',taskId:uuid()}]}}),/仍可使用/);
  data=change(data,issuer,'set_inline_execution',{id,execution:mixed});
  assert.deepEqual(item().execution,mixed);
  assert.equal(dispatchDisplayStage(item()),'active');
  assert.equal(item().stage,'pending');
  assert.deepEqual(data.tasks,[source]);
  assert.throws(()=>change(data,issuer,'set_execution',{id,execution:null}),/升级客户端/);
  assert.deepEqual(validateWorkspace(data).dispatches,data.dispatches);
  data=edit(data,'archive',{kind:'task',id:source.id});
  data=change(data,owner,'set_inline_execution',{id,execution:{...mixed,parts:[...mixed.parts,{kind:'text',text:'。'}]}});
  assert.equal(item().execution.parts[1].taskId,source.id);
  data=change(data,owner,'set_inline_execution',{id,execution:null});
  assert.equal(dispatchDisplayStage(item()),'pending');
});

test('inline selection tracks multiple task IDs through text edits, including identical display titles',()=>{
  const first=uuid(),second=uuid(),titles=()=> '同名';
  let line=executionLine(undefined,titles);
  line=editExecutionLine(line,'前缀 #同',5);
  line=insertExecutionTask(line,executionQuery(line,5),first,titles());
  line=editExecutionLine(line,line.value+'和＃同',line.value.length+3);
  line=insertExecutionTask(line,executionQuery(line,line.value.length),second,titles());
  const mixed=executionFromLine(line);
  assert.deepEqual(mixed.parts,[{kind:'text',text:'前缀 '},{kind:'task',taskId:first},
    {kind:'text',text:' 和'},{kind:'task',taskId:second}]);
  assert.deepEqual(executionFromLine(executionLine(mixed,titles)),mixed);
  const duplicate=executionLine({kind:'mixed',parts:[{kind:'task',taskId:first},{kind:'text',text:' '},{kind:'task',taskId:second}]},titles);
  assert.deepEqual(executionFromLine(editExecutionLine(duplicate,'#同名',0)),{kind:'task',taskId:second});
  assert.deepEqual(executionFromLine(editExecutionLine(duplicate,'#同名',3)),{kind:'task',taskId:first});
  const inserted=editExecutionLine(duplicate,'#同名 '+duplicate.value,4,{start:0,end:0,inputType:'insertFromPaste'});
  assert.deepEqual(inserted.tasks.map(task=>[task.taskId,task.start]),[[first,4],[second,8]]);
  const leading=editExecutionLine(duplicate,'#'+duplicate.value,1);
  assert.deepEqual(leading.tasks.map(task=>[task.taskId,task.start]),[[first,1],[second,5]]);
  const raw=executionLine({kind:'note',text:'原样显示 #不是已关联的任务'},titles);
  assert.equal(executionFromLine(raw).kind,'note');
  const multiline=executionLine({kind:'note',text:'第一行\r\n第二行'},titles);
  assert.deepEqual(executionFromLine(multiline),{kind:'note',text:'第一行\n第二行'});
});
