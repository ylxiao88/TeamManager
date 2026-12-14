import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { CalendarRange, ChevronDown, ChevronRight, Diamond, FolderKanban } from 'lucide-react';
import { dayOffset, shiftDate } from './project-planning';
import {useTaskReferences} from './TaskReferenceText';
import {referenceLabelText} from './task-reference-text';

export type ScheduleRow = {
  id:string; title:string; startDate?:string; dueDate?:string; depth?:number;
  progress?:number; completed?:boolean; cancelled?:boolean; blocked?:boolean; milestone?:boolean;
  detail?:string;
};
export type ScheduleGroup = {id:string; title:string; code?:string; rows:ScheduleRow[]};
export type ScheduleTree = {collapsed:ReadonlySet<string>;onToggle:(id:string)=>void;expandFiltered?:boolean};

const shortDate=(date:string)=>date.split('-').slice(1).map(Number).join('/');
const dateLabel=(date:string)=>date.split('-').map(Number).join('/');
const validDate=(date:string|undefined)=>date&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&shiftDate(date,0)===date?date:'';

export type PlanningViewMode='table'|'gantt'|'kanban';
const planningViews=[['table','表格'],['gantt','甘特图'],['kanban','看板']] as const;

export function PlanningViewSwitch({label,mode,disabled,onChange}:{
  label:string; mode:PlanningViewMode; disabled?:boolean; onChange:(mode:PlanningViewMode)=>void;
}){
  return <div className="tt-view-switch" role="group" aria-label={label}>
    {planningViews.map(([value,title])=>
      <button key={value} type="button" aria-pressed={mode===value} disabled={disabled} onClick={()=>onChange(value)}>{title}</button>)}
  </div>;
}

export function usePlanningView(initialMode:PlanningViewMode='table',focusId=''){
  const [mode,setMode]=useState(initialMode);
  const [target,setTarget]=useState('');
  const root=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    if(focusId){setTarget(focusId);setMode('table');}
  },[focusId]);
  useLayoutEffect(()=>{
    if(mode!=='table'||!target)return;
    const row=root.current?.querySelector<HTMLElement>(`[data-sort-row="${CSS.escape(target)}"]`);
    if(!row)return;
    row.scrollIntoView({block:'center',inline:'nearest'});
    row.focus({preventScroll:true});
  },[mode,target]);
  return {
    mode,target,root,
    switchView(next:PlanningViewMode){setTarget('');setMode(next);},
    showRow(id:string){setTarget(id);setMode('table');},
  };
}

