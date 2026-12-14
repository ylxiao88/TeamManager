import {createContext,useContext,useLayoutEffect,useMemo,useRef,type ComponentPropsWithoutRef,type ReactNode} from 'react';
import {dispatchTaskGroups} from './DispatchTaskOptions';
import {useTaskReferenceEditor} from './DispatchExecutionInput';
import {indexTaskReferences,referenceEditLine,referenceLabelText,taskReferenceParts,textFromReferenceLine} from './task-reference-text';
import type {Project,Task} from './model';

const noTasks:ReturnType<typeof indexTaskReferences>=[];
const ReferenceContext=createContext({source:noTasks,title:(_:string):string|undefined=>undefined,open:(_:string)=>{}});

export function TaskReferenceProvider({projects,tasks,onOpen,children}:{
  projects:Project[];tasks:Task[];onOpen:(id:string,archived:boolean)=>void;children:ReactNode;
}){
  const navigate=useRef(onOpen);
  useLayoutEffect(()=>{navigate.current=onOpen;},[onOpen]);
  const targets=useMemo(()=>{
    const parents=new Map(projects.map(project=>[project.id,project]));
    return new Map(tasks.flatMap(task=>{
      const project=parents.get(task.projectId);
      return project&&!task.deletedAt?[[task.id,{title:referenceLabelText(task.title),archived:project.archived||task.archived}] as const]:[];
    }));
  },[projects,tasks]);
  const source=useMemo(()=>indexTaskReferences(dispatchTaskGroups(projects,tasks)),[projects,tasks]);
  const context=useMemo(()=>({source,title:(id:string)=>targets.get(id)?.title,open:(id:string)=>{
    const target=targets.get(id);
    if(target)navigate.current(id,target.archived);
  }}),[source,targets]);
  return <ReferenceContext.Provider value={context}>{children}</ReferenceContext.Provider>;
}

export const useTaskReferences=()=>useContext(ReferenceContext);

export function TaskReferenceText({text,links=true}:{text:string;links?:boolean}){
  const {title,open}=useTaskReferences();
  if(!text.includes('](task:'))return text;
  if(!links)return referenceLabelText(text,title);
  return taskReferenceParts(text).map((part,index)=>{
    if(part.kind==='text')return part.text;
    const label=title(part.taskId);
    return label?<button key={index} className="tm-task-reference" type="button" aria-label={`打开关联任务：${label}`} onDoubleClick={event=>event.stopPropagation()}
      onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}}
      onClick={event=>{event.stopPropagation();open(part.taskId);}}>#{label}</button>:<span key={index} className="tm-secondary">#关联任务暂不可用</span>;
  });
}

type TextControl={value:string;onValueChange:(value:string)=>void;excludeTaskId?:string;searchTasks?:boolean};
type InputProps=Omit<ComponentPropsWithoutRef<'input'>,'value'|'defaultValue'|'onChange'>&TextControl;
type TextareaProps=Omit<ComponentPropsWithoutRef<'textarea'>,'value'|'defaultValue'|'onChange'>&TextControl;
function useTextControl<T extends HTMLInputElement|HTMLTextAreaElement>({value,onValueChange,excludeTaskId,searchTasks,disabled,maxLength}:TextControl&{disabled?:boolean;maxLength?:number}){
  const {source,title,open}=useTaskReferences();
  const line=useMemo(()=>searchTasks?{value,tasks:[]}:referenceEditLine(value,title),[value,title,searchTasks]);
  return useTaskReferenceEditor<T>({line,source,disabled,excludeId:excludeTaskId,onPick:searchTasks?open:undefined,
    isValid:searchTasks?undefined:next=>!maxLength||textFromReferenceLine(next).length<=maxLength,
    onChange:next=>onValueChange(searchTasks?next.value:textFromReferenceLine(next))});
}

export function TaskTextInput({value,onValueChange,excludeTaskId,searchTasks,disabled,maxLength,onBlur,onKeyDown,...props}:InputProps){
  const {field,suggestions}=useTextControl<HTMLInputElement>({value,onValueChange,excludeTaskId,searchTasks,disabled,maxLength});
  return <><input {...props} {...field} disabled={disabled} maxLength={maxLength} onBlur={event=>{field.onBlur();onBlur?.(event);}}
    onKeyDown={event=>{field.onKeyDown(event);if(!event.defaultPrevented)onKeyDown?.(event);}}/>{suggestions}</>;
}

export function TaskTextArea({value,onValueChange,excludeTaskId,searchTasks,disabled,maxLength,onBlur,onKeyDown,...props}:TextareaProps){
  const {field,suggestions}=useTextControl<HTMLTextAreaElement>({value,onValueChange,excludeTaskId,searchTasks,disabled,maxLength});
  return <><textarea {...props} {...field} disabled={disabled} maxLength={maxLength} onBlur={event=>{field.onBlur();onBlur?.(event);}}
    onKeyDown={event=>{field.onKeyDown(event);if(!event.defaultPrevented)onKeyDown?.(event);}}/>{suggestions}</>;
}
