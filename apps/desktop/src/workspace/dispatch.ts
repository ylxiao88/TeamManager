import {z} from 'zod';
import type {Workspace} from './model.ts';

const id=z.string().uuid();
const text=(limit:number)=>z.string().trim().min(1).max(limit);
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{
  const parsed=new Date(value);
  return !Number.isNaN(parsed.valueOf())&&parsed.toISOString().slice(0,10)===value;
},'日期无效');
const optionalDay=z.union([day,z.literal('')]);
const issueDetails={criteria:z.string().trim().max(5000).default(''),dueDate:optionalDay.default('')};
const reference=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('task'),id,role:z.enum(['delivery','prerequisite'])}).strict(),
  z.object({kind:z.literal('procurement'),id,role:z.literal('prerequisite')}).strict(),
]);
const step=z.object({id,title:text(120),ownerId:id,startDate:optionalDay,dueDate:optionalDay,milestone:z.boolean(),reference:reference.optional()}).strict();
const baseline=z.object({startDate:optionalDay,dueDate:optionalDay}).strict();
const savedStep=step.extend({baseline:baseline.optional()});
const stages=['pending','active','review','closed'] as const;
const ownerList=(min:number)=>z.array(id).min(min).max(500).refine(ids=>new Set(ids).size===ids.length,'交办负责人不能重复');
const owners=ownerList(2);
export const dispatchLabels={pending:'待承接',active:'执行中',review:'待确认',closed:'已关闭'} as const;
const submission=z.object({text:text(5000),at:z.string()}).strict();
const executionNote=z.object({kind:z.literal('note'),text:text(5000)}).strict();
const executionTask=z.object({kind:z.literal('task'),taskId:id}).strict();
const executionPart=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('text'),text:z.string().min(1).max(5000)}).strict(),executionTask,
]);
export const dispatchExecutionLinkLimit=20;
const mixedExecution=z.object({kind:z.literal('mixed'),parts:z.array(executionPart).min(1).max(41)}).strict();
const legacyExecution=z.discriminatedUnion('kind',[executionNote,executionTask]);
const execution=z.discriminatedUnion('kind',[executionNote,executionTask,mixedExecution]).refine(value=>{
  if(value.kind!=='mixed')return true;
  const links=value.parts.filter(part=>part.kind==='task').length;
  const size=value.parts.reduce((length,part)=>length+(part.kind==='text'?part.text.length:0),0);
  return links>0&&links<=dispatchExecutionLinkLimit&&size<=5000;
},'执行情况文本或关联任务过多');
export const dispatchRecord=z.object({
  id,goal:text(1000),...issueDetails,ownerId:id,ownerIds:owners.optional(),issuerId:id,stage:z.enum(stages),
  mentions:z.array(z.object({id,personId:id,at:z.string()}).strict()).max(20),
  steps:z.array(savedStep).max(50),createdAt:z.string(),updatedAt:z.string(),
  submission:submission.optional(),confirmedAt:z.string().optional(),execution:execution.optional(),
  archivedAt:z.string().datetime({offset:true}).optional(),
  deletedAt:z.string().datetime({offset:true}).optional(),
}).strict().refine(item=>!item.ownerIds||item.ownerIds[0]===item.ownerId,'交办负责人数据不一致')
  .refine(item=>!item.archivedAt||!item.deletedAt,'已归档和已删除状态不能并存');
export type Dispatch=z.infer<typeof dispatchRecord>;
export type DispatchStep=z.infer<typeof savedStep>;
export type DispatchReference=z.infer<typeof reference>;
export type DispatchExecution=z.infer<typeof execution>;
export type DispatchExecutionPart=z.infer<typeof executionPart>;
export const dispatchChange=z.discriminatedUnion('operation',[
  z.object({operation:z.literal('issue'),id,goal:text(1000),...issueDetails,ownerId:id,ownerIds:owners.optional(),mentionIds:z.array(id).max(20),afterDispatchId:z.union([id,z.literal('')]).optional()}).strict(),
  z.object({operation:z.literal('set_goal'),id,goal:text(1000)}).strict(),
  z.object({operation:z.literal('set_deadline'),id,dueDate:optionalDay}).strict(),
  z.object({operation:z.literal('set_owners'),id,ownerIds:ownerList(1)}).strict(),
  z.object({operation:z.literal('plan'),id,steps:z.array(step).min(1).max(50)}).strict(),
  z.object({operation:z.literal('create_task'),id,stepId:id,taskAction:z.enum(['save_task','save_task_with_fields']),task:z.record(z.string(),z.unknown())}).strict(),
  z.object({operation:z.literal('submit'),id,text:text(5000)}).strict(),
  z.object({operation:z.literal('confirm'),id}).strict(),
  z.object({operation:z.literal('mark_complete'),id}).strict(),
  z.object({operation:z.literal('archive'),id}).strict(),
  z.object({operation:z.literal('restore_archive'),id}).strict(),
  z.object({operation:z.literal('delete'),id}).strict(),
  z.object({operation:z.literal('restore_deleted'),id}).strict(),
  z.object({operation:z.literal('set_execution'),id,execution:legacyExecution.nullable()}).strict(),
  z.object({operation:z.literal('set_inline_execution'),id,execution:execution.nullable()}).strict(),
]);
export type DispatchChange=z.infer<typeof dispatchChange>;

