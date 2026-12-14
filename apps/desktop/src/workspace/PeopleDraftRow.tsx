"use client";
import {TaskTextInput} from './TaskReferenceText';
import TableSaveStatus from "./TableSaveStatus";
import {useId,type FocusEventHandler,type KeyboardEventHandler,type FormEventHandler,type RefObject} from 'react';
import type {Person,Snapshot} from './model';
import PersonAccountFields,{type AccountDraft} from './PersonAccountFields';
import {WorkspaceTableDraftCells} from './TableColumns';
export type PersonDraft=Omit<Person,'id'|'accountLinkedAt'>&AccountDraft&{id?:string;anchorId:string;afterPersonId?:string;revision:number};
type Props={draft:PersonDraft;viewer:Snapshot['viewer'];busy:boolean;failed:boolean;rowRef:RefObject<HTMLTableRowElement|null>;formRef:RefObject<HTMLFormElement|null>;onBlur:FocusEventHandler<HTMLTableRowElement>;onKeyDown:KeyboardEventHandler<HTMLTableRowElement>;onSubmit:FormEventHandler<HTMLFormElement>;onPatch:(value:Partial<PersonDraft>)=>void};
export default function PeopleDraftRow({draft,viewer,busy,failed,rowRef,formRef,onBlur,onKeyDown,onSubmit,onPatch}:Props){
  const form=`person-row-${useId()}`,controls={form,disabled:busy};
  return <tr ref={rowRef} className={`tt-draft-row${failed?' has-error':''}`} aria-label="新增人员输入行" aria-busy={busy} onBlur={onBlur} onKeyDown={onKeyDown}>
    <WorkspaceTableDraftCells>
    <td><input {...controls} className="tm-input" aria-label="新成员姓名" autoFocus required maxLength={120} placeholder="输入姓名…" value={draft.name} onChange={e=>onPatch({name:e.target.value})}/></td>
    <td><TaskTextInput {...controls} className="tm-input" aria-label="新成员岗位" maxLength={80} value={draft.role} onValueChange={value=>onPatch({role:value})}/></td>
    <td><TaskTextInput {...controls} className="tm-input" aria-label="新成员部门" maxLength={80} value={draft.department} onValueChange={value=>onPatch({department:value})}/></td>
    <td>{!viewer.shared&&<input {...controls} className="tm-input" aria-label="新成员联系邮箱" type="email" maxLength={254} value={draft.email} onChange={e=>onPatch({email:e.target.value})}/>}</td>
    <td>{!viewer.shared&&<PersonAccountFields draft={draft} viewer={viewer} busy={busy} form={form} onPatch={onPatch}/>}</td>
    <td><select {...controls} className="tm-select" aria-label="新成员状态" value={draft.active?'active':'inactive'} onChange={e=>onPatch({active:e.target.value==='active'})}><option value="active">在职</option><option value="inactive">已停用</option></select></td>
    <td className="tm-secondary">—</td>
    <td/>
    <td><form id={form} ref={formRef} aria-label="新成员自动保存" onSubmit={onSubmit}><TableSaveStatus saving={busy} failed={failed}/></form></td>
    </WorkspaceTableDraftCells>
  </tr>;
}
