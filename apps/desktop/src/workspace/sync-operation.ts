import {cellHistory} from './cell-history';
import {mutateWorkspace} from './domain';
import type {Action,Workspace} from './model';

type ObjectValue = Record<string, unknown>;
type Change = {table:string; id?:string; path:string[]; before?:unknown; after?:unknown};
type Context = NonNullable<Parameters<typeof mutateWorkspace>[6]>;
type Operation = {action:Action; payload:ObjectValue; at:string; changes:Change[]};

const rowTables = new Set(['projects','tasks','people','procurements','marketOpportunities','dispatches','projectTemplates','deviceAvatars']);
const fullRow = {save_project:'projects',save_task:'tasks',save_person:'people',save_procurement:'procurements',save_market:'marketOpportunities'} as const;
const own = (value:unknown):value is ObjectValue => !!value && typeof value==='object' && !Array.isArray(value);
const has = (value:ObjectValue,key:string) => Object.prototype.hasOwnProperty.call(value,key);
const entries = (value:unknown):ObjectValue[] => Array.isArray(value) ? value : [];
const rowId = (table:string,row:ObjectValue) => String(table==='deviceAvatars'?row.deviceId:row.id);

function equal(left:unknown,right:unknown):boolean {
  if(left===right)return true;
  if(Array.isArray(left)&&Array.isArray(right))return left.length===right.length&&left.every((value,index)=>equal(value,right[index]));
  if(!own(left)||!own(right))return false;
  const keys=Object.keys(left);
  return keys.length===Object.keys(right).length&&keys.every(key=>has(right,key)&&equal(left[key],right[key]));
}

function diff(before:Workspace,after:Workspace,expandCells=false):Change[] {
  const result:Change[]=[];
  const parents=new Set([...before.tasks,...after.tasks].filter(task=>!task.deletedAt&&task.parentTaskId).map(task=>task.parentTaskId));
  const fields=(left:unknown,right:unknown,location:Omit<Change,'before'|'after'>)=>{
    if(equal(left,right))return;
    if(location.id&&location.path.length===1&&Array.isArray(left)&&Array.isArray(right)){
      const [field]=location.path;
      const old=entries(left).map(row=>String(row.id)), next=entries(right).map(row=>String(row.id));
      if((field==='steps'&&equal(old,next))||(field==='updates'&&equal(old,next.slice(0,old.length)))){
        for(let i=0;i<next.length;i++)fields(left[i],right[i],{...location,path:[field,`@${next[i]}`]});
        return;
      }
    }
    const cellMap=(location.table==='tableFields'&&location.path.length===3&&location.path[1]==='cells')||
      (location.table==='tasks'&&location.path.length===1&&location.path[0]==='customFields');
    if(expandCells&&cellMap&&(own(left)||own(right))&&(left===undefined||right===undefined)){
      fields(left??{},right??{},location);
      return;
    }
    if(own(left)&&own(right)){
      for(const key of [...new Set([...Object.keys(left),...Object.keys(right)])].sort()){
        // Only progress is derived from children. A parent's status is an explicit edit.
        if(!location.path.length&&(key==='updatedAt'||(location.table==='tasks'&&parents.has(location.id??'')&&key==='progress')))continue;
        fields(left[key],right[key],{...location,path:[...location.path,key]});
      }
    }else result.push({...location,...(left!==undefined?{before:left}:{}),...(right!==undefined?{after:right}:{})});
  };
  for(const table of [...new Set([...Object.keys(before),...Object.keys(after)])].sort()){
    const left:unknown=before[table as keyof Workspace],right:unknown=after[table as keyof Workspace];
    if(!rowTables.has(table)){fields(left,right,{table,path:[]});continue;}
    const old=new Map(entries(left).map(row=>[rowId(table,row),row]));
    const next=new Map(entries(right).map(row=>[rowId(table,row),row]));
    for(const id of [...new Set([...old.keys(),...next.keys()])].sort())fields(old.get(id),next.get(id),{table,id,path:[]});
    const orderBefore=[...old.keys()].filter(id=>next.has(id));
    const orderAfter=[...next.keys()].filter(id=>old.has(id));
    if(!equal(orderBefore,orderAfter))result.push({table,path:['order'],before:orderBefore,after:orderAfter});
  }
  return result;
}

