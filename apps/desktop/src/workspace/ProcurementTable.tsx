import {TaskTextInput,TaskTextArea} from './TaskReferenceText';
import {draftEditorKey,requestSaveOnBlur,runDraftSave,useDraftActivity} from './shared-draft';
import NumberEditor,{parseAmount} from './NumberEditor';
import {Fragment,useEffect,useId,useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode,type FocusEvent,type KeyboardEvent} from "react";
import {cellAddress,remoteDraftChange,useDraftBinding} from './draft-session';
import {Archive,ChevronDown,ChevronRight,MessageSquare,Plus,Search,Trash2} from "lucide-react";
import {CellText,cellValue} from "./TableTextPreview";
import TableSaveStatus from "./TableSaveStatus";
import {tableStatusTone} from "./table-status";
import WorkspaceTable,{WorkspaceTableDraftCells,WorkspaceTableRow,FullWidthCell,TableInsertRow} from "./TableColumns";
import {DateDisplay,NumberDisplay,RelationDisplay} from './TableDisplay';
import PersonPicker from "./PersonPicker";
import {confirmAction} from "./dialogs";
import {DEFAULT_STEPS,type Procurement,type ProcurementStep,type Snapshot} from "./model";
import {useRowDrag} from "./useRowDrag";
import ScheduleChart,{PlanningViewSwitch,usePlanningView,type ScheduleRow} from './ScheduleChart';
import KanbanBoard from './KanbanBoard';
import TaskDeadline,{useDeadlineToday} from './TaskDeadline';

type PurchaseFields = Pick<Procurement,"title"|"projectId"|"status"|"ownerId"|"amount"|"dueDate"|"supplier"|"description">;
type Purchase = PurchaseFields & {id?:string;steps:ProcurementStep[]};
type PurchaseDraft = Omit<Purchase,"amount"> & {amount:string};
type StepField = Exclude<keyof ProcurementStep,"id">;
type Edit =
  | {kind:"purchase";field:Exclude<keyof PurchaseFields,"projectId">}
  | {kind:"step";id:string;field:StepField}
  | {kind:"new-purchase";atEnd?:boolean;afterPurchaseId?:string}
  | {kind:"new-step";id:string;afterStepId?:string};
