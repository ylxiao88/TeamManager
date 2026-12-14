import {useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {draftEditorKey,requestSaveOnBlur,runDraftSave} from './shared-draft';
import DateRangeInput from './DateRangeInput';
import {dispatchOwnerIds,type Dispatch,type DispatchChange} from './dispatch';
import PersonPicker from './PersonPicker';
import TableSaveStatus from './TableSaveStatus';
import type {Person} from './model';
import {TaskTextArea} from './TaskReferenceText';
import {referenceLabelText} from './task-reference-text';
import {type DraftEntry,type DraftInput} from './draft-session';

export type DispatchDetailField='goal'|'owners'|'deadline';
type Value=string|string[];
type Draft={value:Value;before:string;revision:number};

export default function DispatchDetailsCell({field,item,owners,revision,canEdit,canStart,busy,active,begin,finish,cancel:discard,track,restored,onSave,onRefresh,children}:{
  field:DispatchDetailField;item:Dispatch;owners:Person[];revision:number;canEdit:boolean;canStart:boolean;busy:boolean;active:boolean;
  begin:()=>void;finish:()=>void;cancel:()=>void;track:(entry:DraftInput<unknown>)=>void;restored:DraftEntry|null;
  onSave:(change:DispatchChange,revision:number)=>Promise<void>;onRefresh:()=>Promise<void>;children:ReactNode;
}){
  const value=field==='goal'?item.goal:field==='deadline'?item.dueDate:dispatchOwnerIds(item);
  const label=field==='goal'?'交办目标':field==='deadline'?'交办截止日期':'交办负责人';
  const [draft,setDraft]=useState<Draft|null>(null);
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const submitting=useRef(false);
  const form=useRef<HTMLFormElement>(null);
  const base=useRef<Dispatch|undefined>(undefined),original=useRef<Draft|undefined>(undefined);
  const storageField=field==='owners'?'ownerIds':field==='deadline'?'dueDate':'goal';
  const trackValue=(draft:Draft)=>{
    if(original.current)track({rowId:item.id,field:storageField,revision:draft.revision,original:original.current,value:draft,base:base.current});
  };
  const restoredId=useRef<DraftEntry|null>(null);
  useLayoutEffect(()=>{
    if(!active){restoredId.current=null;setDraft(null);return;}
    if(!restored||restoredId.current===restored)return;
    restoredId.current=restored;
    base.current=restored.base as Dispatch;
    original.current=restored.original as Draft;
    const next=restored.value as Draft;
    trackValue(next);setDraft(next);setError('');
  });

  const start=()=>{
    if(!canEdit||!canStart||busy||active)return;
    const next={value,before:JSON.stringify(value),revision};
    base.current=item;original.current=next;
    setDraft(next);trackValue(next);setError('');begin();
  };
  const cancel=()=>{
    if(submitting.current)return;
    discard();
  };
  const save=async(valueOverride?:Value)=>{
    if(!draft||!active||busy||submitting.current)return;
    const proposed=valueOverride??draft.value;
    const next=typeof proposed==='string'?proposed.trim():proposed;
    if(JSON.stringify(next)===draft.before){cancel();return;}
    if(!canEdit){setError('当前交办不可编辑');return;}
    if(!next.length&&field!=='deadline'){setError(field==='goal'?'请填写交办目标':'请至少选择一位负责人');return;}
    const change:DispatchChange=typeof next==='string'
      ?field==='deadline'?{operation:'set_deadline',id:item.id,dueDate:next}:{operation:'set_goal',id:item.id,goal:next}
      :{operation:'set_owners',id:item.id,ownerIds:next};
    trackValue({...draft,value:proposed});
    await runDraftSave(submitting,setSaving,async()=>{
      try{
        await onSave(change,draft.revision);
        setDraft(null);setError('');finish();
      }catch(cause){setError((cause as Error).message);}
    });
  };
  if(active&&draft){
    const conflict=JSON.stringify(value)!==draft.before;
    const update=(next:Value)=>{const value={...draft,value:next};setDraft(value);trackValue(value);setError('');};
    return <form ref={form} className="tt-cell-editor dispatch-execution-editor" aria-label={`编辑${label}`}
      onBlur={event=>{
        const editor=event.currentTarget;
        requestSaveOnBlur(editor,node=>editor.contains(node),event.relatedTarget,()=>busy||submitting.current||!!error);
      }}
      onKeyDown={event=>draftEditorKey(event,cancel,()=>form.current?.requestSubmit())}
      onSubmit={event=>{event.preventDefault();void save();}}>
      {typeof draft.value==='string'
        ?field==='deadline'?<DateRangeInput singleDate autoOpen startDate="" dueDate={draft.value} label={label} disabled={busy||saving}
          onChange={({dueDate})=>{update(dueDate);void save(dueDate);}}/>
          :<TaskTextArea className="tm-textarea" aria-label={label} value={draft.value} onValueChange={update} maxLength={1000} autoFocus disabled={busy||saving}/>
        :<PersonPicker label={label} people={owners} multiple value={draft.value} onChange={update} autoOpen disabled={busy||saving}/>}
      <TableSaveStatus saving={saving} failed={false}/>
      {error&&<span className="dispatch-execution-error" role="alert">{error}</span>}
      {conflict&&<small role="status">团队已更新此字段，当前输入已保留</small>}
      {error&&<button className="tm-button" type="button" disabled={busy} onPointerDown={event=>event.preventDefault()} onClick={()=>void onRefresh()}>刷新数据</button>}
    </form>;
  }
  if(field==='deadline'&&canEdit)return <button type="button" className="tt-editable-cell dispatch-deadline-button" data-table-edit-immediate="" disabled={busy} aria-disabled={!canStart||undefined}
    aria-label={`编辑${label}：${referenceLabelText(item.goal)}`} title="点击编辑截止日期" onClick={start}
    onKeyDown={event=>{if(event.key==='F2'){event.preventDefault();start();}}}>{children}</button>;
  return <div className={canEdit?'tt-editable-cell':undefined} role={canEdit?'button':undefined} tabIndex={canEdit&&canStart&&!busy?0:undefined}
    data-table-text-input={canEdit&&field==='goal'?'':undefined} data-table-edit-immediate={canEdit&&field==='owners'?'':undefined}
    aria-label={canEdit?`编辑${label}：${referenceLabelText(item.goal)}`:undefined} title={canEdit?'双击或按 F2 编辑':undefined}
    onClick={field==='owners'?start:undefined}
    onDoubleClick={start} onKeyDown={event=>{if(event.target===event.currentTarget&&(event.key==='Enter'||event.key==='F2')&&canEdit){event.preventDefault();start();}}}>
    {children}
  </div>;
}
