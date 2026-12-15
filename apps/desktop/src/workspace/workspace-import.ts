import {z} from 'zod';
import {MAX_WORKSPACE_BYTES,deviceAvatarSchema,taskGraph,teamProfileSchema,workspaceBytes} from './domain.ts';
import {TASK_RISK_LEVELS,type Activity,type Workspace} from './model.ts';
import {patchTaskCustomValues,taskCustomColumn,taskCustomValues,taskRelationResolver,validateCustomValue,type TaskCustomColumn,type TaskRelationResolver} from './task-custom-fields.ts';
import {businessTable,emptyTableFields,removedTaskColumn,tableFieldsSchema,tableRowKey,type BusinessTable,type TableFields} from './table-fields.ts';
import {MAX_PROJECT_TEMPLATES,projectTemplateSchema} from './project-planning.ts';
import {dispatchRecord} from './dispatch.ts';
const id=z.string().uuid(),ref=z.union([id,z.literal('')]),text=z.string();
const email=z.union([z.literal(''),z.string().email()]);
const date=z.string().refine(v=>!v||/^\d{4}-\d{2}-\d{2}$/.test(v)&&!Number.isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v,'日期无效');
// The native JS runtime accepts exactly three fractional digits. Only
// normalize the validation copy, preserving the timestamp for signed replay.
const stamp=z.string().refine(v=>{
  const normalized=v.replace(/(T\d\d:\d\d:\d\d)\.(\d+)(?=Z$|[+-]\d\d:\d\d$)/i,
    (_,time,fraction:string)=>time+'.'+fraction.slice(0,3).padEnd(3,'0'));
  return !Number.isNaN(Date.parse(normalized));
},'记录时间无效');
const priority=z.enum(['low','medium','high','urgent']);
const meta={id,createdAt:stamp,updatedAt:stamp,deletedAt:stamp.optional()};
const update=z.object({id,text,author:text,at:stamp}).passthrough();
const person=z.object({id,deletedAt:stamp.optional(),name:text.min(1),role:text,department:text,email,active:z.boolean(),accountEmail:email.optional(),accountUserId:text.optional(),accountLinkedAt:z.union([z.literal(''),stamp]).optional()}).passthrough();
const project=z.object({...meta,name:text.min(1),code:text,description:text,ownerId:ref,memberIds:z.array(id),status:z.enum(['planning','active','paused','completed']),priority,startDate:date,dueDate:date,budget:z.number().finite().min(0),progress:z.number().int().min(0).max(100).optional(),archived:z.boolean()}).passthrough();
const task=z.object({...meta,projectId:id,parentTaskId:ref.optional(),title:text.min(1),description:text,executionNote:text.optional(),executionMentions:z.array(z.object({id,personId:id,at:stamp})).max(20).optional(),ownerId:ref,collaboratorIds:z.array(id),status:z.enum(['todo','in_progress','blocked','done','cancelled']),priority,riskLevel:z.enum(TASK_RISK_LEVELS).nullable().optional(),customFields:taskCustomValues.optional(),startDate:date,dueDate:date,progress:z.number().int().min(0).max(100),dependencyIds:z.array(id),milestone:z.boolean(),archived:z.boolean(),updates:z.array(update).max(200),archiveContext:z.object({archivedAt:stamp,projectId:id,projectName:text,projectCode:text,ancestors:z.array(z.object({id,title:text}))}).optional()}).passthrough();
const step=z.object({id:text.min(1),name:text.min(1),ownerId:ref,status:z.enum(['pending','in_progress','done']),dueDate:date,note:text}).passthrough();
const purchase=z.object({...meta,projectId:id,title:text.min(1),description:text,ownerId:ref,supplier:text,amount:z.number().finite().min(0),dueDate:date,status:z.enum(['active','completed','cancelled']),steps:z.array(step).min(1).max(30),archived:z.boolean(),updates:z.array(update).max(200)}).passthrough();
const market=z.object({...meta,customer:text.min(1),importance:z.number().int().min(1).max(5),requirement:text,ownerIds:z.array(id),status:text,counterpart:text,requirementIncomplete:z.boolean(),sourceKey:text.optional(),pinned:z.boolean().optional()}).passthrough();
const schema=z.object({dispatchManualOrder:z.literal(true).optional(),dispatches:z.array(dispatchRecord).max(1000).optional(),projectTemplates:z.array(projectTemplateSchema).max(MAX_PROJECT_TEMPLATES).optional(),taskRiskColumn:z.literal(true).optional(),taskCustomColumns:z.array(taskCustomColumn).optional(),
  removedTaskColumns:z.array(removedTaskColumn).optional(),tableFields:z.record(businessTable,tableFieldsSchema).optional(),
  teamProfile:teamProfileSchema.optional(),deviceAvatars:z.array(deviceAvatarSchema).max(500).optional(),deviceBindings:z.array(z.object({deviceId:z.string().regex(/^[A-Z2-7]{52}$/),personId:ref}).strict()).max(500).optional(),people:z.array(person).max(500),projects:z.array(project).max(500),tasks:z.array(task).max(5000),procurements:z.array(purchase).max(2000),marketOpportunities:z.array(market).max(2000).optional()}).strict();

