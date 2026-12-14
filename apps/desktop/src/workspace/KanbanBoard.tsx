import {TaskReferenceText} from './TaskReferenceText';
import { useRef, useState } from 'react';

export type KanbanCard={
  id:string; title:string; status:string; context?:string; owner?:string; dueDate?:string;
  ownerId?:string; projectId?:string; projectLabel?:string;
  progress?:number; milestone?:boolean; closed?:boolean;
};

type GroupBy='status'|'owner'|'project';
const groupLabels:Record<GroupBy,string>={status:'状态',owner:'负责人',project:'所属项目'};

export default function KanbanBoard({label,scope,columns,cards,today,onSelect,groupByProject=false}:{
  label:string; scope:string; columns:ReadonlyArray<readonly [string,string]>; cards:KanbanCard[]; groupByProject?:boolean;
  today:string; onSelect:(id:string)=>void;
}){
  const storageKey=`teammanager:kanban-group:v1:${scope}`;
  const [preference,setPreference]=useState<GroupBy>(()=>{
    try{
      const value=localStorage.getItem(storageKey);
      if(value==='owner'||value==='project'&&groupByProject)return value;
    }catch{/* The board can still be grouped for the current session. */}
    return 'status';
  });
  const groupBy=preference==='project'&&!groupByProject?'status':preference;
  const keys:GroupBy[]=groupByProject?['status','owner','project']:['status','owner'];
  const viewport=useRef<HTMLElement>(null);
  const selectGroup=(key:GroupBy)=>{
    setPreference(key);
    if(viewport.current)viewport.current.scrollLeft=0;
    try{localStorage.setItem(storageKey,key);}catch{/* The current selection remains usable. */}
  };
  const statusLabels=new Map(columns);
  const groups=new Map<string,{title:string; cards:KanbanCard[]}>();
  if(groupBy==='status')for(const [id,title] of columns)groups.set(id,{title,cards:[]});
  for(const card of cards){
    const [id,title]=groupBy==='owner'
      ? [card.ownerId||'',card.owner||'未分配负责人']
      : groupBy==='project'?[card.projectId||'',card.projectLabel||'未关联项目']
      : [card.status,statusLabels.get(card.status)||'状态待确认'];
    const bucket=groups.get(id)??{title,cards:[]};
    bucket.cards.push(card);
    groups.set(id,bucket);
  }
  const ordered=[...groups];
  const titleCounts=new Map<string,number>();
  for(const [,bucket] of ordered)titleCounts.set(bucket.title,(titleCounts.get(bucket.title)||0)+1);
  if(groupBy!=='status')ordered.sort(([a,left],[b,right])=>Number(!a)-Number(!b)||left.title.localeCompare(right.title,'zh-CN'));
  return <div className="tm-kanban-view">
    <label className="tm-kanban-group-control">分组
      <select aria-label="看板分组" className="tm-select" value={groupBy} onChange={event=>selectGroup(event.target.value as GroupBy)}>
        {keys.map(key=><option key={key} value={key}>{groupLabels[key]}</option>)}
      </select>
    </label>
    <section ref={viewport} aria-label={label} className="tm-kanban-board">
    {!ordered.length&&<p className="tm-secondary">没有匹配的记录</p>}
    {ordered.map(([id,{title,cards:bucket}])=>{
      const heading=(titleCounts.get(title)||0)>1&&id?`${title} · ${id.slice(-4)}`:title;
      return <section key={id} data-kanban-column={id} className="tm-kanban-column" aria-label={heading}>
        <h3>{heading}<small aria-label={`${bucket.length} 项`}>{bucket.length}</small></h3>
        {bucket.length?<div className="tm-kanban-cards">{bucket.map(card=>{
          const due=card.dueDate?card.dueDate.split('-').map(Number).join('/'):'';
          const overdue=!card.closed&&!!card.dueDate&&card.dueDate<today;
          return <button key={card.id} data-kanban-card={card.id} className="tm-kanban-card" type="button" onClick={()=>onSelect(card.id)}>
            {card.context&&<span className="tm-kanban-context"><TaskReferenceText text={card.context} links={false}/></span>}
            <strong><TaskReferenceText text={card.title} links={false}/></strong>
            {card.milestone&&<span className="tm-badge amber">里程碑</span>}
            {(groupBy!=='status'||card.owner||due||card.progress!==undefined)&&<span className="tm-kanban-meta">
              {groupBy!=='status'&&statusLabels.has(card.status)&&<span className="tm-badge">{statusLabels.get(card.status)}</span>}
              {groupBy!=='owner'&&card.owner&&<span>{card.owner}</span>}
              {due&&<span className={overdue?'tm-schedule-overdue':undefined}>{overdue?'逾期 ':''}{due}</span>}
              {card.progress!==undefined&&<span>{card.progress}%</span>}
            </span>}
          </button>;
        })}</div>:<p className="tm-secondary">暂无记录</p>}
      </section>;
    })}
    </section>
  </div>;
}
