import type {Workspace,CellChange} from './model';
type Row=Record<string,unknown>;
const editable:Record<string,string[]>={
  tasks:'title description executionNote ownerId collaboratorIds priority status startDate dueDate progress dependencyIds milestone riskLevel'.split(' '),
  projects:'name code description ownerId memberIds status priority startDate dueDate budget progress'.split(' '),
  people:['name','role','department','active'],
  procurements:'title description ownerId supplier amount dueDate status'.split(' '),
  marketOpportunities:['customer','importance','requirement','ownerIds','status','counterpart'],
  dispatches:['goal','dueDate','ownerIds','execution'],
};
const actions:Record<string,string>={tasks:'save_task',projects:'save_project',people:'save_person',procurements:'save_procurement',marketOpportunities:'save_market',dispatches:'change_dispatch'};
function record(data:Workspace,table:string,id:string){
  if(!Object.prototype.hasOwnProperty.call(editable,table))return;
  const rows=data[table as keyof Workspace] as Row[]|undefined;
  return rows?.find(r=>r.id===id&&!r.archived&&!r.archivedAt&&!r.deletedAt);
}
export function cellHistory(data:Workspace,after:Workspace,action:string,payload:Row):CellChange[]{
  if(!payload||typeof payload.id!=='string')return [];
  const id=payload.id;
  const table=action==='set_project_progress'?'projects':action==='set_task_field'?'tasks':action==='set_table_cell'?String(payload.table):Object.keys(actions).find(k=>actions[k]===action);
  if(!table)return [];
  const left=record(data,table,id),right=record(after,table,id);
  if(!left||!right)return [];
  const changes:CellChange[]=[];
  const add=(field:string,before:unknown,next:unknown,childId?:string)=>{
    if(JSON.stringify(before??null)!==JSON.stringify(next??null))changes.push({table,id,field,before:before??null,after:next??null,childId});
  };
  for(const field of editable[table])add(field,left[field],right[field]);
  if(table==='procurements'){
    const steps=right.steps as Row[];
    for(const step of left.steps as Row[]){
      const next=steps.find(s=>s.id===step.id);
      if(next)for(const key of ['name','ownerId','status','dueDate','note'])add(key,step[key],next[key],String(step.id));
    }
  }
  if(action==='set_task_field'||action==='set_table_cell'){
    const col=String(payload.columnId),child=payload.childId as string|undefined;
    const value=(d:Workspace,r:Row)=>table==='tasks'?(r.customFields as Row)?.[col]:
      d.tableFields?.[table as keyof NonNullable<Workspace['tableFields']>]?.cells[child?id+':'+child:id]?.[col];
    add('custom:'+col,value(data,left),value(after,right),child);
  }
  return changes;
}
export function cellEdit(data:Workspace,cell:CellChange,value:unknown){
  const {table,id,field,childId}=cell;
  const row=record(data,table,id);
  if(!row)return null;
  if(field.startsWith('custom:')){
    const columnId=field.slice(7);
    if(table==='tasks')return data.taskCustomColumns?.some(c=>c.id===columnId)?{action:'set_task_field',payload:{id,columnId,value}}:null;
    const columns=data.tableFields?.[table as keyof NonNullable<Workspace['tableFields']>]?.columns;
    return columns?.some(c=>c.id===columnId)?{action:'set_table_cell',payload:{table,id,childId,columnId,value}}:null;
  }
  if(!childId&&!editable[table].includes(field))return null;
  if(table==='projects'&&field==='progress')return {action:'set_project_progress',payload:{id,progress:value}};
  if(table==='dispatches')return {action:'change_dispatch',payload:{id,operation:field==='execution'?'set_inline_execution':field==='goal'?'set_goal':field==='dueDate'?'set_deadline':'set_owners',[field]:value}};
  const payload:Row={id};
  for(const key of editable[table])if(row[key]!==undefined&&!(table==='projects'&&key==='progress'))payload[key]=row[key];
  if(table==='tasks')Object.assign(payload,{projectId:row.projectId,parentTaskId:row.parentTaskId??'',executionNote:row.executionNote??''});
  if(table==='people')payload.email=row.email;
  if(table==='marketOpportunities')Object.assign(payload,{counterpart:row.counterpart,requirementIncomplete:row.requirementIncomplete});
  if(table==='procurements')Object.assign(payload,{projectId:row.projectId,steps:row.steps});
  if(childId){
    if(table!=='procurements'||!['name','ownerId','status','dueDate','note'].includes(field))return null;
    const steps=row.steps as Row[];
    if(!steps.some(s=>s.id===childId))return null;
    payload.steps=steps.map(s=>s.id===childId?{...s,[field]:value}:s);
  }else payload[field]=field==='executionNote'?value??'':value;
  return {action:actions[table],payload};
}
