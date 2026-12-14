import {TaskTextInput,TaskTextArea} from './TaskReferenceText';
import TableSaveStatus from "./TableSaveStatus";
import {tableProgressTone} from "./table-status";
import PersonPicker from './PersonPicker';
import ExecutionNoteInput from './ExecutionNoteInput';
import {Slider} from 'antd';
"use client";

import { useEffect, useId, useState, type ReactNode, type FocusEventHandler, type FormEventHandler, type KeyboardEventHandler, type RefObject } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { PRIORITY, type Person, type Project, type Task, type TaskRiskLevel } from "./model";
import TaskDeadline from "./TaskDeadline";
import DateRangeInput from "./DateRangeInput";
import TaskRiskSelect from './TaskRiskSelect';
import {type BuiltinTaskColumnId,type TaskColumn} from './task-columns';
import {TaskCustomFieldEditor} from './TaskCustomField';
import type {TaskCustomValues,TaskRelationResolver} from './task-custom-fields';

export type TaskDraft = {
  id?: string; insertAfterTaskId?: string; insertBeforeTaskId?: string; projectId: string; parentTaskId: string; creationAnchorId: string; title: string; description: string; executionNote:string; executionMentionIds:string[]; ownerId: string;
  collaboratorIds: string[]; status: Task["status"]; priority: Task["priority"]; startDate: string; dueDate: string;
  progress: number; dependencyIds: string[]; milestone: boolean; riskLevel:TaskRiskLevel|null; customFields:TaskCustomValues; revision: number;
};
type Props = {
  columns:TaskColumn[]; available:TaskColumn[]; resolveRelation:TaskRelationResolver; customEditable:boolean; riskEditable:boolean;
  draft: TaskDraft; projects: Project[]; people: Person[]; tasks: Task[]; today?:string;
  busy: boolean; failed: boolean; failure?: string; rowRef: RefObject<HTMLTableRowElement | null>; detailsRef: RefObject<HTMLTableRowElement | null>; formRef: RefObject<HTMLFormElement | null>;
  onBlur: FocusEventHandler<HTMLTableRowElement>; onKeyDown: KeyboardEventHandler<HTMLTableRowElement>; onSubmit: FormEventHandler<HTMLFormElement>;
  onPatch: (patch: Partial<TaskDraft>) => void; onProjectChange: (projectId: string) => void; onProgressChange: (progress: number) => void;
  isParentAllowed: (task: Task) => boolean;
};

