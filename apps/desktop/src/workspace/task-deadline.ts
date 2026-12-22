import type {Task,Workspace} from './model.ts';
import {taskProgressRollups} from './task-progress.ts';
import {unfinished} from './domain-rules.ts';

export type DeadlineTask=Pick<Task,'status'|'dueDate'|'deletedAt'>;
export type DeadlineTone='normal'|'soon'|'overdue'|'neutral'|'closed';
export type DeadlineSummary={label:string;tone:DeadlineTone;days:number|null;title:string};

const shanghaiDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
export function todayInShanghai(now=new Date()):string{
  const parts=shanghaiDate.formatToParts(now);
  const get=(key:string)=>parts.find(x=>x.type===key)?.value||'';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export function nextShanghaiDayDelay(now:Date):number{
  return Date.parse(`${todayInShanghai(now)}T00:00:00+08:00`)+86_400_000-now.getTime();
}
function calendarDay(value:string):number|null{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
  const time=Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value?time/86400000:null;
}
export function elapsedShanghaiDays(since:string,today:string):number|null{
  const created=new Date(since),current=calendarDay(today);
  if(!Number.isFinite(created.getTime())||current===null)return null;
  const issued=calendarDay(todayInShanghai(created));
  return issued===null?null:Math.max(0,current-issued);
}
export function taskDeadline(task:DeadlineTask,today=todayInShanghai()):DeadlineSummary{
  const due=calendarDay(task.dueDate),current=calendarDay(today);
  const dateLabel=due===null?'':task.dueDate.split('-').map((v,i)=>i?String(Number(v)):v).join('/');
  const closed=task.deletedAt?'已删除':task.status==='done'?'已完成':task.status==='cancelled'?'已取消':'';
  if(closed)return {label:closed,tone:'closed',days:null,title:dateLabel?`${closed} · 截止 ${dateLabel}`:closed};
  if(!task.dueDate)return {label:'未设截止',tone:'neutral',days:null,title:'设置右侧截止日期后自动计算'};
  if(due===null||current===null)return {label:'日期无效',tone:'neutral',days:null,title:'请检查截止日期'};
  // Compare calendar dates using UTC anchors, not elapsed hours or browser-local time.
  const days=due-current;
  return {days,tone:days<0?'overdue':days<=7?'soon':'normal',label:days<0?`逾期 ${-days} 天`:days===0?'今天截止':days===1?'明天截止':`剩余 ${days} 天`,title:`截止 ${dateLabel} · 按北京时间自然日计算；7天内为临期`};
}

export function personalTaskDeadlines(data:Workspace,personId:string|undefined,today:string){
  const pending:Task[]=[];
  const overdue:Task[]=[];
  const soon:Task[]=[];
  if(!personId)return {pending,overdue,soon};
  const archivedProjects=new Set(data.projects.filter(project=>project.archived).map(project=>project.id));
  const rollups=taskProgressRollups(data.tasks);
  for(const task of data.tasks){
    if(task.archived||task.deletedAt||archivedProjects.has(task.projectId)||!unfinished(task)||(rollups.get(task.id)??task.progress)===100||
      (task.ownerId!==personId&&!task.collaboratorIds.includes(personId)))continue;
    pending.push(task);
    const {tone}=taskDeadline(task,today);
    if(tone==='overdue')overdue.push(task);
    if(tone==='soon')soon.push(task);
  }
  const byDate=(a:Task,b:Task)=>a.dueDate.localeCompare(b.dueDate);
  return {pending,overdue:overdue.sort(byDate),soon:soon.sort(byDate)};
}

export type PersonalTaskDeadlines=ReturnType<typeof personalTaskDeadlines>;

export function teamTaskDeadlines(tasks:Task[],today:string){
  const upcoming:Task[]=[];
  const overdueTasks:Task[]=[];
  for(const task of tasks){
    if(!unfinished(task))continue;
    const {tone}=taskDeadline(task,today);
    if(tone==='soon')upcoming.push(task);
    if(tone==='overdue')overdueTasks.push(task);
  }
  const byDate=(a:Task,b:Task)=>a.dueDate.localeCompare(b.dueDate);
  return {upcoming:upcoming.sort(byDate),overdueTasks:overdueTasks.sort(byDate)};
}