export default function ScheduleChart({label,entryLabel,rows=[],groups,today,onSelect,bounds=[],dependencies=false,milestones=false,tree}:{
  label:string; entryLabel:string; today:string; onSelect:(id:string)=>void;
  bounds?:string[]; dependencies?:boolean; milestones?:boolean; tree?:ScheduleTree;
}&({rows:ScheduleRow[]; groups?:never}|{groups:ScheduleGroup[]; rows?:never})){
  const [collapsed,setCollapsed]=useState<Set<string>>(()=>new Set());
  const {title:resolveTaskTitle}=useTaskReferences();
  const scheduleRows=groups?groups.flatMap(group=>group.rows):rows;
  if(!scheduleRows.length)return <section aria-label={label} className="tm-card tm-empty"><CalendarRange size={20}/><strong>没有匹配的{groups?'任务':entryLabel}</strong></section>;

  const schedule=new Map(scheduleRows.map(row=>[row.id,{...row,start:validDate(row.startDate),due:validDate(row.dueDate)}]));
  const dates=[...bounds.map(validDate),...[...schedule.values()].flatMap(row=>[row.start,row.due])].filter(Boolean).sort();
  const first=dates[0]||today,last=dates[dates.length-1]||today;
  const dayCount=Math.max(7,dayOffset(first,last)+1);
  const interval=[1,2,7,14,28,56,112,224,365].find(days=>dayCount/days<=12)||Math.ceil(dayCount/10);
  const ticks=Array.from({length:Math.ceil(dayCount/interval)},(_,index)=>index*interval);
  const position=(date:string)=>100*dayOffset(first,date)/dayCount;
  const todayPosition=position(today)+50/dayCount;
  const gridlines={backgroundSize:`${interval*100/dayCount}% 100%`};
  const todayMarker=todayPosition>=0&&todayPosition<=100?<i className="tm-schedule-today" style={{left:`${todayPosition}%`}} title="今天"/>:null;
  const toggle=tree?.onToggle??((key:string)=>setCollapsed(current=>{
    const next=new Set(current);
    if(next.has(key))next.delete(key);else next.add(key);
    return next;
  }));
  const isCollapsed=(key:string)=>!tree?.expandFiltered&&(tree?.collapsed??collapsed).has(key);
  const disclosure=(key:string,title:string)=>{
    const expanded=!isCollapsed(key);
    return <button type="button" className="tt-expand tm-schedule-disclosure" aria-expanded={expanded} disabled={!!tree?.expandFiltered}
      aria-label={`${expanded?'收起':'展开'}：${title}`} onClick={()=>toggle(key)}>{expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}</button>;
  };
  const renderRow=(entry:ScheduleRow,branch=false)=>{
    const row=schedule.get(entry.id)!;
    const {id,start,due,completed,cancelled,blocked,milestone,depth=0}=row;
    const title=referenceLabelText(row.title,resolveTaskTitle),detail=referenceLabelText(row.detail||'',resolveTaskTitle);
    const [low,high]=[start||due,due||start].sort();
    const progress=row.progress===undefined?0:Math.min(100,Math.max(0,row.progress));
    const overdue=!completed&&!cancelled&&!!due&&due<today;
    const isBlocked=!completed&&!cancelled&&blocked;
    const state=cancelled?'cancelled':completed?'done':overdue?'overdue':isBlocked?'blocked':'active';
    const point=milestone||low===high;
    const dateText=low?`${dateLabel(low)}${low!==high?` 至 ${dateLabel(high)}`:''}`:'日期待定';
    const description=[title,dateText,row.progress!==undefined?`${progress}%`:'',overdue?'逾期':'',isBlocked?'阻塞':'',detail].filter(Boolean).join(' · ');
    const taskLink=<button type="button" className="tm-schedule-task" title={description} onClick={()=>onSelect(id)}>
      {milestone&&<Diamond size={13} aria-label="里程碑"/>}<span>{title}</span>
    </button>;
    return <div key={id} className="tm-schedule-line" data-schedule-row={id} data-schedule-task={groups?id:undefined} data-level={depth+1}>
      <div className="tm-schedule-label tm-schedule-name" style={{'--tm-schedule-depth':Math.min(8,depth)} as CSSProperties}>
        {groups&&<span className="tm-schedule-branch">{branch?disclosure(id,title):<i aria-hidden="true"/>}</span>}{taskLink}
      </div>
      <div className="tm-schedule-track" style={gridlines}>
        {todayMarker}
        {low?<button type="button" aria-label={`${description}，定位到表格`} title={`${description} · 点击定位到表格`} onClick={()=>onSelect(id)}
          className={`tm-schedule-bar tm-schedule-${state}${milestone?' is-milestone':point?' is-single-date':''}`}
          style={{left:point?`clamp(9px, ${position(due||low)+50/dayCount}%, calc(100% - 9px))`:`${position(low)}%`,
            width:point?undefined:`${100*(dayOffset(low,high)+1)/dayCount}%`}}>
          {milestone?<Diamond size={13} aria-hidden="true"/>:!point&&<i style={{width:`${progress}%`}}/>}
        </button>:<span className="tm-schedule-unscheduled">日期待定</span>}
        {(overdue||isBlocked)&&<span className={`tm-schedule-badge tm-schedule-${state}`}>{overdue&&isBlocked?'逾期 · 阻塞':overdue?'逾期':'阻塞'}</span>}
      </div>
    </div>;
  };
  const renderGroup=(group:ScheduleGroup)=>{
    const key=`project:${group.id}`,title=referenceLabelText(group.title,resolveTaskTitle);
    let foldedDepth=Infinity;
    return <div key={group.id} className="tm-schedule-line" data-schedule-project={group.id}>
      <div className="tm-schedule-label tm-schedule-project" title={[title,group.code].filter(Boolean).join(' · ')}>
        {disclosure(key,title)}<FolderKanban size={15} aria-hidden="true"/><strong>{title}</strong>
        {group.code&&<span className="pt-code">{group.code}</span>}
      </div>
      <div className="tm-schedule-track tm-schedule-project-track" style={gridlines}>{todayMarker}</div>
      {!isCollapsed(key)&&group.rows.map((row,index)=>{
        const depth=row.depth??0;
        if(depth>foldedDepth)return null;
        const branch=(group.rows[index+1]?.depth??0)>depth;
        // In preorder, the next row at the same or a shallower depth ends this branch.
        foldedDepth=branch&&isCollapsed(row.id)?depth:Infinity;
        return renderRow(row,branch);
      })}
    </div>;
  };

  return <section aria-label={label} className="tm-card tm-schedule">
    <div className="tm-schedule-toolbar">
      <span>{dates.length?`${dateLabel(first)} 至 ${dateLabel(last)}`:'在表格中设置日期后显示时间条'}</span>
      <div aria-label="排期图例">
        <span>■ 计划</span><span className="tm-schedule-done">■ 已完成</span><span className="tm-schedule-overdue">■ 逾期</span>
        {dependencies&&<span className="tm-schedule-blocked">■ 阻塞</span>}{milestones&&<span>◇ 里程碑</span>}<span>● 单日</span>
      </div>
    </div>
    <div className="tm-schedule-scroll" tabIndex={0} aria-label={`滚动查看${entryLabel}时间轴`}>
      <div className={`tm-schedule-grid${groups?' tm-schedule-tree':''}`}>
        <div className="tm-schedule-label tm-schedule-head">{entryLabel}</div>
        <div className="tm-schedule-axis" style={gridlines}>{ticks.map((at,index)=>{
          const date=shiftDate(first,at);
          return date&&<span key={at} style={{left:`${100*at/dayCount}%`}} title={dateLabel(date)}>{index===0||dayCount>310?dateLabel(date):shortDate(date)}</span>;
        })}</div>
        {groups?groups.map(renderGroup):rows.map(row=>renderRow(row))}
      </div>
    </div>
  </section>;
}
