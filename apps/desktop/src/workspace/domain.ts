import { z } from 'zod';
import {emptyWorkspace,WORKSPACE_ACTIONS} from './model.ts';
import type {Action,Activity,ActivityRecord,Workspace,Task,Procurement,Project,Person} from './model.ts';
import {taskProgressRollups,withTaskProgress} from './task-progress.ts';
import {changeMarket} from './market-domain.ts';
import {reorderRows,type RowCollection} from './row-order.ts';
import {isAvatarValue} from './avatar-value.ts';
import {patchTaskCustomValues,taskCustomColumnConfig,taskCustomValue,taskRelationResolver} from './task-custom-fields.ts';
import {PROJECT_TYPE_COLUMN_ID,changeTableCell,changeTableColumn,emptyTableFields,sharedColumnChange,tableCellChange,tableRowKey,type ColumnChange,type TableCellChange} from './table-fields.ts';
import {changeDispatch,dispatchChange} from './dispatch.ts';
import {CAPACITY_ERROR,MAX_WORKSPACE_BYTES,DomainError,activeProject,id,liveTasks,name,optionalId,parse,requireValue,taskProject,text,unfinished,unfinishedPurchase,workspaceBytes} from './domain-rules.ts';
import {changeProjectDeletion,createProjectFromTemplate,createProjectTemplate,removeProjectTemplate,saveProject,updateProjectProgress} from './project-domain.ts';
import {addTasks,archiveTaskBranch,changeTaskDeletion,saveTask,writableTask} from './task-domain.ts';
import {saveProcurement} from './procurement-domain.ts';

export {DomainError,MAX_WORKSPACE_BYTES,workspaceBytes} from './domain-rules.ts';
export {taskGraph} from './task-domain.ts';

export const teamProfileSchema=z.object({name:text(40),icon:z.string().max(32768).regex(/^(?:data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2})?$/)}).strict();
export const deviceAvatarSchema=z.object({deviceId:z.string().regex(/^[A-Z2-7]{52}$/),avatarId:z.string().refine(isAvatarValue,'头像格式无效')}).strict();
const personInput = z.object({ id: id.optional(), afterPersonId:id.optional(), name, role: text(80), department: text(80), email: z.union([z.literal(''), z.string().email().max(254)]), active: z.boolean(), accountEmail:z.union([z.literal(''),z.string().trim().email().max(254)]).transform(v=>v.toLowerCase()).optional(), accountAction:z.enum(['link_current','unlink']).optional() });
const archiveInput = z.object({ kind: z.enum(['project','task','procurement']), id });
const updateInput = z.object({ kind: z.enum(['task','procurement']), id, text: text(4000).min(1,'请填写跟踪记录') });
export const mutationInput = z.object({revision:z.number().int().min(0),action:z.enum(WORKSPACE_ACTIONS),payload:z.unknown()});

function changeTaskColumn(data:Workspace,change:ColumnChange,makeId:()=>string){
  const state=emptyTableFields();
  state.columns=data.taskCustomColumns||[];
  state.removed=(data.removedTaskColumns||[]).map(entry=>entry.column);
  const id=change.id;
  const previousValues=change.operation==='restore'
    ?data.removedTaskColumns?.find(entry=>entry.column.id===id)?.values
    :id?Object.fromEntries(data.tasks.flatMap(task=>task.customFields?.[id]!=null?[[task.id,task.customFields[id]]]:[])):undefined;
  if(id&&previousValues)state.cells=Object.fromEntries(Object.entries(previousValues).map(([taskId,value])=>[taskId,{[id]:value}]));
  const {fields,column}=changeTableColumn(state,change,makeId,data.taskRiskColumn?['风险等级']:[],taskRelationResolver(data));
  data.taskCustomColumns=fields.columns;
  if(change.operation==='save'&&id&&fields.cells!==state.cells){
    for(const task of data.tasks)if(task.customFields?.[id]!=null)task.customFields[id]=fields.cells[task.id][id];
  }
  if(change.operation==='delete'){
    (data.removedTaskColumns??=[]).push({column,values:previousValues||{}});
    for(const task of data.tasks)if(task.customFields){
      delete task.customFields[column.id];
      if(!Object.keys(task.customFields).length)delete task.customFields;
    }
  }
  if(change.operation==='restore'){
    for(const task of data.tasks)if(previousValues?.[task.id]!=null)(task.customFields??={})[column.id]=previousValues[task.id];
    data.removedTaskColumns=data.removedTaskColumns?.filter(entry=>entry.column.id!==column.id);
    if(!data.removedTaskColumns?.length)delete data.removedTaskColumns;
  }
  return column.config.title;
}

