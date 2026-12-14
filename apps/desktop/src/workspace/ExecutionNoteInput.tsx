import {useId,useLayoutEffect,useMemo,useRef,useState} from 'react';
import type {Person} from './model';
import {useTaskReferences} from './TaskReferenceText';
import {useTaskReferenceEditor} from './DispatchExecutionInput';
import {editExecutionLine} from './dispatch-execution-input';
import {referenceEditLine,taskReferenceParts,textFromReferenceLine} from './task-reference-text';

const maxLength=5000;
const isMentionStart=(text:string,index:number)=>index===0||!/[A-Za-z0-9._%+-]/.test(text[index-1]);
const matchesName=(text:string,index:number,name:string)=>text.startsWith(name,index+1)&&
  !/[^\s\p{P}\p{S}]/u.test(text[index+1+name.length]||'');
const mentionText=(text:string)=>text.includes('](task:')?taskReferenceParts(text).map(part=>part.kind==='text'?part.text:' ').join(''):text;
export function hasMention(text:string,name:string):boolean {
  text=mentionText(text);
  const token='@'+name;
  for(let index=text.indexOf(token);index>=0;index=text.indexOf(token,index+1)){
    if(isMentionStart(text,index)&&matchesName(text,index,name))return true;
  }
  return false;
}

function matchingNames(text:string,people:Person[]):Set<string>{
  text=mentionText(text);
  const names=new Set<string>();
  for(let index=text.indexOf('@');index>=0;index=text.indexOf('@',index+1)){
    if(!isMentionStart(text,index))continue;
    let best='';
    for(const {name} of people)if(name.length>best.length&&matchesName(text,index,name))best=name;
    if(best)names.add(best);
  }
  return names;
}

export function includeExistingMentions(text:string,ids:string[],people:Person[]):string {
  const names=matchingNames(text,people);
  const missing=people.filter(person=>ids.includes(person.id)&&!names.has(person.name));
  const expanded=[text,...missing.map(person=>'@'+person.name)].filter(Boolean).join(' ');
  return expanded.length<=maxLength?expanded:text;
}

function associatedIds(text:string,people:Person[],selected:string[]):string[]{
  const names=matchingNames(text,people);
  const matching=people.filter(person=>names.has(person.name));
  const retained=selected.filter(id=>matching.some(person=>person.id===id));
  for(const person of matching){
    if(person.active&&!person.deletedAt&&matching.filter(candidate=>candidate.name===person.name).length===1&&!retained.includes(person.id))retained.push(person.id);
  }
  return retained.slice(0,20);
}

export default function ExecutionNoteInput({value,people,selected,onChange,label,form,disabled,autoFocus,excludeTaskId,limit=maxLength,placeholder='输入 @ 提及成员，或输入 # 关联任务'}:{
  value:string;people:Person[];selected:string[];onChange:(text:string,ids:string[])=>void;
  label:string;form?:string;disabled?:boolean;autoFocus?:boolean;placeholder?:string;excludeTaskId?:string;limit?:number;
}){
  const {title,source}=useTaskReferences();
  const line=useMemo(()=>referenceEditLine(value,title),[value,title]);
  const listId=useId();
  const [context,setContext]=useState<{start:number;end:number;query:string}|null>(null);
  const [index,setIndex]=useState(0);
  const composing=useRef(false);
  const pendingCaret=useRef<number|null>(null);
  const {field,suggestions}=useTaskReferenceEditor<HTMLTextAreaElement>({line,source,disabled,excludeId:excludeTaskId,
    isValid:next=>textFromReferenceLine(next).length<=limit,onChange:next=>{
      const text=textFromReferenceLine(next);
      onChange(text,composing.current?selected:associatedIds(text,people,selected));
    }});
  useLayoutEffect(()=>{
    const position=pendingCaret.current,input=field.ref.current;
    pendingCaret.current=null;
    if(position!==null&&input&&document.activeElement===input)input.setSelectionRange(position,position);
  },[line,field.ref]);
  const updateContext=(text:string,end:number)=>{
    const start=text.lastIndexOf('@',end-1);
    const query=start<0?'':text.slice(start+1,end);
    setContext(start>=0&&end>start&&isMentionStart(text,start)&&!/[\r\n@#＃，。！？；、]/.test(query)
      &&!line.tasks.some(span=>span.start<end&&span.end>start)?{start,end,query}:null);
    setIndex(0);
  };
  const options=context&&!disabled&&selected.length<20?people.filter(person=>person.active&&!person.deletedAt&&
    `${person.name} ${person.department}`.toLocaleLowerCase().includes(context.query.toLocaleLowerCase())).slice(0,8):[];
  const choose=(person:Person)=>{
    if(!context)return;
    const token=`@${person.name} `;
    const visible=line.value.slice(0,context.start)+token+line.value.slice(context.end);
    const caret=context.start+token.length;
    const text=textFromReferenceLine(editExecutionLine(line,visible,caret,{start:context.start,end:context.end,inputType:'insertText'}));
    if(text.length>limit)return;
    const existing=selected.filter(id=>id!==person.id&&!people.some(other=>other.id===id&&other.name===person.name));
    pendingCaret.current=caret;
    onChange(text,associatedIds(text,people,[person.id,...existing]));
    setContext(null);
  };
  return <div className="tt-inline-mention">
    <textarea {...field} form={form} disabled={disabled} autoFocus={autoFocus} className="tm-textarea" aria-label={label}
      aria-autocomplete="list" aria-controls={options.length?listId:field['aria-controls']} aria-activedescendant={options[index]?`${listId}-${index}`:field['aria-activedescendant']}
      maxLength={limit} placeholder={placeholder} onBlur={()=>{field.onBlur();setContext(null);}}
      onCompositionStart={()=>{field.onCompositionStart();composing.current=true;setContext(null);}}
      onCompositionEnd={e=>{field.onCompositionEnd(e);composing.current=false;const text=textFromReferenceLine(editExecutionLine(line,e.currentTarget.value,e.currentTarget.selectionStart));
        if(text.length<=limit)onChange(text,associatedIds(text,people,selected));updateContext(e.currentTarget.value,e.currentTarget.selectionStart);}}
      onChange={e=>{
        field.onChange(e);
        if(!composing.current)updateContext(e.currentTarget.value,e.currentTarget.selectionStart);
      }}
      onClick={e=>updateContext(e.currentTarget.value,e.currentTarget.selectionStart)}
      onKeyDown={e=>{
        field.onKeyDown(e);
        if(e.defaultPrevented)return;
        if(composing.current||e.nativeEvent.isComposing||!options.length)return;
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setContext(null);}
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();e.stopPropagation();setIndex(current=>(current+(e.key==='ArrowDown'?1:options.length-1))%options.length);}
        if(e.key==='Enter'){e.preventDefault();e.stopPropagation();choose(options[index]||options[0]);}
      }}/>
    {suggestions}
    {!!options.length&&<ul id={listId} role="listbox" aria-label="提及建议" className="tt-mention-suggestions">
      {options.map((person,position)=><li id={`${listId}-${position}`} key={person.id} role="option" aria-selected={position===index}
        onMouseDown={event=>event.preventDefault()} onMouseEnter={()=>setIndex(position)} onClick={()=>choose(person)}>
        <span>{person.name}</span>{person.department&&<small>{person.department}</small>}
      </li>)}
    </ul>}
  </div>;
}