function changeValue(data:Workspace,change:Change):unknown {
  const collection=data[change.table as keyof Workspace];
  if(!change.id&&rowTables.has(change.table)){
    const ids=new Set(Array.isArray(change.before)?change.before:[]);
    return entries(collection).map(row=>rowId(change.table,row)).filter(id=>ids.has(id));
  }
  let value:unknown=change.id?entries(collection).find(row=>rowId(change.table,row)===change.id):collection;
  for(const key of change.path)value=Array.isArray(value)&&key.startsWith('@')?entries(value).find(row=>row.id===key.slice(1)):own(value)?value[key]:undefined;
  return value;
}

function preservesIntent(original:Change[],actual:Change[]):boolean {
  const index=new Map(original.map(change=>[JSON.stringify([change.table,change.id,change.path]),change]));
  return actual.every(change=>{
    const expected=index.get(JSON.stringify([change.table,change.id,change.path]));
    if(!expected)return false;
    if(!change.id&&change.path[0]==='order'&&Array.isArray(change.after)&&Array.isArray(expected.after)){
      const ids=new Set(expected.after);
      return equal(change.after.filter(id=>ids.has(id)),expected.after);
    }
    return equal(change.after,expected.after);
  });
}

function laterTimestamp(previous:string,incoming:string){
  // Imported timestamps may contain fractions finer than the desktop clock.
  const parts=(value:string)=>{
    const fraction=/[T ]\d\d:\d\d:\d\d\.(\d+)/i.exec(value)?.[1]??'';
    const whole=fraction?value.replace('.'+fraction,''):value;
    return {second:Date.parse(whole),fraction:fraction.replace(/0+$/,'')};
  };
  const a=parts(previous),b=parts(incoming);
  return a.second>b.second||(a.second===b.second&&a.fraction>b.fraction);
}

export function prepareSync(data:Workspace,operation:Operation,actor:string,context:Context){
  const next=mutateWorkspace(data,operation.action,operation.payload,actor,operation.at,undefined,context);
  // Preserve the activity's original time but never move a row's last edit backwards.
  for(const table of rowTables){
    const rows=entries(next.data[table as keyof Workspace]);
    const written=rows.filter(row=>row.updatedAt===operation.at);
    if(!written.length)continue;
    const previous=new Map(entries(data[table as keyof Workspace]).map(row=>[rowId(table,row),row.updatedAt]));
    for(const row of written){
      const last=previous.get(rowId(table,row));
      if(typeof last==='string'&&last!==operation.at&&laterTimestamp(last,operation.at))row.updatedAt=last;
    }
  }
  const cellChanges=cellHistory(data,next.data,operation.action,operation.payload);
  return {...next,activity:{...next.activity,...(cellChanges.length?{cellChanges}:{})},changes:diff(data,next.data)};
}

// Keep the signed wire format accepted by 0.2.47. Only in the local
// comparison, project a single-cell creation/removal to its exact column.
// Never expand a multi-column replacement or a different row.
function comparableChanges(operation:Operation):Change[]{
  const {action,payload}=operation;
  if(action!=='set_table_cell'&&action!=='set_task_field')return operation.changes;
  const {id,childId,columnId,table}=payload;
  if(typeof columnId!=='string'||typeof id!=='string')return operation.changes;
  return operation.changes.map(change=>{
    const match=action==='set_task_field'
      ?change.table==='tasks'&&change.id===id&&equal(change.path,['customFields'])
      :change.table==='tableFields'&&change.id===undefined&&equal(change.path,[table,'cells',childId?id+':'+childId:id]);
    if(!match||((change.before===undefined)===(change.after===undefined)))return change;
    const map=change.before??change.after;
    if(!own(map)||!equal(Object.keys(map),[columnId]))return change;
    return {...change,path:[...change.path,columnId],before:change.before===undefined?undefined:map[columnId],
      after:change.after===undefined?undefined:map[columnId]};
  });
}

