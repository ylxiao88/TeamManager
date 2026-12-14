import {useLayoutEffect,useRef,useState} from 'react';
import {draftEditorKey,requestSaveOnBlur,runDraftSave} from './shared-draft';
import {CellText} from './TableTextPreview';
import TableSaveStatus from './TableSaveStatus';
import {dispatchExecutionParts,resolveDispatchExecution,type Dispatch,type DispatchChange} from './dispatch';
import {executionFromLine,executionLine,lineFromParts,type ExecutionLine} from './dispatch-execution-input';
import {textFromReferenceLine} from './task-reference-text';
import type {Workspace} from './model';
import DispatchExecutionInput from './DispatchExecutionInput';
import {type DraftEntry,type DraftInput} from './draft-session';

type TaskLink=(id:string,archived:boolean)=>void;
type Editor={line:ExecutionLine;revision:number;before:string;initial:string};

export function DispatchExecutionDisplay({item,data,onTask}:{item:Dispatch;data:Workspace;onTask:TaskLink}){
  if(item.execution?.kind==='note')return <CellText readOnly text={item.execution.text}/>;
  const parts=dispatchExecutionParts(item.execution).map(part=>{
    if(part.kind==='text')return part;
    const source=resolveDispatchExecution(data,part.taskId);
    return source?{...part,source}:{kind:'text' as const,text:'#关联任务暂不可用'};
  });
  const preview=textFromReferenceLine(lineFromParts(parts,part=>part.source.title));
  return <CellText className="dispatch-execution-contents" readOnly text={preview}>{parts.map((part,index)=>{
    if(part.kind==='text')return <span className="dispatch-execution-part" key={index}>{part.text}</span>;
    const {source}=part;
    const progress=Math.min(100,Math.max(0,source.progress));
    const status=source.archived?'已归档':source.cancelled?'已取消':progress===100?'已完成':'进行中';
    return <span className="dispatch-linked-status" key={index}>
      <button type="button" className="dispatch-record-link" title={source.title}
        onClick={()=>onTask(part.taskId,source.archived)}>#{source.title}</button>
      <span className="tm-badge">{status} · {progress}%</span>
    </span>;
  })}</CellText>;
}

export default function DispatchExecutionCell({item,data,onTask,revision,canEdit,canStart,busy,active,begin,finish,cancel:discard,track,restored,onSave,onRefresh}:{
  item:Dispatch;data:Workspace;onTask:TaskLink;revision:number;canEdit:boolean;canStart:boolean;busy:boolean;active:boolean;
  begin:()=>void;finish:()=>void;cancel:()=>void;track:(entry:DraftInput<unknown>)=>void;restored:DraftEntry|null;
  onSave:(change:DispatchChange,revision:number)=>Promise<void>;onRefresh:()=>Promise<void>;
}){
  const [draft,setDraft]=useState<Editor|null>(null);
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const submitting=useRef(false);
  const form=useRef<HTMLFormElement>(null);
  const current=JSON.stringify(item.execution??null);
  const editing=active&&!!draft;
  const base=useRef<Dispatch|undefined>(undefined),original=useRef<Editor|undefined>(undefined);
  const trackValue=(value:Editor)=>{
    if(original.current)track({rowId:item.id,field:'execution',revision:value.revision,original:original.current,value,base:base.current});
  };
  const restoredId=useRef<DraftEntry|null>(null);
  useLayoutEffect(()=>{
    if(!active){restoredId.current=null;setDraft(null);return;}
    if(!restored||restoredId.current===restored)return;
    restoredId.current=restored;
    base.current=restored.base as Dispatch;
    original.current=restored.original as Editor;
    const next=restored.value as Editor;
    trackValue(next);setDraft(next);setError('');
  });
  const start=()=>{
    if(!canEdit||!canStart||busy||editing)return;
    const line=executionLine(item.execution,id=>resolveDispatchExecution(data,id)?.title||'关联任务暂不可用');
    const next={line,revision,before:current,initial:JSON.stringify(executionFromLine(line))};
    base.current=item;original.current=next;
    setDraft(next);trackValue(next);
    setError('');begin();
  };
  const cancel=()=>{
    if(submitting.current)return;
    discard();
  };
  const save=async()=>{
    if(!draft||!active||submitting.current||busy)return;
    const execution=executionFromLine(draft.line);
    if(JSON.stringify(execution)===draft.initial){cancel();return;}
    if(!canEdit){setError('当前交办不可编辑');return;}
    trackValue(draft);
    await runDraftSave(submitting,setSaving,async()=>{
      try{
        await onSave({operation:'set_inline_execution',id:item.id,execution},draft.revision);
        setDraft(null);setError('');finish();
      }catch(cause){setError((cause as Error).message);}
    });
  };
  if(editing){
    const conflict=current!==draft.before;
    return <form ref={form} className="tt-cell-editor dispatch-execution-editor"
      onBlur={event=>{
        const editor=event.currentTarget;
        requestSaveOnBlur(editor,node=>editor.contains(node),event.relatedTarget,()=>busy||submitting.current||!!error);
      }}
      onKeyDown={event=>draftEditorKey(event,cancel,()=>form.current?.requestSubmit())}
      onSubmit={event=>{event.preventDefault();void save();}}>
      <DispatchExecutionInput line={draft.line} data={data} disabled={busy||saving} onChange={line=>{
        const next={...draft,line};setDraft(next);trackValue(next);setError('');
      }}/>
      <TableSaveStatus saving={saving} failed={false}/>
      {error&&<span role="alert" className="dispatch-execution-error">{error}</span>}
      {conflict&&<small role="status">团队已更新此字段，当前输入已保留</small>}
      {error&&<button className="tm-button" type="button" disabled={busy} onPointerDown={event=>event.preventDefault()} onClick={()=>void onRefresh()}>刷新数据</button>}
    </form>;
  }
  return <div className="tt-editable-cell dispatch-execution-value" role={canEdit?'button':undefined} tabIndex={canEdit&&canStart&&!busy?0:undefined}
    data-table-text-input={canEdit?'':undefined}
    aria-label={canEdit?`编辑状态：${item.goal}`:undefined}
    title={canEdit?'双击状态栏或按 F2 编辑':undefined}
    onDoubleClick={start} onKeyDown={event=>{if(event.target===event.currentTarget&&(event.key==='Enter'||event.key==='F2')){event.preventDefault();start();}}}>
    <DispatchExecutionDisplay item={item} data={data} onTask={onTask}/>
  </div>;
}