function columnIndex(active:TaskCustomColumn[],removed:TaskCustomColumn[],reserved:string[]=[]){
  const index=new Map<string,TaskCustomColumn>(),titles=new Set(reserved);
  for(const column of active){
    const title=column.config.title.toLocaleLowerCase();
    if(index.has(column.id)||titles.has(title))throw Error('存在重复的列标识或标题');
    index.set(column.id,column);titles.add(title);
  }
  for(const column of removed){
    if(index.has(column.id))throw Error('存在重复的列标识');
    index.set(column.id,column);
  }
  return index;
}

function fieldRows(data:Workspace,table:BusinessTable){
  const rows=new Set((data[table]||[]).map(row=>row.id));
  if(table==='procurements')for(const purchase of data.procurements)for(const step of purchase.steps)rows.add(tableRowKey(purchase.id,step.id));
  return rows;
}

function validateTableFields(data:Workspace,resolve:TaskRelationResolver){
  for(const table of businessTable.options){
    const fields=data.tableFields?.[table];
    if(!fields)continue;
    const definitions=columnIndex(fields.columns,fields.removed);
    const allowedRows=fieldRows(data,table);
    for(const [key,cells] of Object.entries(fields.cells)){
      if(!allowedRows.has(key))throw Error('自定义单元格的记录不存在');
      for(const [id,value] of Object.entries(cells)){
        const column=definitions.get(id);
        if(!column)throw Error('自定义单元格缺少列定义');
        validateCustomValue(resolve,column,value,value);
      }
    }
  }
}
export function validateWorkspace(input:unknown):Workspace{
  const data=schema.parse(input) as Workspace;
  const templateIds=new Set<string>(),templateNames=new Set<string>();
  for(const template of data.projectTemplates||[]){
    const name=template.name.toLowerCase();
    if(templateIds.has(template.id)||templateNames.has(name))throw Error('存在重复的项目模板');
    templateIds.add(template.id);templateNames.add(name);
  }
  if(!data.taskRiskColumn && data.tasks.some(task=>task.riskLevel!==undefined))throw Error('任务风险等级缺少列定义');
  columnIndex(data.taskCustomColumns||[],(data.removedTaskColumns||[]).map(entry=>entry.column),data.taskRiskColumn?['风险等级']:[]);
  const resolveRelation=taskRelationResolver(data);
  for(const task of data.tasks)if(task.customFields)task.customFields=patchTaskCustomValues(data,task.customFields,task.customFields,resolveRelation);
  const taskIds=new Set(data.tasks.map(task=>task.id));
  for(const entry of data.removedTaskColumns||[])for(const [id,value] of Object.entries(entry.values)){
    if(!taskIds.has(id))throw Error('已删除任务列里的任务不存在');
    validateCustomValue(resolveRelation,entry.column,value,value);
  }
  validateTableFields(data,resolveRelation);
  const ids=new Set<string>();for(const list of [data.people,data.projects,data.tasks,data.procurements,data.marketOpportunities||[],data.dispatches||[]])for(const item of list){if(ids.has(item.id))throw Error('存在重复记录标识，未修改数据');ids.add(item.id);}
  const linkedEmails=new Set<string>(),linkedUsers=new Set<string>();for(const person of data.people){const email=person.accountEmail?.toLowerCase();if(email&&linkedEmails.has(email))throw Error('账号邮箱重复，未修改数据');if(email)linkedEmails.add(email);if(person.accountUserId&&linkedUsers.has(person.accountUserId))throw Error('账号关联重复，未修改数据');if(person.accountUserId)linkedUsers.add(person.accountUserId);}
  const people=new Set(data.people.map(p=>p.id)),projects=new Set(data.projects.map(p=>p.id)),tasks=new Map(data.tasks.map(t=>[t.id,t])),codes=new Set<string>();
  const devices=new Set<string>();for(const binding of data.deviceBindings||[]){if(devices.has(binding.deviceId))throw Error('设备人员关联重复');devices.add(binding.deviceId);if(binding.personId&&!people.has(binding.personId))throw Error('设备关联人员不存在');}
  const checkPerson=(key:string)=>{if(key&&!people.has(key))throw Error('负责人或人员关联不存在');};
  for(const p of data.projects){const code=p.code.trim().toLowerCase();if(code&&codes.has(code))throw Error('项目编号冲突，请先处理后再导入');if(code)codes.add(code);checkPerson(p.ownerId);p.memberIds.forEach(checkPerson);}
  for(const t of data.tasks){if(!projects.has(t.projectId))throw Error('任务所属项目不存在');checkPerson(t.ownerId);t.collaboratorIds.forEach(checkPerson);t.executionMentions?.forEach(entry=>checkPerson(entry.personId));for(const key of [...t.dependencyIds,...(t.parentTaskId?[t.parentTaskId]:[])])if(!tasks.has(key)||tasks.get(key)!.projectId!==t.projectId||key===t.id)throw Error('任务层级或依赖关联无效');}
  for(const p of data.procurements){if(!projects.has(p.projectId))throw Error('采购所属项目不存在');checkPerson(p.ownerId);
    const stepIds=new Set<string>();for(const s of p.steps){checkPerson(s.ownerId);if(stepIds.has(s.id))throw Error('采购节点标识重复，未修改数据');stepIds.add(s.id);}}
  for(const m of data.marketOpportunities||[])m.ownerIds.forEach(checkPerson);
  taskGraph(data);
  if(workspaceBytes(data)>MAX_WORKSPACE_BYTES)throw Error('工作台容量超过2MB，未修改数据');
  return data;
}
function sharedPerson({id,name,role,department,active,deletedAt}:Workspace['people'][number]):Workspace['people'][number] {
  return {id,name,role,department,active,deletedAt,email:''};
}

