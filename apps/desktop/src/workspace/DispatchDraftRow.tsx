import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {DispatchChange} from './dispatch';
import type {Person} from './model';
import ExecutionNoteInput from './ExecutionNoteInput';
import PersonPicker from './PersonPicker';
import TableSaveStatus from './TableSaveStatus';
import {draftEditorKey,runDraftSave,scheduleDraftBlur} from './shared-draft';
import {type DraftEntry,type DraftInput} from './draft-session';

type IssueDraft={id:string;goal:string;ownerIds:string[];dueDate:string;mentionIds:string[];afterDispatchId?:string};

export default function DispatchDraftRow({initialDate,revision,owners,mentionPeople,multipleOwners,online,busy,showActions,afterDispatchId,restored,track,onSave,onRefresh,onCancel,onClose}:{
  initialDate?:string;revision:number;owners:Person[];mentionPeople:Person[];multipleOwners:boolean;online:boolean;busy:boolean;showActions:boolean;afterDispatchId?:string;
  restored:DraftEntry|null;track:(entry:DraftInput<unknown>)=>void;
  onSave:(change:DispatchChange,revision:number)=>Promise<void>;onRefresh:()=>Promise<void>;onCancel:()=>void;onClose:()=>void;
}){
  const [base]=useState(restored?.revision??revision);
  const [draft,setDraft]=useState<IssueDraft>(()=>restored?restored.value as IssueDraft:
    {id:crypto.randomUUID(),goal:'',ownerIds:[],dueDate:initialDate||'',mentionIds:[],afterDispatchId});
  const original=useRef(restored?restored.original as IssueDraft:draft);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const submitting=useRef(false);
  const row=useRef<HTMLTableRowElement>(null);
  const validOwnerIds=draft.ownerIds.filter(id=>owners.some(person=>person.id===id));
  useEffect(()=>{row.current?.scrollIntoView({block:'nearest',inline:'nearest'});},[]);
  const trackValue=(value:IssueDraft)=>track({rowId:value.id,field:'__new__',revision:base,original:original.current,value});
  useLayoutEffect(()=>trackValue(draft));

  const save=async()=>{
    if(busy||submitting.current)return;
    const {goal:rawGoal,ownerIds,afterDispatchId,...fields}=draft;
    const goal=rawGoal.trim();
    if(!goal&&!ownerIds.length&&!fields.dueDate){onCancel();return;}
    if(!goal||goal.length>1000||!ownerIds.length||validOwnerIds.length!==ownerIds.length){
      setError(!goal?'请填写交办目标。':goal.length>1000?'交办目标最多 1000 字。':'请选择有效的负责人。');
      return;
    }
    if(ownerIds.length>1&&!multipleOwners){setError('请更新管理员客户端后再保存多位负责人。');return;}
    trackValue(draft);
    setError('');
    await runDraftSave(submitting,setSaving,async()=>{
      try{
        await onSave({operation:'issue',...fields,goal,criteria:'',ownerId:ownerIds[0],...(ownerIds.length>1?{ownerIds}:{}),
          ...(afterDispatchId!==undefined?{afterDispatchId}:{})},base);
        onClose();
      }catch(cause){setError((cause as Error).message);}
    });
  };
  const patch=(fields:Partial<typeof draft>)=>{setDraft(value=>({...value,...fields}));setError('');};
  return <tr ref={row} className={`tt-draft-row${error?' has-error':''}`} aria-label="新增交办输入行" aria-busy={saving}
    onBlur={event=>{
      const element=event.currentTarget;
      scheduleDraftBlur(element,node=>element.contains(node),event.relatedTarget,()=>busy||submitting.current||!!error,()=>void save());
    }}
    onKeyDownCapture={event=>{
      if(event.target instanceof HTMLTextAreaElement&&event.key==='Enter'&&(event.ctrlKey||event.metaKey)){
        draftEditorKey(event,()=>{},()=>{event.stopPropagation();void save();});
      }
    }}
    onKeyDown={event=>{
      draftEditorKey(event,()=>{if(!submitting.current)onCancel();},()=>void save());
    }}>
    <td><span className="tt-draft-marker" aria-hidden="true">＋</span></td>
    <td><ExecutionNoteInput label="交办目标" placeholder="输入目标，@ 提及成员，# 关联任务" limit={1000} autoFocus value={draft.goal}
      selected={draft.mentionIds} people={mentionPeople} disabled={busy||saving} onChange={(goal,mentionIds)=>patch({goal,mentionIds})}/></td>
    <td>{multipleOwners?<PersonPicker label="交办负责人" people={owners} multiple value={draft.ownerIds} onChange={ownerIds=>patch({ownerIds})} disabled={busy||saving}/>
    :<PersonPicker label="交办负责人" people={owners} required value={draft.ownerIds[0]||''} onChange={ownerId=>patch({ownerIds:[ownerId]})} disabled={busy||saving}/>}</td>
    <td/>
    <td><input type="date" className="tm-input" aria-label="交办截止日期" value={draft.dueDate} disabled={busy||saving}
      onChange={event=>patch({dueDate:event.target.value})}/></td>
    <td>
      <TableSaveStatus saving={saving} failed={false}/>
      {error&&<div className="dispatch-execution-error" role="alert">{error}</div>}
      {error&&<button className="tm-button" type="button" disabled={!online||busy||saving} onClick={()=>void onRefresh().catch(cause=>setError(String(cause)))}>刷新数据</button>}
    </td>
    {showActions&&<td className="dispatch-actions"/>}
  </tr>;
}