export default function TaskDraftRow({ columns, available, resolveRelation, customEditable, riskEditable, draft, projects, people, tasks, today, busy, failed, failure, rowRef, detailsRef, formRef, onBlur, onKeyDown, onSubmit, onPatch, onProjectChange, onProgressChange, isParentAllowed }: Props) {
  const formId = `task-row-${useId()}`;
  const detailsId = `${formId}-details`;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const controls = { form: formId, disabled: busy };
  const live = tasks.filter(t => !t.archived && !t.deletedAt && t.projectId === draft.projectId);
  useEffect(() => { rowRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [rowRef]);
  const fields:Record<BuiltinTaskColumnId,ReactNode> = {
    title:<><div className="tt-draft-name"><span className="tt-draft-marker" aria-hidden="true">＋</span><TaskTextInput {...controls} className="tm-input" aria-label="新任务名称" autoFocus required maxLength={120} value={draft.title} placeholder="输入任务名称…" onValueChange={value=>onPatch({ title: value })}/></div>{!draft.parentTaskId&&<select {...controls} className="tm-select" aria-label="新任务项目编号" disabled={busy||!!draft.creationAnchorId} required value={draft.projectId} onChange={e => onProjectChange(e.target.value)}><option value="">选择所属项目</option>{projects.filter(p => !p.archived && (!p.deletedAt || p.id===draft.projectId)).map(p => <option key={p.id} value={p.id}>{p.code?`${p.code} · ${p.name}`:p.name}</option>)}</select>}</>,
    ownerId:<PersonPicker label="新任务负责人" people={people} value={draft.ownerId} disabled={busy} onChange={ownerId=>onPatch({ownerId,collaboratorIds:draft.collaboratorIds.filter(id=>id!==ownerId)})}/>,
    deadline:<TaskDeadline task={{...draft,status:draft.progress===100?"done":"in_progress"}} today={today}/>,
    progress:<div className="pt-progress"><Slider min={0} max={100} value={draft.progress} disabled={busy} tooltip={{formatter:null}}
        ariaLabelForHandle="新任务进度" ariaValueTextFormatterForHandle={value=>`${value}%`} onChange={onProgressChange}/>
        <span className="pt-progress-value">{draft.progress}%</span></div>,
    dates:<DateRangeInput label="选择新任务起止日期" startDate={draft.startDate} dueDate={draft.dueDate} onChange={onPatch} disabled={busy}/>,
    executionNote:<ExecutionNoteInput {...controls} label="新任务执行情况" value={draft.executionNote} people={people}
        selected={draft.executionMentionIds} onChange={(executionNote,executionMentionIds)=>onPatch({executionNote,executionMentionIds})}/>,
    riskLevel:riskEditable?<TaskRiskSelect {...controls} label="新任务风险等级" value={draft.riskLevel} onChange={riskLevel=>onPatch({riskLevel})}/>:null,
    actions:<form id={formId} ref={formRef} aria-label="新任务自动保存" onSubmit={onSubmit}><button className="tt-more-fields" type="button" disabled={busy} aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen(open => !open)}>{detailsOpen ? <ChevronUp size={13}/> : <ChevronDown size={13}/>}更多字段</button><TableSaveStatus saving={busy} failed={failed} message={failure}/></form>,
  };
  const field=({id,custom}:TaskColumn)=>custom
    ?customEditable?<TaskCustomFieldEditor column={custom} resolveRelation={resolveRelation} value={draft.customFields[custom.id]??null} {...controls}
      onChange={value=>onPatch({customFields:{...draft.customFields,[custom.id]:value}})}/>:null
    :fields[id as BuiltinTaskColumnId];
  const shown=new Set(columns.map(column=>column.id));
  const moreFields=available.filter(column=>!shown.has(column.id)&&column.id!=='deadline'&&field(column));
  return <>
    <tr ref={rowRef} className={`tt-draft-row${failed ? ' has-error' : ''}`} aria-label="新增任务输入行" aria-busy={busy} onBlur={onBlur} onKeyDown={onKeyDown}>
      {columns.map(column=><td key={column.id} className={column.id==='executionNote'?'tt-execution-cell':undefined} data-progress-tone={column.id==='progress'?tableProgressTone(draft.progress):undefined}>{field(column)}</td>)}
    </tr>
    {detailsOpen && <tr id={detailsId} ref={detailsRef} className="tt-draft-details" aria-label="新任务更多字段" onBlur={onBlur} onKeyDown={onKeyDown}><td colSpan={columns.length}><div className="tt-row-extra-fields">
      {moreFields.map(column=><div key={column.id} className="tt-hidden-draft-field"><span>{column.label}</span>{field(column)}</div>)}
      <label>优先级<select {...controls} className="tm-select" aria-label="新任务优先级" value={draft.priority} onChange={e => onPatch({ priority: e.target.value as Task["priority"] })}>{Object.entries(PRIORITY).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label>上级任务<select {...controls} className="tm-select" aria-label="新任务上级" disabled={busy||!!draft.creationAnchorId} value={draft.parentTaskId} onChange={e => onPatch({ parentTaskId: e.target.value })}><option value="">顶级任务</option>{live.filter(isParentAllowed).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
      <div>协作者<PersonPicker label="新任务协作者" placeholder="选择协作者" people={people.filter(person=>person.id!==draft.ownerId)}
        multiple disabled={busy} value={draft.collaboratorIds} onChange={collaboratorIds=>onPatch({collaboratorIds})}/></div>
      <label>前置依赖<select {...controls} className="tm-select tt-multi" aria-label="新任务依赖" multiple value={draft.dependencyIds} onChange={e => onPatch({ dependencyIds: Array.from(e.currentTarget.selectedOptions,o => o.value) })}>{live.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
      <label className="tt-draft-description">任务说明<TaskTextArea {...controls} className="tm-textarea" aria-label="新任务说明" maxLength={5000} value={draft.description} onValueChange={value=>onPatch({ description: value })}/></label>
      <label className="tt-draft-milestone"><input {...controls} type="checkbox" checked={draft.milestone} onChange={e => onPatch({ milestone: e.target.checked })}/>里程碑</label>
    </div></td></tr>}
  </>;
}
