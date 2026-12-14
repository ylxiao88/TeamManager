import {TaskTextInput,TaskTextArea} from './TaskReferenceText';
import TableSaveStatus from "./TableSaveStatus";
import PersonPicker from './PersonPicker';
"use client";

import {useEffect,useId,useState,type FocusEventHandler,type KeyboardEventHandler,type FormEventHandler,type RefObject} from "react";
import {ChevronDown,ChevronUp} from "lucide-react";
import {PRIORITY,PROJECT_STATUS,type Person,type Project,type Workspace} from "./model";
import {TaskCustomFieldEditor} from './TaskCustomField';
import {taskRelationResolver,type TaskCustomColumn,type TaskCustomValue} from './task-custom-fields';
import DateRangeInput from "./DateRangeInput";
import {FullWidthCell,WorkspaceTableDraftCells} from './TableColumns';
import NumberEditor from './NumberEditor';

export type ProjectDraft=Omit<Project,"id"|"archived"|"createdAt"|"updatedAt"|"budget">&{id?:string;afterProjectId?:string;projectTypeValue?:TaskCustomValue;anchorId:string;revision:number;budget:string};
type Props={draft:ProjectDraft;people:Person[];data:Workspace;typeColumn?:TaskCustomColumn;busy:boolean;failed:boolean;rowRef:RefObject<HTMLTableRowElement|null>;detailsRef:RefObject<HTMLTableRowElement|null>;formRef:RefObject<HTMLFormElement|null>;onBlur:FocusEventHandler<HTMLTableRowElement>;onKeyDown:KeyboardEventHandler<HTMLTableRowElement>;onSubmit:FormEventHandler<HTMLFormElement>;onPatch:(patch:Partial<ProjectDraft>)=>void};
export default function ProjectDraftRow({draft,people,data,typeColumn,busy,failed,rowRef,detailsRef,formRef,onBlur,onKeyDown,onSubmit,onPatch}:Props){
  const formId=`project-row-${useId()}`,detailsId=`${formId}-details`;
  const [detailsOpen,setDetailsOpen]=useState(false);
  const controls={form:formId,disabled:busy};
  useEffect(()=>{rowRef.current?.scrollIntoView({block:"nearest",inline:"nearest"});},[rowRef]);
  return <>
    <tr ref={rowRef} className={`tt-draft-row${failed?" has-error":""}`} aria-label="新增项目输入行" aria-busy={busy} onBlur={onBlur} onKeyDown={onKeyDown}>
      <WorkspaceTableDraftCells leadingProjectType>
      <td>{typeColumn&&<TaskCustomFieldEditor column={typeColumn} resolveRelation={taskRelationResolver(data)} value={draft.projectTypeValue??null}
        form={formId} disabled={busy} onChange={value=>onPatch({projectTypeValue:value??undefined})}/>}</td>
      <td><div className="tt-draft-name"><span className="tt-draft-marker" aria-hidden="true">＋</span><div className="pt-draft-title">
        <TaskTextInput {...controls} className="tm-input" aria-label="新项目名称" autoFocus required maxLength={120} value={draft.name} placeholder="输入项目名称…" onValueChange={value=>onPatch({name:value})}/>
        <input {...controls} className="tm-input" aria-label="新项目编号" maxLength={40} value={draft.code} placeholder="项目编号（可选）" onChange={e=>onPatch({code:e.target.value})}/>
      </div></div></td>
      <td><div className="pt-classification">
        <select {...controls} className="tm-select" aria-label="新项目状态" value={draft.status} onChange={e=>onPatch({status:e.target.value as Project["status"]})}>{Object.entries(PROJECT_STATUS).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
        <select {...controls} className="tm-select" aria-label="新项目优先级" value={draft.priority} onChange={e=>onPatch({priority:e.target.value as Project["priority"]})}>{Object.entries(PRIORITY).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
      </div></td>
      <td><PersonPicker label="新项目负责人" people={people} value={draft.ownerId} disabled={busy} onChange={ownerId=>onPatch({ownerId})}/></td>
      <td></td><td></td>
      <td><DateRangeInput label="选择新项目起止日期" startDate={draft.startDate} dueDate={draft.dueDate} onChange={onPatch} disabled={busy}/></td>
      <td><NumberEditor {...controls} className="tm-input" aria-label="新项目预算" value={draft.budget} onValueChange={budget=>onPatch({budget})}/></td>
      <td><TaskTextArea {...controls} className="tm-textarea pt-description-input" aria-label="新项目说明" maxLength={5000} value={draft.description} onValueChange={value=>onPatch({description:value})}/></td>
      <td><form id={formId} ref={formRef} aria-label="新项目自动保存" onSubmit={onSubmit}><button className="tt-more-fields" type="button" disabled={busy} aria-expanded={detailsOpen} aria-controls={detailsId} onClick={()=>setDetailsOpen(open=>!open)}>{detailsOpen?<ChevronUp size={13}/>:<ChevronDown size={13}/>}更多字段</button><TableSaveStatus saving={busy} failed={failed}/></form></td>
      </WorkspaceTableDraftCells>
    </tr>
    {detailsOpen&&<tr id={detailsId} ref={detailsRef} className="tt-draft-details" aria-label="新项目更多字段" onBlur={onBlur} onKeyDown={onKeyDown}><FullWidthCell><div className="tt-row-extra-fields">
      <div>项目成员<PersonPicker label="新项目成员" placeholder="选择项目成员" people={people} multiple disabled={busy}
        lockedPerson={{id:draft.ownerId,reason:'项目负责人'}} value={draft.memberIds} onChange={memberIds=>onPatch({memberIds})}/></div>
    </div></FullWidthCell></tr>}
  </>;
}
