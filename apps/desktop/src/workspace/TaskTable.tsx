import {TableInsertRow} from './TableColumns';
import {referenceLabelText} from './task-reference-text';
import {TaskTextInput,TaskTextArea,TaskReferenceText} from './TaskReferenceText';
import {CellText,cellValue} from "./TableTextPreview";
import {applyColumnFormatting,columnDisplay,TableColumnSettingsDialog,TableColumnHeader} from './TableColumnControls';
import {TableToolbar} from './ColumnSettings';
import {draftEditorKey,requestSaveOnBlur,runDraftSave,useDraftActivity} from './shared-draft';
import {cellAddress,remoteDraftChange,useRowDraft} from './draft-session';
import {embeddedProjectCode,orderedColumns,writeColumnSettings} from './table-columns';
import {AdjustableNumberDisplay,DateDisplay,IdentifierDisplay,RelationDisplay} from './TableDisplay';
import {availableTaskColumns,readTaskColumnSettings,type BuiltinTaskColumnId,type TaskColumnSettings} from './task-columns';
import TaskRiskSelect,{TASK_RISK_LABEL,TASK_RISK_TONE} from './TaskRiskSelect';
import {TaskCustomFieldEditor,TaskCustomFieldValue} from './TaskCustomField';
import type {TaskCustomColumn} from './task-custom-fields';
import {taskRelationResolver} from './task-custom-fields';
import PersonPicker from './PersonPicker';
import {useRowDrag} from './useRowDrag';
import {rowGroup} from './row-order';
import {taskHierarchy,taskOwnerGroups,taskOwnerPath} from './task-owner-groups';
import './task-owner-view.css';
import './beta4-toolbar.css';
import TableSaveStatus from "./TableSaveStatus";
import {tableProgressTone} from "./table-status";
import {confirmAction,showInfo} from "./dialogs";
"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type KeyboardEvent as ReactKeyboardEvent, type FocusEvent as ReactFocusEvent } from "react";
import {Slider} from "antd";
import { Archive, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronRight, MoreHorizontal, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import type { Snapshot, Task } from "./model";
import TaskDraftRow, { type TaskDraft as Draft } from "./TaskDraftRow";
import ExecutionNoteInput,{hasMention,includeExistingMentions} from './ExecutionNoteInput';
import {taskProgressRollups} from "./task-progress";
import TaskDeadline,{useDeadlineToday} from "./TaskDeadline";
import DateRangeInput from "./DateRangeInput";
import {emptyTaskFilters,hasTaskFilters,taskMatchesFilters,type TaskFilters,type TaskTablePosition} from './task-views';
import ProjectSchedule from './ProjectSchedule';
import {PlanningViewSwitch,usePlanningView} from './ScheduleChart';
import KanbanBoard from './KanbanBoard';

type TrackedTask = Task & { parentTaskId?: string; deletedAt?: string };
type BuiltinCellField = "title" | "description" | "executionNote" | "ownerId" | "collaboratorIds" | "progress" | "dates" | "parentTaskId" | "riskLevel";
type CustomCellField = `custom:${string}`;
type CellField = BuiltinCellField | CustomCellField;
const isCustomCell=(field?:string|null):field is CustomCellField=>!!field&&field.startsWith('custom:');
const CELL_LABELS: Record<BuiltinCellField, string> = { title: "任务名称", description: "任务说明", executionNote:"执行情况", ownerId: "负责人", collaboratorIds:"协作者", progress: "进度", dates: "日期", parentTaskId: "任务层级", riskLevel: "风险等级" };
type Props = {
  snapshot: Snapshot; busy: boolean; search: string; setSearch: (value: string) => void;
  filter: string; setFilter: (value: string) => void; act: (action: string, payload: Record<string, unknown>, expectedRevision?: number, onFailure?: (reason:string)=>void) => Promise<boolean>;
  onEditingChange: (editing: boolean) => void; scopeProjectId?:string; focusTaskId?:string;
  settingsScope:string; canManageColumns:boolean; riskEditable:boolean; customEditable:boolean; columnRemoval:boolean;
  insertBeforeSupported?:boolean;
  criteria?:TaskFilters; viewerPersonId?:string; controls?:ReactNode;
  initialPosition?:TaskTablePosition; initialDate?:string; initialCreate?:boolean; onPosition?:(position:TaskTablePosition)=>void;
  onLocateInTable?:(id:string)=>void;
  onOpenHistory?:(kind:'task')=>void;
  onDetails?:(id:string, trigger:HTMLElement|null)=>void;
  linkedDraft?:{onSaved:()=>void;onCancel:()=>void;canRebase:boolean};
};
const isoToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
const dateLabel = (s?: string) => s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" }) : "";
const blankDraft = (revision: number, projectId = "", parentTaskId = "", creationAnchorId = ""): Draft => ({
  projectId, parentTaskId, creationAnchorId, title: "", description: "", executionNote:"", executionMentionIds:[], ownerId: "", collaboratorIds: [], status: "todo", priority: "medium",
  startDate: isoToday(), dueDate: "", progress: 0, dependencyIds: [], milestone: false, riskLevel:null, customFields:{}, revision,
});

export default function TaskTable({ snapshot, busy, search, setSearch, filter, setFilter, act, onEditingChange, scopeProjectId, focusTaskId, settingsScope, canManageColumns, riskEditable, customEditable, columnRemoval, insertBeforeSupported,
  criteria=emptyTaskFilters, viewerPersonId='', controls, initialPosition, initialDate, initialCreate, onPosition, onLocateInTable, onOpenHistory, onDetails, linkedDraft }: Props) {
  const today=useDeadlineToday();
  const { tasks: rawTasks, projects:allProjects, people } = snapshot.data;
  const resolveRelation=useMemo(()=>taskRelationResolver(snapshot.data),[snapshot.data]);
  const riskEnabled=!!snapshot.data.taskRiskColumn;
  const canEditRisk=riskEnabled&&riskEditable;
  const columnStorageKey=`teammanager:task-columns:v1:${settingsScope}:${scopeProjectId||'all'}`;
  const [savedColumns,setSavedColumns]=useState(()=>({key:columnStorageKey,value:readTaskColumnSettings(columnStorageKey)}));
  const [columnDialog,setColumnDialog]=useState(false);
  const columnSettings=savedColumns.key===columnStorageKey?savedColumns.value:readTaskColumnSettings(columnStorageKey);
  const activeCustomColumn=useRef<TaskCustomColumn|undefined>(undefined);
  const activeRiskColumn=useRef(false);
  const currentCustomColumns=snapshot.data.taskCustomColumns||[];
  const available=availableTaskColumns(riskEnabled||activeRiskColumn.current,
    activeCustomColumn.current&&!currentCustomColumns.some(column=>column.id===activeCustomColumn.current?.id)
      ?[...currentCustomColumns,activeCustomColumn.current]:currentCustomColumns);
  const columns=orderedColumns(columnSettings,available).filter(column=>!column.embedded&&!columnSettings.hidden.includes(column.id));
  const customById=new Map(available.flatMap(column=>column.custom?[[column.id,column.custom] as const]:[]));
  const fieldLabel=(field:CellField)=>isCustomCell(field)?customById.get(field)?.config.title||'自定义列':CELL_LABELS[field];
  const populatedColumns=columnDialog?new Set(rawTasks.flatMap(task=>Object.keys(task.customFields||{}))):new Set<string>();
  const saveColumnSettings=(value:TaskColumnSettings)=>{
    setSavedColumns({key:columnStorageKey,value});
    try{writeColumnSettings(columnStorageKey,value);}
    catch{showInfo('本机未能保存表格设置，重启后可能恢复。');}
  };
  const projects=useMemo(()=>scopeProjectId?allProjects.filter(p=>p.id===scopeProjectId):allProjects,[allProjects,scopeProjectId]);
  const tasks=useMemo(()=>(scopeProjectId?rawTasks.filter(t=>t.projectId===scopeProjectId):rawTasks) as TrackedTask[],[rawTasks,scopeProjectId]);
  const scopeReadOnly=!!scopeProjectId&&(!projects.length||projects[0].archived||!!projects[0].deletedAt);
  const progressRollups=useMemo(()=>taskProgressRollups(tasks),[tasks]);
  const viewStorageKey=`teammanager:task-view:v1:${snapshot.viewer.userId||snapshot.viewer.email}:${scopeProjectId||'all'}`;
  const [view,setView]=useState<'hierarchy'|'owner'>(()=>{if(initialPosition)return initialPosition.view;try{return localStorage.getItem(viewStorageKey)==='owner'?'owner':'hierarchy';}catch{return 'hierarchy';}});
  const byOwner=view==='owner';
  const [collapsedOwners,setCollapsedOwners]=useState<Set<string>>(()=>new Set(initialPosition?.collapsedOwners));
  const [showDeleted, setShowDeleted] = useState(!focusTaskId&&!initialCreate&&!!initialPosition?.deleted);
  const savedMode=initialPosition?.mode;
  const display=usePlanningView(focusTaskId||showDeleted||initialCreate?'table':savedMode);
  const tableMode=display.mode==='table';
  const ownerFilter=useRef({search,filter,showDeleted,criteria});
  useEffect(()=>{
    const previous=ownerFilter.current;
    if(previous.search!==search||previous.filter!==filter||previous.showDeleted!==showDeleted||previous.criteria!==criteria)setCollapsedOwners(new Set());
    ownerFilter.current={search,filter,showDeleted,criteria};
  },[search,filter,showDeleted,criteria]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(initialPosition?.collapsed));
  const toggleBranch=(id:string)=>setCollapsed(current=>{
    const next=new Set(current);
    if(next.has(id))next.delete(id);else next.add(id);
    return next;
  });
  useEffect(()=>onPosition?.({view,collapsed:[...collapsed],collapsedOwners:[...collapsedOwners],deleted:showDeleted,mode:display.mode}),[view,collapsed,collapsedOwners,showDeleted,display.mode,onPosition]);
  const [draft, setDraft] = useState<Draft | null>(()=>linkedDraft||initialCreate?{...blankDraft(snapshot.revision,scopeProjectId),...(initialDate?{startDate:initialDate,dueDate:initialDate}:{})}:null);
  const [cellField, setCellField] = useState<CellField | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailure, setSaveFailure] = useState('');
  const saveFailed = !!saveFailure;
  const submittingRef = useRef(false);
  const cancelledRef = useRef(false);
  const originalDraftRef = useRef<Draft | null>(draft);
  const sliderDraftRef=useRef<Draft|null>(null);
  const rowEditorRef = useRef<HTMLTableRowElement>(null);
  const reminderRowRef = useRef<HTMLTableRowElement>(null);
  const rowDetailsRef = useRef<HTMLTableRowElement>(null);
  const rowFormRef = useRef<HTMLFormElement>(null);
  const [contextMenu, setContextMenu] = useState<{ taskId: string; x: number; y: number } | null>(null);
  const dismiss = (cancelled:boolean) => {
    cancelledRef.current=cancelled;
    sliderDraftRef.current=null;
    activeCustomColumn.current=undefined;
    activeRiskColumn.current=false;
    setDraft(null);
    setCellField(null);
    if(cancelled)linkedDraft?.onCancel();
  };
  const persisted=useRowDraft('tasks',linkedDraft?'linked':scopeProjectId?`project:${scopeProjectId}`:'all',{
    value:draft,field:cellField,original:originalDraftRef,discard:()=>dismiss(true),
    restore:(next,field)=>{
      const key=field as CellField|null;
      activeCustomColumn.current=isCustomCell(key)?persisted.column.current as TaskCustomColumn|undefined:undefined;
      activeRiskColumn.current=key==='riskLevel';
      if(key==='progress')sliderDraftRef.current=next;
      cancelledRef.current=false;
      setSaveFailure('');
      display.switchView('table');
      setShowDeleted(false);
      setDraft(next);
      setCellField(key);
    },
  });
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const firstMenuItemRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const projectIndex=useMemo(()=>new Map(projects.map(project=>[project.id,project])),[projects]);
  const peopleIndex=useMemo(()=>new Map(people.map(person=>[person.id,person])),[people]);
  const projectById=(id:string)=>projectIndex.get(id);
  const personById=(id:string)=>peopleIndex.get(id);
  const taskIndex=useMemo(()=>new Map(tasks.map(task=>[task.id,task])),[tasks]);
  const editBase=(draft?.id?persisted.base.current:undefined) as TrackedTask|undefined;
  const liveEditRecord=draft?.id?rawTasks.find(task=>task.id===draft.id):undefined;
  const liveTasks=useMemo(()=>{
    const live=tasks.filter(task=>!task.deletedAt&&!task.archived);
    if(!editBase)return live;
    const held={...(liveEditRecord??editBase),projectId:editBase.projectId,parentTaskId:editBase.parentTaskId,ownerId:editBase.ownerId};
    const index=live.findIndex(task=>task.id===held.id);
    if(index>=0)live[index]=held;
    else live.push(held);
    return live;
  },[tasks,editBase,liveEditRecord]);
  const deletedTasks=useMemo(()=>tasks.filter(task=>!!task.deletedAt),[tasks]);
  const liveIndex=useMemo(()=>new Map(liveTasks.map(task=>[task.id,task])),[liveTasks]);
  const precedingSiblings=useMemo(()=>{
    const previous=new Map<string,TrackedTask>();
    const tails=new Map<string,TrackedTask>();
    for(const task of liveTasks){
      const key=`${task.projectId}/${task.parentTaskId||''}`;
      const sibling=tails.get(key);
      if(sibling)previous.set(task.id,sibling);
      tails.set(key,task);
    }
    return previous;
  },[liveTasks]);
  const hasDraft = !!draft;
  useDraftActivity(hasDraft,onEditingChange);
  useEffect(() => {
    const row=reminderRowRef.current;
    if(!focusTaskId||!row)return;
    const scroller=row.closest<HTMLElement>('.tt-tablewrap');
    if(scroller){
      const rowBounds=row.getBoundingClientRect();
      const viewBounds=scroller.getBoundingClientRect();
      const headerHeight=row.closest('table')?.tHead?.offsetHeight??0;
      const availableHeight=Math.max(0,scroller.clientHeight-headerHeight);
      const offset=headerHeight+Math.max(0,(availableHeight-rowBounds.height)/2);
      scroller.scrollTop+=rowBounds.top-viewBounds.top-offset;
    }
    row.focus({preventScroll:true});
  },[focusTaskId]);
  useEffect(() => {
    if (!contextMenu) return;
    const outside = (event: PointerEvent) => { if (!contextMenuRef.current?.contains(event.target as Node)) setContextMenu(null); };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setContextMenu(null);
        if (menuTriggerRef.current?.matches("button, a, input, [tabindex]")) menuTriggerRef.current.focus();
      }
    };
    const scroll = () => setContextMenu(null);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", scroll);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", scroll);
    };
  }, [contextMenu]);
  useEffect(() => { if (contextMenu) firstMenuItemRef.current?.focus(); }, [contextMenu]);
  const visibleSet = useMemo(() => {
    if (showDeleted) return new Set(deletedTasks.map(t => t.id));
    const query = search.trim().toLocaleLowerCase();
    const matches = new Set(liveTasks.filter(t => {
      const progress=progressRollups.get(t.id)??t.progress;
      return (!filter||filter==='all'||(progress===100?'done':'in_progress')===filter)
        && taskMatchesFilters(t,criteria,viewerPersonId,today,progress)
        && (!query||referenceLabelText(`${t.title} ${t.description} ${t.executionNote||""} ${projectById(t.projectId)?.name || ""} ${projectById(t.projectId)?.code || ""} ${personById(t.ownerId)?.name || ""}`).toLocaleLowerCase().includes(query));
    }).map(t => t.id));
    if(focusTaskId&&liveIndex.has(focusTaskId))matches.add(focusTaskId);
    // Keep the edited row and its ancestry visible if an already pending refresh completes.
    if (draft?.id) matches.add(draft.id);
    if(!byOwner)for (const id of [...matches]) {
      let parent = liveIndex.get(id)?.parentTaskId;
      const seen = new Set<string>();
      while (parent && !seen.has(parent)) { seen.add(parent); matches.add(parent); parent = liveIndex.get(parent)?.parentTaskId; }
    }
    return matches;
  // Snapshot-derived lookups are intentionally recomputed whenever data or controls change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks, projects, people, search, filter, showDeleted, draft?.id,byOwner,progressRollups,criteria,viewerPersonId,today,focusTaskId]);
  const revealTaskId=display.target||focusTaskId;
  const focusAncestors=new Set<string>();
  if(revealTaskId){
    let parent=liveIndex.get(revealTaskId)?.parentTaskId;
    while(parent&&!focusAncestors.has(parent)){focusAncestors.add(parent);parent=liveIndex.get(parent)?.parentTaskId;}
  }
  const expandFiltered=!!search.trim()||Boolean(filter&&filter!=="all")||hasTaskFilters(criteria);
  const editAncestors=new Set<string>();
  let editParent=editBase?.parentTaskId;
  while(editParent&&!editAncestors.has(editParent)){
    editAncestors.add(editParent);
    editParent=liveIndex.get(editParent)?.parentTaskId;
  }
  const branchExpanded=(id:string)=>!collapsed.has(id)||focusAncestors.has(id)||editAncestors.has(id)
    ||(!showDeleted&&expandFiltered)
    ||(!!draft&&!draft.insertAfterTaskId&&draft.creationAnchorId===id);
  const displayedTasks = showDeleted ? deletedTasks : liveTasks;
  const displayedIds=useMemo(()=>new Set(displayedTasks.map(task=>task.id)),[displayedTasks]);
  const childrenByParent=useMemo(()=>{
    const children=new Map<string,TrackedTask[]>();
    for(const task of displayedTasks){
      if(!task.parentTaskId)continue;
      const siblings=children.get(task.parentTaskId);
      if(siblings)siblings.push(task);
      else children.set(task.parentTaskId,[task]);
    }
    return children;
  },[displayedTasks]);
  const childrenOf=(id:string)=>childrenByParent.get(id)||[];
  const sort=useRowDrag({rows:displayedTasks.filter(task=>visibleSet.has(task.id)).map(task=>({id:task.id,label:task.title,group:JSON.stringify([rowGroup('tasks',task),byOwner?task.ownerId:null])})),revision:snapshot.revision,disabled:busy||hasDraft,
    onMove:(id,targetId,placement,revision)=>act('reorder_rows',{kind:'tasks',id,targetId,placement},revision)});
  const hierarchy=useMemo(()=>taskHierarchy(showDeleted?tasks:liveTasks,showDeleted),[tasks,liveTasks,showDeleted]);
  const ownerGroups=byOwner?taskOwnerGroups(hierarchy.ordered.filter(task=>displayedIds.has(task.id)&&visibleSet.has(task.id)),people):[];
  const roots=useMemo(()=>displayedTasks.filter(task=>!task.parentTaskId||!displayedIds.has(task.parentTaskId)),[displayedTasks,displayedIds]);
  const draftAnchorVisible = (() => {
    const anchorId = draft?.id || draft?.creationAnchorId;
    if (!anchorId) return false;
    let current = liveIndex.get(anchorId);
    if (!current || !visibleSet.has(current.id)) return false;
    if(byOwner)return true;
    while (current.parentTaskId) {
      const parent = liveIndex.get(current.parentTaskId);
      if (!parent || !visibleSet.has(parent.id) || !branchExpanded(parent.id)) return false;
      current = parent;
    }
    return true;
  })();
  const projectEditable = (task: TrackedTask) => {
    if (scopeReadOnly || !projectById(task.projectId) || projectById(task.projectId)?.archived) return false;
    let parent = task.parentTaskId;
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const ancestor = taskIndex.get(parent);
      if (ancestor?.archived || ancestor?.deletedAt) return false;
      parent = ancestor?.parentTaskId;
    }
    return true;
  };
  const descendants = (id: string) => {
    const found = new Set<string>(); const pending = [id];
    while (pending.length) { const current = pending.pop()!; for (const child of liveTasks.filter(t => t.parentTaskId === current)) if (!found.has(child.id)) { found.add(child.id); pending.push(child.id); } }
    return found;
  };
  const startNew = (projectId = scopeProjectId||"", parentTaskId = "", placement:Pick<Draft,'insertAfterTaskId'|'insertBeforeTaskId'>={}) => {
    if(draft||busy||scopeReadOnly)return;
    const parent=liveTasks.find(task=>task.id===parentTaskId);
    const anchorId=placement.insertAfterTaskId||parentTaskId;
    const anchor=liveTasks.find(task=>task.id===anchorId);
    const next={
      ...blankDraft(snapshot.revision,parent?.projectId||projectId,parentTaskId,anchorId),
      ...(byOwner&&anchor&&people.some(person=>person.id===anchor.ownerId&&!person.deletedAt)?{ownerId:anchor.ownerId}:{}),
      ...placement,
    };
    cancelledRef.current=false;
    originalDraftRef.current=structuredClone(next);
    persisted.start(next,null);
    setSaveFailure('');
    setDraft(next);
  };
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft(current => current ? { ...current, [key]: value } : current);
  const cancel = () => { if (!submittingRef.current) persisted.cancel(); };
  const startCellEdit = (task: TrackedTask, field: CellField, parentOverride?: string) => {
    if (draft || busy || showDeleted || task.archived || !projectEditable(task)) return;
    if ((field === "progress" && progressRollups.has(task.id)) || (field === 'riskLevel' && !canEditRisk) ||
      (isCustomCell(field)&&(!customEditable||!customById.has(field)))) return;
    setContextMenu(null);
    const next = { ...blankDraft(snapshot.revision), id: task.id, projectId: task.projectId, parentTaskId: task.parentTaskId || "", title: task.title, description: task.description, executionNote:task.executionNote||"", executionMentionIds:task.executionMentions?.map(entry=>entry.personId)||[], ownerId: task.ownerId, collaboratorIds: [...task.collaboratorIds], status: task.status, priority: task.priority, riskLevel:task.riskLevel??null, customFields:task.customFields||{}, startDate: task.startDate, dueDate: task.dueDate, progress: task.progress, dependencyIds: [...task.dependencyIds], milestone: task.milestone };
    if(field==="executionNote")next.executionNote=includeExistingMentions(next.executionNote,next.executionMentionIds,people);
    cancelledRef.current = false; originalDraftRef.current = structuredClone(next);
    setSaveFailure('');
    const edited = parentOverride === undefined ? next : { ...next, parentTaskId: parentOverride };
    activeCustomColumn.current=isCustomCell(field)?customById.get(field):undefined;
    activeRiskColumn.current=field==='riskLevel';
    persisted.start(edited,field,task,activeCustomColumn.current);
    setDraft(edited);
    setCellField(field);
    return edited;
  };
  const save = async (value: Draft | null = draft, revealAncestors = true, field=cellField) => {
    if (!value || !value.title.trim() || !value.projectId || submittingRef.current || cancelledRef.current) return;
    if (JSON.stringify(value) === JSON.stringify(originalDraftRef.current)) {cancel();return;}
    const target=value.id?rawTasks.find(task=>task.id===value.id):undefined;
    if(value.id&&(!target||target.archived||target.deletedAt||!projectEditable(target))){setSaveFailure('任务已移除、归档或不可编辑，请复制输入后核对任务。');return;}
    const writesRisk=field==='riskLevel'||(!value.id&&value.riskLevel!==null);
    const customCell=isCustomCell(field);
    const editingCustom=customCell?currentCustomColumns.find(column=>`custom:${column.id}`===field):undefined;
    const newCustom=!value.id&&Object.values(value.customFields).some(value=>value!==null);
    if((writesRisk&&!canEditRisk)||(newCustom&&!customEditable)||(customCell&&(!customEditable||!editingCustom||editingCustom.config.kind!==activeCustomColumn.current?.config.kind))){
      setSaveFailure('字段配置或编辑权限已变化，请复制输入后刷新。');
      return;
    }
    persisted.track(value,field);
    setSaveFailure('');
    await runDraftSave(submittingRef,setSaving,async()=>{
      const { revision, ...payload } = value;
      const insertionAnchor = tasks.find(t => t.id === payload.insertAfterTaskId);
      let failure='保存失败，请核对后重试。';
      const onFailure=(message:string)=>{failure=message;};
      const ok = editingCustom&&payload.id
        ? await act('set_task_field',{id:payload.id,columnId:editingCustom.id,value:payload.customFields[editingCustom.id]??null},revision,onFailure)
        : await act(newCustom?'save_task_with_fields':'save_task', {
        ...(payload.id ? { id: payload.id } : {}), projectId: payload.projectId, parentTaskId: payload.parentTaskId || "",
        ...(!payload.id && insertionAnchor?.projectId === payload.projectId && (insertionAnchor.parentTaskId || "") === payload.parentTaskId ? { afterTaskId: payload.insertAfterTaskId } : {}),
        ...(!payload.id&&payload.insertBeforeTaskId?{beforeTaskId:payload.insertBeforeTaskId}:{}),
        title: payload.title, description: payload.description, ownerId: payload.ownerId, collaboratorIds: payload.collaboratorIds,
        executionNote:payload.executionNote,executionMentionIds:payload.executionMentionIds,
        status: payload.status, priority: payload.priority, startDate: payload.startDate, dueDate: payload.dueDate,
        progress: payload.progress, dependencyIds: payload.dependencyIds, milestone: payload.milestone,
        ...(writesRisk ? {riskLevel:payload.riskLevel} : {}),
        ...(newCustom ? {customFields:payload.customFields} : {}),
      }, revision,onFailure);
      if (ok) {
        if(revealAncestors)setCollapsed(current => {
          const next = new Set(current), seen = new Set<string>();
          let parent = value.parentTaskId;
          while (parent && !seen.has(parent)) { seen.add(parent); next.delete(parent); parent = tasks.find(t => t.id === parent)?.parentTaskId || ""; }
          return next;
        });
        persisted.finish();dismiss(false);linkedDraft?.onSaved();
      } else setSaveFailure('输入已保留。'+failure);
    });
  };
  const remove = async (task: TrackedTask) => {
    if (!await confirmAction(`删除“${task.title}”？删除不会级联影响子任务；存在子任务或被其他任务依赖时服务器会拒绝。`)) return;
    await act("delete_task", { id: task.id }, snapshot.revision);
  };
  const restore = async (task: TrackedTask) => { await act("restore_task", { id: task.id }, snapshot.revision); };
  const canArchive = (task:TrackedTask) => !task.deletedAt&&!task.archived&&projectEditable(task);
  const archiveTask = async (task:TrackedTask) => {
    if(draft||busy||!canArchive(task))return;
    setContextMenu(null);
    const count=descendants(task.id).size+1;
    if(!await confirmAction(`归档“${task.title}”及其全部子任务？本次归档${count}条记录，各项原状态、进度、上级信息和跟踪历史将保留。`))return;
    await act("archive",{kind:"task",id:task.id},snapshot.revision);
  };
  const showMenu = (task: TrackedTask, x: number, y: number, trigger?: HTMLElement) => { menuTriggerRef.current = trigger || null; setContextMenu({ taskId: task.id, x, y }); };
  const addChild = (task: TrackedTask) => { setContextMenu(null); setCollapsed(current => { const next=new Set(current);next.delete(task.id);return next; }); startNew(task.projectId, task.id); };
  const menuTask = contextMenu ? tasks.find(t => t.id === contextMenu.taskId) : undefined;
  const previousSibling=(task:TrackedTask)=>precedingSiblings.get(task.id);
  const menuParent = menuTask ? tasks.find(t => t.id === menuTask.parentTaskId) : undefined;
  const menuPrevious = menuTask ? previousSibling(menuTask) : undefined;
  const moveLevel = async (task: TrackedTask, parentTaskId: string) => {
    const next = startCellEdit(task, "parentTaskId", parentTaskId);
    if (next) await save(next,true,'parentTaskId');
  };
  const changeProject = (projectId: string) => setDraft(current => current && current.projectId !== projectId ? { ...current, projectId, parentTaskId: "", dependencyIds: [] } : current);
  const withProgress=(current:Draft,progress:number):Draft=>({...current,progress,status:progress===100?"done":progress===0?"todo":"in_progress"});
  const changeProgress=(progress:number)=>setDraft(current=>current?withProgress(current,progress):current);
  const previewProgress=(task:TrackedTask,progress:number)=>{
    const pending=sliderDraftRef.current;
    if(busy||submittingRef.current||(pending&&pending.id!==task.id))return;
    const current=pending||startCellEdit(task,"progress");
    if(!current)return;
    const next=withProgress(originalDraftRef.current||current,progress);
    sliderDraftRef.current=next;persisted.track(next,'progress');setSaveFailure('');setDraft(next);
  };

  const scheduleEditorSave = (form:HTMLFormElement,contains:(node:Node|null)=>boolean,nextTarget:Node|null)=>
    requestSaveOnBlur(form,contains,nextTarget,()=>cancelledRef.current||submittingRef.current||busy,()=>{
      if(!draft||JSON.stringify(draft)!==JSON.stringify(originalDraftRef.current))return false;
      cancel();return true;
    });
  const editorBlur = (event: ReactFocusEvent<HTMLFormElement>) => {
    const form = event.currentTarget;
    scheduleEditorSave(form, node => form.contains(node), event.relatedTarget as Node | null);
  };
  const rowEditorBlur = (event: ReactFocusEvent<HTMLTableRowElement>) => {
    const form = rowFormRef.current;
    if (form) scheduleEditorSave(form, node => !!node && !!(rowEditorRef.current?.contains(node) || rowDetailsRef.current?.contains(node)), event.relatedTarget as Node | null);
  };
  const editorKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    draftEditorKey(event,cancel,()=>{
      const form = event.currentTarget.tagName === "FORM" ? event.currentTarget as HTMLFormElement : rowFormRef.current;
      form?.requestSubmit();
    });
  };

  const renderCellEditor = () => {
    if (!draft || !cellField) return null;
    const excludedParents = cellField === "parentTaskId" ? descendants(draft.id || "") : new Set<string>();
    const custom=isCustomCell(cellField)?activeCustomColumn.current??customById.get(cellField):undefined;
    const columnChanged=!!custom&&currentCustomColumns.find(column=>column.id===custom.id)?.config.kind!==custom.config.kind;
    return <form {...(draft.id?cellAddress('tasks',draft.id,cellField):{})} className="tt-cell-editor" aria-label={`编辑${fieldLabel(cellField)}`} onDoubleClick={event => event.stopPropagation()} onKeyDown={editorKeyDown} onBlur={editorBlur} onSubmit={event => { event.preventDefault(); if (!busy && !saving) void save(); }}>
      <fieldset disabled={saving || busy}>
        {cellField === "parentTaskId" && <><select className="tm-select" aria-label="上级任务" autoFocus value={draft.parentTaskId} onChange={e => update("parentTaskId", e.target.value)}><option value="">顶级任务</option>{hierarchy.ordered.filter(t => !t.archived && t.projectId === draft.projectId && t.id !== draft.id && !excludedParents.has(t.id) && projectEditable(t)).map(t => <option key={t.id} value={t.id}>{'\u00a0\u00a0'.repeat(Math.min(hierarchy.depths.get(t.id)??0,8))}{t.title}</option>)}</select></>}
        {cellField === "title" && <TaskTextInput excludeTaskId={draft.id} className="tm-input" aria-label="任务名称" autoFocus required maxLength={120} value={draft.title} onValueChange={value=>update("title", value)}/>}
        {cellField === "description" && <TaskTextArea excludeTaskId={draft.id} className="tm-textarea" aria-label="任务说明" autoFocus maxLength={5000} value={draft.description} onValueChange={value=>update("description", value)}/>}
        {cellField === "executionNote" && <ExecutionNoteInput excludeTaskId={draft.id} label="执行情况" autoFocus value={draft.executionNote} people={people} selected={draft.executionMentionIds} onChange={(executionNote,executionMentionIds)=>setDraft(current=>current?{...current,executionNote,executionMentionIds}:current)}/>}
        {cellField === "ownerId" && <PersonPicker label="负责人" people={people} autoOpen disabled={busy||saving} value={draft.ownerId}
          onChange={ownerId=>setDraft(current=>current?{...current,ownerId,collaboratorIds:current.collaboratorIds.filter(id=>id!==ownerId)}:current)}/>}
        {cellField === "collaboratorIds" && <PersonPicker label="任务协作者" placeholder="选择协作者" people={people.filter(person=>person.id!==draft.ownerId)}
          autoOpen multiple disabled={busy||saving} value={draft.collaboratorIds} onChange={ids=>update('collaboratorIds',ids)}/>}
        {custom&&<TaskCustomFieldEditor column={custom} resolveRelation={resolveRelation} value={draft.customFields[custom.id]??null} autoFocus
          disabled={saving||busy||!customEditable} onChange={value=>update('customFields',{...draft.customFields,[custom.id]:value})}/>}
        {cellField === 'riskLevel' && <TaskRiskSelect value={draft.riskLevel} label="风险等级" autoFocus onChange={value=>update('riskLevel',value)}/>}
        {cellField === "dates" && <DateRangeInput label="选择任务起止日期" startDate={draft.startDate} dueDate={draft.dueDate} onChange={range => setDraft(current => current ? {...current,...range} : current)} autoOpen/>}
      </fieldset>
      {(columnChanged||remoteDraftChange(editBase,liveEditRecord,cellField))&&<small role="status">团队已更新此字段，当前输入已保留</small>}
      <TableSaveStatus saving={saving || busy} failed={saveFailed} message={saveFailure}/>
    </form>;
  };
  const editableCell = (task: TrackedTask, field: CellField, content: ReactNode) => {
    const active = draft?.id === task.id && cellField === field && draftAnchorVisible;
    const custom=isCustomCell(field);
    const canEdit = !showDeleted && !task.archived && projectEditable(task) && (field!=='riskLevel'||canEditRisk) && (!custom||customEditable);
    return <div {...cellAddress('tasks',task.id,field)} className={`tt-editable-cell${active ? " is-editing" : ""}`} data-click-edit={custom&&canEdit||undefined}
      data-table-text-input={canEdit&&(['title','description','executionNote'].includes(field)||(custom&&customById.get(field)?.config.kind==='text'))||undefined}
      data-table-edit-immediate={canEdit&&['ownerId','collaboratorIds','dates'].includes(field)||undefined}
      title={canEdit&&!active?`${custom?'单击':'双击'}编辑${fieldLabel(field)}`:undefined} tabIndex={canEdit&&!draft?0:undefined}
      role={canEdit&&!active?"button":undefined} aria-label={canEdit&&!active?`编辑${fieldLabel(field)}：${task.title}`:undefined}
      onClick={custom&&canEdit&&!active?()=>startCellEdit(task,field):undefined}
      onDoubleClick={event=>{event.stopPropagation();if(!custom)startCellEdit(task,field);}}
      onKeyDown={event=>{if(event.target===event.currentTarget&&(event.key==="F2"||event.key==="Enter")){event.preventDefault();startCellEdit(task,field);}}}>{active?renderCellEditor():cellValue(content)}</div>;
  };

  const renderEditor = () => {
    if (!draft || draft.id) return null;
    return <TaskDraftRow columns={columns} available={available} resolveRelation={resolveRelation} customEditable={customEditable} riskEditable={canEditRisk} today={today} draft={draft} projects={projects} people={people} tasks={tasks} busy={busy || saving} failed={saveFailed} failure={saveFailure} rowRef={rowEditorRef} detailsRef={rowDetailsRef} formRef={rowFormRef} onBlur={rowEditorBlur} onKeyDown={editorKeyDown} onSubmit={event => { event.preventDefault(); if (!busy && !saving) void save(); }} onPatch={patch => setDraft(current => current ? { ...current, ...patch } : current)} onProjectChange={changeProject} onProgressChange={changeProgress} isParentAllowed={projectEditable}/>;
  };
  const renderTask = (layoutTask: TrackedTask, boundaryTaken=false): ReactNode => {
    const task=layoutTask.id===editBase?.id?(liveEditRecord??layoutTask):layoutTask;
    if (!visibleSet.has(task.id)) return null;
    const children = byOwner?[]:childrenOf(task.id).filter(child => visibleSet.has(child.id));
    const isExpanded = branchExpanded(task.id);
    const firstChild=isExpanded&&children[0];
    const editable = !showDeleted && projectEditable(task) && !task.archived;
    const parent = task.parentTaskId?taskIndex.get(task.parentTaskId):undefined;
    const previous = previousSibling(task);
    const depth=hierarchy.depths.get(task.id)!;
    const insertingHere=showCreateRow&&draftAnchorVisible&&draft?.creationAnchorId===task.id;
    const insertingBeforeChild=insertingHere&&!!draft?.insertBeforeTaskId;
    const automatic=progressRollups.has(task.id),adjusting=draft?.id===task.id&&cellField==="progress";
    const progress=adjusting?draft.progress:progressRollups.get(task.id)??task.progress;
    const progressTone = tableProgressTone(progress, showDeleted);
    const project=projectById(task.projectId);
    const ownerPath=byOwner?taskOwnerPath(task,taskIndex,project?.name||""):'';
    const progressDisplay=(adjusting||editable&&!automatic)?<div className="pt-progress" onKeyDown={event=>{
      if(adjusting&&event.key==="Escape"){event.stopPropagation();cancel();}
    }}><Slider min={0} max={100} value={progress} disabled={busy||saving||!editable||automatic||!!draft&&!adjusting}
      ariaLabelForHandle={`任务进度：${task.title}`} ariaValueTextFormatterForHandle={value=>`${value}%`} tooltip={{formatter:null}}
      onChange={value=>previewProgress(task,value)} onChangeComplete={()=>{
        if(sliderDraftRef.current?.id===task.id)void save(sliderDraftRef.current,false,'progress');
      }}/><span className="pt-progress-value">{progress}%</span>
      {adjusting&&saveFailed&&<small className="pt-progress-error" role="status">{saveFailure}</small>}
    </div>:<div className="tt-auto-progress" aria-label={`${automatic?"自动进度":"任务进度"}：${task.title}`} title={automatic?"按直属子项逐级平均；已归档计入，删除或取消项不计入":undefined}><span className="tt-progress"><span style={{width:`${progress}%`}}/></span><small>{progress}%{automatic?" · 自动":""}</small></div>;
    const cells:Record<BuiltinTaskColumnId,ReactNode> = {
      title:<td>
        <div className="tt-title-cell tt-tree-title" style={{"--tt-depth":Math.min(depth,8)} as CSSProperties}>
          {sort.handle(task.id)}
          <button className="tt-expand" type="button" aria-label={isExpanded ? "收起子任务" : "展开子任务"} aria-expanded={children.length?isExpanded:undefined} disabled={!children.length || !!draft} onClick={() => {
            display.switchView('table');
            setCollapsed(current => { const next = new Set(current); isExpanded ? next.add(task.id) : next.delete(task.id); return next; });
          }}>{children.length ? isExpanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/> : <span/>}</button>
          {editableCell(task,"title",<CellText className="tt-title" text={!task.parentTaskId&&project?.code ? `${task.title}  ${project.code}` : task.title}><TaskReferenceText text={task.title}/>{!task.parentTaskId&&project?.code&&<> <IdentifierDisplay format={columnDisplay(embeddedProjectCode,columnSettings)}><span className="pt-code tt-project-code" title={project.name}>{project.code}</span></IdentifierDisplay></>}{task.milestone&&<> <span className="tm-badge amber">里程碑</span></>}</CellText>)}
          {draft?.id===task.id&&cellField==="parentTaskId"&&<div className="tt-level-editor">{renderCellEditor()}</div>}
          {editable&&<span className="tt-title-tools">
            <button className="tt-inline-plus" type="button" title="添加子任务" aria-label={`添加“${task.title}”的子任务`} disabled={busy||!!draft} onClick={event => { event.stopPropagation(); addChild(task); }}><Plus size={13}/></button>
            <button className="tt-inline-plus" type="button" title={parent?"提升一级":"已是顶级任务"} aria-label={`提升一级：${task.title}`} disabled={busy||!!draft||!parent} onClick={event => { event.stopPropagation(); void moveLevel(task,parent?.parentTaskId||""); }}><ArrowUp size={13}/></button>
            <button className="tt-inline-plus" type="button" title={previous?`降低一级：成为“${previous.title}”的子任务`:"前面没有同级任务"} aria-label={`降低一级：${task.title}`} disabled={busy||!!draft||!previous||!projectEditable(previous)} onClick={event => { event.stopPropagation(); if(previous)void moveLevel(task,previous.id); }}><ArrowDown size={13}/></button>
          </span>}
          {ownerPath&&<div className="tt-owner-path tm-cell-text" title={ownerPath} data-preview-text={ownerPath}>{ownerPath}</div>}
        </div>
      </td>,
      ownerId:<td>{editableCell(task,'ownerId',<RelationDisplay names={[personById(task.ownerId)?.name||'']}/>)}</td>,
      deadline:<td><TaskDeadline task={{...task,status:progress===100?'done':'in_progress'}} today={today}/></td>,
      progress:<td {...cellAddress('tasks',task.id,'progress')} data-cell-editing={adjusting?'':undefined} data-progress-tone={progressTone}><AdjustableNumberDisplay value={progress} label={`调整任务进度：${task.title}`}
        editable={editable&&!automatic&&!busy&&!draft} editing={adjusting}>{progressDisplay}</AdjustableNumberDisplay></td>,
      dates:<td>{editableCell(task,'dates',<DateDisplay start={task.startDate} value={task.dueDate}>{[dateLabel(task.startDate),dateLabel(task.dueDate)].filter(Boolean).join(' – ')}</DateDisplay>)}</td>,
      riskLevel:<td>{editableCell(task,'riskLevel',task.riskLevel?<span className={`tm-badge tt-risk-badge ${TASK_RISK_TONE[task.riskLevel]}`}>{TASK_RISK_LABEL[task.riskLevel]}</span>:<span className="tm-secondary">—</span>)}</td>,
      executionNote:<td className="tt-execution-cell">{editableCell(task,"executionNote",<><CellText text={task.executionNote||""}/><CellText text={(task.executionMentions||[]).flatMap(entry=>{const person=personById(entry.personId);return person&&!hasMention(task.executionNote||"",person.name)?["@"+person.name]:[];}).join(" ")}/></>)}</td>,
      actions:<td><div className="tt-actions">{showDeleted?<button className="tm-iconbtn" type="button" title="恢复任务" disabled={busy||scopeReadOnly} onClick={() => void restore(task)}><RotateCcw size={14}/></button>:<><button className="tm-iconbtn" type="button" title={canArchive(task)?"归档本项及全部子任务，保留状态和进度":"当前任务不可归档"} aria-label={`归档任务：${task.title}`} disabled={busy||!!draft||!canArchive(task)} onClick={()=>void archiveTask(task)}><Archive size={14}/></button><button className="tm-iconbtn tt-menu-button" type="button" title="更多任务操作" aria-label={`更多任务操作：${task.title}`} aria-haspopup="menu" aria-expanded={contextMenu?.taskId===task.id} disabled={!!draft} onClick={event => { const rect=event.currentTarget.getBoundingClientRect(); showMenu(task,rect.left,rect.bottom,event.currentTarget); }}><MoreHorizontal size={14}/></button></>}</div></td>,
    };
    const sorted=sort.rowProps(task.id);
    const reminderTarget=task.id===focusTaskId;
    return <Fragment key={task.id}><tr data-task-owner={task.ownerId||''} data-level={depth+1} {...sorted} ref={reminderTarget?reminderRowRef:undefined} tabIndex={-1} data-reminder-target={reminderTarget?true:undefined} className={`tt-task-row tt-tree-row ${sorted.className}`} onContextMenu={event=>{if(draft)return;event.preventDefault();event.stopPropagation();showMenu(task,event.clientX,event.clientY,event.currentTarget);}}>
      {columns.map(column=><Fragment key={column.id}>{applyColumnFormatting(column.custom&&isCustomCell(column.id)
        ? <td>{editableCell(task,column.id,<TaskCustomFieldValue column={column.custom} resolveRelation={resolveRelation} value={task.customFields?.[column.custom.id]??null}/>)}</td>
        : cells[column.id as BuiltinTaskColumnId],column,columnSettings)}</Fragment>)}
    </tr>
      {draft?.id===task.id&&cellField==='collaboratorIds'&&<tr className="tt-editor"><td colSpan={columns.length}>
        <strong>协作者</strong>{renderCellEditor()}
      </td></tr>}
      {insertingBeforeChild?renderEditor():editable&&insertBeforeSupported&&firstChild&&
        <TableInsertRow colSpan={columns.length} indent={Math.min(depth+1,8)*14}
          label={`在“${task.title}”下方添加子任务`} title="添加子任务" disabled={busy||hasDraft}
          onAdd={()=>startNew(task.projectId,task.id,{insertBeforeTaskId:firstChild.id})}/>}
      {/* The last visible descendant shares the enclosing branch's insertion boundary. */}
      {isExpanded&&children.map((child,index)=>renderTask(child,index===children.length-1&&(editable||boundaryTaken)))}
      {insertingHere&&!insertingBeforeChild?renderEditor()
        :editable&&!boundaryTaken&&<TableInsertRow colSpan={columns.length} indent={Math.min(depth,8)*14} label={`在“${task.title}”后添加同级任务`}
          title="添加同级任务" disabled={busy||hasDraft} onAdd={()=>startNew(task.projectId,task.parentTaskId||"",{insertAfterTaskId:task.id})}/>}
    </Fragment>;
  };
  const filteredRows = (showDeleted ? deletedTasks : liveTasks).filter(t => visibleSet.has(t.id)).length;
  const showFilteredCount = !!search.trim() || filter !== 'all' || hasTaskFilters(criteria);
  const showCreateRow = !!draft && !draft.id;
  const locateInTable=onLocateInTable||display.showRow;
  const searchBox=<div className="tm-search"><Search size={15}/><TaskTextInput searchTasks className="tm-input" placeholder="搜索任务、进展、项目或负责人" value={search} disabled={hasDraft||showDeleted||busy} onValueChange={value=>setSearch(value)}/></div>;
  const taskBoard=()=>{
    const byId=new Map(liveTasks.map(task=>[task.id,task]));
    const cards=hierarchy.ordered.filter(task=>visibleSet.has(task.id)).flatMap(task=>{
      const progress=progressRollups.get(task.id)??task.progress;
      const status=progress===100?'done':'in_progress';
      if(filter!=='all'&&filter!==status&&task.id!==focusTaskId)return [];
      const parent=byId.get(task.parentTaskId||'');
      const project=projectById(task.projectId);
      return [{id:task.id,title:task.title,status,
        context:[scopeProjectId?'':project?.name,parent?.title].filter(Boolean).join(' / '),
        ownerId:task.ownerId,owner:personById(task.ownerId)?.name,dueDate:task.dueDate,progress,
        projectId:task.projectId,projectLabel:[project?.name,project?.code].filter(Boolean).join(' · '),
        milestone:task.milestone,closed:progress===100||task.status==='cancelled'}];
    });
    return <KanbanBoard label="任务看板" scope={`${settingsScope}:tasks:${scopeProjectId||'all'}`} groupByProject={!scopeProjectId}
      columns={ [['in_progress','进行中'],['done','已完成']] } cards={cards} today={today} onSelect={locateInTable}/>;
  };
  if(linkedDraft)return <>
    {draft&&draft.revision!==snapshot.revision&&<div className="tm-warning" role="status">工作台版本已更新，任务输入已保留。
      <button type="button" className="tm-button" disabled={busy||saving||!linkedDraft.canRebase} onPointerDown={event=>event.preventDefault()}
        onClick={()=>{setDraft(current=>current?{...current,revision:snapshot.revision}:current);setSaveFailure('');}}>核对并使用当前版本</button>
    </div>}
    <div className="tm-tablewrap tt-tablewrap">
      <table className="tm-table tt-table task-tracking-table" aria-label="新建关联任务">
        <TableColumnHeader columns={columns} settings={columnSettings} disabled onWidths={()=>{}}/>
        <tbody>{renderEditor()}</tbody>
      </table>
    </div>
  </>;
  return <section ref={display.root} className="tt-wrap tm-configured-table work-planning-table">
    <TableToolbar searchBox={searchBox} disabled={hasDraft||busy} onSettings={tableMode?()=>{setContextMenu(null);setColumnDialog(true);}:undefined}>
      <div className="tt-toolbar">
        <div className="tm-filterbar">
          {!showDeleted&&<PlanningViewSwitch label="任务显示方式" mode={display.mode} disabled={hasDraft||busy}
            onChange={next=>{setContextMenu(null);display.switchView(next);}}/>}
          {tableMode&&<div className="tt-view-switch" role="group" aria-label="任务视图">
            {([{id:"hierarchy",label:"层级视图"},{id:"owner",label:"负责人视图"}] as const).map(item=><button key={item.id} type="button"
              aria-pressed={view===item.id} disabled={hasDraft||busy} onClick={()=>{setContextMenu(null);setView(item.id);try{localStorage.setItem(viewStorageKey,item.id);}catch{/* Optional display preference; no business write. */}}}>{item.label}</button>)}
          </div>}
          <select className="tm-select" style={{width:150}} aria-label="任务状态筛选" value={filter} disabled={hasDraft||showDeleted||busy} onChange={e=>setFilter(e.target.value)}>
            <option value="all">全部状态</option><option value="in_progress">进行中</option><option value="done">已完成</option>
          </select>
          <span className="tm-secondary" role="status" aria-live="polite" aria-label="任务数量">{showDeleted?`共 ${deletedTasks.length} 项已删除任务`:`${showFilteredCount?`显示 ${filteredRows} / `:""}共 ${liveTasks.length} 项任务`}</span>
        </div>
        <div className="tt-toolbar-actions">
          <button type="button" className={`tm-button ${showDeleted?"primary":""}`} disabled={hasDraft}
            onClick={()=>{
              if(onOpenHistory&&!showDeleted){onOpenHistory('task');return;}
              display.switchView('table');
              setShowDeleted(value=>!value);
            }}>{showDeleted?<RotateCcw size={14}/>:<Trash2 size={14}/>} {showDeleted?`回收视图 · ${deletedTasks.length}`:`已删除 ${deletedTasks.length}`}</button>
          {!showDeleted&&<button type="button" className="tm-button primary" disabled={busy||hasDraft||!projects.some(p=>!p.archived&&!p.deletedAt)}
            onClick={()=>{display.switchView('table');startNew();}}><Plus size={14}/>新建任务</button>}
        </div>
      </div>
    </TableToolbar>
    {!showDeleted&&controls}
    {showDeleted&&<div className="tm-warning">回收视图保留任务完整信息。恢复操作会重新应用上级任务和依赖关系校验。</div>}
    {display.mode==='gantt'?<ProjectSchedule tasks={tasks} projects={projects} project={scopeProjectId?projects[0]:undefined}
      visible={visibleSet} today={today} onTask={locateInTable} tree={{collapsed,onToggle:toggleBranch,expandFiltered}}/>
      :display.mode==='kanban'?taskBoard():<>{sort.status}<div className="tm-card tm-table-frame">
    <div className="tm-tablewrap tt-tablewrap"><table className="tm-table tt-table task-tracking-table"
      style={columns.some(column=>column.custom)?{minWidth:columns.reduce((width,column)=>width+column.min,0)}:undefined}>
      <TableColumnHeader columns={columns} settings={columnSettings} attributes={id=>({...{'data-task-column':id},title:id==='deadline'?'按北京时间自然日计算，7天内临期；修改任务日期后自动更新':undefined})} disabled={hasDraft||busy||columnDialog} onWidths={widths=>saveColumnSettings({...columnSettings,widths:{...columnSettings.widths,...widths}})}/><tbody>
      {showCreateRow&&!draftAnchorVisible&&renderEditor()}
      {draft?.id&&cellField&&!draftAnchorVisible&&<tr className="tt-editor"><td colSpan={columns.length}><strong>{draft.title} · {fieldLabel(cellField)}</strong>{renderCellEditor()}</td></tr>}
      {byOwner?ownerGroups.map(group=>{
        const expanded=!collapsedOwners.has(group.ownerId)||group.tasks.some(task=>task.id===revealTaskId||task.id===(draft?.id||draft?.creationAnchorId));
        return <Fragment key={group.ownerId}><tr className="tt-owner-group" data-owner-group={group.ownerId}><th scope="rowgroup" colSpan={columns.length}><button type="button" className="tt-owner-toggle" aria-label={`${expanded?'收起':'展开'}负责人分组：${group.label}`} aria-expanded={expanded} disabled={!!draft||busy} onClick={()=>{
          display.switchView('table');
          setCollapsedOwners(current=>{const next=new Set(current);expanded?next.add(group.ownerId):next.delete(group.ownerId);return next;});
        }}>{expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}<strong>{group.label}</strong><span className="tt-owner-count">{group.tasks.length} 项任务</span>{group.detail&&<small title={group.ownerId}>{group.detail}</small>}</button></th></tr>{expanded&&group.tasks.map(task=>renderTask(task))}</Fragment>;
      }):roots.map(task=>renderTask(task))}
      {!filteredRows&&!showCreateRow&&<tr><td colSpan={columns.length} className="tt-empty">{showDeleted?"回收视图为空。":"没有匹配的任务。"}</td></tr>}
    </tbody></table></div></div></>}
    {columnDialog&&<TableColumnSettingsDialog settings={columnSettings} available={available} populated={populatedColumns}
      removed={snapshot.data.removedTaskColumns?.map(entry=>entry.column)||[]} canManage={canManageColumns&&customEditable}
      canRemove={canManageColumns&&columnRemoval} busy={busy}
      onChangeColumn={change=>change.operation==='save'?act('save_task_column',{config:change.config,...(change.id?{id:change.id}:{})},snapshot.revision):act('change_table_column',{table:'tasks',change},snapshot.revision)} onSave={saveColumnSettings} onClose={()=>setColumnDialog(false)}/>}
    {contextMenu&&menuTask&&<div ref={contextMenuRef} className="tt-context-menu" role="menu" onKeyDown={event => { const items=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')); const index=items.indexOf(document.activeElement as HTMLButtonElement); if(event.key==="ArrowDown"){event.preventDefault();items[(index+1)%items.length]?.focus();}else if(event.key==="ArrowUp"){event.preventDefault();items[(index-1+items.length)%items.length]?.focus();}else if(event.key==="Home"){event.preventDefault();items[0]?.focus();}else if(event.key==="End"){event.preventDefault();items[items.length-1]?.focus();}}} style={{left:Math.max(8,Math.min(contextMenu.x,window.innerWidth-216)),top:Math.max(8,Math.min(contextMenu.y,window.innerHeight-264)),maxHeight:"calc(100vh - 16px)",overflowY:"auto"}}>
      {onDetails&&!showDeleted&&<button type="button" role="menuitem" disabled={hasDraft} onClick={()=>{setContextMenu(null);onDetails(menuTask.id,menuTriggerRef.current);}}>查看任务详情</button>}
      <button ref={firstMenuItemRef} type="button" role="menuitem" disabled={!!draft||showDeleted||!projectEditable(menuTask)||!!menuTask.archived} onClick={() => addChild(menuTask)}><Plus size={14}/>添加子任务</button>
      <button type="button" role="menuitem" disabled={busy||!!draft||showDeleted||!projectEditable(menuTask)||!!menuTask.archived}
        onClick={()=>startCellEdit(menuTask,'collaboratorIds')}>编辑协作者</button>
      <button type="button" role="menuitem" disabled={busy||!!draft||showDeleted||!projectEditable(menuTask)||!!menuTask.archived} onClick={() => startCellEdit(menuTask,"parentTaskId")}><ChevronRight size={14}/>修改任务层级</button>
      <button type="button" role="menuitem" disabled={busy||!!draft||showDeleted||!projectEditable(menuTask)||!!menuTask.archived||!menuParent} onClick={() => void moveLevel(menuTask,menuParent?.parentTaskId||"")}><ArrowLeft size={14}/>提升一级</button>
      <button type="button" role="menuitem" title={menuPrevious?`变为“${menuPrevious.title}”的子任务`:"前面没有同级任务"} disabled={busy||!!draft||showDeleted||!projectEditable(menuTask)||!!menuTask.archived||!menuPrevious||!projectEditable(menuPrevious)} onClick={() => {if(menuPrevious)void moveLevel(menuTask,menuPrevious.id);}}><ArrowRight size={14}/>降低一级</button>
      <button type="button" role="menuitem" disabled={!!draft||showDeleted||busy||!canArchive(menuTask)} onClick={()=>void archiveTask(menuTask)}><Archive size={14}/>归档本项及全部子任务</button>
      <button type="button" role="menuitem" className="danger" disabled={!!draft||showDeleted||!projectEditable(menuTask)||!!menuTask.archived||busy} onClick={() => {setContextMenu(null);void remove(menuTask);}}><Trash2 size={14}/>删除任务</button>
    </div>}
  </section>;
}