export function projectWorkspaceForSharing(input:unknown):Workspace {
  const source=validateWorkspace(input);
  const history=z.array(update.strip().transform(record=>({...record,author:'原工作台'})));
  const sharedTask=task.strip().extend({updates:history});
  const sharedPurchase=purchase.strip().extend({updates:history,steps:z.array(step.strip())});
  return validateWorkspace({
    ...(source.taskRiskColumn ? {taskRiskColumn:true} : {}),
    ...(source.taskCustomColumns ? {taskCustomColumns:source.taskCustomColumns} : {}),
    ...(source.removedTaskColumns ? {removedTaskColumns:source.removedTaskColumns} : {}),
    ...(source.tableFields ? {tableFields:source.tableFields} : {}),
    ...(source.projectTemplates ? {projectTemplates:source.projectTemplates} : {}),
    people:source.people.map(sharedPerson),
    projects:source.projects.map(record=>project.strip().parse(record)),
    tasks:source.tasks.map(record=>sharedTask.parse(record)),
    procurements:source.procurements.map(record=>sharedPurchase.parse(record)),
    marketOpportunities:(source.marketOpportunities||[]).map(record=>market.strip().parse(record)),
  });
}

export function mergeSharedMarket(input:unknown,local:unknown){
  const data=validateWorkspace(input);
  const source=validateWorkspace(local);
  const records=[...(data.marketOpportunities||[])];
  const existingIds=new Set(records.map(record=>record.id));
  const existingKeys=new Set(records.map(record=>record.sourceKey).filter(Boolean));
  const newOwners=new Set<string>();
  let added=0,skipped=0;
  for(const record of source.marketOpportunities||[]){
    if(existingIds.has(record.id)||(record.sourceKey&&existingKeys.has(record.sourceKey))){skipped++;continue;}
    records.push(market.strip().parse(record));
    existingIds.add(record.id);
    if(record.sourceKey)existingKeys.add(record.sourceKey);
    record.ownerIds.forEach(id=>newOwners.add(id));
    added++;
  }
  const existingPeople=new Set(data.people.map(person=>person.id));
  const people=[...data.people,...source.people.filter(person=>newOwners.has(person.id)&&!existingPeople.has(person.id)).map(sharedPerson)];
  return {data:validateWorkspace({...data,people,marketOpportunities:records}),added,skipped};
}
function sameRecord(a:unknown,b:unknown):boolean {if(a===b)return true;if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;const x=a as Record<string,unknown>,y=b as Record<string,unknown>;const keys=Object.keys(x);return keys.length===Object.keys(y).length&&keys.every(key=>Object.prototype.hasOwnProperty.call(y,key)&&sameRecord(x[key],y[key]));}