function businessRowLabel(data:Workspace,{table,id,childId}:TableCellChange){
  if(childId&&table!=='procurements')throw new DomainError('此表格没有子记录');
  if(table==='projects')return activeProject(data,id).name;
  if(table==='people')return requireValue(data.people.find(row=>row.id===id&&!row.deletedAt),'人员不存在或已删除').name;
  if(table==='marketOpportunities')return requireValue(data.marketOpportunities?.find(row=>row.id===id&&!row.deletedAt),'市场信息不存在或已删除').customer;
  const purchase=requireValue(data.procurements.find(row=>row.id===id&&!row.archived),'采购不存在或已归档');
  activeProject(data,purchase.projectId);
  return childId?requireValue(purchase.steps.find(step=>step.id===childId),'采购节点不存在').name:purchase.title;
}

type MutationResult={data:Workspace;activity:Activity;createdTaskId?:string};
const activityKinds:Record<RowCollection,ActivityRecord['kind']>={projects:'project',tasks:'task',people:'person',procurements:'procurement',marketOpportunities:'market'};
function activityRecord(kind:ActivityRecord['kind'],row:{id:string;projectId?:string}):ActivityRecord {
  const projectId=kind==='project'?row.id:row.projectId;
  return {kind,id:row.id,...(projectId?{projectId}:{})};
}
function collectionActivity(data:Workspace,collection:RowCollection,id:string){
  const row=data[collection]?.find(item=>item.id===id);
  return row&&activityRecord(activityKinds[collection],row);
}
export function mutateWorkspace(original: Workspace, action: Action, payload: unknown, actor: string, at = new Date().toISOString(), identity?:{userId:string;email:string},context?:{knownDeviceIds:string[];actorPersonId?:string;uuid?:()=>string}):MutationResult {
  const progressMutation=action==='save_task'||action==='save_task_with_fields'||action==='delete_task'||action==='restore_task'||action==='archive'||action==='restore';
  // Keep the currently displayed derived value when a heading becomes a leaf.
  const data: Workspace = structuredClone(progressMutation?withTaskProgress(original):original);
  let target = '';
  let activityAction:string|undefined;
  let relatedRecord:ActivityRecord|undefined;
  let createdTaskId:string|undefined;
  const uuid = context?.uuid??(() => crypto.randomUUID());
  if(action==='change_dispatch'){
    const fail=(message:string):never=>{throw new DomainError(message);};
    const change=parse(dispatchChange,payload);
    let createdTaskProject:string|undefined;
    const result=changeDispatch(data,change,context?.actorPersonId||'',context?.knownDeviceIds||[],at,uuid,(taskAction,input)=>{
      const saved=mutateWorkspace(data,taskAction,input,actor,at,identity,context);
      data.tasks=saved.data.tasks;
      createdTaskProject=saved.activity.record?.projectId;
      return saved.createdTaskId??fail('新任务尚未保存');
    },fail);
    target=result.target;activityAction=result.action;
    relatedRecord=activityRecord('dispatch',{id:change.id,projectId:createdTaskProject});
  } else if (action === 'add_tasks') {
    const added=addTasks(data,payload,at,uuid);
    target=added.target;relatedRecord=activityRecord('project',added.project);
  } else if (action === 'save_project_template') {
    const {template,project}=createProjectTemplate(data,payload,uuid);
    target=template.name;relatedRecord=activityRecord('projectTemplate',{id:template.id,projectId:project.id});
  } else if (action === 'delete_project_template') {
    const template=removeProjectTemplate(data,payload);
    target=template.name;relatedRecord=activityRecord('projectTemplate',template);
  } else if (action === 'create_project_from_template') {
    const project=createProjectFromTemplate(data,payload,at,uuid);
    target=project.name;relatedRecord=activityRecord('project',project);
  } else if(action==='save_team_profile'){
    data.teamProfile=parse(teamProfileSchema,payload);
    target=data.teamProfile.name;
  }else if(action==='save_device_avatar'){
    const input=parse(deviceAvatarSchema,payload);
    if(!context?.knownDeviceIds.includes(input.deviceId))throw new DomainError('无法确认头像所属设备');
    const others=(data.deviceAvatars||[]).filter(entry=>entry.deviceId!==input.deviceId);
    if(others.length>=500)throw new DomainError('设备头像数量已达上限');
    data.deviceAvatars=[...others,input];target=actor;
  }else if(action==='bind_device_person'){
    const input=parse(z.object({deviceId:z.string().trim().toUpperCase().regex(/^[A-Z2-7]{52}$/),personId:optionalId}).strict(),payload);
    if(!context?.knownDeviceIds.includes(input.deviceId))throw new DomainError('设备不存在或尚未登记，请刷新设备列表');
    const person=input.personId?requireValue(data.people.find(p=>p.id===input.personId),'人员不存在'):undefined;
    if(person?.deletedAt)throw new DomainError('人员已删除，请先恢复或选择其他人员');
    const bindings=data.deviceBindings||[],existing=bindings.find(binding=>binding.deviceId===input.deviceId);
    if(existing)existing.personId=input.personId;else{if(bindings.length>=500)throw new DomainError('设备关联数量已达上限');bindings.push(input);}
    data.deviceBindings=bindings;target=person?.name||'解除设备人员关联';
    if(person)relatedRecord=activityRecord('person',person);
  }else if(action==='reorder_rows'){
    const input=parse(z.object({kind:z.enum(['projects','tasks','people','procurements','marketOpportunities']),id,targetId:id,placement:z.enum(['before','after'])}).strict(),payload);
    target=reorderRows(data,input.kind,input.id,input.targetId,input.placement);
    relatedRecord=collectionActivity(data,input.kind,input.id);
  } else if(action==='delete_person'||action==='restore_person'){
    const input=parse(z.object({id}).strict(),payload),person=requireValue(data.people.find(p=>p.id===input.id),'人员不存在');
    if(action==='delete_person'){if(person.deletedAt)throw new DomainError('人员已删除，无需重复删除');person.deletedAt=at;}
    else{if(!person.deletedAt)throw new DomainError('人员未删除，无需恢复');delete person.deletedAt;}
    target=person.name;relatedRecord=activityRecord('person',person);
  } else if (action === 'save_person') {
    const {afterPersonId,accountAction,...input} = parse(personInput, payload);
    const previous = input.id ? requireValue(data.people.find(p => p.id === input.id), '人员不存在') : undefined;
    if(previous?.deletedAt)throw new DomainError('人员已删除，请先恢复人员');
    const insertionAnchor=afterPersonId?requireValue(data.people.find(p=>p.id===afterPersonId&&!p.deletedAt),'插入位置不存在或已删除，请刷新后重试'):undefined;
    if(insertionAnchor&&previous)throw new DomainError('插入位置仅用于新建人员');
    if (input.email && data.people.some(p => p.id !== input.id && p.email.toLowerCase() === input.email.toLowerCase())) throw new DomainError('该邮箱已登记');
    let accountEmail=input.accountEmail??previous?.accountEmail??'',accountUserId=previous?.accountUserId||'',accountLinkedAt=previous?.accountLinkedAt||'';
    if(accountAction==='link_current'){
      if(!identity?.userId||!identity.email)throw new DomainError('请先登录后再关联当前账号');
      const email=identity.email.trim().toLowerCase();
      if(accountEmail&&accountEmail!==email)throw new DomainError('待关联邮箱与当前登录账号不一致，请使用对应账号登录');
      if(accountUserId&&accountUserId!==identity.userId)throw new DomainError('请先解除原账号关联，再关联其他账号');
      accountEmail=email;accountLinkedAt=accountUserId===identity.userId&&accountLinkedAt?accountLinkedAt:at;accountUserId=identity.userId;
    }else if(accountAction==='unlink'){
      accountUserId='';accountLinkedAt='';
    }else if(accountUserId&&accountEmail!==previous?.accountEmail){
      throw new DomainError('请先解除账号关联，再修改关联账号邮箱');
    }
    if(accountEmail&&data.people.some(p=>p.id!==input.id&&p.accountEmail?.trim().toLowerCase()===accountEmail))throw new DomainError('该账号邮箱已关联或预留给其他人员');
    if(accountUserId&&data.people.some(p=>p.id!==input.id&&p.accountUserId===accountUserId))throw new DomainError('当前账号已关联其他人员，请先解除原关联');
    const saved:Person = { ...input, id: previous?.id || uuid(),accountEmail,accountUserId,accountLinkedAt };
    if (previous) Object.assign(previous, saved);
    else if(insertionAnchor)data.people.splice(data.people.findIndex(p=>p.id===insertionAnchor.id)+1,0,saved);
    else data.people.push(saved);
    target=saved.name;relatedRecord=activityRecord('person',saved);
  } else if (action === 'save_project') {
    const project=saveProject(data,payload,at,uuid);
    target=project.name;relatedRecord=activityRecord('project',project);
  } else if(action==='set_project_progress'){
    const project=updateProjectProgress(data,payload,at);
    target=project.name;relatedRecord=activityRecord('project',project);
  } else if(action==='delete_project'||action==='restore_project'){
    const project=changeProjectDeletion(data,action,payload,at);
    target=project.name;relatedRecord=activityRecord('project',project);
  } else if (action === 'enable_task_risk') {
    parse(z.object({}).strict(),payload);
    if (data.taskRiskColumn||data.taskCustomColumns?.some(column=>column.config.title==='风险等级')) throw new DomainError('风险等级列已添加');
    data.taskRiskColumn = true;
    target = '风险等级';
  } else if (action === 'save_task_column') {
    const input=parse(z.object({id:id.optional(),config:taskCustomColumnConfig}).strict(),payload);
    target=changeTaskColumn(data,{operation:'save',...input},uuid);
  } else if(action==='change_table_column'){
    const {table,change}=parse(sharedColumnChange,payload);
    if(table==='tasks')target=changeTaskColumn(data,change,uuid);
    else{
      const current=data.tableFields?.[table]??emptyTableFields();
      const projectType=table==='projects'&&change.id===PROJECT_TYPE_COLUMN_ID;
      if(projectType&&change.operation==='delete')throw new DomainError('项目类型列可隐藏或清空内容');
      const initialize=projectType&&change.operation==='save'&&![...current.columns,...current.removed].some(column=>column.id===change.id);
      const {fields,column}=changeTableColumn(current,initialize?{...change,id:undefined}:change,initialize?()=>PROJECT_TYPE_COLUMN_ID:uuid,[],taskRelationResolver(data));
      (data.tableFields??={})[table]=fields;
      target=column.config.title;
    }
  } else if(action==='set_table_cell'){
    const input=parse(tableCellChange,payload);
    target=businessRowLabel(data,input);
    const fields=requireValue(data.tableFields?.[input.table],'列不存在，请刷新后重试');
    data.tableFields![input.table]=changeTableCell(data,fields,tableRowKey(input.id,input.childId),input.columnId,input.value);
    relatedRecord=collectionActivity(data,input.table,input.id);
  } else if (action === 'set_task_field') {
    const input=parse(z.object({id,columnId:id,value:taskCustomValue}).strict(),payload);
    const task=requireValue(data.tasks.find(task=>task.id===input.id),'任务不存在');
    taskProject(data,task.projectId);
    writableTask(data,task);
    if(task.archived)throw new DomainError('任务已归档，请先恢复');
    task.customFields=patchTaskCustomValues(data,task.customFields||{},{[input.columnId]:input.value});
    if(!Object.keys(task.customFields).length)delete task.customFields;
    task.updatedAt=at;
    target=task.title;relatedRecord=activityRecord('task',task);
  } else if (action === 'save_task' || action === 'save_task_with_fields') {
    const {task,created}=saveTask(data,action,payload,at,uuid);
    target=task.title;relatedRecord=activityRecord('task',task);
    if(created)createdTaskId=task.id;
  } else if (action === 'delete_task' || action === 'restore_task') {
    const task=changeTaskDeletion(data,action,payload,at);
    target=task.title;relatedRecord=activityRecord('task',task);
  } else if (action === 'save_procurement') {
    const purchase=saveProcurement(data,payload,at,uuid);
    target=purchase.title;relatedRecord=activityRecord('procurement',purchase);
  } else if (action === 'archive' || action === 'restore') {
    const input = parse(archiveInput, payload);
    const list = input.kind === 'project' ? data.projects : input.kind === 'task' ? data.tasks : data.procurements;
    const item = requireValue(list.find(p => p.id === input.id), '记录不存在');
    if(input.kind==='project'&&(item as Project).deletedAt)throw new DomainError('项目已删除，请先恢复项目');
    if ('projectId' in item) { if(input.kind==='task')taskProject(data,item.projectId);else activeProject(data,item.projectId); }
    if (input.kind === 'task') writableTask(data,item as Task);
    let archivedTasks=0;
    if (action === 'archive') {
      if (input.kind === 'task' && item.archived) throw new DomainError('任务已归档，无需重复归档');
      if (input.kind === 'project') {
        if ((item as Project).status !== 'completed' || liveTasks(data).some(t => t.projectId === input.id && unfinished(t)) || data.procurements.some(p => p.projectId === input.id && unfinishedPurchase(p))) throw new DomainError('完成项目及其任务、采购后再归档');
      } else if (input.kind === 'procurement' && unfinishedPurchase(item as Procurement)) throw new DomainError('完成或取消采购后再归档');
      if (input.kind === 'task') {
        const task=item as Task,project=taskProject(data,task.projectId);
        archivedTasks=archiveTaskBranch(data,task,project,at);
      }
    }
    item.archived = action === 'archive'; item.updatedAt = at;
    target = 'name' in item ? item.name : item.title;
    relatedRecord=activityRecord(input.kind,item);
    if(archivedTasks>1)target+=`（含${archivedTasks-1}个子任务）`;
  } else if (action === 'add_update') {
    const input = parse(updateInput, payload);
    const list = input.kind === 'task' ? data.tasks : data.procurements;
    const item = requireValue(list.find(t => t.id === input.id), '记录不存在');
    if(input.kind==='task')taskProject(data,item.projectId);else activeProject(data,item.projectId);
    if (input.kind === 'task') writableTask(data,item as Task);
    if (item.archived) throw new DomainError('归档记录只读，请先恢复');
    if (item.updates.length >= 200) throw new DomainError('此记录的跟踪记录已达200条，请归档整理');
    item.updates.push({ id: uuid(), text: input.text, author: actor, at }); item.updatedAt = at;
    target=item.title;relatedRecord=activityRecord(input.kind,item);
  } else if(['save_market','set_market_pin','delete_market','restore_market','import_market'].includes(action)){
    const result=changeMarket(data,action,payload,at,message=>{throw new DomainError(message);},uuid);
    target=result.target;
    if(result.id)relatedRecord=activityRecord('market',{id:result.id});
  } else throw new DomainError('不支持的操作');
  if (progressMutation) {
    const rollups=taskProgressRollups(data.tasks);
    for (const task of data.tasks) {
      const progress=rollups.get(task.id);
      if(progress!==undefined&&task.progress!==progress){task.progress=progress;task.updatedAt=at;}
    }
  }
  if (data.projects.length > 500 || data.tasks.length > 5000 || data.people.length > 500 || data.procurements.length > 2000 || (data.marketOpportunities?.length||0)>2000 || (data.dispatches?.length||0)>1000 || workspaceBytes(data) > MAX_WORKSPACE_BYTES) throw new DomainError(CAPACITY_ERROR);
  const labels: Record<Action,string> = { change_dispatch:'更新交办', save_project_template:'保存项目模板', delete_project_template:'移除项目模板', create_project_from_template:'从模板新建项目', add_tasks:'快捷添加任务', save_team_profile:'更新团队名称和图标', save_device_avatar:'更新头像', bind_device_person:'关联设备人员', delete_person:'删除人员',restore_person:'恢复人员', reorder_rows:'调整表格顺序', delete_project:'删除项目',restore_project:'恢复已删除项目',save_person:'保存人员',save_project:'保存项目',set_project_progress:'更新项目进度',enable_task_risk:'添加任务列',save_task_column:'设置任务列',change_table_column:'设置自定义列',set_table_cell:'编辑自定义单元格',set_task_field:'编辑任务自定义列',save_task_with_fields:'保存任务',save_task:'保存任务',save_procurement:'保存采购',archive:'归档',restore:'恢复',add_update:'添加跟踪记录',delete_task:'删除任务',restore_task:'恢复已删除任务',save_market:'保存市场开发',set_market_pin:'调整市场置顶',delete_market:'删除市场开发',restore_market:'恢复市场开发',import_market:'导入市场开发' };
  return { data, activity: { id: uuid(), actor, action: activityAction||labels[action], target, at, ...(action==='change_dispatch'?{dispatch:true}:{}), ...(relatedRecord?{record:relatedRecord}:{}) },createdTaskId };
}
export { emptyWorkspace };