export function dispatchesInOrder(records:Dispatch[]){
  return [...records].sort((a,b)=>Number(a.stage==='closed')-Number(b.stage==='closed')
    ||(a.dueDate||'9999').localeCompare(b.dueDate||'9999')||b.createdAt.localeCompare(a.createdAt));
}

export function canEditDispatchExecution(item:Dispatch,personId:string){
  return !item.archivedAt&&!item.deletedAt&&item.stage!=='closed'&&(item.issuerId===personId||dispatchOwnerIds(item).includes(personId));
}

export function canManageDispatchRow(item:Dispatch,personId:string){
  return item.issuerId===personId;
}

export function canEditDispatchDetails(item:Dispatch,personId:string){
  return canManageDispatchRow(item,personId)&&!item.archivedAt&&!item.deletedAt&&item.stage!=='closed';
}

export function canMarkDispatchComplete(item:Dispatch,personId:string){
  return item.stage!=='closed'&&item.issuerId===personId&&(item.stage!=='review'||!!item.submission);
}

export function dispatchOwnerIds(item:Pick<Dispatch,'ownerId'|'ownerIds'>){
  return item.ownerIds??[item.ownerId];
}

export function dispatchDisplayStage(item:Dispatch){
  return item.stage==='pending'&&item.execution?'active':item.stage;
}

export function dispatchExecutionParts(value?:DispatchExecution){
  if(!value)return [];
  if(value.kind==='mixed')return value.parts;
  if(value.kind==='task')return [value];
  return [{kind:'text' as const,text:value.text}];
}

export function resolveDispatchExecution(data:Workspace,taskId:string){
  const task=data.tasks.find(item=>item.id===taskId&&!item.deletedAt);
  const project=task&&data.projects.find(item=>item.id===task.projectId);
  if(!task||!project)return undefined;
  return {title:task.title,project:project.name,startDate:task.startDate,dueDate:task.dueDate,progress:task.progress,
    archived:task.archived||project.archived,completed:task.status==='done',cancelled:task.status==='cancelled'};
}

export function resolveDispatchReference(data:Workspace,ref:DispatchReference){
  if(ref.kind==='task')return resolveDispatchExecution(data,ref.id);
  const purchase=data.procurements.find(item=>item.id===ref.id);
  const project=purchase&&data.projects.find(item=>item.id===purchase.projectId&&!item.deletedAt);
  if(!purchase||!project)return undefined;
  return {title:purchase.title,project:project.name,startDate:'',dueDate:purchase.dueDate,
    archived:purchase.archived||project.archived,completed:purchase.status==='completed',cancelled:purchase.status==='cancelled'};
}

export function dispatchStepStatus(data:Workspace,step:DispatchStep,deadline:string){
  const ref=step.reference;
  const source=ref&&resolveDispatchReference(data,ref);
  const blocked=ref?.role==='prerequisite'&&!source?.completed;
  const notices:string[]=[];
  if(ref&&!source)notices.push('关联记录暂不可用');
  if(source){
    if(source.archived)notices.push('关联记录已归档');
    if(source.cancelled)notices.push('关联记录已取消');
    if(step.baseline&&(step.baseline.startDate!==source.startDate||step.baseline.dueDate!==source.dueDate))notices.push('关联记录排期已调整');
    if(deadline&&source.dueDate>deadline)notices.push('关联记录晚于交办截止日期，请协调');
  }
  if(blocked)notices.push('前置未满足');
  return {source,blocked,notices};
}

export function dispatchRisks(data:Workspace,item:Dispatch,today:string){
  if(item.stage==='closed')return [];
  return [...new Set([
    ...(item.dueDate&&item.dueDate<today?['交办已逾期']:[]),
    ...item.steps.flatMap(step=>[
      ...dispatchStepStatus(data,step,item.dueDate).notices,
      ...(item.dueDate&&step.dueDate>item.dueDate?['计划步骤晚于交办截止日期']:[]),
    ]),
  ])];
}

export const dispatchOwnerOptions=(data:Workspace)=>data.people.filter(person=>person.active&&!person.deletedAt);

