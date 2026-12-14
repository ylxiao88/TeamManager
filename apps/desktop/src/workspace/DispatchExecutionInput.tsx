import {useId,useLayoutEffect,useMemo,useRef,useState,type ChangeEvent,type CompositionEvent,type KeyboardEvent,type SyntheticEvent} from 'react';
import {dispatchExecutionLinkLimit} from './dispatch';
import {editExecutionLine,executionQuery,insertExecutionTask,type ExecutionEditRange,type ExecutionLine} from './dispatch-execution-input';
import {dispatchTaskGroups} from './DispatchTaskOptions';
import {indexTaskReferences,searchTaskReferences} from './task-reference-text';
import type {Workspace} from './model';

type Field=HTMLInputElement|HTMLTextAreaElement;
export function useTaskReferenceEditor<T extends Field>({line,source,disabled,onChange,isValid,onPick,excludeId}:{
  line:ExecutionLine;source:ReturnType<typeof indexTaskReferences>;disabled?:boolean;onChange:(value:ExecutionLine)=>void;
  isValid?:(value:ExecutionLine)=>boolean;onPick?:(id:string)=>void;excludeId?:string;
}){
  const input=useRef<T>(null);
  const menu=useRef<HTMLUListElement>(null);
  const listId=useId();
  const [caret,setCaret]=useState<number|null>(null);
  const [index,setIndex]=useState(0);
  const composing=useRef(false);
  const beforeEdit=useRef<ExecutionEditRange|undefined>(undefined);
  const pendingCaret=useRef<number|null>(null);
  const history=useRef<{past:ExecutionLine[];future:ExecutionLine[]}>({past:[],future:[]});
  const query=disabled||caret===null||line.tasks.length>=dispatchExecutionLinkLimit?null:executionQuery(line,caret);
  const options=useMemo(()=>query?searchTaskReferences(excludeId?source.filter(task=>task.id!==excludeId):source,query.text)
    .filter(task=>!isValid||isValid(insertExecutionTask(line,query,task.id,task.label))):[],[source,query?.text,query?.start,query?.end,line,excludeId,isValid]);
  const selected=Math.min(index,options.length-1);
  const open=options.length>0;

  useLayoutEffect(()=>{
    const position=pendingCaret.current,field=input.current;
    pendingCaret.current=null;
    if(position!==null&&field&&document.activeElement===field)field.setSelectionRange(position,position);
  },[line]);

  useLayoutEffect(()=>{
    const field=input.current;
    if(!field)return;
    const remember=(event:Event)=>{
      if(!(event instanceof InputEvent)||field.selectionStart===null||field.selectionEnd===null)return;
      beforeEdit.current={start:field.selectionStart,end:field.selectionEnd,inputType:event.inputType};
    };
    field.addEventListener('beforeinput',remember);
    return ()=>field.removeEventListener('beforeinput',remember);
  },[]);

  useLayoutEffect(()=>{
    if(!open||!menu.current||!input.current)return;
    const popup=menu.current,field=input.current;
    popup.showPopover();
    const place=()=>{
      const rect=field.getBoundingClientRect();
      const width=Math.min(Math.max(rect.width,260),window.innerWidth-16);
      popup.style.width=`${width}px`;
      popup.style.left=`${Math.max(8,Math.min(rect.left,window.innerWidth-width-8))}px`;
      const below=rect.bottom+4;
      popup.style.top=`${below+popup.offsetHeight<window.innerHeight-8?below:Math.max(8,rect.top-popup.offsetHeight-4)}px`;
    };
    place();
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    return ()=>{
      window.removeEventListener('resize',place);
      window.removeEventListener('scroll',place,true);
      popup.hidePopover();
    };
  },[open,options.length]);

  const choose=(task:(typeof options)[number])=>{
    if(!query)return;
    if(onPick){setCaret(null);onPick(task.id);return;}
    const next=insertExecutionTask(line,query,task.id,task.label);
    pendingCaret.current=(next.tasks.find(span=>span.start===query.start)?.end??query.start)+1;
    rememberLine();
    onChange(next);
    setCaret(null);
  };
  function rememberLine(){
    history.current.past.push(line);
    if(history.current.past.length>50)history.current.past.shift();
    history.current.future=[];
  }
  const edit=(value:string,position:number,range?:ExecutionEditRange)=>{
    if(value===line.value)return line;
    const undo=range?.inputType==='historyUndo';
    if(undo||range?.inputType==='historyRedo'){
      const source=undo?history.current.past:history.current.future;
      const destination=undo?history.current.future:history.current.past;
      let index=source.length-1;
      while(index>=0&&source[index].value!==value)index--;
      if(index>=0){
        const [restored,...later]=source.splice(index);
        destination.push(line,...later.reverse());
        return restored;
      }
      return editExecutionLine(line,value,position);
    }
    rememberLine();
    return editExecutionLine(line,value,position,range);
  };
  const field={ref:input,value:line.value,'aria-autocomplete':open?'list' as const:undefined,
    'aria-controls':open?listId:undefined,'aria-activedescendant':open?`${listId}-${selected}`:undefined,
      onBlur:()=>setCaret(null),
      onCompositionStart:()=>{composing.current=true;setCaret(null);},
      onCompositionEnd:(event:CompositionEvent<T>)=>{composing.current=false;setCaret(event.currentTarget.selectionStart);setIndex(0);},
      onChange:(event:ChangeEvent<T>)=>{
        const {value,selectionStart}=event.currentTarget;
        const range=beforeEdit.current;
        beforeEdit.current=undefined;
        const next=edit(value,selectionStart??value.length,range);
        if(!isValid||isValid(next)||composing.current)onChange(next);
        if(!composing.current)setCaret(selectionStart);
        setIndex(0);
      },
      onSelect:(event:SyntheticEvent<T>)=>{
        if(!composing.current&&event.currentTarget.selectionStart===event.currentTarget.selectionEnd)setCaret(event.currentTarget.selectionStart);
        else setCaret(null);
      },
      onKeyDown:(event:KeyboardEvent<T>)=>{
        if(composing.current||event.nativeEvent.isComposing||!open)return;
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setCaret(null);}
        if(event.key==='ArrowDown'||event.key==='ArrowUp'){
          event.preventDefault();event.stopPropagation();
          setIndex((selected+(event.key==='ArrowDown'?1:options.length-1))%options.length);
        }
        if(event.key==='Enter'){event.preventDefault();event.stopPropagation();choose(options[selected]);}
      }};
  const suggestions=open&&<ul ref={menu} id={listId} popover="manual" role="listbox" aria-label="任务建议" className="tt-mention-suggestions dispatch-task-suggestions">
      {options.map((task,position)=><li key={task.id} id={`${listId}-${position}`} role="option" data-task-depth={task.depth}
        aria-selected={position===selected} style={{paddingInlineStart:7+Math.min(task.depth,8)*10}}
        onPointerDown={event=>event.preventDefault()} onMouseEnter={()=>setIndex(position)} onClick={()=>choose(task)}>
        <span title={task.label}>{task.depth>0?'└ ':''}{task.label}</span><small>{task.group}</small>
      </li>)}
    </ul>;
  return {field,suggestions};
}

export default function DispatchExecutionInput({line,data,disabled,onChange}:{
  line:ExecutionLine;data:Workspace;disabled:boolean;onChange:(value:ExecutionLine)=>void;
}){
  const source=useMemo(()=>indexTaskReferences(dispatchTaskGroups(data.projects,data.tasks)),[data.projects,data.tasks]);
  const {field,suggestions}=useTaskReferenceEditor<HTMLTextAreaElement>({line,source,disabled,onChange});
  return <div className="tt-inline-mention">
    <textarea {...field} className="tm-input" rows={1} autoFocus disabled={disabled} maxLength={7600}
      aria-label="交办执行情况" placeholder="输入执行情况，或用 # 关联任务" onKeyDown={event=>{
        field.onKeyDown(event);
        if(!event.defaultPrevented&&!event.nativeEvent.isComposing&&event.key==='Enter'&&!event.shiftKey){event.preventDefault();event.currentTarget.form?.requestSubmit();}
      }}/>
    {suggestions}
  </div>;
}
