import {projectProgress,type Workspace} from './model.ts';
import {taskProgressRollups} from './task-progress.ts';
import {dispatchOwnerIds,canEditDispatchDetails} from './dispatch.ts';
import {shiftDate,dayOffset} from './project-planning.ts';
import {taskDeadline} from './task-deadline.ts';

export const kinds={tasks:'任务',procurements:'采购',dispatches:'交办',projects:'项目'};
export type Kind=keyof typeof kinds;
export type Item={key:string;kind:Kind;id:string;project:string;title:string;owners:string[];participants?:string[];start?:string;due:string;done:boolean;note:string;progress?:number;parent?:boolean;move?:(start:string,end:string)=>Promise<unknown>};
export type Edge='start'|'end'|'bar';
export function changedDates(i:Item,edge:Edge,from:string,to:string){
 let start=i.start||'',end=i.due;
 if(edge==='bar'&&start){
   const delta=dayOffset(from,to);
   start=shiftDate(start,delta);
   if(end)end=shiftDate(end,delta);
 }else if(edge==='start')start=to;
 else end=to;
 return start&&end&&start>end?null:{start,end};
}
export function deadline(i:Item,today:string){
 return taskDeadline({dueDate:i.due,status:i.done?'done':'in_progress'},today);
}
export function calendarItems(data:Workspace,me:string,editDeadline:boolean,
 save:(action:string,payload:Record<string,unknown>)=>Promise<unknown>,dispatch:(id:string,dueDate:string)=>Promise<void>){
 const rows:Item[]=[];
 const projects=new Map(data.projects.map(p=>[p.id,p]));
 const tasks=new Map(data.tasks.map(t=>[t.id,t]));
 const parents=new Set(data.tasks.filter(t=>!t.deletedAt&&!t.archived).map(t=>t.parentTaskId));
 const roll=taskProgressRollups(data.tasks);
 for(const p of data.projects){
  if(p.archived||p.deletedAt)continue;
  const {id,name,code,description,ownerId,memberIds,status,priority,budget}=p;
  rows.push({kind:'projects',key:'p'+id,id,project:id,title:name,owners:[ownerId],participants:memberIds,start:p.startDate,due:p.dueDate,done:status==='completed',note:description,progress:projectProgress(p,data.tasks,roll),
   move:(startDate,dueDate)=>save('save_project',{id,name,code,description,ownerId,memberIds,status,priority,budget,startDate,dueDate})});
 }
 for(const t of data.tasks){
  const p=projects.get(t.projectId);
  if(t.deletedAt||t.archived||p?.archived||t.status==='cancelled')continue;
  const {id,title,projectId,ownerId,collaboratorIds,description,status,priority,progress,dependencyIds,milestone}=t;
  const path:string[]=[],seen=new Set<string>();
  let parent=t.parentTaskId,editable=!!p;
  while(parent&&!seen.has(parent)){
   seen.add(parent);
   const a=tasks.get(parent);
   if(!a||a.archived||a.deletedAt){editable=false;break;}
   path.unshift(a.title);parent=a.parentTaskId;
  }
  const value=roll.get(id)??progress;
  rows.push({kind:'tasks',key:'t'+id,id,project:projectId,title,owners:[ownerId],participants:collaboratorIds,parent:parents.has(id),start:t.startDate,due:t.dueDate,done:value===100,progress:value,note:[path.join(' / '),t.executionNote||description].filter(Boolean).join('\n'),
   move:editable?(startDate,dueDate)=>save('save_task',{id,title,projectId,parentTaskId:t.parentTaskId||'',ownerId,collaboratorIds,description,status,priority,progress,dependencyIds,milestone,startDate,dueDate,executionNote:t.executionNote||'',executionMentionIds:t.executionMentions?.map(m=>m.personId)||[]}):undefined});
 }
 for(const p of data.procurements){
  const {id,title,projectId,ownerId,description,status,supplier,amount,steps,dueDate}=p;
  const project=projects.get(projectId);
  if(!project||project.archived||project.deletedAt||p.archived||status==='cancelled')continue;
  const payload={id,title,projectId,ownerId,description,status,supplier,amount,steps,dueDate};
  rows.push({kind:'procurements',key:'b'+id,id,project:projectId,title,owners:[ownerId],due:dueDate,done:status==='completed',note:description,
    move:(_,dueDate)=>save('save_procurement',{...payload,dueDate})});
  for(const s of steps)rows.push({kind:'procurements',key:'s'+id+'/'+s.id,id:id+'/'+s.id,project:projectId,title:s.name,owners:[s.ownerId],due:s.dueDate,done:s.status==='done',note:title+'\n'+s.note,
    move:(_,dueDate)=>save('save_procurement',{...payload,steps:steps.map(v=>v.id===s.id?{...v,dueDate}:v)})});
 }
 for(const d of data.dispatches||[]){
  if(d.deletedAt||d.archivedAt)continue;
  rows.push({kind:'dispatches',key:'d'+d.id,id:d.id,project:'',title:d.goal,owners:dispatchOwnerIds(d),participants:[d.issuerId],due:d.dueDate||'',done:d.stage==='closed',note:d.criteria||'',
   move:editDeadline&&canEditDispatchDetails(d,me)?(_,end)=>dispatch(d.id,end):undefined});
 }
 return rows;
}