function mergeTableFields(target:TableFields,source:TableFields,known:Set<string>,newRows:Set<string>,rows:Set<string>){
  let added=0;
  const index=new Map<string,{column:TaskCustomColumn;removed:boolean}>([...target.columns.map(column=>[column.id,{column,removed:false}] as const),
    ...target.removed.map(column=>[column.id,{column,removed:true}] as const)]);
  const addedColumns=new Set<string>();
  for(const [columns,removed] of [[source.columns,false],[source.removed,true]] as const)for(const column of columns){
    const current=index.get(column.id);
    if(current){
      if(!known.has(column.id)&&(current.removed!==removed||!sameRecord(current.column,column)))throw Error('列配置冲突：'+column.config.title);
    }else{
      (removed?target.removed:target.columns).push(column);
      addedColumns.add(column.id);added++;
    }
  }
  for(const [key,values] of Object.entries(source.cells)){
    if(!rows.has(key))continue;
    const rowId=key.split(':',1)[0];
    for(const [columnId,value] of Object.entries(values)){
      if(known.has(rowId)&&!newRows.has(rowId)&&!addedColumns.has(columnId))continue;
      const row=target.cells[key]??={};
      if(Object.prototype.hasOwnProperty.call(row,columnId)){
        if(!sameRecord(row[columnId],value))throw Error('自定义单元格内容冲突，未覆盖桌面数据');
      }else {row[columnId]=value;added++;}
    }
  }
  return added;
}

