"use client";

import {Fragment,useEffect,useId,useRef,useState,type DragEvent} from "react";
import {CalendarDays,Activity,Archive,FolderKanban,GripVertical,LayoutDashboard,ListTodo,ShoppingCart,TrendingUp,Users,Network} from "lucide-react";

const ITEMS=[
  {id:"overview",label:"工作总览",icon:LayoutDashboard},
  {id:"calendar",label:"工作日历",icon:CalendarDays},
  {id:"projects",label:"项目管理",icon:FolderKanban},
  {id:"market",label:"市场开发",icon:TrendingUp},
  {id:"tasks",label:"任务跟踪",icon:ListTodo},
  {id:"procurements",label:"采购管理",icon:ShoppingCart},
  {id:"people",label:"人员管理",icon:Users},
  {id:"archive",label:"归档档案",icon:Archive},
  {id:"activity",label:"活动记录",icon:Activity},
  {id:"workgroup",label:"工作组与网络",icon:Network},
] as const;
export type SidebarSection=typeof ITEMS[number]["id"];
const group=(id:SidebarSection)=>id==='overview'||id==='calendar'?'工作台':id==='workgroup'?'系统':['people','activity','archive'].includes(id)?'团队管理':'业务管理';
const DEFAULT_ORDER=ITEMS.map(item=>item.id);
function normalizeOrder(value:unknown):SidebarSection[]{
  const known=new Set<string>(DEFAULT_ORDER);
  const saved=Array.isArray(value)?value.filter((id):id is SidebarSection=>typeof id==="string"&&known.has(id)):[];
  if(saved.includes('overview')&&!saved.includes('calendar'))saved.splice(saved.indexOf('overview')+1,0,'calendar');
  return [...new Set([...saved,...DEFAULT_ORDER])];
}
type Placement="before"|"after";

export default function SidebarNav({active,counts,onNavigate,viewerKey,ready}:{active:SidebarSection;counts:Partial<Record<SidebarSection,number>>;onNavigate:(id:SidebarSection)=>void;viewerKey:string;ready:boolean}){
  const [order,setOrder]=useState<SidebarSection[]>(DEFAULT_ORDER);
  const orderRef=useRef(order);
  const [dragging,setDragging]=useState<SidebarSection|null>(null);
  const draggedRef=useRef<SidebarSection|null>(null);
  const [target,setTarget]=useState<{id:SidebarSection;placement:Placement}|null>(null);
  const [announcement,setAnnouncement]=useState("");
  const [saveError,setSaveError]=useState(false);
  const hintId=useId();
  const storageKey=`teammanager:sidebar-order:v1:${viewerKey}`;
  useEffect(()=>{
    let saved:unknown;
    try{saved=JSON.parse(window.localStorage.getItem(storageKey)||"null");}catch{saved=null;}
    const next=normalizeOrder(saved);orderRef.current=next;setOrder(next);setSaveError(false);
    draggedRef.current=null;setDragging(null);setTarget(null);
  },[storageKey]);
  const commit=(next:SidebarSection[],id:SidebarSection)=>{
    if(next.every((item,index)=>item===orderRef.current[index]))return;
    orderRef.current=next;setOrder(next);
    try{window.localStorage.setItem(storageKey,JSON.stringify(next));setSaveError(false);}catch{setSaveError(true);}
    setAnnouncement(`已将${ITEMS.find(item=>item.id===id)!.label}移至第${next.indexOf(id)+1}项`);
  };
  const resetDrag=()=>{draggedRef.current=null;setDragging(null);setTarget(null);};
  const placement=(event:DragEvent<HTMLDivElement>):Placement=>{
    const rect=event.currentTarget.getBoundingClientRect();
    return window.matchMedia("(max-width:700px)").matches
      ?event.clientX<rect.left+rect.width/2?"before":"after"
      :event.clientY<rect.top+rect.height/2?"before":"after";
  };
  return <>
    <span id={hintId} className="tm-nav-sr">拖动右侧手柄排序，或聚焦手柄后按Alt加上、下方向键调整顺序。</span>
    <nav className="tm-nav tm-sortable-nav" aria-label="工作台导航" onDragLeave={event=>{if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))setTarget(null);}}>
      {order.map((id,index)=>{
        const item=ITEMS.find(item=>item.id===id)!,Icon=item.icon;
        return <Fragment key={id}>
          {(!index||group(order[index-1])!==group(id))&&<div className="tm-navlabel" title="拖动菜单右侧手柄调整顺序">{group(id)}</div>}
          <div data-nav-id={id} className={`tm-nav-item${dragging===id?" is-dragging":""}${target?.id===id?` drop-${target.placement}`:""}`}
          onDragOver={event=>{if(!draggedRef.current)return;event.preventDefault();event.dataTransfer.dropEffect="move";setTarget(draggedRef.current===id?null:{id,placement:placement(event)});}}
          onDrop={event=>{
            const source=draggedRef.current;if(!source)return;event.preventDefault();event.stopPropagation();
            if(source!==id){const next=orderRef.current.filter(entry=>entry!==source);next.splice(next.indexOf(id)+(placement(event)==="after"?1:0),0,source);commit(next,source);}
            resetDrag();
          }}>
          <button type="button" title={item.label} aria-label={item.label} className={`tm-nav-link${active===id?" active":""}`} aria-current={active===id?"page":undefined} disabled={!ready&&id!=='workgroup'} onClick={()=>onNavigate(id)}><Icon size={17}/><span className="tm-nav-name">{item.label}</span>{counts[id]!==undefined&&<span className="navcount">{counts[id]}</span>}</button>
          <button type="button" className="tm-nav-handle" draggable aria-label={`调整“${item.label}”顺序`} aria-describedby={hintId} title="拖动排序 · Alt+↑/↓调整顺序"
            onDragStart={event=>{
              draggedRef.current=id;setDragging(id);setTarget(null);event.dataTransfer.effectAllowed="move";event.dataTransfer.setData("text/plain",id);
              const row=event.currentTarget.parentElement;if(row)event.dataTransfer.setDragImage(row,16,row.clientHeight/2);
            }} onDragEnd={resetDrag}
            onKeyDown={event=>{
              if(event.key==="Escape"){resetDrag();return;}
              if(!event.altKey||!['ArrowUp','ArrowDown'].includes(event.key))return;
              event.preventDefault();const next=[...orderRef.current],from=next.indexOf(id),to=from+(event.key==="ArrowUp"?-1:1);
              if(to>=0&&to<next.length){[next[from],next[to]]=[next[to],next[from]];commit(next,id);}
            }}><GripVertical size={14}/></button>
        </div></Fragment>;
      })}
    </nav>
    <span className="tm-nav-sr" role="status" aria-live="polite">{announcement}</span>
    {saveError&&<p className="tm-nav-save-error" role="status">顺序已调整，浏览器未允许保存，刷新后可能恢复原顺序。</p>}
  </>;
}
