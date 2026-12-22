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
const sunday=(day:string)=>shiftDate(day,-new Date(day).getUTCDay());
const month=(day:string,n:number)=>new Date(Date.UTC(+day.slice(0,4),+day.slice(5,7)-1+n,1)).toISOString().slice(0,10);
export default function WorkCalendar({data,today,me,busy,initial,canIssue,editDeadline,save,dispatch,open,create,revision}:Props){
 const [day,pick]=useState(today),[view,setView]=useState('月');
 const [personal,setPersonal]=useState(false),[owner,setOwner]=useState(''),[project,setProject]=useState('');
 const [kind,setKind]=useState<string>(initial),[status,setStatus]=useState(''),[parents,setParents]=useState(false);
 const [panel,setPanel]=useState(()=>window.innerWidth>=1350),[menu,setMenu]=useState(''),[error,warn]=useState('');
 const drag=useRef<{key:string;from:string;edge:Edge;revision:number}|null>(null);
 const [preview,showPreview]=useState<{rows:Item[];date:string;box:DOMRect}|null>(null);
 const people=new Map(data.people.map(p=>[p.id,p.name]));
 const projects=new Map(data.projects.filter(p=>!p.archived&&!p.deletedAt).map(p=>[p.id,p.name]));
 const items=calendarItems(data,me,editDeadline,save,dispatch).filter(i=>
   (kind?kind===i.kind:i.kind!=='projects')&&(!i.parent||parents)&&(!project||project===i.project)
   &&(!personal||!!me&&(i.owners.includes(me)||i.participants?.includes(me)))
   &&(!owner||i.owners.includes(owner))&&(!status||(status==='open'?!i.done:deadline(i,today).tone===status)));
 const first=view==='月'?sunday(month(day,0)):view==='周'?sunday(day):day;
 const days=Array.from({length:view==='月'?42:view==='周'?7:1},(_,i)=>shiftDate(first,i));
 if(kind==='projects'){
   for(const i of items.slice())if(i.start&&i.start!==i.due){
     if(!i.due)items.splice(items.indexOf(i),1);
     items.push({...i,key:'start'+i.key,title:'开始 · '+i.title,due:i.start,move:i.move?(_,date)=>{if(i.due&&date>i.due)throw Error('开始日期不能晚于截止日期');return i.move!(date,i.due)}:undefined});
   }
 }
 const indexed=new Map<string,Item[]>();
 for(const item of items){
   const bucket=indexed.get(item.due)??[];
   bucket.push(item);indexed.set(item.due,bucket);
 }
 const on=(d:string)=>indexed.get(d)??[];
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

   const tone=deadline(i,today).tone;
   return <button key={i.key} aria-label={info(i)} onMouseEnter={e=>{
      const box=e.currentTarget.getBoundingClientRect();
      showPreview({rows:[i],date:"",box});
    }} onMouseLeave={()=>showPreview(null)} className={'wc-chip '+tone}
    draggable={move} onDragStart={e=>{
     showPreview(null);
     drag.current={key:i.key,edge:'end',from:d,revision};
     e.dataTransfer.setData('text/plain',kinds[i.kind]);e.dataTransfer.effectAllowed='move';
    }} onDragEnd={()=>drag.current=null} onClick={()=>{showPreview(null);open(i.kind,i.id)}}>
    {detail?<><div className="wc-meta"><b>{kinds[i.kind]}</b><em>{deadline(i,today).label}</em></div>
    <strong>{label(i.title)}</strong><small>{[label(projects.get(i.project)||''),names(i),i.progress!=null?i.progress+'%':''].filter(Boolean).join(' · ')}</small></>:<>
    <span>{i.done?'✓':symbols[i.kind]} {label(i.title)}</span>
    {view!=='月'&&<small>{[names(i),i.progress!=null?i.progress+'%':'',deadline(i,today).label].filter(Boolean).join(' · ')}</small>}
    {view==='日'&&<small>{label(projects.get(i.project)||'')} {label(i.note)}</small>}
    </>}
   </button>;
 }
 function toggle(options:string[],value:string,change:(s:string)=>void){
  return <div className="tt-view-switch">{options.map(v=><button key={v} aria-pressed={v===value} onClick={()=>change(v)}>{v}</button>)}</div>;
 }
 const step=(n:number)=>pick(view==='年'?month(day.slice(0,4)+'-01-01',12*n):view==='月'?month(day,n):shiftDate(day,n*(view==='周'?7:1)));
 const selected=on(day),late=items.filter(i=>!i.key.startsWith('start')&&deadline(i,today).tone==='overdue'),missing=items.filter(i=>!i.due);
 const week=['日','一','二','三','四','五','六'];
 return <section className="wc tm-card" onClick={()=>setMenu('')}>
 <div className="wc-tools">
 {toggle(['团队日历','个人日历'],personal?'个人日历':'团队日历',v=>setPersonal(v==='个人日历'))}
 <button className="tm-button" onClick={()=>step(-1)}>‹</button>
 <strong>{view==='年'?day.slice(0,4)+'年':view==='月'?day.slice(0,7).replace('-','年')+'月':view==='周'?date(first)+' – '+date(days[6]):date(day)}</strong>
 <button className="tm-button" onClick={()=>step(1)}>›</button>
 <button className="tm-button" onClick={()=>pick(today)}>今天</button>
 {toggle(['年','月','周','日'],view,setView)}
 <button className="tm-button" aria-pressed={panel} onClick={()=>setPanel(!panel)}>{panel?'收起日程':'展开日程'} · 未排期 {missing.length}</button>
 </div>
 <div className="wc-tools">
 <select aria-label="业务类型" value={kind} onChange={e=>setKind(e.target.value)}><option value="">全部业务（不含项目）</option>{Object.entries(kinds).map(([id,name])=><option key={id} value={id}>{symbols[id as Kind]} {name}</option>)}</select>
 <select aria-label="项目" value={project} onChange={e=>setProject(e.target.value)}><option value="">全部项目</option>{[...projects].map(([id,name])=><option key={id} value={id}>{label(name)}</option>)}</select>
 <select aria-label="负责人" value={owner} onChange={e=>setOwner(e.target.value)}><option value="">全部负责人</option>{[...people].map(([id,name])=><option key={id} value={id}>{name}</option>)}</select>
 <select aria-label="状态" value={status} onChange={e=>setStatus(e.target.value)}><option value="">全部状态</option><option value="open">未完成</option><option value="soon">七天内到期</option><option value="overdue">已逾期</option><option value="closed">已完成</option></select>
 <label><input type="checkbox" checked={parents} onChange={()=>setParents(!parents)}/> 显示上级任务</label>
 <small>● 任务　◆ 采购　■ 交办　{view==='年'?'圆点表示有节点，点击月份展开':'拖动节点修改日期'}</small>
 </div>
 {preview&&createPortal(<div className="wc-preview" role="tooltip" ref={node=>{
   if(!node)return;
   const {box}=preview;
   const left=box.right+10+node.offsetWidth<innerWidth?box.right+10:box.left-node.offsetWidth-10;
   node.style.left=Math.max(6,left<6?Math.min(box.left,innerWidth-node.offsetWidth-6):left)+'px';
   node.style.top=Math.max(6,Math.min(left<6?box.bottom+6:box.top,innerHeight-node.offsetHeight-6))+'px';
 }}>
 {preview.date?<><strong>{date(preview.date)} · {preview.rows.length} 项</strong>
 {preview.rows.slice(0,5).map(i=><div className="wc-mini" key={i.key}>{symbols[i.kind]} {label(i.title)}</div>)}
 {preview.rows.length>5&&<small>另有 {preview.rows.length-5} 项</small>}</>:preview.rows.map(i=>
 <div key={i.key} className={deadline(i,today).tone}>
 <div className="wc-meta"><b>{kinds[i.kind]}</b><em>{deadline(i,today).label}</em></div>
 <strong>{label(i.title)}</strong>
 {projects.get(i.project)&&<small>{label(projects.get(i.project)!)}</small>}
 <dl><dt>负责人</dt><dd>{names(i)||'—'}</dd><dt>日期</dt><dd>{[i.start,i.due].filter(Boolean).map(v=>date(v!)).join(' — ')||'—'}</dd>
 {i.progress!=null&&<><dt>进度</dt><dd><progress max="100" value={i.progress}/> {i.progress}%</dd></>}</dl>
 {i.note&&<p>{label(i.note)}</p>}</div>)}
 </div>,document.body)}
 {error&&<p role="alert">{error}</p>}
 <div className="wc-body"><div className="wc-scroll" onScroll={()=>showPreview(null)}>{view==='年'?<div className="wc-year">
 {Array.from({length:12},(_,n)=>{
   const firstDay=month(day.slice(0,4)+'-01-01',n);
   const count=new Date(Date.UTC(+day.slice(0,4),n+1,0)).getUTCDate();
   const dates=Array.from({length:count},(_,j)=>shiftDate(firstDay,j));
   return <section key={n}><button className="wc-month" onClick={()=>{pick(firstDay);setView('月')}}>{n+1} 月<small>{dates.reduce((sum,d)=>sum+on(d).length,0)} 项</small></button>
   {week.map(w=><b key={w}>{w}</b>)}
   {dates.map((d,j)=>{
     const rows=on(d);
     return <button key={d} aria-label={date(d)+' · '+rows.length+' 项'} aria-pressed={d===day}
      style={j===0?{gridColumnStart:new Date(d).getUTCDay()+1}:undefined}
      className={(d===today?'now ':'')+(rows.length?'marked ':'')+(rows.some(i=>deadline(i,today).tone==='overdue')?'late':'')}
      onMouseEnter={e=>rows.length&&showPreview({rows,date:d,box:e.currentTarget.getBoundingClientRect()})}
      onMouseLeave={()=>showPreview(null)} onClick={()=>{showPreview(null);pick(d);setPanel(true)}}>{j+1}</button>;
   })}</section>;
 })}
 </div>:<div className={'wc-grid '+(view==='日'?'single':'')}>
 {view!=='日'&&week.map(v=><b key={v}>周{v}</b>)}
 {days.map((d,index)=>{
  const outside=view==='月'&&d.slice(0,7)!==day.slice(0,7);
  const rows=on(d),overlap=conflicts(rows);
  const visible=view==='月'?rows.slice(0,3):rows;
  return <div key={d} className={'wc-day '+(view==='月'?'monthly ':'')+([0,6].includes(new Date(d).getUTCDay())?'weekend ':'')+(day===d?'selected ':'')+(today===d?'today ':'')+(outside?'outside':'')}
   onClick={e=>{if(e.target===e.currentTarget){pick(d);setPanel(true);}}}
   onDragOver={e=>{if(drag.current){e.preventDefault();e.currentTarget.classList.add('target')}}}
   onDragLeave={e=>e.currentTarget.classList.remove('target')} onDrop={e=>{e.preventDefault();e.currentTarget.classList.remove('target');void drop(d)}}>
   <div className="wc-head" onClick={e=>{if(e.target===e.currentTarget){pick(d);setPanel(true)}}}><button onClick={()=>{pick(d);setPanel(true)}}>{outside?date(d).split('/').slice(1).join('/'):view==='月'?Number(d.slice(-2)):date(d)}</button>
   {(overlap||rows.length>=4)&&<button className="wc-alert" title={overlap?'同人多项 · '+overlap:'当日事项集中'} onClick={()=>{pick(d);setPanel(true)}}>{overlap?'重叠':rows.length+' 项'}</button>}
   <button className="wc-add" disabled={busy} aria-label={d+' 添加'} onClick={e=>{e.stopPropagation();setMenu(menu===d?'':d)}}>＋</button></div>
   {menu===d&&<div className="wc-menu" style={index>=35?{top:"auto",bottom:30}:undefined}>{(['tasks','procurements','dispatches'] as const).map(k=><button key={k} disabled={busy||k==='dispatches'&&!canIssue} onClick={()=>create(k,d)}>添加{kinds[k]}</button>)}</div>}
   {visible.map(i=>chip(i,d))}
   {rows.length>visible.length&&<button className="wc-more" onClick={()=>{pick(d);setPanel(true)}}>+ {rows.length-visible.length} 更多</button>}
  </div>;
 })}
 </div>}</div>
 {panel&&<aside><header><strong>{date(day)}</strong><small>周{week[new Date(day).getUTCDay()]} · {selected.length} 项</small></header>
 {!selected.length&&<div className="wc-empty">当天暂无节点</div>}
 {conflicts(selected)&&<p>同人多项 · {conflicts(selected)}</p>}
 {selected.map(i=>chip(i,day,true))}
 <details><summary>已逾期 · {late.length}</summary>{late.map(i=>chip(i,day,true))}</details>
 <details><summary>未排期 · {missing.length}</summary>{missing.map(i=>chip(i,day,true))}</details></aside>}
 </div></section>
}