// Rebase one pure insertion locally. Keep the signed operation intact, including
// its generated step ID. Concurrent structural edits still require review.
function rebaseStepInsertion(data:Workspace,operation:Operation):Operation {
  const {payload,changes}=operation;
  if(operation.action!=='save_procurement'||typeof payload.id!=='string')return operation;
  const stepChanges=changes.filter(c=>c.table==='procurements'&&c.id===payload.id&&c.path[0]==='steps');
  if(stepChanges.length!==1||stepChanges[0].path.length!==1)return operation;
  const change=stepChanges[0];
  const before=entries(change.before),after=entries(change.after);
  const current=data.procurements.find(p=>p.id===payload.id)?.steps;
  if(!current||!before.length||after.length!==before.length+1||equal(current,before)||equal(current,after))return operation;
  if(!equal(current.map(s=>s.id),before.map(s=>s.id)))return operation;
  const index=after.findIndex(s=>!current.some(old=>old.id===s.id));
  if(index<0||!equal(after.filter((_,i)=>i!==index),before))return operation;
  const submitted=entries(payload.steps);
  if(submitted.length!==after.length)return operation;
  const insert=(step:ObjectValue)=>[...current.slice(0,index),step,...current.slice(index)];
  const rebased={...change,before:current,after:insert(after[index])};
  return {...operation,payload:{...payload,steps:insert(submitted[index])},
    changes:changes.map(c=>c===change?rebased:c)};
}

export function applySync(data:Workspace,operation:Operation,actor:string,context:Context){
  if(!Array.isArray(operation.changes)||operation.changes.length>8192)throw Error('待同步修改格式无效');
  operation=rebaseStepInsertion(data,operation);
  if(operation.action==='save_task'&&typeof operation.payload.id==='string'&&
     operation.payload._explicitStatusDiff!==true&&typeof operation.payload.status==='string'){
    const id=operation.payload.id;
    const explicit=operation.changes.some(c=>c.table==='tasks'&&c.id===id&&equal(c.path,['status']));
    // An old parent may already have lost its last child. Use the established
    // field-conflict signal so the authority can return a rejection receipt.
    if(!explicit&&data.tasks.find(t=>t.id===id)?.status!==operation.payload.status){
      throw Error('关联记录或字段已变化，保留原修改供核对');
    }
  }
  const cellOperation=operation.action==='set_table_cell'||operation.action==='set_task_field';
  if(cellOperation)operation={...operation,changes:comparableChanges(operation)};
  let satisfied=operation.changes.length>0;
  let repeatedCreate=false;
  for(const change of operation.changes){
    const current=changeValue(data,change);
    if(!equal(current,change.before)&&!equal(current,change.after))throw Error('关联记录或字段已变化，保留原修改供核对');
    if(!equal(current,change.after))satisfied=false;
    if(change.id&&!change.path.length&&change.before===undefined&&current!==undefined)repeatedCreate=true;
  }
  if(satisfied)return {data,changes:[]};
  if(repeatedCreate)throw Error('新增记录的标识已存在，保留原修改供核对');
  let payload=operation.payload;
  const table=fullRow[operation.action as keyof typeof fullRow];
  if(table&&typeof payload.id==='string'){
    const row=entries(data[table]).find(item=>item.id===payload.id);
    if(row){
      const rowChanges=operation.changes.filter(change=>change.table===table&&change.id===payload.id);
      const touched=new Set(rowChanges.map(change=>change.path[0]));
      payload={...payload};
      for(const field of Object.keys(payload))if(field!=='id'&&!touched.has(field)&&has(row,field))payload[field]=row[field];
      if(operation.action==='save_task'&&!touched.has('executionMentions'))delete payload.executionMentionIds;
      if(operation.action==='save_project'&&!operation.changes.some(change=>change.table==='tableFields'&&change.path.includes(String(payload.id))))delete payload.projectTypeValue;
      if(operation.action==='save_procurement'&&touched.has('steps')&&!rowChanges.some(change=>change.path.length===1&&change.path[0]==='steps')){
        const desired=new Map(entries(payload.steps).map(step=>[step.id,step]));
        payload.steps=entries(row.steps).map(step=>{
          const keys=rowChanges.filter(change=>change.path[0]==='steps'&&change.path[1]===`@${step.id}`).map(change=>change.path[2]);
          return {...step,...Object.fromEntries(keys.map(key=>[key,desired.get(step.id)?.[key]]))};
        });
      }
    }
  }
  const next=prepareSync(data,{...operation,payload},actor,context);
  const actual=cellOperation?diff(data,next.data,true):next.changes;
  if(!preservesIntent(operation.changes,actual)||operation.changes.some(change=>!equal(changeValue(next.data,change),change.after)))throw Error('影响范围已变化，保留原修改供核对');
  return next;
}