type Draft = {purchase:PurchaseDraft;edit:Edit;revision:number};
type Props = {initialDate?:string;
  snapshot:Snapshot;busy:boolean;search:string;setSearch:(value:string)=>void;filter:string;setFilter:(value:string)=>void;
  act:(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;
  onEditingChange:(editing:boolean)=>void;onUpdate:(id:string)=>void;onArchive:(id:string)=>void;scopeProjectId?:string;focusPurchaseId?:string;insertAtSupported?:boolean;
};

const labels = {title:"采购事项",projectId:"所属项目",status:"采购状态",ownerId:"采购负责人",amount:"采购金额",dueDate:"采购截止日期",supplier:"采购供应商",description:"采购说明"};
const stepLabels = {name:"节点名称",status:"节点状态",ownerId:"节点负责人",dueDate:"节点截止日期",note:"节点执行情况"};
const statuses = {active:"进行中",completed:"已完成",cancelled:"已取消"};
const stepStatuses = {pending:"待处理",in_progress:"进行中",done:"已完成"};
const stepKey = (purchaseId:string,stepId:string) => `${purchaseId}/${stepId}`;
const childIndent = {"--tt-depth":1} as CSSProperties;
const date = (value:string) => value ? new Date(`${value}T00:00:00`).toLocaleDateString("zh-CN",{year:"numeric",month:"numeric",day:"numeric"}) : "";
const money = new Intl.NumberFormat("zh-CN",{style:"currency",currency:"CNY"});
const newStep = (name:string):ProcurementStep => ({id:crypto.randomUUID(),name,ownerId:"",status:"pending",dueDate:"",note:""});

function purchasePayload({id,projectId,title,description,ownerId,supplier,amount,dueDate,status,steps}:Procurement):Purchase {
  return {id,projectId,title,description,ownerId,supplier,amount,dueDate,status,steps};
}

export default function ProcurementTable({initialDate,snapshot,busy,search,setSearch,filter,setFilter,act,onEditingChange,onUpdate,onArchive,scopeProjectId,focusPurchaseId,insertAtSupported}:Props) {
  const {procurements,projects:allProjects,people} = snapshot.data;
  const projects = allProjects.filter(project => !project.deletedAt);
  const projectById = new Map(projects.map(project => [project.id,project]));
  const peopleById = new Map(people.map(person => [person.id,person.name]));
  const scopeProject = scopeProjectId ? projectById.get(scopeProjectId) : undefined;
  const scopeReadOnly = !!scopeProjectId && (!scopeProject || scopeProject.archived);
  const [draft,setDraft] = useState<Draft|null>(null);
  const [saving,setSaving] = useState(false);
  const [failed,setFailed] = useState(false);
  const [collapsed,setCollapsed] = useState<Set<string>>(() => new Set());
  const [menu,setMenu] = useState<{id:string;x:number;y:number}|null>(null);
  const original = useRef<PurchaseDraft|null>(null);
  const base = useRef<Procurement|undefined>(undefined);
  const submitting = useRef(false);
  const cancelled = useRef(false);
  const rowRef = useRef<HTMLTableRowElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const formId = useId();
  const editing = !!draft;
  const locked = busy || saving;
  const display=usePlanningView('table',focusPurchaseId),today=useDeadlineToday();
  const dismiss=()=>{cancelled.current=true;setDraft(null);};
  const persisted=useDraftBinding<Draft>('procurements',scopeProjectId?`project:${scopeProjectId}`:'all',{
    matches:entry=>!draft&&!scopeReadOnly&&!entry.field.startsWith('custom:'),
    restore:entry=>{
      base.current=entry.base as Procurement|undefined;
      original.current=entry.original.purchase;
      cancelled.current=false;setFailed(false);
      display.switchView('table');
      setDraft(entry.value);
    },
    discard:dismiss,
  });
  const track=(value:Draft)=>{
    const {purchase,edit,revision}=value;
    if(original.current)persisted.track({rowId:purchase.id,childId:'id'in edit?edit.id:undefined,
      field:'field'in edit?edit.field:edit.kind==='new-step'?'__new_step__':'__new__',revision,
      original:{purchase:original.current,edit,revision},value,base:base.current});
  };
  useLayoutEffect(()=>{if(draft)track(draft);});
  const editable = (purchase:Procurement) => {
    const project = projectById.get(purchase.projectId);
    return !!project && !scopeReadOnly && !project.archived && !purchase.archived;
  };

  useDraftActivity(editing,onEditingChange);
  useEffect(() => {if(editing)rowRef.current?.scrollIntoView({block:"nearest"});},[editing]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const outside = (event:PointerEvent) => {if (!menuRef.current?.contains(event.target as Node)) close();};
    const key = (event:globalThis.KeyboardEvent) => {if (event.key === "Escape") close();};
    document.addEventListener("pointerdown",outside);
    document.addEventListener("keydown",key);
    window.addEventListener("scroll",close,true);
    window.addEventListener("resize",close);
    menuRef.current?.querySelector("button")?.focus();
    return () => {
      document.removeEventListener("pointerdown",outside);
      document.removeEventListener("keydown",key);
      window.removeEventListener("scroll",close,true);
      window.removeEventListener("resize",close);
    };
  },[menu]);

  const uncollapse = (id:string) => setCollapsed(current => {
    if (!current.has(id)) return current;
    const next = new Set(current);
    next.delete(id);
    return next;
  });
  const toggle = (id:string) => setCollapsed(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const begin = (edit:Edit,purchase?:Procurement,addedStep?:ProcurementStep,date="") => {
    if (editing || locked || scopeReadOnly || (purchase && !editable(purchase))) return;
    const next:PurchaseDraft = purchase ? {...purchasePayload(purchase),amount:String(purchase.amount)} : {
      projectId:scopeProjectId || (edit.kind==="new-purchase"?procurements.find(item=>item.id===edit.afterPurchaseId)?.projectId:"") || "",title:"",description:"",ownerId:"",supplier:"",amount:"0",dueDate:date,
      status:"active" as const,steps:DEFAULT_STEPS.map(newStep),
    };
    original.current = structuredClone(next);
    base.current=purchase;
    cancelled.current = false;
    setFailed(false);
    setMenu(null);
    if(addedStep&&edit.kind==="new-step"){
      const index=edit.afterStepId?next.steps.findIndex(step=>step.id===edit.afterStepId)+1:next.steps.length;
      setDraft({purchase:{...next,steps:[...next.steps.slice(0,index),addedStep,...next.steps.slice(index)]},edit,revision:snapshot.revision});
    }else setDraft({purchase:next,edit,revision:snapshot.revision});
  };
  useEffect(()=>{if(initialDate)begin({kind:"new-purchase"},undefined,undefined,initialDate);},[]);
  const canAddStep = (purchase:Procurement) => editable(purchase) && purchase.steps.length < 30;
  const addStep = (purchase:Procurement,afterStepId?:string) => {
    if (editing || locked || !canAddStep(purchase)) return;
    const step = newStep("");
    uncollapse(purchase.id);
    begin({kind:"new-step",id:step.id,afterStepId},purchase,step);
  };
  const patch = (value:Partial<PurchaseDraft>) => setDraft(current =>
    current ? {...current,purchase:{...current.purchase,...value}} : current
  );
  const patchStep = (id:string,value:Partial<ProcurementStep>) => setDraft(current => current ? {
    ...current,purchase:{...current.purchase,steps:current.purchase.steps.map(step => step.id===id ? {...step,...value} : step)},
  } : current);
  const cancel = () => {
    if (!submitting.current) persisted.cancel();
  };
  const unchanged = () => !!draft && JSON.stringify(draft.purchase) === JSON.stringify(original.current);
  const saveDraft = async () => {
    if (!draft || locked || submitting.current || cancelled.current) return;
    const {purchase,revision,edit} = draft;
    if (!purchase.title.trim() || !purchase.projectId || purchase.steps.some(step => !step.name.trim())) return;
    if (unchanged()) {cancel();return;}
    const target=purchase.id&&procurements.find(item=>item.id===purchase.id);
    if(purchase.id&&(!target||!editable(target)||edit.kind==='step'&&!target.steps.some(step=>step.id===edit.id))){setFailed(true);return;}
    const amount=parseAmount(purchase.amount);
    if(amount===null)return;
    track(draft);
    setFailed(false);
    await runDraftSave(submitting,setSaving,async()=>{
      const ok = await act("save_procurement",edit.kind==="new-purchase"&&edit.afterPurchaseId
        ? {...purchase,amount,afterProcurementId:edit.afterPurchaseId}:{...purchase,amount},revision);
      if (ok) {persisted.finish();dismiss();}
      else setFailed(true);
    });
  };
  const removeStep = async (purchase:Procurement,step:ProcurementStep) => {
    if (editing || locked || !editable(purchase) || purchase.steps.length <= 1) return;
    if (!await confirmAction(`删除“${purchase.title}”中的节点“${step.name}”？`)) return;
    await act("save_procurement",{...purchasePayload(purchase),steps:purchase.steps.filter(item => item.id !== step.id)},snapshot.revision);
  };

  const schedule = (form:HTMLFormElement,contains:(node:Node|null)=>boolean,next:Node|null) =>
    requestSaveOnBlur(form,contains,next,()=>cancelled.current||submitting.current||locked,()=>{
      if(!unchanged())return false;
      cancel();return true;
    });
  const cellBlur = ({currentTarget,relatedTarget}:FocusEvent<HTMLFormElement>) =>
    schedule(currentTarget,node => currentTarget.contains(node),relatedTarget);
  const rowBlur = ({relatedTarget}:FocusEvent<HTMLTableRowElement>) => {
    if (formRef.current) schedule(formRef.current,node => !!rowRef.current?.contains(node),relatedTarget);
  };
  const keyDown = (event:KeyboardEvent<HTMLElement>) => draftEditorKey(event,cancel,()=>
    (event.currentTarget instanceof HTMLFormElement?event.currentTarget:formRef.current)?.requestSubmit());
  const saveState = <TableSaveStatus saving={locked} failed={failed}/>;
  const statusOptions = (options:Record<string,string>) => Object.entries(options).map(([value,label]) => <option key={value} value={value}>{label}</option>);
  const purchaseControl = (purchase:PurchaseDraft,key:keyof PurchaseFields,form?:string) => {
    const props = {form,disabled:locked,autoFocus:!form || key==="title", "aria-label":labels[key]};
    switch (key) {
      case "title": return <TaskTextInput {...props} className="tm-input" required maxLength={120} value={purchase.title} placeholder="输入采购事项…" onValueChange={value=>patch({title:value})}/>;
      case "projectId": return <select {...props} className="tm-select" required value={purchase.projectId} onChange={event=>patch({projectId:event.target.value})}>
        <option value="">选择项目</option>{projects.filter(project=>!project.archived && (!scopeProjectId || project.id===scopeProjectId)).map(project=>
          <option key={project.id} value={project.id}>{project.code ? `${project.code} · ` : ""}{project.name}</option>)}
      </select>;
      case "ownerId": return <PersonPicker label={labels.ownerId} people={people} autoOpen={!form} disabled={locked} value={purchase.ownerId} onChange={ownerId=>patch({ownerId})}/>;
      case "status": return <select {...props} className="tm-select" value={purchase.status} onChange={event=>patch({status:event.target.value as Procurement["status"]})}>{statusOptions(statuses)}</select>;
      case "amount": return <NumberEditor {...props} className="tm-input" value={purchase.amount} onValueChange={amount=>patch({amount})}/>;
      case "dueDate": return <input {...props} className="tm-input" type="date" value={purchase.dueDate} onChange={event=>patch({dueDate:event.target.value})}/>;
      case "supplier": return <TaskTextInput {...props} className="tm-input" maxLength={200} value={purchase.supplier} onValueChange={value=>patch({supplier:value})}/>;
      case "description": return <TaskTextArea {...props} className="tm-textarea" rows={2} maxLength={5000} value={purchase.description} onValueChange={value=>patch({description:value})}/>;
    }
  };
  const stepControl = (step:ProcurementStep,key:StepField,form?:string) => {
    const props = {form,disabled:locked,autoFocus:!form || key==="name","aria-label":stepLabels[key]};
    switch (key) {
      case "name": return <TaskTextInput {...props} className="tm-input" required maxLength={120} value={step.name} placeholder="输入节点名称…" onValueChange={value=>patchStep(step.id,{name:value})}/>;
      case "ownerId": return <PersonPicker label={stepLabels.ownerId} people={people} autoOpen={!form} disabled={locked} value={step.ownerId} onChange={ownerId=>patchStep(step.id,{ownerId})}/>;
      case "status": return <select {...props} className="tm-select" value={step.status} onChange={event=>patchStep(step.id,{status:event.target.value as ProcurementStep["status"]})}>{statusOptions(stepStatuses)}</select>;
      case "dueDate": return <input {...props} className="tm-input" type="date" value={step.dueDate} onChange={event=>patchStep(step.id,{dueDate:event.target.value})}/>;
      case "note": return <TaskTextArea {...props} className="tm-textarea" rows={2} maxLength={2000} value={step.note} onValueChange={value=>patchStep(step.id,{note:value})}/>;
    }
  };
  const cell = (purchase:Procurement,edit:Extract<Edit,{kind:"purchase"|"step"}>,content:ReactNode) => {
    const active = draft?.purchase.id===purchase.id && (edit.kind==="purchase"
      ? draft.edit.kind==="purchase" && draft.edit.field===edit.field
      : draft.edit.kind==="step" && draft.edit.id===edit.id && draft.edit.field===edit.field);
    const step = edit.kind==="step" ? (active ? draft.purchase.steps : purchase.steps).find(item=>item.id===edit.id) : undefined;
    const label = edit.kind==="purchase" ? labels[edit.field] : stepLabels[edit.field];
    const allowed = editable(purchase);
    return <div {...cellAddress('procurements',purchase.id,edit.field,edit.kind==='step'?edit.id:undefined)} className={`tt-editable-cell${active?" is-editing":""}`} role={allowed && !active ? "button" : undefined}
      data-table-text-input={allowed&&["title","supplier","description","name","note"].includes(edit.field)||undefined}
      data-table-edit-immediate={allowed&&edit.field==="ownerId"||undefined}
      tabIndex={allowed && !editing ? 0 : undefined} title={allowed && !active ? `双击编辑${label}` : undefined}
      aria-label={allowed && !active ? `编辑${label}：${step?.name || purchase.title}` : undefined}
      onDoubleClick={event=>{event.stopPropagation();begin(edit,purchase);}}
      onKeyDown={event=>{if(event.target===event.currentTarget && (event.key==="F2" || event.key==="Enter")){event.preventDefault();begin(edit,purchase);}}}>
      {active ? <form className="tt-cell-editor" aria-label={`编辑${label}`} onBlur={cellBlur} onKeyDown={keyDown} onSubmit={event=>{event.preventDefault();void saveDraft();}}>
        <fieldset disabled={locked}>{edit.kind==="purchase" ? purchaseControl(draft.purchase,edit.field) : step && stepControl(step,edit.field)}</fieldset>
        {remoteDraftChange(base.current,procurements.find(item=>item.id===purchase.id),edit.field,edit.kind==='step'?edit.id:undefined)&&<small role="status">团队已更新此字段，当前输入已保留</small>}
        {saveState}
      </form> : cellValue(content)}
    </div>;
  };
  const draftForm = <form id={formId} ref={formRef} aria-label="采购自动保存" onSubmit={event=>{event.preventDefault();void saveDraft();}}>{saveState}</form>;

  const query = search.trim().toLocaleLowerCase();
  const editedPurchase=draft?.purchase.id&&procurements.find(item=>item.id===draft.purchase.id);
  const heldPurchase=base.current&&draft?.purchase.id?editedPurchase||base.current:undefined;
  const livePurchases=heldPurchase&&!editedPurchase?[...procurements,heldPurchase]:procurements;
  const visible = livePurchases.filter(purchase => purchase.id===draft?.purchase.id||!purchase.archived && projectById.has(purchase.projectId) &&
    (!scopeProjectId || purchase.projectId===scopeProjectId) && (purchase.id===draft?.purchase.id ||
      ((filter==="all" || filter===purchase.status) && (!query ||
        [purchase.title,purchase.supplier,purchase.description,projectById.get(purchase.projectId)?.name,
          ...purchase.steps.flatMap(step=>[step.name,step.note,peopleById.get(step.ownerId)])].join(" ").toLocaleLowerCase().includes(query)))));
  const expanded = (id:string) => !collapsed.has(id) || !!query || draft?.purchase.id===id&&draft.edit.kind!=='purchase';
  const sortable = visible.filter(editable);
  const sortablePurchases = new Set(sortable.map(purchase=>purchase.id));
  const stepsByKey = new Map(sortable.filter(purchase=>expanded(purchase.id)).flatMap(purchase =>
    purchase.steps.map(step=>[stepKey(purchase.id,step.id),{purchase,step}] as const)
  ));
  const sort = useRowDrag({
    rows:[
      ...sortable.map(purchase=>({id:purchase.id,label:purchase.title,group:"purchases"})),
      ...Array.from(stepsByKey,([id,{purchase,step}])=>({id,label:step.name,group:purchase.id})),
    ],
    revision:snapshot.revision,
    disabled:locked || editing,
    onMove:(id,targetId,placement,revision)=>{
      const from = stepsByKey.get(id);
      if (!from) return sortablePurchases.has(id) && sortablePurchases.has(targetId)
        ? act("reorder_rows",{kind:"procurements",id,targetId,placement},revision) : Promise.resolve(false);
      const target = stepsByKey.get(targetId);
      if (!target || target.purchase.id!==from.purchase.id) return Promise.resolve(false);
      const steps = from.purchase.steps.filter(step=>step.id!==from.step.id);
      const index = steps.findIndex(step=>step.id===target.step.id);
      steps.splice(index+(placement==="after"?1:0),0,from.step);
      return act("save_procurement",{...purchasePayload(from.purchase),steps},revision);
    },
  });
  const menuItem = menu ? visible.find(purchase=>purchase.id===menu.id) : undefined;
  const statusBadge = (label:string,style="") => <span className={`tm-badge ${style}`}>{label}</span>;
  const note = (text:string) => <CellText text={text}/>;
  const scheduleRows=():ScheduleRow[]=>visible.flatMap(purchase=>{
    const completed=purchase.steps.filter(step=>step.status==='done').length;
    return [
      {id:purchase.id,title:purchase.title,dueDate:purchase.dueDate,completed:purchase.status==='completed',cancelled:purchase.status==='cancelled',
        progress:purchase.steps.length?Math.round(completed*100/purchase.steps.length):undefined,
        detail:[projectById.get(purchase.projectId)?.name,statuses[purchase.status],peopleById.get(purchase.ownerId)].filter(Boolean).join(' · ')},
      ...purchase.steps.map(step=>({id:stepKey(purchase.id,step.id),title:step.name,dueDate:step.dueDate,depth:1,
        completed:step.status==='done'||purchase.status==='completed',cancelled:purchase.status==='cancelled',
        detail:[purchase.title,stepStatuses[step.status],peopleById.get(step.ownerId)].filter(Boolean).join(' · ')})),
    ];
  });
  const openScheduleRow=(id:string)=>{
    const parent=visible.find(item=>item.steps.some(step=>stepKey(item.id,step.id)===id));
    if(parent)uncollapse(parent.id);
    display.showRow(id);
  };

  const searchBox=<div className="tm-search"><Search size={15}/><TaskTextInput searchTasks className="tm-input" placeholder="搜索采购、节点、供应商或项目" disabled={editing||locked} value={search} onValueChange={value=>setSearch(value)}/></div>;
  const toolbar=<div className="tt-toolbar">
      <div className="tm-filterbar">
        <PlanningViewSwitch label="采购显示方式" mode={display.mode} disabled={locked||editing}
          onChange={next=>{setMenu(null);display.switchView(next);}}/>
        <select className="tm-select" style={{width:140}} aria-label="采购状态筛选" disabled={editing||locked} value={filter} onChange={event=>setFilter(event.target.value)}>
          <option value="all">全部状态</option>{statusOptions(statuses)}
        </select>
        <span className="tm-secondary">共 {visible.length} 项采购</span>
      </div>
      {display.mode==='table'&&<button className="tm-button primary" type="button" disabled={locked || editing || scopeReadOnly} onClick={()=>begin({kind:"new-purchase"})}><Plus size={14}/>新建采购</button>}
    </div>;
  const alternate=display.mode==='gantt'
    ?<ScheduleChart label="采购甘特图" entryLabel="采购事项 / 节点" rows={scheduleRows()} today={today} onSelect={openScheduleRow}/>
    :display.mode==='kanban'?<KanbanBoard label="采购看板" scope={`${snapshot.viewer.userId||'local'}:procurements:${scopeProjectId||'all'}`}
      groupByProject={!scopeProjectId} columns={Object.entries(statuses)} today={today} onSelect={display.showRow}
      cards={visible.map(purchase=>{
        const completed=purchase.steps.filter(step=>step.status==='done').length;
        const project=projectById.get(purchase.projectId);
        return {id:purchase.id,title:purchase.title,status:purchase.status,ownerId:purchase.ownerId,owner:peopleById.get(purchase.ownerId),dueDate:purchase.dueDate,
          projectId:purchase.projectId,projectLabel:[project?.name,project?.code].filter(Boolean).join(' · '),
          context:[scopeProjectId?'':project?.name,`${completed}/${purchase.steps.length} 个节点已完成`].filter(Boolean).join(' · '),
          closed:purchase.status!=='active'};
      })}/>:undefined;
  const newPurchaseRow=draft?.edit.kind==="new-purchase"&&<tr ref={rowRef} className="tt-draft-row" aria-label="新采购输入行" onBlur={rowBlur} onKeyDown={keyDown}>
    <WorkspaceTableDraftCells>
    {(["title","projectId","status","ownerId","amount","dueDate","supplier","description"] as const).map(key=><td key={key}>{purchaseControl(draft.purchase,key,formId)}</td>)}
    <td>{draftForm}</td>
    </WorkspaceTableDraftCells>
  </tr>;
  const draftAtEnd=draft?.edit.kind==="new-purchase"&&draft.edit.atEnd;
  const draftAfterPurchase=draft?.edit.kind==="new-purchase"?draft.edit.afterPurchaseId:undefined;
  return <section ref={display.root} className="tt-wrap">
    {sort.status}
    <WorkspaceTable kind="procurements" toolbar={toolbar} searchBox={searchBox} draftLayout={draft?.edit.kind==='new-purchase'?true:draft?.edit.kind==='new-step'?'child':undefined} scope={scopeProjectId?'project-procurements':'procurements'} scrollRows
      settingsDisabled={locked||editing} className="tm-table tt-table procurement-table"
      alternateBody={alternate}>
      <tbody>
        {!draftAtEnd&&!draftAfterPurchase&&newPurchaseRow}
        {visible.map((purchase,index)=>{
          const canEdit = editable(purchase);
          const isExpanded = expanded(purchase.id);
          const completed = purchase.steps.filter(step=>step.status==="done").length;
          const current = purchase.steps.find(step=>step.status!=="done")?.name;
          const rowProps = sort.rowProps(purchase.id);
          const edit = draft?.edit;
          const editingChild=edit?.kind==='step'&&draft?.purchase.id===purchase.id?edit.id:undefined;
          const childRows=[...purchase.steps];
          const originalChildIndex=base.current?.steps.findIndex(step=>step.id===editingChild)??-1;
          if(editingChild&&originalChildIndex>=0&&!childRows.some(step=>step.id===editingChild)){
            const missing=base.current?.steps[originalChildIndex];
            if(missing)childRows.splice(originalChildIndex,0,missing);
          }
          const newStepEdit=edit?.kind==="new-step"&&draft?.purchase.id===purchase.id?edit:undefined;
          const newChild=newStepEdit?draft?.purchase.steps.find(step=>step.id===newStepEdit.id):undefined;
          const newChildRow=newChild&&<tr ref={rowRef} className="tt-draft-row" data-level={2} aria-label="新采购节点输入行" onBlur={rowBlur} onKeyDown={keyDown}>
            <WorkspaceTableDraftCells>
            <td><div className="tt-title-cell tt-tree-title" style={childIndent}><span className="tt-draft-marker" aria-hidden="true">＋</span>
              <div className="tt-editable-cell">{stepControl(newChild,"name",formId)}</div></div></td>
            <td></td><td>{stepControl(newChild,"status",formId)}</td><td>{stepControl(newChild,"ownerId",formId)}</td><td></td>
            <td>{stepControl(newChild,"dueDate",formId)}</td><td></td><td>{stepControl(newChild,"note",formId)}</td><td>{draftForm}</td>
            </WorkspaceTableDraftCells>
          </tr>;
          const field = (key:Exclude<keyof PurchaseFields,"projectId">,value:ReactNode) => cell(purchase,{kind:"purchase",field:key},value);
          return <Fragment key={purchase.id}>
            <WorkspaceTableRow row={{id:purchase.id,label:purchase.title,readOnly:!canEdit}} {...rowProps} tabIndex={-1} className={`tt-task-row tt-tree-row ${rowProps.className}`} data-level={1} onContextMenu={event=>{
              if (editing || locked || !canAddStep(purchase)) return;
              event.preventDefault();
              setMenu({id:purchase.id,x:event.clientX,y:event.clientY});
            }}>
              <td><div className="tt-title-cell tt-tree-title" style={{"--tt-depth":0} as CSSProperties}>
                {canEdit && sort.handle(purchase.id)}
                <button className="tt-expand" type="button" aria-label={`${isExpanded?"收起":"展开"}采购节点：${purchase.title}`} aria-expanded={isExpanded}
                  disabled={editing || locked || !purchase.steps.length} onClick={()=>toggle(purchase.id)}>{isExpanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}</button>
                {field("title",<CellText className="tt-title" text={purchase.title}/>)}
                {canAddStep(purchase) && <span className="tt-title-tools"><button className="tt-inline-plus" type="button" title="添加采购节点"
                  aria-label={`添加采购节点：${purchase.title}`} disabled={locked || editing} onClick={()=>addStep(purchase)}><Plus size={13}/></button></span>}
              </div></td>
              <td><RelationDisplay names={[projectById.get(purchase.projectId)?.name||'']}/></td>
              <td className="procurement-status-cell">{field("status",<>{statusBadge(statuses[purchase.status],tableStatusTone(purchase.status))}
                <div className="tm-secondary" title={current ? `当前节点：${current}` : "全部节点已完成"}>{completed}/{purchase.steps.length}</div></>)}</td>
              <td>{field("ownerId",<RelationDisplay names={[peopleById.get(purchase.ownerId)||'']}/>)}</td>
              <td>{field("amount",<NumberDisplay value={purchase.amount}>{money.format(purchase.amount)}</NumberDisplay>)}</td>
              <td className="procurement-date-cell">{field("dueDate",<DateDisplay value={purchase.dueDate}
                relative={<TaskDeadline today={today} task={{dueDate:purchase.dueDate,status:purchase.status==='completed'?'done':purchase.status==='cancelled'?'cancelled':'in_progress'}}/>}>{date(purchase.dueDate)}</DateDisplay>)}</td>
              <td>{field("supplier",purchase.supplier)}</td>
              <td className="tt-execution-cell">{field("description",note(purchase.description))}</td>
              <td><div className="tt-actions">
                <button className="tm-iconbtn" type="button" aria-label={`采购动态：${purchase.title}`} title="查看跟踪记录 / 添加动态" disabled={editing || locked || !canEdit} onClick={()=>onUpdate(purchase.id)}><MessageSquare size={14}/></button>
                {purchase.status!=="active" && <button className="tm-iconbtn" type="button" aria-label={`归档采购：${purchase.title}`} title="归档采购" disabled={editing || locked || !canEdit} onClick={()=>onArchive(purchase.id)}><Archive size={14}/></button>}
              </div></td>
            </WorkspaceTableRow>
            {isExpanded && childRows.map(step=>{
              const key = stepKey(purchase.id,step.id);
              const props = sort.rowProps(key);
              const stepField = (field:StepField,value:ReactNode) => cell(purchase,{kind:"step",id:step.id,field},value);
              return <Fragment key={key}><WorkspaceTableRow row={{id:purchase.id,childId:step.id,label:step.name,readOnly:!canEdit}} {...props} tabIndex={-1} className={`tt-task-row tt-tree-row procurement-step-row ${props.className}`}
                data-level={2} data-procurement-id={purchase.id} data-step-id={step.id}>
                <td><div className="tt-title-cell tt-tree-title" style={childIndent}>
                  {canEdit && sort.handle(key)}
                  <span className="tt-expand tt-tree-leaf" aria-hidden="true"><span/></span>
                  {stepField("name",<CellText className="tt-title" text={step.name}/>)}
                </div></td>
                <td></td><td className="procurement-status-cell">{stepField("status",statusBadge(stepStatuses[step.status],tableStatusTone(step.status)))}</td>
                <td>{stepField("ownerId",<RelationDisplay names={[peopleById.get(step.ownerId)||'']}/>)}</td><td></td>
                <td className="procurement-date-cell">{stepField("dueDate",<DateDisplay value={step.dueDate}
                  relative={<TaskDeadline today={today} task={{dueDate:step.dueDate,status:step.status==='done'?'done':'in_progress'}}/>}>{date(step.dueDate)}</DateDisplay>)}</td><td></td>
                <td className="tt-execution-cell">{stepField("note",note(step.note))}</td>
                <td><div className="tt-actions">
                  {canEdit && <button type="button" className="tm-iconbtn" title={purchase.steps.length<=1?"至少保留一个采购节点":"删除采购节点"}
                    aria-label={`删除采购节点：${step.name}`} disabled={locked || editing || purchase.steps.length<=1} onClick={()=>void removeStep(purchase,step)}><Trash2 size={14}/></button>}
                </div></td>
              </WorkspaceTableRow>
                {newStepEdit?.afterStepId===step.id?newChildRow:!editing&&canAddStep(purchase)&&
                  <TableInsertRow indent={14} label={`在“${step.name}”后添加采购节点`} disabled={locked} onAdd={()=>addStep(purchase,step.id)}/>}
              </Fragment>;
            })}
            {(!newStepEdit?.afterStepId||!childRows.some(step=>step.id===newStepEdit.afterStepId))&&newChildRow}
            {draftAfterPurchase===purchase.id?newPurchaseRow:insertAtSupported&&!editing&&canEdit&&index<visible.length-1&&
              <TableInsertRow label={`在“${purchase.title}”后添加采购事项`} disabled={locked}
                onAdd={()=>begin({kind:"new-purchase",afterPurchaseId:purchase.id})}/>}
          </Fragment>;
        })}
        {!visible.length && !draft && <tr><FullWidthCell className="tt-empty">暂无匹配的采购事项。</FullWidthCell></tr>}
        {(draftAtEnd||draftAfterPurchase&&!visible.some(purchase=>purchase.id===draftAfterPurchase))&&newPurchaseRow}
      </tbody>
      {!editing&&!scopeReadOnly&&<tfoot><TableInsertRow disabled={locked} label="添加一行采购事项" onAdd={()=>begin({kind:"new-purchase",atEnd:true})}/></tfoot>}
    </WorkspaceTable>
    {menu && menuItem && <div ref={menuRef} className="tt-context-menu" role="menu"
      style={{left:Math.max(8,Math.min(menu.x,window.innerWidth-216)),top:Math.max(8,Math.min(menu.y,window.innerHeight-70))}}>
      <button type="button" role="menuitem" onClick={()=>addStep(menuItem)}><Plus size={14}/>添加采购节点</button>
    </div>}
  </section>;
}
