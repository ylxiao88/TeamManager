import {useRef,useState,type DragEvent} from 'react';
import {GripVertical} from 'lucide-react';
import {rowGroup,type Placement,type RowCollection} from './row-order';

export type DragRow={id:string;label:string;group?:string};
type Options={rows:DragRow[];disabled?:boolean;revision?:number;savedMessage?:string;onMove:(id:string,target:string,placement:Placement,revision:number)=>Promise<boolean>};
const MIME='application/x-teammanager-row';
export function useRowDrag({rows,disabled=false,revision=0,savedMessage='顺序已保存',onMove}:Options){
  const source=useRef<{id:string;revision:number}|null>(null),saving=useRef(false);
  const [dragging,setDragging]=useState(''),[target,setTarget]=useState<{id:string;placement:Placement}|null>(null),[message,setMessage]=useState('');
  const blocked=disabled||saving.current;
  const byId=new Map(rows.map(row=>[row.id,row]));
  const reset=()=>{source.current=null;setDragging('');setTarget(null);};
  const compatible=(from:string,to:string)=>from!==to&&byId.has(from)&&byId.has(to)&&(byId.get(from)?.group||'')===(byId.get(to)?.group||'');
  const placement=(event:DragEvent<HTMLElement>):Placement=>{const rect=event.currentTarget.getBoundingClientRect();return event.clientY<rect.top+rect.height/2?'before':'after';};
  const move=async(id:string,to:string,position:Placement,version:number)=>{
    if(disabled||saving.current||!compatible(id,to))return;
    const siblings=rows.filter(row=>(row.group||'')===(byId.get(id)?.group||'')),from=siblings.findIndex(row=>row.id===id),target=siblings.findIndex(row=>row.id===to);
    if(position==='before'&&from===target-1||position==='after'&&from===target+1)return;
    saving.current=true;setMessage('正在保存顺序…');
    try{const ok=await onMove(id,to,position,version);setMessage(ok?savedMessage:'顺序未保存，请重试');}
    catch{setMessage('顺序未保存，请重试');}
    finally{saving.current=false;reset();}
  };
  return {
    rowProps:(id:string)=>({
      'data-sort-row':id,
      className:`tm-sort-row${dragging===id?' is-row-dragging':''}${target?.id===id?` row-drop-${target.placement}`:''}`,
      onDragOver:(event:DragEvent<HTMLElement>)=>{if(blocked||!source.current)return;event.preventDefault();event.stopPropagation();const allowed=compatible(source.current.id,id);event.dataTransfer.dropEffect=allowed?'move':'none';setTarget(allowed?{id,placement:placement(event)}:null);},
      onDragLeave:(event:DragEvent<HTMLElement>)=>{if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))setTarget(current=>current?.id===id?null:current);},
      onDrop:(event:DragEvent<HTMLElement>)=>{if(!source.current)return;event.preventDefault();event.stopPropagation();const current=source.current,position=placement(event);reset();void move(current.id,id,position,current.revision);},
    }),
    handle:(id:string)=>{const row=byId.get(id);return <button type="button" className="tm-row-handle" aria-label={`拖动“${row?.label||'条目'}”排序`} title="拖动上下排序 · Alt+↑/↓移动" disabled={blocked} draggable={!blocked}
      onClick={event=>event.stopPropagation()} onDoubleClick={event=>event.stopPropagation()}
      onDragStart={event=>{if(blocked){event.preventDefault();return;}event.stopPropagation();source.current={id,revision};setDragging(id);event.dataTransfer.effectAllowed='move';event.dataTransfer.setData(MIME,id);const element=event.currentTarget.closest('.procurement-step-row,tr');if(element)event.dataTransfer.setDragImage(element,15,element.clientHeight/2);}}
      onDragEnd={reset} onKeyDown={event=>{
        if(event.key==='Escape'){reset();return;}
        if(blocked||!event.altKey||!['ArrowUp','ArrowDown'].includes(event.key))return;
        event.preventDefault();event.stopPropagation();const siblings=rows.filter(item=>(item.group||'')===(row?.group||'')),index=siblings.findIndex(item=>item.id===id),next=siblings[index+(event.key==='ArrowUp'?-1:1)];
        if(next)void move(id,next.id,event.key==='ArrowUp'?'before':'after',revision);
      }}><GripVertical size={14}/></button>;},
    status:<span className="tm-row-status" role="status" aria-live="polite">{message}</span>,
  };
}

export function useWorkspaceRowDrag(kind:RowCollection,rows:ReadonlyArray<{id:string;name?:string;title?:string;customer?:string;archived?:boolean;deletedAt?:string;pinned?:boolean}>,revision:number,act:(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>,disabled:boolean){
  return useRowDrag({rows:rows.map(row=>({id:row.id,label:row.name||row.title||row.customer||'条目',group:rowGroup(kind,row)})),revision,disabled,
    onMove:(id,targetId,placement,version)=>act('reorder_rows',{kind,id,targetId,placement},version)});
}
