import type {Workspace} from './model';
import {PROJECT_TYPE_COLUMN_ID,type BusinessTable} from './table-fields.ts';

type Values=Record<string,unknown>;
const tables={save_project:'projects',save_person:'people',save_task:'tasks',save_procurement:'procurements',save_market:'marketOpportunities'} as const;
const labels:Record<string,string>={
  change_dispatch:'交办事项',save_project:'项目',save_person:'人员',save_task:'任务',save_procurement:'采购',save_market:'市场需求',
  set_project_progress:'项目进度',set_task_field:'任务自定义列',set_table_cell:'自定义列',
};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const validRow=(row:Values|undefined)=>row&&!row.deletedAt&&!row.archived;
export const fields:Record<string,string>={
  name:'名称',title:'标题',code:'编号',budget:'预算',amount:'采购金额',progress:'进度',status:'状态',
  priority:'优先级',startDate:'开始日期',dueDate:'截止日期',ownerId:'负责人',memberIds:'成员',
  description:'说明',executionNote:'执行情况',steps:'采购节点',customer:'客户',requirement:'需求',
  supplier:'供应商',role:'角色',department:'部门',email:'邮箱',importance:'重要程度',value:'单元格',
};

// Project exactly the fields submitted by the editor. Never replay a stale full row.
function projection(data:Workspace,action:string,payload:Values):Values|null {
  const {id,columnId,childId}=payload;
  if(typeof id!=='string'||!Object.prototype.hasOwnProperty.call(labels,action)||payload.accountAction)return null;
  if(action==='change_dispatch'){
    const row=data.dispatches?.find(d=>d.id===id);
    if(!row||row.archivedAt||row.deletedAt)return null;
    switch(payload.operation){
      case 'set_goal':return {goal:row.goal};
      case 'set_deadline':return {dueDate:row.dueDate};
      case 'set_owners':return {ownerIds:row.ownerIds??[row.ownerId]};
      case 'set_inline_execution':case 'set_execution':return {execution:row.execution??null};
      default:return null;
    }
  }
  if(action==='set_project_progress'){
    const project=data.projects.find(p=>p.id===id);
    return project&&validRow(project)?{progress:project.progress??null}:null;
  }
  if(action==='set_task_field'){
    const task=data.tasks.find(t=>t.id===id);
    if(!task||!validRow(task)||typeof columnId!=='string'||!data.taskCustomColumns?.some(c=>c.id===columnId))return null;
    return {value:task.customFields?.[columnId]??null};
  }
  if(action==='set_table_cell'){
    const table=payload.table as BusinessTable;
    const columns=data.tableFields?.[table];
    const row=data[table]?.find(r=>r.id===id);
    if(!validRow(row)||typeof columnId!=='string'||!columns?.columns.some(c=>c.id===columnId))return null;
    if(childId&&!data.procurements.find(p=>p.id===id)?.steps.some(s=>s.id===childId))return null;
    return {value:columns.cells[childId?id+':'+childId:id]?.[columnId]??null};
  }
  const row:Values|undefined=data[tables[action as keyof typeof tables]]?.find(r=>r.id===id);
  if(!row||!validRow(row))return null;
  const values:Values={};
  for(const key of Object.keys(payload)){
    if(key==='id'||payload[key]===undefined)continue;
    if(key==='projectTypeValue'&&action==='save_project'){
      values[key]=data.tableFields?.projects?.cells[id]?.[PROJECT_TYPE_COLUMN_ID]??null;
    }else if(key==='executionMentionIds'){
      values[key]=data.tasks.find(t=>t.id===id)?.executionMentions?.map(m=>m.personId)??[];
    }else if(key==='parentTaskId'||key==='executionNote'||key==='accountEmail')values[key]=row[key]??'';
    else if(key==='riskLevel')values[key]=row[key]??null;
    else if(Object.prototype.hasOwnProperty.call(row,key))values[key]=row[key];
    else return null;
  }
  return values;
}

