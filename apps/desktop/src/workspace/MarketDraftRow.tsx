import {TaskTextInput,TaskTextArea} from './TaskReferenceText';
import TableSaveStatus from "./TableSaveStatus";
import PersonPicker from './PersonPicker';
import MarketRating from './MarketRating';
"use client";
import {useId,type FocusEventHandler,type KeyboardEventHandler,type FormEventHandler,type RefObject} from 'react';
import type {MarketOpportunity,Person} from './model';
import {WorkspaceTableDraftCells} from './TableColumns';
export type MarketDraft=Omit<MarketOpportunity,'id'|'createdAt'|'updatedAt'|'deletedAt'|'sourceKey'>&{id?:string;anchorId:string;afterMarketId?:string;revision:number};
type Props={draft:MarketDraft;people:Person[];busy:boolean;failed:boolean;rowRef:RefObject<HTMLTableRowElement|null>;formRef:RefObject<HTMLFormElement|null>;onBlur:FocusEventHandler<HTMLTableRowElement>;onKeyDown:KeyboardEventHandler<HTMLTableRowElement>;onSubmit:FormEventHandler<HTMLFormElement>;onPatch:(value:Partial<MarketDraft>)=>void};
export default function MarketDraftRow({draft,people,busy,failed,rowRef,formRef,onBlur,onKeyDown,onSubmit,onPatch}:Props){
  const form=`market-row-${useId()}`;
  const controls={form,disabled:busy};
  return <tr ref={rowRef} className={`tt-draft-row${failed?' has-error':''}`} aria-label="新增市场开发输入行" onBlur={onBlur} onKeyDown={onKeyDown} aria-busy={busy}>
    <WorkspaceTableDraftCells>
    <td>＋</td>
    <td><TaskTextInput {...controls} className="tm-input" aria-label="新市场需求方" autoFocus required maxLength={120} value={draft.customer} onValueChange={value=>onPatch({customer:value})}/></td>
    <td><MarketRating value={draft.importance} label="新市场重要性" disabled={busy} onChange={importance=>onPatch({importance})}/></td>
    <td><TaskTextArea {...controls} className="tm-textarea" aria-label="新市场需求" required maxLength={10000} value={draft.requirement} onValueChange={value=>onPatch({requirement:value})}/></td>
    <td><PersonPicker label="新市场负责人" people={people} multiple disabled={busy} value={draft.ownerIds} onChange={ownerIds=>onPatch({ownerIds})}/></td>
    <td><TaskTextArea {...controls} className="tm-textarea" aria-label="新市场当前状态" maxLength={5000} value={draft.status} onValueChange={value=>onPatch({status:value})}/></td>
    <td><TaskTextArea {...controls} className="tm-textarea" aria-label="新市场对接部门及对接人" maxLength={2000} value={draft.counterpart} onValueChange={value=>onPatch({counterpart:value})}/></td>
    <td><form id={form} ref={formRef} aria-label="新市场开发自动保存" onSubmit={onSubmit}><TableSaveStatus saving={busy} failed={failed}/></form></td>
    </WorkspaceTableDraftCells>
  </tr>;
}
