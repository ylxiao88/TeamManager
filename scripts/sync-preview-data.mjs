import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual,parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {backup,DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {validateWorkspace} from '../apps/desktop/src/workspace/workspace-import.ts';
import {taskReferenceParts} from '../apps/desktop/src/workspace/task-reference-text.ts';
import {unfinished} from '../apps/desktop/src/workspace/domain-rules.ts';

const root=fs.realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const tables=['people','projects','tasks','procurements','marketOpportunities','dispatches','projectTemplates'];
const rowKey=(table,id)=>`${table}:${id}`;
const nonempty=(items)=>items.filter(Boolean);
const nameKey=(value)=>value?.trim().toLocaleLowerCase()||'';
const rowList=(data,table)=>data[table]||[];
const businessFieldTables=new Set(['projects','people','procurements','marketOpportunities']);

function businessPerson(row){
  const {id,name,role,department,active,deletedAt}=row;
  return {id,name,role,department,active,email:'',...(deletedAt?{deletedAt}:{})};
}

function newRecord(table,row){
  return table==='people'?businessPerson(row):structuredClone(row);
}

function typedReferences(table,row){
  const people=ids=>nonempty(ids).map(id=>['people',id,table==='dispatches'?'dispatchPerson':'assignee']);
  if(table==='projects')return people([row.ownerId,...row.memberIds]);
  if(table==='tasks')return [
    ['projects',row.projectId,'taskProject'],...(row.parentTaskId?[['tasks',row.parentTaskId,'parent']]:[]),
    ...row.dependencyIds.map(id=>['tasks',id,'dependency']),
    ...people([row.ownerId,...row.collaboratorIds,...(row.executionMentions||[]).map(entry=>entry.personId)]),
  ];
  if(table==='procurements')return [['projects',row.projectId,'purchaseProject'],...people([row.ownerId,...row.steps.map(step=>step.ownerId)])];
  if(table==='marketOpportunities')return people(row.ownerIds);
  if(table==='dispatches'){
    const execution=row.execution;
    const executionParts=execution?.kind==='mixed'?execution.parts:execution?[execution]:[];
    return [
      ...people([row.issuerId,row.ownerId,...(row.ownerIds||[]),...row.mentions.map(entry=>entry.personId),...row.steps.map(step=>step.ownerId)]),
      ...row.steps.flatMap(({reference})=>reference?[[reference.kind==='task'?'tasks':'procurements',reference.id]]:[]),
      ...executionParts.filter(part=>part.kind==='task').map(part=>['tasks',part.taskId]),
    ];
  }
  return [];
}

function referenceIssue(entry,role,matched,formal,resolve){
  const row=entry.row;
  const visible=!row.archived&&!row.archivedAt&&!row.deletedAt;
  if(role==='parent'||role==='dependency'){
    if(matched.projectId!==row.projectId)return '关联任务不在同一项目';
    if(role==='dependency'&&!row.deletedAt&&matched.deletedAt)return '测试端前置任务已删除';
  }
  if(!visible)return;
  if(role==='taskProject'&&(matched.archived||matched.status==='completed'&&unfinished(row)))return '测试端项目已归档或不可接收未结束任务';
  if(role==='purchaseProject'&&(matched.archived||matched.deletedAt||matched.status==='completed'&&row.status==='active'))return '测试端项目当前不可接收此采购事项';
  if(role==='dependency'&&(row.status==='in_progress'||row.status==='done')&&matched.status!=='done')return '测试端前置任务未完成';
  if(role==='parent'){
    const seen=new Set([row.id]);
    let parent=matched;
    while(parent){
      if(seen.has(parent.id)||parent.projectId!==row.projectId)return '测试端任务层级存在循环或已改变项目';
      if(parent.deletedAt||parent.archived||unfinished(row)&&!unfinished(parent))return '测试端上级任务已删除、归档或结束';
      if(!parent.parentTaskId)break;
      seen.add(parent.id);
      parent=resolve('tasks',parent.parentTaskId);
      if(!parent)return '测试端上级任务不存在';
    }
  }
  if((role==='assignee'||role==='dispatchPerson'&&row.stage!=='closed')&&matched.deletedAt&&!formal?.deletedAt)return '关联人员已在测试端删除';
  if(role==='dispatchPerson'&&row.stage!=='closed'&&matched.active===false&&formal?.active!==false)return '交办关联人员已在测试端停用';
}

function linkedTasks(value,result){
  if(typeof value==='string'&&value.includes('](task:')){
    for(const part of taskReferenceParts(value))if(part.kind==='task')result.push(['tasks',part.taskId]);
  }else if(value&&typeof value==='object'){
    for(const item of Object.values(value))linkedTasks(item,result);
  }
}

function fieldsAt(data,table){
  if(table==='tasks')return new Map([
    ...(data.taskCustomColumns||[]).map(column=>[column.id,{column,removed:false}]),
    ...(data.removedTaskColumns||[]).map(({column,values})=>[column.id,{column,values,removed:true}]),
  ]);
  const fields=data.tableFields?.[table];
  return new Map([
    ...(fields?.columns||[]).map(column=>[column.id,{column,removed:false}]),
    ...(fields?.removed||[]).map(column=>[column.id,{column,removed:true}]),
  ]);
}

function recordFields(data,table,row,definitions){
  if(table==='tasks')return [
    ...Object.entries(row.customFields||{}).map(([id,value])=>({row:row.id,id,value})),
    ...[...definitions].flatMap(([id,definition])=>definition.values&&Object.hasOwn(definition.values,row.id)?[{row:row.id,id,value:definition.values[row.id]}]:[]),
  ];
  if(!businessFieldTables.has(table))return [];
  const cells=data.tableFields?.[table]?.cells;
  const keys=[row.id,...(table==='procurements'?row.steps.map(step=>`${row.id}:${step.id}`):[])];
  return keys.flatMap(key=>Object.entries(cells?.[key]||{}).map(([id,value])=>({row:key,id,value})));
}

function writeExistingFieldConfig(data,table,{row,id,value},definitions){
  if(table==='tasks'){
    const definition=definitions.get(id);
    if(definition.removed)definition.values[row]=value;
  }else{
    const recordCells=data.tableFields[table].cells[row]??={};
    recordCells[id]=value;
  }
}

function applicationKey(table,row){
  if(table==='projects')return nameKey(row.code);
  if(table==='marketOpportunities')return row.sourceKey||'';
  if(table==='projectTemplates')return nameKey(row.name);
  return '';
}

function keepPreviewOrder(source,existing,additions){
  const present=new Set(existing.map(row=>row.id));
  const insertions=new Map();
  let anchor='';
  for(const row of source){
    if(present.has(row.id))anchor=row.id;
    else if(additions.has(row.id)){
      const next=insertions.get(anchor)||[];
      next.push(additions.get(row.id));
      insertions.set(anchor,next);
    }
  }
  return [...(insertions.get('')||[]),...existing.flatMap(record=>[record,...(insertions.get(record.id)||[])])];
}

export function planPreviewSync(source,preview){
  validateWorkspace(source);
  validateWorkspace(preview);
  const data=structuredClone(preview);
  const candidate=new Map(),existing=new Map(),conflicts=[],dependents=new Map(),formalRows=new Map();
  const blocking=(table,id,reason)=>conflicts.push({table,id,reason});
  const existingBusinessIds=new Map();
  const definitions={};
  for(const table of tables){
    definitions[table]={source:fieldsAt(source,table),preview:fieldsAt(data,table)};
    for(const row of rowList(data,table)){
      existing.set(rowKey(table,row.id),row);
      if(table!=='projectTemplates')existingBusinessIds.set(row.id,table);
    }
    for(const row of rowList(source,table))formalRows.set(rowKey(table,row.id),row);
  }
  for(const table of tables){
    const keys=new Set(rowList(data,table).map(row=>applicationKey(table,row)).filter(Boolean));
    const fields=definitions[table];
    for(const row of rowList(source,table)){
      const key=rowKey(table,row.id),target=existing.get(key);
      const sourceFields=recordFields(source,table,row,fields.source);
      const expected=newRecord(table,row);
      if(target){
        const targetFields=recordFields(data,table,target,fields.preview);
        const fieldValues=entries=>Object.fromEntries(entries.map(entry=>[`${entry.row}:${entry.id}`,entry.value]));
        if(!isDeepStrictEqual(expected,newRecord(table,target))||!isDeepStrictEqual(fieldValues(sourceFields),fieldValues(targetFields)))
          blocking(table,row.id,'相同 ID 的业务内容不同，保留测试端记录');
        continue;
      }
      if(table!=='projectTemplates'&&existingBusinessIds.has(row.id)){
        blocking(table,row.id,'相同 ID 已被测试端其他类型的记录占用');
        continue;
      }
      const secondary=applicationKey(table,row);
      if(secondary&&keys.has(secondary)){
        blocking(table,row.id,'项目编号、市场来源或模板名称与现有记录冲突');
        continue;
      }
      if(table==='tasks'&&row.riskLevel!==undefined&&!data.taskRiskColumn){
        blocking(table,row.id,'测试端缺少对应的风险等级列');
        continue;
      }
      const invalidField=sourceFields.find(({id})=>{
        const left=fields.source.get(id),right=fields.preview.get(id);
        return !left||!right||left.removed!==right.removed||!isDeepStrictEqual(left.column,right.column);
      });
      if(invalidField){
        blocking(table,row.id,`测试端缺少自定义字段或字段定义不同（${invalidField.id}）`);
        continue;
      }
      const references=typedReferences(table,row);
      for(const {id,value} of sourceFields){
        const config=fields.source.get(id).column.config;
        if(config.kind==='relation'&&Array.isArray(value))references.push(...value.map(ref=>[config.target,ref]));
        linkedTasks(value,references);
      }
      linkedTasks(expected,references);
      candidate.set(key,{table,row:expected,references,fields:sourceFields});
      if(secondary)keys.add(secondary);
    }
  }
  const rejected=new Map();
  const resolve=(table,id)=>existing.get(rowKey(table,id))||candidate.get(rowKey(table,id))?.row;
  for(const [key,entry] of candidate)for(const [table,id,role] of entry.references){
    const reference=rowKey(table,id);
    const matched=resolve(table,id);
    const issue=matched?referenceIssue(entry,role,matched,formalRows.get(reference),resolve):'关联记录不可用';
    if(issue){
      rejected.set(key,`${issue}（${table} ${id}）`);
      break;
    }
    if(candidate.has(reference)){
      const next=dependents.get(reference)||new Set();
      next.add(key);
      dependents.set(reference,next);
    }
  }
  for(const [key,reason] of rejected){
    const {table,row}=candidate.get(key);
    blocking(table,row.id,reason);
    candidate.delete(key);
    for(const dependent of dependents.get(key)||[])if(!rejected.has(dependent))
      rejected.set(dependent,`依赖的记录未能导入（${table} ${row.id}）`);
  }
  for(const table of tables){
    const input=[...candidate.values()].filter(entry=>entry.table===table);
    if(!input.length)continue;
    const additions=new Map(input.map(entry=>[entry.row.id,entry.row]));
    data[table]=keepPreviewOrder(rowList(source,table),rowList(data,table),additions);
    for(const entry of input)for(const field of entry.fields)writeExistingFieldConfig(data,table,field,definitions[table].preview);
  }
  try{validateWorkspace(data);}
  catch(error){
    const reason=`合并后的业务规则校验失败（${error.message}）`;
    for(const {table,row} of candidate.values())blocking(table,row.id,reason);
    return {data:preview,additions:[],conflicts,blocked:reason};
  }
  return {data,additions:[...candidate.values()].map(({table,row})=>({table,id:row.id})),conflicts};
}

function subpath(anchor,file){
  if(!fs.existsSync(anchor))return [];
  const resolved=fs.realpathSync(anchor);
  if(!resolved.startsWith(root+path.sep))return [];
  const relative=path.relative(resolved,file);
  return relative&&!path.isAbsolute(relative)&&!relative.split(path.sep).includes('..')?relative.split(path.sep):[];
}

function verifyPaths(formal,preview){
  if(!formal||!preview||!path.isAbsolute(formal)||!path.isAbsolute(preview))throw Error('请传入正式库和测试库的绝对文件路径');
  if(fs.lstatSync(preview).isSymbolicLink())throw Error('测试库不能是符号链接');
  formal=fs.realpathSync(formal);
  preview=fs.realpathSync(preview);
  const profile=subpath(path.join(root,'target','preview'),preview);
  const run=subpath(path.join(root,'docs','verification','runs'),preview);
  const testProfile=profile.length>=4&&/^TeamManager-\d+\.\d+\.\d+-beta\.\d+$/.test(profile[0])&&profile[1]==='profiles'&&profile.at(-2)==='admin';
  const acceptanceProfile=run.length===3&&run[1]==='A';
  if(!(testProfile||acceptanceProfile)||path.basename(preview)!=='teammanager.db')throw Error('写入目标必须是仓库内的测试版管理员数据库或隔离验收管理员数据库');
  const sourceStat=fs.statSync(formal,{bigint:true}),targetStat=fs.statSync(preview,{bigint:true});
  if(!sourceStat.isFile()||!targetStat.isFile()||targetStat.nlink!==1n||formal===preview||sourceStat.dev===targetStat.dev&&sourceStat.ino===targetStat.ino)
    throw Error('正式库和测试库必须是不同的普通文件，测试库不能是硬链接');
  return {formal,preview};
}

function backupDirectory(parent,name){
  const child=path.join(parent,name);
  try{
    const entry=fs.lstatSync(child);
    if(!entry.isDirectory()||entry.isSymbolicLink()||fs.realpathSync(child)!==child)throw Error('测试库备份目录不能重定向');
  }catch(error){
    if(error.code!=='ENOENT')throw error;
    fs.mkdirSync(child);
  }
  return child;
}

function readWorkspace(db,authority=false){
  const state=db.prepare('SELECT group_id,public_json FROM workgroup_state WHERE singleton=1').get();
  if(!state)throw Error('数据库尚未配置工作组');
  const signed=JSON.parse(state.public_json);
  if(signed.roster?.group_id!==state.group_id)throw Error('工作组元数据与工作区不一致');
  const admin=signed.roster.admin;
  if(typeof admin!=='string'||!/^[A-Z2-7]{52}$/.test(admin))throw Error('工作组管理员设备标识无效');
  if(authority){
    const local=db.prepare('SELECT device_id FROM devices WHERE is_local=1').all();
    if(local.length!==1||local[0].device_id!==admin)throw Error('测试库不是该测试工作组的管理员数据');
    if(db.prepare('SELECT 1 FROM workgroup_quarantine LIMIT 1').get())throw Error('测试工作组处于备份恢复隔离状态');
  }
  const main=db.prepare('SELECT group_id,revision,document_json FROM shared_workspace WHERE group_id=?').get(state.group_id);
  if(!main||!Number.isSafeInteger(main.revision)||main.revision<1)throw Error('数据库没有有效的管理员共享工作台');
  return {...main,admin};
}

function shanghaiDay(at){
  const parts=new Intl.DateTimeFormat('en',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(at));
  return ['year','month','day'].map(type=>parts.find(part=>part.type===type).value).join('');
}

function writeSourceMetadata(preview,metadata){
  const file=path.join(path.dirname(preview),'preview-source.json');
  const temp=path.join(path.dirname(file),`.preview-source-${randomUUID()}.tmp`);
  try{
    fs.writeFileSync(temp,JSON.stringify(metadata)+'\n',{flag:'wx'});
    fs.renameSync(temp,file);
  }finally{fs.rmSync(temp,{force:true});}
}

export async function syncPreview({formal,preview,apply=false}){
  ({formal,preview}=verifyPaths(formal,preview));
  const source=new DatabaseSync(formal,{readOnly:true});
  let destination;
  try{
    destination=new DatabaseSync(preview,{readOnly:!apply});
    source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000');
    destination.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000');
    const current=readWorkspace(destination,true),incoming=readWorkspace(source);
    if(current.group_id===incoming.group_id||current.admin===incoming.admin)throw Error('正式库和测试库必须属于不同工作组和管理员设备');
    const document=JSON.parse(current.document_json);
    const plan=planPreviewSync(JSON.parse(incoming.document_json).data,document.data);
    const result={applied:false,sourceRevision:incoming.revision,previewRevision:current.revision,additions:plan.additions,conflicts:plan.conflicts,blocked:plan.blocked};
    if(!apply||plan.blocked)return result;
    if(destination.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('测试库完整性检查失败');
    const now=new Date().toISOString();
    if(plan.additions.length){
      const dir=backupDirectory(backupDirectory(path.dirname(preview),'backups'),'preview-data-sync');
      const copy=path.join(dir,`before-merge-${randomUUID()}.db`);
      await backup(destination,copy);
      const saved=new DatabaseSync(copy,{readOnly:true});
      try{
        if(!isDeepStrictEqual(readWorkspace(saved,true),current)||saved.prepare('PRAGMA quick_check').get().quick_check!=='ok')
          throw Error('备份期间测试库已经变化或备份校验失败，请重新预演');
      }finally{saved.close();}
      result.backup=copy;

      const date=shanghaiDay(now);
      const previousAt=document.revision_at||document.activities?.[0]?.at;
      const previous=document.daily_revision||previousAt&&{date:shanghaiDay(previousAt),sequence:1};
      const sequence=previous?.date===date?previous.sequence+1:1;
      const revision=current.revision+1;
      if(!Number.isSafeInteger(sequence)||sequence<1||!Number.isSafeInteger(revision))throw Error('测试数据版本已达上限');
      const payload=JSON.stringify({...document,data:plan.data,revision_at:now,daily_revision:{date,sequence}});
      if(Buffer.byteLength(payload)>4_000_000)throw Error('测试工作台超过数据库容量');
      destination.exec('BEGIN IMMEDIATE');
      try{
        if(!isDeepStrictEqual(readWorkspace(destination,true),current))throw Error('测试库在提交前已有新版本，请重新预演');
        const write=destination.prepare('UPDATE shared_workspace SET revision=?,document_json=? WHERE group_id=? AND revision=?').run(revision,payload,current.group_id,current.revision);
        if(write.changes!==1)throw Error('测试库版本校验失败');
        const saved=readWorkspace(destination,true);
        if(saved.revision!==revision||saved.document_json!==payload)throw Error('提交后对照校验失败');
        destination.exec('COMMIT');
      }catch(error){destination.exec('ROLLBACK');throw error;}
      result.previewRevision=revision;
      result.applied=true;
      try{writeSourceMetadata(preview,{copied_at:now,source_revision:incoming.revision});}
      catch(error){throw Error('增量已写入测试库，备份已保留。来源时间标记写入失败。',{cause:error});}
    }
    return result;
  }finally{destination?.close();source.close();}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const {values}=parseArgs({options:{formal:{type:'string'},preview:{type:'string'},apply:{type:'boolean'}}});
    const report=await syncPreview(values);
    console.log(JSON.stringify(report,null,2));
    if(report.blocked)process.exitCode=2;
  }catch(error){console.error(error.message);process.exitCode=1;}
}