export function mergeWorkspace(original:Workspace,input:unknown,knownIds:string[]=[]){
  const source=validateWorkspace(input),data=structuredClone(original),counts:Record<string,{added:number;skipped:number}>={};
  const known=new Set(knownIds),newRows=new Set<string>();
  // Device-person annotations belong to this local workspace; never import another device's annotations.
  for(const key of ['people','projects','tasks','procurements','marketOpportunities'] as const){
    const target=(data[key]||[]) as {id:string}[],existing=new Map(target.map(x=>[x.id,x]));let added=0,skipped=0;
    for(const record of source[key]||[]){if(existing.has(record.id)){if(!known.has(record.id)&&!sameRecord(existing.get(record.id),record))throw Error('记录标识冲突，未覆盖桌面数据：'+record.id);skipped++;continue;}target.push(structuredClone(record));existing.set(record.id,record);newRows.add(record.id);added++;}
    Object.assign(data,{[key]:target});counts[key]={added,skipped};
  }
  let fieldsAdded=0;
  const newRisk=!!source.taskRiskColumn&&!data.taskRiskColumn;
  if(newRisk){data.taskRiskColumn=true;fieldsAdded++;}
  const newTaskColumns=new Set<string>();
  for(const column of source.taskCustomColumns||[]){
    const existing=data.taskCustomColumns?.find(item=>item.id===column.id),removed=data.removedTaskColumns?.find(item=>item.column.id===column.id);
    if(!known.has(column.id)&&(removed||existing&&!sameRecord(existing,column)))throw Error('任务列配置冲突：'+column.config.title);
    if(!existing&&!removed){(data.taskCustomColumns??=[]).push(column);newTaskColumns.add(column.id);fieldsAdded++;}
  }
  if(newRisk||newTaskColumns.size){
    const rows=new Map(data.tasks.map(task=>[task.id,task]));
    for(const incoming of source.tasks){
      const current=rows.get(incoming.id);
      if(!current||newRows.has(current.id))continue;
      if(newRisk&&incoming.riskLevel!==undefined)current.riskLevel=incoming.riskLevel;
      for(const [id,value] of Object.entries(incoming.customFields||{}))if(newTaskColumns.has(id))(current.customFields??={})[id]=value;
    }
  }
  for(const entry of source.removedTaskColumns||[]){
    const existing=data.removedTaskColumns?.find(item=>item.column.id===entry.column.id);
    const active=data.taskCustomColumns?.some(item=>item.id===entry.column.id);
    if(!known.has(entry.column.id)&&(active||existing&&!sameRecord(existing,entry)))throw Error('已删除任务列配置冲突：'+entry.column.config.title);
    if(!active&&!existing){(data.removedTaskColumns??=[]).push(entry);fieldsAdded++;}
    else if(existing){
      for(const [taskId,value] of Object.entries(entry.values))if(newRows.has(taskId))existing.values[taskId]=value;
    }else if(active){
      for(const task of data.tasks)if(newRows.has(task.id)&&entry.values[task.id]!=null)(task.customFields??={})[entry.column.id]=entry.values[task.id];
    }
  }
  for(const entry of data.removedTaskColumns||[])for(const task of data.tasks)if(newRows.has(task.id)&&task.customFields?.[entry.column.id]!=null){
    entry.values[task.id]=task.customFields[entry.column.id];delete task.customFields[entry.column.id];
    if(!Object.keys(task.customFields).length)delete task.customFields;
  }
  for(const table of businessTable.options){
    const incoming=source.tableFields?.[table];
    if(!incoming)continue;
    const target=(data.tableFields??={})[table]??=emptyTableFields();
    fieldsAdded+=mergeTableFields(target,incoming,known,newRows,fieldRows(data,table));
  }
  if(fieldsAdded)counts.tableFields={added:fieldsAdded,skipped:0};
  validateWorkspace(data);return {data,counts};
}
const activityRecord=z.object({kind:z.enum(['project','task','procurement','person','market','dispatch','projectTemplate']),id,projectId:id.optional()});
export function importActivities(input:unknown):Activity[]{
  return z.array(z.object({id,actor:text,action:text,target:text,at:stamp,
    record:activityRecord.optional().catch(undefined),
  }).passthrough()).max(100).parse(input) as Activity[];
}
