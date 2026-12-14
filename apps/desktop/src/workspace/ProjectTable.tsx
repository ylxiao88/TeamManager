import {referenceLabelText} from './task-reference-text';
import {TaskTextInput,TaskTextArea} from './TaskReferenceText';
import {draftEditorKey,requestSaveOnBlur,runDraftSave,useDraftActivity} from './shared-draft';
import {cellAddress,remoteDraftChange,useDraftBinding,useRowDraft} from './draft-session';
import NumberEditor,{parseAmount} from './NumberEditor';
import {CellText,cellValue} from "./TableTextPreview";
import TableSaveStatus from "./TableSaveStatus";
import {tableProgressTone, tableStatusTone} from "./table-status";
import WorkspaceTable,{WorkspaceProjectCode,WorkspaceTableRow,FullWidthCell,TableInsertRow,addTableRowLabel} from './TableColumns';
import {AdjustableNumberDisplay,DateDisplay,NumberDisplay,RelationDisplay} from './TableDisplay';
import PersonPicker from './PersonPicker';
import {PROJECT_TYPE_COLUMN_ID} from './table-fields';
import {useWorkspaceRowDrag} from './useRowDrag';
import {confirmAction} from "./dialogs";
"use client";

import {Fragment,useEffect,useMemo,useRef,useState,type ReactNode,type FocusEvent as ReactFocusEvent,type KeyboardEvent as ReactKeyboardEvent} from "react";
import {taskProgressRollups} from "./task-progress";
import {Slider} from "antd";
import {ChevronRight,FolderKanban,MoreHorizontal,Plus,Search,Trash2,RotateCcw,Tag} from "lucide-react";
import {PRIORITY,PROJECT_STATUS,projectProgress,type Project,type Snapshot} from "./model";
import ProjectDraftRow,{type ProjectDraft} from "./ProjectDraftRow";
import DateRangeInput from "./DateRangeInput";
import ScheduleChart,{PlanningViewSwitch,usePlanningView} from './ScheduleChart';
import KanbanBoard from './KanbanBoard';
import {useDeadlineToday} from './TaskDeadline';
import "./project-table.css";
import "./beta4-toolbar.css";