export const eligibleDispatchPeople=(data:Workspace,devices:readonly string[])=>{
  const members=new Set(devices);
  const bound=new Set(data.deviceBindings?.filter(entry=>members.has(entry.deviceId)).map(entry=>entry.personId));
  return dispatchOwnerOptions(data).filter(person=>bound.has(person.id));
};

export function changeDispatch(data:Workspace,change:DispatchChange,actorId:string,devices:string[],at:string,uuid:()=>string,
  createTask:(action:'save_task'|'save_task_with_fields',payload:Record<string,unknown>)=>string,
  fail:(message:string)=>never){
  const eligible=eligibleDispatchPeople(data,devices);
  if(!eligible.some(person=>person.id===actorId))fail('请先关联有效的工作组成员姓名');
  let records=data.dispatches??=[];
  if(change.operation==='issue'){
    if(records.some(item=>item.id===change.id))fail('交办已存在，请刷新后查看');
    if([data.people,data.projects,data.tasks,data.procurements,data.marketOpportunities||[]].some(rows=>rows.some(row=>row.id===change.id)))fail('交办标识与已有记录冲突');
    if(change.ownerIds&&change.ownerIds[0]!==change.ownerId)fail('交办负责人数据不一致');
    const ownerOptions=new Set(dispatchOwnerOptions(data).map(person=>person.id));
    if(!dispatchOwnerIds(change).every(id=>ownerOptions.has(id)))fail('请从人员管理选择有效的负责人');
    if(!change.mentionIds.every(id=>eligible.some(person=>person.id===id)))fail('提及的成员不可用，请刷新后重选');
    const {id,goal,criteria,dueDate,ownerId,ownerIds,mentionIds,afterDispatchId}=change;
    if(afterDispatchId!==undefined&&!data.dispatchManualOrder){
      records=data.dispatches=dispatchesInOrder(records);
      data.dispatchManualOrder=true;
    }
    const anchor=afterDispatchId?records.find(item=>item.id===afterDispatchId&&!item.archivedAt&&!item.deletedAt):undefined;
    if(afterDispatchId&&!anchor)fail('插入位置不存在，请刷新后重试');
    const item:Dispatch={id,goal,criteria,dueDate,ownerId,...(ownerIds?{ownerIds}:{}),issuerId:actorId,stage:'pending',
      mentions:[...new Set(mentionIds)].map(personId=>({id:uuid(),personId,at})),steps:[],createdAt:at,updatedAt:at};
    records.splice(anchor?records.indexOf(anchor)+1:records.length,0,item);
    return {target:goal,action:'发起交办'};
  }
  const item=records.find(row=>row.id===change.id)??fail('交办不存在或不可访问');
  if(change.operation==='delete'||change.operation==='restore_deleted'){
    if(!canManageDispatchRow(item,actorId))fail('只有发起人可以删除或恢复交办');
    if(item.archivedAt)fail('请先恢复已归档交办');
    const deleting=change.operation==='delete';
    if(deleting===!!item.deletedAt)fail(deleting?'交办已删除':'交办尚未删除');
    if(deleting)item.deletedAt=at;
    else delete item.deletedAt;
    item.updatedAt=at;
    return {target:item.goal,action:deleting?'删除交办':'恢复已删除交办'};
  }
  if(item.deletedAt)fail('请先恢复已删除交办');
  if(change.operation==='archive'||change.operation==='restore_archive'){
    if(!canManageDispatchRow(item,actorId))fail('只有发起人可以归档或恢复交办');
    const archiving=change.operation==='archive';
    if(archiving===!!item.archivedAt)fail(archiving?'交办已归档':'交办尚未归档');
    if(archiving)item.archivedAt=at;
    else delete item.archivedAt;
    item.updatedAt=at;
    return {target:item.goal,action:archiving?'归档交办':'恢复交办归档'};
  }
  if(item.archivedAt)fail('请先恢复已归档交办');
  if(change.operation==='set_deadline'){
    if(!canEditDispatchDetails(item,actorId))fail('只有发起人可以修改未关闭交办的截止日期');
    item.dueDate=change.dueDate;
    item.updatedAt=at;
    return {target:item.goal,action:'修改交办截止日期'};
  }
  if(change.operation==='set_goal'||change.operation==='set_owners'){
    if(!canEditDispatchDetails(item,actorId))fail('只有发起人可以修改未关闭交办的目标和负责人');
    if(change.operation==='set_goal')item.goal=change.goal;
    else{
      const valid=new Set(dispatchOwnerOptions(data).map(person=>person.id));
      if(!change.ownerIds.every(id=>valid.has(id)))fail('请从人员管理选择有效的负责人');
      item.ownerId=change.ownerIds[0];
      if(change.ownerIds.length>1)item.ownerIds=change.ownerIds;
      else delete item.ownerIds;
    }
    item.updatedAt=at;
    return {target:item.goal,action:change.operation==='set_goal'?'修改交办目标':'修改交办负责人'};
  }
  if(change.operation==='set_execution'||change.operation==='set_inline_execution'){
    if(!canEditDispatchExecution(item,actorId))fail('只有发起人和负责人可以修改未关闭交办的执行情况');
    if(change.operation==='set_execution'&&item.execution?.kind==='mixed')fail('请升级客户端后编辑含任务引用的执行情况');
    const taskIds=(value?:DispatchExecution)=>dispatchExecutionParts(value).flatMap(part=>part.kind==='task'?[part.taskId]:[]);
    const retained=new Set(taskIds(item.execution));
    for(const taskId of new Set(taskIds(change.execution??undefined))){
      if(retained.has(taskId))continue;
      const source=resolveDispatchExecution(data,taskId);
      if(!source||source.archived||source.cancelled)fail('请选择仍可使用的任务');
    }
    if(change.execution)item.execution=change.execution;
    else delete item.execution;
    item.updatedAt=at;
    return {target:item.goal,action:'更新交办执行情况'};
  }
  if(change.operation==='confirm'||change.operation==='mark_complete'){
    if(change.operation==='confirm'){
      if(item.issuerId!==actorId||item.stage!=='review'||!item.submission)fail('只有发起人可以确认已提交的交付成果');
    }else{
      if(item.issuerId!==actorId)fail('只有发起人可以标记交办完成');
      if(!canMarkDispatchComplete(item,actorId))fail(item.stage==='closed'?'交办已完成':'交办缺少已提交的交付成果');
      if(item.stage!=='review'&&item.steps.some(step=>dispatchStepStatus(data,step,item.dueDate).blocked))fail('前置未满足，请先处理前置依赖');
    }
    item.stage='closed';item.confirmedAt=at;item.updatedAt=at;
    return {target:item.goal,action:change.operation==='confirm'?'确认交办':'标记交办完成'};
  }
  if(!dispatchOwnerIds(item).includes(actorId)||!['pending','active'].includes(item.stage))fail('当前只能由负责人维护执行中的交办');
  if(change.operation==='plan'){
    if(new Set(change.steps.map(step=>step.id)).size!==change.steps.length)fail('计划步骤标识重复');
    item.steps=change.steps.map(step=>{
      if(!data.people.some(person=>person.id===step.ownerId&&person.active&&!person.deletedAt))fail('请选择有效的步骤责任人');
      if(!step.dueDate)fail('请填写步骤截止日期');
      if(step.startDate&&step.dueDate&&step.startDate>step.dueDate)fail('步骤截止日期不能早于开始日期');
      if(!step.reference)return step;
      const previous=item.steps.find(row=>row.id===step.id);
      if(previous?.reference?.id===step.reference.id&&previous.reference.kind===step.reference.kind&&previous.reference.role===step.reference.role)
        return {...step,baseline:previous.baseline};
      const source=resolveDispatchReference(data,step.reference)??fail('关联记录暂不可用');
      if(source.archived||source.cancelled)fail('请选择仍可使用的关联记录');
      return {...step,baseline:{startDate:source.startDate,dueDate:source.dueDate}};
    });
    item.stage='active';item.updatedAt=at;
    return {target:item.goal,action:'保存交办计划'};
  }
  if(item.stage!=='active'||!item.steps.length)fail('请先提交承接计划');
  if(change.operation==='create_task'){
    const step=item.steps.find(row=>row.id===change.stepId)??fail('计划步骤不存在');
    if(step.reference||Object.prototype.hasOwnProperty.call(change.task,'id'))fail('此步骤已有关联或请求不是新建任务');
    if(!data.projects.some(project=>project.id===change.task.projectId&&!project.archived&&!project.deletedAt))fail('请选择可新增任务的项目');
    const taskId=createTask(change.taskAction,change.task);
    step.reference={id:taskId,kind:'task',role:'delivery'};
    const created=resolveDispatchReference(data,step.reference)??fail('新任务尚未保存');
    step.baseline={startDate:created.startDate,dueDate:created.dueDate};
    item.updatedAt=at;
    return {target:item.goal,action:'新建并关联交办任务'};
  }
  if(item.steps.some(step=>dispatchStepStatus(data,step,item.dueDate).blocked))fail('前置未满足，请先处理前置依赖');
  item.submission={text:change.text,at};item.stage='review';item.updatedAt=at;
  return {target:item.goal,action:'提交交办成果'};
}
