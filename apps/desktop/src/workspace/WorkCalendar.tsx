import {useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {calendarItems,changedDates,deadline,kinds,type Item,type Kind,type Edge} from './calendar-items';
import {shiftDate} from './project-planning';
import type {Workspace} from './model';
import {referenceLabelText as label} from './task-reference-text';
import './calendar.css';

type Props={data:Workspace;today:string;me:string;busy:boolean;initial:Kind|'';canIssue:boolean;editDeadline:boolean;
 save:Parameters<typeof calendarItems>[3];dispatch:Parameters<typeof calendarItems>[4];
 open:(kind:Kind,id:string)=>void;create:(kind:Kind,date:string)=>void;revision:number};
const symbols={tasks:'●',projects:'▰',dispatches:'■',procurements:'◆'};
const date=(day:string)=>day.split('-').map(Number).join('/');
const monday=(day:string)=>shiftDate(day,-((new Date(day).getUTCDay()+6)%7));
const month=(day:string,n:number)=>new Date(Date.UTC(+day.slice(0,4),+day.slice(5,7)-1+n,1)).toISOString().slice(0,10);
export default function WorkCalendar({data,today,me,busy,initial,canIssue,editDeadline,save,dispatch,open,create,revision}:Props){
 const [day,pick]=useState(today),[view,setView]=useState('月'),[span,setSpan]=useState(false);
 const [personal,setPersonal]=useState(false),[owner,setOwner]=useState(''),[project,setProject]=useState('');
 const [kind,setKind]=useState<string>(initial),[status,setStatus]=useState(''),[parents,setParents]=useState(false);
 const [panel,setPanel]=useState(()=>window.innerWidth>=1350),[menu,setMenu]=useState(''),[error,warn]=useState('');
 const drag=useRef<{key:string;from:string;edge:Edge;revision:number}|null>(null);
 const [preview,showPreview]=useState<{text:string;x:number;y:number}|null>(null);
 const people=new Map(data.people.map(p=>[p.id,p.name]));
 const projects=new Map(data.projects.filter(p=>!p.archived&&!p.deletedAt).map(p=>[p.id,p.name]));
 const items=calendarItems(data,me,editDeadline,save,dispatch).filter(i=>
   (kind?kind===i.kind:i.kind!=='projects')&&(!i.parent||parents)&&(!project||project===i.project)
   &&(!personal||!!me&&(i.owners.includes(me)||i.participants?.includes(me)))
   &&(!owner||i.owners.includes(owner))&&(!status||(status==='open'?!i.done:deadline(i,today).tone===status)));
 const first=view==='月'?monday(month(day,0)):view==='周'?monday(day):day;
 const days=Array.from({length:view==='月'?42:view==='周'?7:1},(_,i)=>shiftDate(first,i));
 if(!span&&kind==='projects'){
   for(const i of items.slice())if(i.start&&i.start!==i.due){
     if(!i.due)items.splice(items.indexOf(i),1);
     items.push({...i,key:'start'+i.key,title:'开始 · '+i.title,due:i.start,move:i.move?(_,date)=>{if(i.due&&date>i.due)throw Error('开始日期不能晚于截止日期');return i.move!(date,i.due)}:undefined});
   }
 }
 const start=(i:Item)=>span&&i.start||i.due;
 const end=(i:Item)=>i.due||start(i);
 const on=(d:string)=>items.filter(i=>start(i)&&start(i)<=d&&end(i)>=d);
 // Reserve a lane for each continuing bar until its last day.
 const lanes=new Map<string,Map<string,number>>();
 let previous=new Map<string,number>();
 for(const d of days){
   const rows=on(d);
   const current=new Map<string,number>();
   const used=new Set<number>();
   for(const i of rows){
     const slot=previous.get(i.key);
     if(slot!==undefined&&slot<3){current.set(i.key,slot);used.add(slot);}
   }
   let free=0;
   for(const i of rows)if(!current.has(i.key)){
     while(used.has(free))free++;
     current.set(i.key,free++);
   }
   lanes.set(d,current);previous=current;
 }
 const names=(i:Item)=>i.owners.map(id=>people.get(id)).filter(Boolean).join('、');
 const info=(i:Item)=>[kinds[i.kind]+' · '+i.title,projects.get(i.project),names(i),[i.start,i.due].filter(Boolean).map(d=>date(d!)).join(' — '),deadline(i,today).label,i.progress!=null?i.progress+'%':'',i.note].filter(Boolean).map(v=>label(v!)).join('\n');
 const conflicts=(rows:Item[])=>{
   const seen=new Set<string>(),repeat=new Set<string>();
   for(const i of rows)if(!i.done&&!i.parent&&i.kind!=='projects')for(const id of i.owners)if(id){if(seen.has(id))repeat.add(id);seen.add(id);}
   return [...repeat].map(id=>people.get(id)).filter(Boolean).join('、');
 };
 async function drop(to:string){
   const source=drag.current;drag.current=null;
   if(!source||busy||source.from===to)return;
   const item=items.find(i=>i.key===source.key);
   if(!item?.move||revision!==source.revision)return warn('数据已更新，请重新拖动');
   const next=changedDates(item,source.edge,source.from,to);
   if(!next)return warn('开始日期不能晚于截止日期');
   try{warn('');if(await item.move(next.start,next.end)===false)warn('日期未保存，请检查后重试');}
   catch(e){warn(String(e));}
 }
 function chip(i:Item,d:string,detail=false){
   const move=!!i.move&&!busy&&!detail;
   const bar=span&&!!i.start&&!detail&&view!=='日';
   const tone=deadline(i,today).tone;
   return <button key={i.key} style={!detail&&view==='月'?{gridRow:2+(lanes.get(d)?.get(i.key)??0)}:undefined} aria-label={info(i)} onMouseEnter={e=>{
      const box=e.currentTarget.getBoundingClientRect();
      showPreview({text:info(i),x:Math.max(8,Math.min(box.left,window.innerWidth-308)),y:box.bottom+245<window.innerHeight?box.bottom+6:Math.max(6,box.top-240)});
    }} onMouseLeave={()=>showPreview(null)} className={'wc-chip '+tone+(bar?' bar':'')+(bar&&start(i)<d?' prev':'')+(bar&&end(i)>d?' next':'')}
    draggable={move} onDragStart={e=>{
     showPreview(null);const edge=(e.target as HTMLElement).dataset.edge as Edge|undefined;
     drag.current={key:i.key,edge:edge||(bar?'bar':'end'),from:d,revision};
     e.dataTransfer.setData('text/plain',kinds[i.kind]);e.dataTransfer.effectAllowed='move';
    }} onDragEnd={()=>drag.current=null} onClick={()=>open(i.kind,i.id)}>
    {bar&&move&&start(i)===d&&<i draggable data-edge="start" title="拖动开始日期"/>}
    <span>{i.done?'✓':symbols[i.kind]} {label(i.title)}</span>
    {(detail||view!=='月')&&<small>{[names(i),i.progress!=null?i.progress+'%':'',deadline(i,today).label].filter(Boolean).join(' · ')}</small>}
    {(detail||view==='日')&&<small>{label(projects.get(i.project)||'')} {label(i.note)}</small>}
    {bar&&move&&end(i)===d&&i.due&&<i draggable data-edge="end" title="拖动截止日期"/>}
   </button>;
 }
 function toggle(options:string[],value:string,change:(s:string)=>void){
  return <div className="tt-view-switch">{options.map(v=><button key={v} aria-pressed={v===value} onClick={()=>change(v)}>{v}</button>)}</div>;
 }
 const step=(n:number)=>pick(view==='月'?month(day,n):shiftDate(day,n*(view==='周'?7:1)));
 const selected=on(day),late=items.filter(i=>!i.key.startsWith('start')&&deadline(i,today).tone==='overdue'),missing=items.filter(i=>!start(i));
 const week=['一','二','三','四','五','六','日'];
 return <section className="wc tm-card" onClick={()=>setMenu('')}>
 <div className="wc-tools">
 {toggle(['团队日历','个人日历'],personal?'个人日历':'团队日历',v=>setPersonal(v==='个人日历'))}
 {toggle(['节点','排期'],span?'排期':'节点',v=>setSpan(v==='排期'))}
 <button className="tm-button" onClick={()=>step(-1)}>‹</button>
 <strong>{view==='月'?day.slice(0,7).replace('-','年')+'月':view==='周'?date(first)+' – '+date(days[6]):date(day)}</strong>
 <button className="tm-button" onClick={()=>step(1)}>›</button>
 <button className="tm-button" onClick={()=>pick(today)}>今天</button>
 {toggle(['月','周','日'],view,setView)}
 <button className="tm-button" aria-pressed={panel} onClick={()=>setPanel(!panel)}>{panel?'收起日程':'展开日程'} · 未排期 {missing.length}</button>
 </div>
 <div className="wc-tools">
 <select aria-label="业务类型" value={kind} onChange={e=>setKind(e.target.value)}><option value="">全部业务（不含项目）</option>{Object.entries(kinds).map(([id,name])=><option key={id} value={id}>{symbols[id as Kind]} {name}</option>)}</select>
 <select aria-label="项目" value={project} onChange={e=>setProject(e.target.value)}><option value="">全部项目</option>{[...projects].map(([id,name])=><option key={id} value={id}>{label(name)}</option>)}</select>
 <select aria-label="负责人" value={owner} onChange={e=>setOwner(e.target.value)}><option value="">全部负责人</option>{[...people].map(([id,name])=><option key={id} value={id}>{name}</option>)}</select>
 <select aria-label="状态" value={status} onChange={e=>setStatus(e.target.value)}><option value="">全部状态</option><option value="open">未完成</option><option value="soon">七天内到期</option><option value="overdue">已逾期</option><option value="closed">已完成</option></select>
 <label><input type="checkbox" checked={parents} onChange={()=>setParents(!parents)}/> 显示上级任务</label>
 <small>● 任务　◆ 采购　■ 交办　{span?'拖动横条平移，拖动两端调整日期':'拖动节点修改截止日'}</small>
 </div>
 {preview&&createPortal(<div className="wc-preview" style={{left:preview.x,top:preview.y}}>{preview.text}</div>,document.body)}
 {error&&<p role="alert">{error}</p>}
 <div className="wc-body"><div className="wc-scroll" onScroll={()=>showPreview(null)}><div className={'wc-grid '+(view==='日'?'single':'')}>
 {view!=='日'&&week.map(v=><b key={v}>周{v}</b>)}
 {days.map((d,index)=>{
  const rows=on(d),overlap=conflicts(rows);
  const visible=view==='月'?rows.filter(i=>lanes.get(d)!.get(i.key)!<3):rows;
  return <div key={d} className={'wc-day '+(view==='月'?'monthly ':'')+(index%7>=5?'weekend ':'')+(day===d?'selected ':'')+(today===d?'today ':'')+(d.slice(0,7)!==day.slice(0,7)?'outside':'')}
   onClick={e=>{if(e.target===e.currentTarget){pick(d);setPanel(true);}}}
   onDragOver={e=>{if(drag.current){e.preventDefault();e.currentTarget.classList.add('target')}}}
   onDragLeave={e=>e.currentTarget.classList.remove('target')} onDrop={e=>{e.preventDefault();e.currentTarget.classList.remove('target');void drop(d)}}>
   <div className="wc-head" onClick={e=>{if(e.target===e.currentTarget){pick(d);setPanel(true)}}}><button onClick={()=>{pick(d);setPanel(true)}}>{view==='月'?Number(d.slice(-2)):date(d)}</button>
   {(overlap||rows.length>=4)&&<button className="wc-alert" title={overlap?'排期重叠 · '+overlap:'当日事项集中'} onClick={()=>{pick(d);setPanel(true)}}>{overlap?'重叠':rows.length+' 项'}</button>}
   <button className="wc-add" disabled={busy} aria-label={d+' 添加'} onClick={e=>{e.stopPropagation();setMenu(menu===d?'':d)}}>＋</button></div>
   {menu===d&&<div className="wc-menu" style={index>=35?{top:"auto",bottom:30}:undefined}>{(['tasks','procurements','dispatches'] as const).map(k=><button key={k} disabled={busy||k==='dispatches'&&!canIssue} onClick={()=>create(k,d)}>添加{kinds[k]}</button>)}</div>}
   {visible.map(i=>chip(i,d))}
   {rows.length>visible.length&&<button className="wc-more" onClick={()=>{pick(d);setPanel(true)}}>+ {rows.length-visible.length} 更多</button>}
  </div>;
 })}
 </div></div>
 {panel&&<aside><strong>{date(day)} · {selected.length} 项</strong>
 {conflicts(selected)&&<p>排期重叠 · {conflicts(selected)}</p>}
 {selected.map(i=>chip(i,day,true))}
 <details><summary>已逾期 · {late.length}</summary>{late.map(i=>chip(i,day,true))}</details>
 <details><summary>未排期 · {missing.length}</summary>{missing.map(i=>chip(i,day,true))}</details></aside>}
 </div></section>
}