type Field="name"|"code"|"status"|"ownerId"|"dates"|"budget"|"priority"|"description";
const labels:Record<Field,string>={name:"项目名称",code:"项目编号",status:"项目状态",ownerId:"项目负责人",dates:"项目周期",budget:"项目预算",priority:"项目优先级",description:"项目说明"};
type Props={allowAutoReset?:boolean;snapshot:Snapshot;busy:boolean;typeOnCreate?:boolean;initialCreate?:boolean;search:string;setSearch:(s:string)=>void;filter:string;setFilter:(s:string)=>void;act:(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;onView:(id:string)=>void;onEditingChange:(value:boolean)=>void;onOpenHistory?:(kind:'project')=>void};
type ProgressDraft={id:string;revision:number;value:number;initialValue:number};
const blank=(revision:number,anchorId=""):ProjectDraft=>({anchorId,...(anchorId?{afterProjectId:anchorId}:{}),revision,name:"",code:"",description:"",ownerId:"",memberIds:[],status:"planning",priority:"medium",startDate:"",dueDate:"",budget:"0"});
const fromProject=(p:Project,revision:number):ProjectDraft=>({id:p.id,anchorId:p.id,revision,name:p.name,code:p.code,description:p.description,ownerId:p.ownerId,memberIds:[...p.memberIds],status:p.status,priority:p.priority,startDate:p.startDate,dueDate:p.dueDate,budget:String(p.budget)});
const day=(s:string)=>s?new Date(`${s}T00:00:00`).toLocaleDateString("zh-CN",{year:"numeric",month:"numeric",day:"numeric"}):"";
const money=(n:number)=>new Intl.NumberFormat("zh-CN",{style:"currency",currency:"CNY"}).format(n);
export default function ProjectTable({allowAutoReset=false,snapshot,busy,typeOnCreate,initialCreate,search,setSearch,filter,setFilter,act,onView,onEditingChange,onOpenHistory}:Props){
  const {projects,people,tasks,procurements}=snapshot.data;
  const rollups=useMemo(()=>taskProgressRollups(tasks),[tasks]);
  const typeColumn=typeOnCreate?snapshot.data.tableFields?.projects?.columns.find(column=>column.id===PROJECT_TYPE_COLUMN_ID):undefined;
  const [draft,setDraft]=useState<ProjectDraft|null>(()=>initialCreate&&filter!=='deleted'?blank(snapshot.revision):null);
  const [field,setField]=useState<Field|null>(null),[saving,setSaving]=useState(false),[failed,setFailed]=useState(false);
  const [progressDraft,setProgressDraft]=useState<ProgressDraft|null>(null);
  const currentProgress=useRef<ProgressDraft|null>(null);
  const original=useRef<ProjectDraft|null>(draft),submitting=useRef(false),cancelled=useRef(false);
  const rowRef=useRef<HTMLTableRowElement>(null),detailsRef=useRef<HTMLTableRowElement>(null),formRef=useRef<HTMLFormElement>(null);
  const [menu,setMenu]=useState<{id:string;x:number;y:number}|null>(null);
  const menuRef=useRef<HTMLDivElement>(null);
  const editing=!!draft||!!progressDraft,deleted=filter==="deleted";
  const display=usePlanningView(),today=useDeadlineToday();
  const tableMode=display.mode==='table'||deleted;
  const dismiss=()=>{cancelled.current=true;setDraft(null);setField(null);};
  const persisted=useRowDraft('projects','all',{
    value:draft,field,original,discard:dismiss,canRestore:entry=>entry.field!=='progress'&&!entry.field.startsWith('custom:')&&!currentProgress.current,
    restore:(next,key)=>{display.switchView('table');cancelled.current=false;setFailed(false);setDraft(next);setField(key as Field|null);},
  });
  const progressBase=useRef<Project|undefined>(undefined);
  const holdProgress=(next:ProgressDraft|null)=>{currentProgress.current=next;setProgressDraft(next);};
  const persistedProgress=useDraftBinding<ProgressDraft>('projects','all',{
    matches:entry=>entry.field==='progress'&&!editing,
    restore:entry=>{
      display.switchView('table');
      progressBase.current=entry.base as Project|undefined;
      holdProgress(entry.value);
      trackProgress(entry.value);
    },
    discard:()=>{holdProgress(null);setFailed(false);},
  });
  const trackProgress=(value:ProgressDraft)=>persistedProgress.track({rowId:value.id,field:'progress',revision:value.revision,
    value,original:{...value,value:value.initialValue},base:progressBase.current});
  useDraftActivity(editing,onEditingChange);
  useEffect(()=>{
    if(!menu)return;
    const outside=(event:PointerEvent)=>{if(!menuRef.current?.contains(event.target as Node))setMenu(null);};
    const key=(event:KeyboardEvent)=>{if(event.key==="Escape")setMenu(null);};
    const close=()=>setMenu(null);
    document.addEventListener("pointerdown",outside);document.addEventListener("keydown",key);window.addEventListener("scroll",close,true);window.addEventListener("resize",close);
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    return()=>{document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",key);window.removeEventListener("scroll",close,true);window.removeEventListener("resize",close);};
  },[menu]);
  const query=search.trim().toLocaleLowerCase();
  const visible=projects.filter(p=>p.id===draft?.id||p.id===progressDraft?.id||((deleted?!!p.deletedAt:!p.archived&&!p.deletedAt)&&(deleted||filter==="all"||p.status===filter)&&(!query||referenceLabelText(`${p.name} ${p.code} ${p.description}`).toLocaleLowerCase().includes(query))));
  const sort=useWorkspaceRowDrag('projects',visible,snapshot.revision,act,busy||editing);
  const anchorVisible=!!draft?.anchorId&&visible.some(p=>p.id===draft.anchorId);
  const patch=(value:Partial<ProjectDraft>)=>setDraft(current=>current?{...current,...value}:current);
  const begin=(p?:Project,key?:Field)=>{
    if(editing||busy||deleted||p?.archived||p?.deletedAt)return;
    const next=p&&key?fromProject(p,snapshot.revision):blank(snapshot.revision,p?.id);
    original.current=structuredClone(next);persisted.start(next,key??null,key?p:undefined);
    cancelled.current=false;setFailed(false);setMenu(null);setDraft(next);setField(key||null);
  };
  const cancel=()=>{if(!submitting.current)persisted.cancel();};
  const previewProgress=(project:Project,value:number)=>{
    const pending=currentProgress.current;
    if(busy||draft||submitting.current||(pending&&pending.id!==project.id))return;
    setFailed(false);
    if(!pending)progressBase.current=project;
    const next={id:project.id,revision:pending?.revision??snapshot.revision,value,
      initialValue:pending?.initialValue??projectProgress(project,tasks,rollups)};
    trackProgress(next);holdProgress(next);
  };
  const saveProgress=async(project:Project,value:number)=>{
    const pending=currentProgress.current;
    if(!pending||pending.id!==project.id||busy||submitting.current)return;
    if(value===pending.initialValue){persistedProgress.cancel();return;}
    if(project.archived||project.deletedAt){setFailed(true);return;}
    trackProgress({...pending,value});
    setFailed(false);
    await runDraftSave(submitting,setSaving,async()=>{
      if(await act("set_project_progress",{id:project.id,progress:value},pending.revision)){persistedProgress.finish();holdProgress(null);}
      else {holdProgress({...pending,value});setFailed(true);}
    });
  };
  const restoreAutomaticProgress=async(project:Project)=>{
    if(!allowAutoReset||busy||editing||deleted||project.progress===undefined||project.archived||project.deletedAt)return;
    await runDraftSave(submitting,setSaving,async()=>{
      await act("set_project_progress",{id:project.id,progress:null},snapshot.revision);
    });
  };
  const save=async()=>{
    if(!draft||!draft.name.trim()||submitting.current||cancelled.current)return;
    if(JSON.stringify(draft)===JSON.stringify(original.current)){cancel();return;}
    const project=draft.id&&projects.find(project=>project.id===draft.id);
    if(draft.id&&(!project||project.archived||project.deletedAt)){setFailed(true);return;}
    const budget=parseAmount(draft.budget);
    if(budget===null)return;
    persisted.track(draft,field);
    setFailed(false);
    await runDraftSave(submitting,setSaving,async()=>{
      const {anchorId,revision,...payload}=draft;
      const ok=await act("save_project",{...payload,budget},revision);
      if(ok){persisted.finish();dismiss();}else setFailed(true);
    });
  };
  const schedule=(form:HTMLFormElement,contains:(node:Node|null)=>boolean,next:Node|null)=>
    requestSaveOnBlur(form,contains,next,()=>cancelled.current||submitting.current||busy,()=>{
      if(!draft||JSON.stringify(draft)!==JSON.stringify(original.current))return false;
      cancel();return true;
    });
  const cellBlur=(event:ReactFocusEvent<HTMLFormElement>)=>{const form=event.currentTarget;schedule(form,node=>form.contains(node),event.relatedTarget as Node|null);};
  const rowBlur=(event:ReactFocusEvent<HTMLTableRowElement>)=>{if(formRef.current)schedule(formRef.current,node=>!!node&&!!(rowRef.current?.contains(node)||detailsRef.current?.contains(node)),event.relatedTarget as Node|null);};
  const keyDown=(event:ReactKeyboardEvent<HTMLElement>)=>draftEditorKey(event,cancel,()=>
    (event.currentTarget instanceof HTMLFormElement?event.currentTarget:formRef.current)?.requestSubmit());
  const editor=()=>!draft||!field?null:<form className="tt-cell-editor" aria-label={`编辑${labels[field]}`} onBlur={cellBlur} onKeyDown={keyDown} onDoubleClick={e=>e.stopPropagation()} onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}}>
    <fieldset disabled={busy||saving}>
      {field==="name"&&<TaskTextInput className="tm-input" aria-label="项目名称" autoFocus required maxLength={120} value={draft.name} onValueChange={value=>patch({name:value})}/>}
      {field==="code"&&<input className="tm-input" aria-label="项目编号" autoFocus maxLength={40} value={draft.code} onChange={e=>patch({code:e.target.value})}/>}
      {field==="status"&&<select className="tm-select" aria-label="项目状态" autoFocus value={draft.status} onChange={e=>patch({status:e.target.value as Project["status"]})}>{Object.entries(PROJECT_STATUS).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>}
      {field==="ownerId"&&<PersonPicker label="项目负责人" people={people} autoOpen disabled={busy||saving} value={draft.ownerId} onChange={ownerId=>patch({ownerId})}/>}
      {field==="dates"&&<DateRangeInput label="选择项目起止日期" startDate={draft.startDate} dueDate={draft.dueDate} onChange={patch} autoOpen/>}
      {field==="budget"&&<NumberEditor className="tm-input" aria-label="项目预算" autoFocus value={draft.budget} onValueChange={budget=>patch({budget})}/>}
      {field==="priority"&&<select className="tm-select" aria-label="项目优先级" autoFocus value={draft.priority} onChange={e=>patch({priority:e.target.value as Project["priority"]})}>{Object.entries(PRIORITY).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>}
      {field==="description"&&<TaskTextArea className="tm-textarea" aria-label="项目说明" autoFocus maxLength={5000} value={draft.description} onValueChange={value=>patch({description:value})}/>}
    </fieldset>{remoteDraftChange(persisted.base.current,projects.find(project=>project.id===draft.id),field)&&<small role="status">团队已更新此字段，当前输入已保留</small>}<TableSaveStatus saving={busy || saving} failed={failed}/>
  </form>;
  const cell=(p:Project,key:Field,content:ReactNode)=>{
    const active=draft?.id===p.id&&field===key&&anchorVisible,editable=!p.archived&&!p.deletedAt&&!deleted;
    return <div {...cellAddress('projects',p.id,key)} className={`tt-editable-cell${active?" is-editing":""}`} data-click-edit={editable||undefined}
      role={!active&&editable?"button":undefined} tabIndex={!editing&&editable?0:undefined}
      aria-label={!active&&editable?`编辑${labels[key]}：${p.name}`:undefined}
      data-table-text-input={editable&&["name","code","description"].includes(key)||undefined}
      data-table-edit-immediate={editable&&(key==="ownerId"||key==="dates")||undefined}
      onClick={active||!editable?undefined:()=>begin(p,key)}
      onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==="Enter"||e.key==="F2")){e.preventDefault();begin(p,key);}}}>{active?editor():cellValue(content)}</div>;
  };
  const newRow=()=>draft&&!draft.id?<ProjectDraftRow draft={draft} people={people} data={snapshot.data} typeColumn={typeColumn}
    busy={busy||saving} failed={failed} rowRef={rowRef} detailsRef={detailsRef} formRef={formRef} onBlur={rowBlur} onKeyDown={keyDown}
    onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}} onPatch={patch}/>:null;
  const removeProject=async(p:Project)=>{
    if(editing||busy||p.archived||p.deletedAt)return;
    setMenu(null);const countTasks=tasks.filter(t=>t.projectId===p.id).length,countPurchases=procurements.filter(item=>item.projectId===p.id).length;
    if(!await confirmAction(`删除“${p.name}”？关联的${countTasks}条任务仍保留在任务跟踪中，可继续编辑并保留原项目关联；${countPurchases}项采购随项目隐藏，数据及历史保留。项目可在“已删除项目”中恢复。`))return;
    await act("delete_project",{id:p.id},snapshot.revision);
  };
  const progressCell=(p:Project)=>{
    const progressActive=progressDraft?.id===p.id;
    const percentage=progressActive?progressDraft.value:projectProgress(p,tasks,rollups);
    const editable=!busy&&!saving&&!deleted&&!p.archived&&!p.deletedAt&&!editing;
    return <td {...cellAddress('projects',p.id,'progress')} data-cell-editing={progressActive?'':undefined} className="tm-project-progress" data-progress-tone={tableProgressTone(percentage, deleted)}><AdjustableNumberDisplay label={`调整项目进度：${p.name}`} value={percentage} editable={editable} editing={progressActive}>
          <div className="pt-progress" onKeyDown={e=>{
            if(e.key==="Escape"&&progressActive&&!submitting.current){e.stopPropagation();persistedProgress.cancel();}
          }}>
            <Slider min={0} max={100} value={percentage} disabled={busy||saving||deleted||p.archived||!!p.deletedAt||(editing&&!progressActive)}
              ariaLabelForHandle={`项目进度：${p.name}`} ariaValueTextFormatterForHandle={value=>`${value}%`}
              tooltip={{formatter:null}} onChange={value=>previewProgress(p,value)} onChangeComplete={value=>void saveProgress(p,value)}/>
            <span className="pt-progress-value">{percentage}%</span>
    </div>{progressActive&&failed&&<small className="pt-progress-error" role="status">保存未成功，输入已保留</small>}</AdjustableNumberDisplay>
      <small className="tm-secondary" title={p.progress===undefined?"按未归档一级任务的进度取平均，子任务逐级汇总（含归档子项），已取消或删除的任务不计入":"由成员手动设置"}>{p.progress===undefined?"自动计算":"手动设置"}</small>
      {p.progress!==undefined&&editable&&<button type="button" className="tm-reset-progress" disabled={!allowAutoReset} title={allowAutoReset?"根据有效任务重新计算进度":"需连接使用 0.2.44-beta5 或更高版本的管理员"} onClick={()=>void restoreAutomaticProgress(p)}>恢复自动</button>}
    </td>;
  };
  const menuProject=menu?projects.find(p=>p.id===menu.id):undefined;
  const statusCell=(p:Project)=>cell(p,"status",<span className={`tm-badge ${tableStatusTone(p.status)}`}>{PROJECT_STATUS[p.status]}</span>);
  const ownerCell=(p:Project)=>cell(p,"ownerId",<RelationDisplay names={[people.find(x=>x.id===p.ownerId)?.name||'']}/>);
  const datesCell=(p:Project)=>cell(p,"dates",<DateDisplay start={p.startDate} value={p.dueDate}>{[day(p.startDate),day(p.dueDate)].filter(Boolean).join(" – ")}</DateDisplay>);
  const searchBox=<div className="tm-search"><Search size={15}/><TaskTextInput searchTasks className="tm-input" placeholder="搜索项目名称、编号" value={search} disabled={editing||busy} onValueChange={value=>setSearch(value)}/></div>;
  const toolbar=<div className="tt-toolbar">
    <div className="tm-filterbar">
      {!deleted&&<PlanningViewSwitch label="项目显示方式" mode={display.mode} disabled={busy||editing}
        onChange={next=>{setMenu(null);display.switchView(next);}}/>}
      <select className="tm-select" style={{width:150}} aria-label="项目状态筛选" value={filter} disabled={editing||busy}
        onChange={event=>{
          const next=event.target.value;
          if(next==='deleted'&&onOpenHistory){onOpenHistory('project');return;}
          if(next==='deleted')display.switchView('table');
          setFilter(next);
        }}>
        <option value="all">全部状态</option><option value="deleted">已删除项目</option>
        {Object.entries(PROJECT_STATUS).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select><span className="tm-secondary">共 {visible.length} 个项目</span>
    </div>
    {!deleted&&<div className="tt-toolbar-actions">
      <button className="tm-button primary" type="button" disabled={busy||editing}
        onClick={()=>{display.switchView('table');begin();}}><Plus size={14}/>新建项目</button>
    </div>}
  </div>;
  const projectCards=tableMode?[]:visible.map(project=>{
    const progress=projectProgress(project,tasks,rollups);
    const owner=people.find(person=>person.id===project.ownerId)?.name;
    const closed=project.status==='completed'||progress===100;
    return {id:project.id,title:project.name,startDate:project.startDate,dueDate:project.dueDate,status:project.status,
      context:project.code,ownerId:project.ownerId,owner,progress,closed,completed:closed,
      detail:[project.code,PROJECT_STATUS[project.status],owner].filter(Boolean).join(' · ')};
  });
  const alternate=tableMode?undefined:display.mode==='gantt'
    ?<ScheduleChart label="项目甘特图" entryLabel="项目" today={today} rows={projectCards} onSelect={display.showRow}/>
    :<KanbanBoard label="项目看板" scope={`${snapshot.viewer.userId||'local'}:projects`}
      columns={Object.entries(PROJECT_STATUS)} cards={projectCards} today={today} onSelect={display.showRow}/>;
  return <section ref={display.root} className="tt-wrap work-planning-table">
    {deleted&&<div className="tt-edit-hint">已删除项目的任务继续显示并可编辑，原项目关联保留。项目可恢复。</div>}
    {sort.status}<WorkspaceTable kind="projects" toolbar={toolbar} searchBox={searchBox} alternateBody={alternate} draftLayout={!!draft&&!draft.id} scrollRows settingsDisabled={busy||editing} className="tm-table tt-table pt-table"><tbody>
      {draft&&!draft.id&&!anchorVisible&&newRow()}
      {draft?.id&&field&&!anchorVisible&&<tr className="tt-editor"><FullWidthCell><strong>{draft.name} · {labels[field]}</strong>{editor()}</FullWidthCell></tr>}
      {visible.map(p=>{
        const purchaseCount=procurements.filter(x=>!x.archived&&x.projectId===p.id).length;
        return <Fragment key={p.id}><WorkspaceTableRow row={{id:p.id,label:p.name,readOnly:!!p.deletedAt||p.archived}} {...sort.rowProps(p.id)} tabIndex={-1} className={`tt-task-row ${sort.rowProps(p.id).className}`} onContextMenu={e=>{if(editing||busy||deleted||p.deletedAt)return;e.preventDefault();setMenu({id:p.id,x:e.clientX,y:e.clientY});}}>
          <td><div className="pt-name">{sort.handle(p.id)}<FolderKanban size={15}/><div className="pt-title">
            {cell(p,"name",p.name)}
            {(!p.deletedAt||p.code)&&cell(p,"code",<WorkspaceProjectCode><CellText className="pt-code" text={p.code}/></WorkspaceProjectCode>)}
          </div></div></td>
          <td className="tm-status-cell"><div className="pt-classification">{statusCell(p)}{cell(p,"priority",<span className="pt-priority">{PRIORITY[p.priority]}</span>)}</div></td><td>{ownerCell(p)}</td>
          {progressCell(p)}
          <td title="采购数量按关联记录自动统计"><NumberDisplay value={purchaseCount} unit="项">{purchaseCount} 项</NumberDisplay></td><td>{datesCell(p)}</td><td>{cell(p,"budget",<NumberDisplay value={p.budget}>{money(p.budget)}</NumberDisplay>)}</td><td>{cell(p,"description",p.description||"未填写")}</td>
          <td><div className="tt-actions">{p.deletedAt?<button className="tm-iconbtn" type="button" title="恢复项目" aria-label={`恢复已删除项目：${p.name}`} disabled={editing||busy} onClick={()=>void act("restore_project",{id:p.id},snapshot.revision)}><RotateCcw size={14}/></button>:<><button className="tm-iconbtn" type="button" aria-label={`查看项目详情：${p.name}`} title="查看项目详情" disabled={editing||busy} onClick={()=>onView(p.id)}><ChevronRight size={15}/></button><button className="tm-iconbtn" type="button" aria-label={`更多项目操作：${p.name}`} title="更多操作" disabled={editing||busy} aria-haspopup="menu" onClick={e=>{const rect=e.currentTarget.getBoundingClientRect();setMenu({id:p.id,x:rect.left,y:rect.bottom});}}><MoreHorizontal size={14}/></button><button className="tm-iconbtn" type="button" title="删除项目（可恢复）" aria-label={`删除项目：${p.name}`} disabled={editing||busy} onClick={()=>void removeProject(p)}><Trash2 size={14}/></button></>}</div></td>
        </WorkspaceTableRow>{draft&&!draft.id&&anchorVisible&&draft.anchorId===p.id&&newRow()}{!deleted&&!p.deletedAt&&<TableInsertRow disabled={busy||editing} label={`在“${p.name}”后添加项目`} onAdd={()=>begin(p)}/>}</Fragment>;
      })}
      {!visible.length&&!draft&&<tr><FullWidthCell className="tt-empty">{deleted?"已删除项目为空。":search?"没有匹配的项目。":"还没有项目，点击新建项目开始填写。"}</FullWidthCell></tr>}
    </tbody></WorkspaceTable>
    {menu&&menuProject&&!menuProject.deletedAt&&!deleted&&<div ref={menuRef} className="tt-context-menu" role="menu" style={{left:Math.max(8,Math.min(menu.x,window.innerWidth-216)),top:Math.max(8,Math.min(menu.y,window.innerHeight-184))}} onKeyDown={e=>{const buttons=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));const index=buttons.indexOf(document.activeElement as HTMLButtonElement);if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();buttons[(index+(e.key==="ArrowDown"?1:-1)+buttons.length)%buttons.length]?.focus();}}}>
      <button type="button" role="menuitem" onClick={()=>begin(menuProject)}><Plus size={14}/>{addTableRowLabel}</button>
      <button type="button" role="menuitem" onClick={()=>{setMenu(null);onView(menuProject.id);}}><ChevronRight size={14}/>查看项目详情</button>
      <button type="button" role="menuitem" onClick={()=>begin(menuProject,"code")}><Tag size={14}/>编辑项目编号</button>
      <button type="button" role="menuitem" className="danger" onClick={()=>void removeProject(menuProject)}><Trash2 size={14}/>删除项目（可恢复）</button>
    </div>}
  </section>;
}