export function draftBase(data:Workspace,action:string,payload:Values,draft:{table:string;rowId:string;original:unknown;base?:unknown;column?:unknown}){
  const table=action==='change_dispatch'?'dispatches':action==='set_project_progress'?'projects':action==='set_task_field'?'tasks':
    action==='set_table_cell'?payload.table:tables[action as keyof typeof tables];
  if(!table||table!==draft.table||payload.id!==draft.rowId)return null;
  if((action==='set_table_cell'||action==='set_task_field')&&!same(columnSchema(data,action,payload),draft.column))return null;
  if(action==='set_table_cell'){
    const t=table as BusinessTable,config=data.tableFields?.[t];
    if(!config)return null;
    const id=payload.childId?draft.rowId+':'+payload.childId:draft.rowId;
    const cell={...config.cells[id],[String(payload.columnId)]:draft.original};
    return {...data,tableFields:{...data.tableFields,[t]:{...config,cells:{...config.cells,[id]:cell}}}} as Workspace;
  }
  const row=draft.base as Values;
  if(!row||row.id!==payload.id)return null;
  const rows=data[table as keyof Workspace];
  if(!Array.isArray(rows))return null;
  const base={...data,[table]:rows.map(item=>'id' in item&&item.id===row.id?row:item)} as Workspace;
  if(action==='save_project'&&payload.projectTypeValue!==undefined){
    const config=data.tableFields?.projects;
    if(config){
      const value=(draft.original as Values).projectTypeValue??null;
      return {...base,tableFields:{...data.tableFields,projects:{...config,cells:{...config.cells,[draft.rowId]:{...config.cells[draft.rowId],[PROJECT_TYPE_COLUMN_ID]:value}}}}} as Workspace;
    }
  }
  return base;
}

export function mergeLines(before:string,current:string,mine:string){
  const lines=before.split('\n'),team=current.split('\n'),local=mine.split('\n');
  if(lines.length!==team.length||team.length!==local.length)return null;
  if(lines.some((v,i)=>team[i]!==v&&local[i]!==v&&team[i]!==local[i]))return null;
  return lines.map((v,i)=>team[i]===v?local[i]:team[i]).join('\n');
}

export function planEditRetry(base:Workspace,latest:Workspace,action:string,payload:Values){
  const before=projection(base,action,payload),current=projection(latest,action,payload);
  if(!before||!current)return null;
  if(action==='set_table_cell'||action==='set_task_field'){
    const column=(data:Workspace)=>(action==='set_task_field'?data.taskCustomColumns:
      data.tableFields?.[payload.table as BusinessTable]?.columns)?.find(c=>c.id===payload.columnId);
    if(!same(column(base),column(latest)))return null;
  }
  const changes=Object.keys(before).filter(key=>!same(before[key],payload[key]));
  const conflicts=changes.filter(key=>!same(before[key],current[key])&&!same(current[key],payload[key]));
  const merged={...payload,...current};
  for(const key of changes)merged[key]=payload[key];
  // Never replace a concurrently changed collection of child records.
  if(conflicts.includes('steps')){
    const old=before.steps as Values[],team=current.steps as Values[],mine=payload.steps as Values[];
    if(!Array.isArray(old)||!Array.isArray(team)||!Array.isArray(mine)||old.length!==mine.length||old.some((s,i)=>s.id!==mine[i].id))return null;
    const steps=team.map(step=>({...step}));
    for(const [index,step] of old.entries()){
      const dest=steps.find(item=>item.id===step.id);
      for(const key of Object.keys(mine[index])){
        const value=mine[index][key];
        if(same(step[key],value))continue;
        if(!dest||(!same(dest[key],step[key])&&!same(dest[key],value)))return null;
        dest[key]=value;
      }
    }
    conflicts.splice(conflicts.indexOf('steps'),1);
    merged.steps=steps;
  }
  return {payload:merged,noop:changes.every(key=>same(merged[key],current[key])),conflicts:conflicts.map(key=>({
    key,field:fields[key]??key,before:before[key],current:current[key],mine:payload[key],
  }))};
}

export type EditStack={past:EditHistory[];future:EditHistory[]};
export function remember(stack:EditStack,entry:EditHistory|null):EditStack{
  return {past:entry?[...stack.past,entry].slice(-50):stack.past,future:[]};
}
export function advanceHistory(stack:EditStack,redo:boolean,revision:number,operationId?:string):EditStack{
  const from=redo?stack.future:stack.past;
  const entry=from[from.length-1];
  if(!entry)return stack;
  const moved={...entry,confirmed:false,operationId,redo:!redo,revision};
  return redo?{past:[...stack.past,moved],future:from.slice(0,-1)}
    :{past:from.slice(0,-1),future:[...stack.future,moved]};
}
function columnSchema(data:Workspace,action:string,payload:Values){
  if(action==='save_project'&&payload.projectTypeValue!==undefined)
    return data.tableFields?.projects?.columns.find(c=>c.id===PROJECT_TYPE_COLUMN_ID);
  if(action==='set_task_field')return data.taskCustomColumns?.find(c=>c.id===payload.columnId);
  if(action==='set_table_cell')return data.tableFields?.[payload.table as BusinessTable]?.columns.find(c=>c.id===payload.columnId);
}
export type EditHistory={confirmed?:boolean;operationId?:string;schema?:unknown;action:string;title:string;before:Values;after:Values;revision:number;group:string;redo:boolean};
export function editHistory(base:Workspace,saved:Workspace,action:string,payload:Values,revision:number,group:string):EditHistory|null{
  const before=projection(base,action,payload),after=projection(saved,action,payload);
  if(!before||!after||same(before,after))return null;
  // Inserting or removing a step also changes storage for its custom cells.
  if(action==='save_procurement'){
    const ids=(data:Workspace)=>data.procurements.find(p=>p.id===payload.id)?.steps.map(s=>s.id);
    if(!same(ids(base),ids(saved)))return null;
  }
  return {schema:columnSchema(saved,action,payload),action,title:labels[action],before:{...payload,...before},after:{...payload,...after},revision,group,redo:false};
}

export function historyChanges(entry:EditHistory){
  const [from,to]=entry.redo?[entry.before,entry.after]:[entry.after,entry.before];
  return Object.keys(from).filter(key=>!same(from[key],to[key])).map(key=>({
    label:fields[key]??(key==='projectTypeValue'?'项目类型':key),from:from[key],to:to[key],
  }));
}

export function historyPayload(data:Workspace,entry:EditHistory,revision:number,group:string,checkCurrentFields=false){
  // A peer preview uses synthetic high revisions. A signed checkpoint can
  // replace it with a smaller number. Save against the freshly read revision.
  if(entry.group!==group||(!checkCurrentFields&&entry.revision!==revision))return null;
  if(!same(entry.schema,columnSchema(data,entry.action,entry.after)))return null;
  const expected=entry.redo?entry.before:entry.after;
  const actual=projection(data,entry.action,expected);
  if(!actual)return null;
  const target=entry.redo?entry.after:entry.before;
  const result={...target,...actual};
  for(const key of Object.keys(actual)){
    if(same(expected[key],target[key]))continue;
    if(!same(actual[key],expected[key]))return null;
    result[key]=target[key];
  }
  return result;
}

// Only retry rejected writes. A timeout may mean the write already succeeded.
export async function submitWithRebase<T>(
  revision:number,
  submit:(revision:number)=>Promise<T>,
  rebase:(error:unknown,revision:number,attempted:ReadonlySet<number>)=>Promise<number|null>,
):Promise<T|null>{
  const attempted=new Set<number>();
  for(;;){
    attempted.add(revision);
    try{return await submit(revision);}
    catch(error){
      const failure=error as {code?:string;retryable?:boolean}|null;
      if(failure?.code!=='conflict'||failure.retryable!==true||attempted.size>=4)throw error;
      const next=await rebase(error,revision,attempted);
      if(next===null)return null;
      if(attempted.has(next))throw error;
      revision=next;
    }
  }
}
