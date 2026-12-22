import {TaskReferenceText} from './TaskReferenceText';
import {Children,Fragment,useEffect,useId,useRef,useState,type ComponentPropsWithoutRef,type ReactElement,type ReactNode} from 'react';
import {Alert,Dropdown} from 'antd';
import {Archive,ChevronDown,ClipboardList,MoreHorizontal,RotateCcw,Trash2} from 'lucide-react';
import {confirmAction} from './dialogs';
import {referenceLabelText} from './task-reference-text';
import {TableInsertRow} from './TableColumns';
import {TableToolbar,useColumnPreferences} from './ColumnSettings';
import {applyColumnFormatting,TableColumnHeader,TableColumnSettingsDialog} from './TableColumnControls';
import {orderedColumns,type TableColumn} from './table-columns';
import {DateDisplay,RelationDisplay} from './TableDisplay';
import TaskDeadline from './TaskDeadline';
import {columnPresentation} from './table-display';
import {elapsedShanghaiDays} from './task-deadline';
import type {Person,Snapshot} from './model';
import {canEditDispatchDetails,canEditDispatchExecution,canManageDispatchRow,dispatchDisplayStage,dispatchesInOrder,dispatchLabels,dispatchOwnerIds,dispatchOwnerOptions,type Dispatch,type DispatchChange} from './dispatch';
import {CellText} from './TableTextPreview';
import DispatchDetailsCell,{type DispatchDetailField} from './DispatchDetailsCell';
import DispatchExecutionCell from './DispatchExecutionCell';
import DispatchDraftRow from './DispatchDraftRow';
import {cellAddress,useDraftBinding,type DraftEntry,type DraftInput} from './draft-session';
import './dispatch.css';
import './beta4-overview.css';

type Category='accept'|'review';
const categories=[['accept','待我承接'],['review','待我确认']] as const;
const dispatchColumns:TableColumn[]=[
  {id:'stage',label:'阶段',dataType:'标签',weight:9,min:60,pin:'first',presentation:columnPresentation('标签','computed')},
  {id:'goal',label:'交办目标',dataType:'文本',weight:24,min:120,pin:'first'},
  {id:'owners',label:'负责人',dataType:'关联人员',weight:12,min:72},
  {id:'age',label:'已发布天数',dataType:'倒计时',weight:10,min:76,presentation:columnPresentation('倒计时','computed')},
  {id:'deadline',label:'截止日期',dataType:'日期',weight:11,min:88,presentation:columnPresentation('日期','entry','relative-date')},
  {id:'execution',label:'状态',dataType:'文本',weight:23,min:105},
  {id:'archivedAt',label:'归档时间',dataType:'日期时间',weight:15,min:116,presentation:columnPresentation('日期时间','event')},
  {id:'actions',label:'操作',dataType:'操作按钮',weight:8,min:52,pin:'last'},
];
const noDispatchFields=new Set<string>();
const dispatchColumnIds=dispatchColumns.map(column=>column.id);
const rowActions={
  delete:{label:'删除',icon:Trash2},
  archive:{label:'归档',icon:Archive},
} as const;
type RowAction=keyof typeof rowActions|'restore_archive'|'restore_deleted';
const date=(value:string)=>value?value.split('-').map(Number).join('/'):'';
const timeFormatter=new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
});
const timestamp=(value?:string)=>value&&Number.isFinite(Date.parse(value))
  ?<time dateTime={value}>{timeFormatter.format(new Date(value))}</time>:null;

function sections(records:Dispatch[],personId:string){
  return {
    accept:records.filter(item=>dispatchOwnerIds(item).includes(personId)&&dispatchDisplayStage(item)==='pending'),
    review:records.filter(item=>item.issuerId===personId&&dispatchDisplayStage(item)==='review'),
  };
}

export function DispatchOverview({initialDate,snapshot,personId,eligible,personal,archived=false,archiveEnabled,rowActionsEnabled,deletedRecords,insertAtSupported,online,editExecution,editDetails,editDeadline,multipleOwners,busy,canIssue,today,
  focusRequest,onTask,onChange,onRefresh,onEditingChange,onOpenHistory}:{
  initialDate?:string;snapshot:Snapshot;personId:string;eligible:Person[];personal:boolean;archived?:boolean;archiveEnabled:boolean;rowActionsEnabled:boolean;deletedRecords?:Dispatch[];insertAtSupported:boolean;online:boolean;editExecution:boolean;editDetails:boolean;editDeadline:boolean;multipleOwners:boolean;busy:boolean;canIssue:boolean;today:string;
  focusRequest:{id:string}|null;
  onTask:(id:string,archived:boolean)=>void;
  onChange:(change:DispatchChange,revision:number)=>Promise<void>;onRefresh:()=>Promise<void>;onEditingChange:(editing:boolean)=>void;
  onOpenHistory?:(kind:'dispatch')=>void;
}){
  const {data,revision}=snapshot;
  const scope=archived?'archive':personal?'personal':'team';
  const {settings,saveSettings}=useColumnPreferences(`dispatch:${scope}`,dispatchColumnIds);
  const [settingsOpen,setSettingsOpen]=useState(false);
  const [activeCell,setActiveCell]=useState<{record:Dispatch;field:DispatchDetailField|'execution'}|null>(null);
  const [restored,setRestored]=useState<DraftEntry|null>(null);
  const [insertion,setInsertion]=useState<string|null>(null);
  const insertionRecord=useRef<Dispatch|undefined>(undefined);
  const adding=insertion!==null;
  const [category,setCategory]=useState<Category|null>(null);
  const [trashOpen,setTrashOpen]=useState(false);
  const [actionError,setActionError]=useState('');
  const [menuRowId,setMenuRowId]=useState<string|null>(null);
  const tableId=useId();
  const [teamExpanded,setTeamExpanded]=useState(true);
  const targetRow=useRef<HTMLTableRowElement>(null);
  const lastFocusedRequest=useRef<typeof focusRequest>(null);
  const editing=adding||!!activeCell;
  const showTrash=!archived&&!personal&&rowActionsEnabled;
  const showingDeleted=showTrash&&trashOpen;
  const actionsDisabled=!online||busy||editing;
  const collapsible=!personal&&!archived;
  const matching=(data.dispatches||[]).filter(item=>Boolean(item.archivedAt)===archived);
  const collapsed=collapsible&&!showingDeleted&&!editing&&!settingsOpen&&!teamExpanded;
  useEffect(()=>()=>onEditingChange(false),[onEditingChange]);
  useEffect(()=>{setMenuRowId(null);},[actionsDisabled,showingDeleted]);
  useEffect(()=>{
    if(!focusRequest)return;
    setTrashOpen(false);
    if(collapsible)setTeamExpanded(true);
  },[focusRequest,collapsible]);
  useEffect(()=>{
    if(!focusRequest||lastFocusedRequest.current===focusRequest||showingDeleted||collapsed||!targetRow.current)return;
    lastFocusedRequest.current=focusRequest;
    targetRow.current.scrollIntoView({block:'center',inline:'nearest'});
    targetRow.current.focus({preventScroll:true});
  },[focusRequest,showingDeleted,collapsed]);
  const showActions=(archiveEnabled||rowActionsEnabled)&&!personal;
  const available=dispatchColumns.filter(column=>(column.id!=='archivedAt'||archived)&&(column.id!=='actions'||showActions));
  const columns=adding?available:orderedColumns(settings,available).filter(column=>column.pin||!settings.hidden.includes(column.id));
  const positions=new Map(available.map((column,index)=>[column.id,index]));
  const formatCells=(fragment:ReactElement<{children?:ReactNode}>)=>{
    const cells=Children.toArray(fragment.props.children);
    return columns.map(column=>applyColumnFormatting(cells[positions.get(column.id)!],column,settings));
  };
  const settingsButton=<TableToolbar disabled={busy||editing} onSettings={()=>setSettingsOpen(true)}/>;
  const dispatchColumnCount=columns.length;
  const stageCounts=collapsible?matching.reduce((counts,item)=>{
    counts[dispatchDisplayStage(item)]++;
    return counts;
  },{pending:0,active:0,review:0,closed:0}):null;
  const rows=sections(matching,personId);
  const personalRows=category?rows[category]:matching.filter(item=>{
    const stage=dispatchDisplayStage(item);
    return (dispatchOwnerIds(item).includes(personId)&&(stage==='pending'||stage==='active'))||(item.issuerId===personId&&stage==='review');
  });
  const list=showingDeleted?(deletedRecords||[]):personal?personalRows:matching;
  const pendingMatch=activeCell&&matching.find(item=>item.id===activeCell.record.id);
  const pendingOutsideView=activeCell&&!list.some(item=>item.id===activeCell.record.id)
    ? pendingMatch||activeCell.record : null;
  const heldRow=pendingOutsideView??(insertionRecord.current?.id===insertion&&!list.some(item=>item.id===insertion)?insertionRecord.current:null);
  const visible=heldRow?[...list,heldRow]:list;
  const records=data.dispatchManualOrder&&!personal&&!archived&&!showingDeleted?visible:dispatchesInOrder(visible);
  const people=new Map(data.people.map(person=>[person.id,person.name]));
  const ownerOptions=dispatchOwnerOptions(data);
  const saveAction=async(operation:RowAction,item:Dispatch)=>{
    const goal=referenceLabelText(item.goal);
    if(operation==='delete'&&!await confirmAction(`删除“${goal}”？可在「已删除」中恢复。`))return;
    if(operation==='archive'&&!await confirmAction(`归档“${goal}”？原阶段和执行情况会保留。`))return;
    setActionError('');
    try{await onChange({operation,id:item.id},revision);}
    catch(cause){setActionError((cause as Error).message);}
  };
  const startEditing=()=>{
    if(collapsible)setTeamExpanded(true);
    onEditingChange(true);
  };
  const dismiss=()=>{
    insertionRecord.current=undefined;setRestored(null);setActiveCell(null);requestedDate.current=undefined;setInsertion(null);onEditingChange(false);
  };
  const persisted=useDraftBinding<unknown>(archived?undefined:'dispatches',scope,{
    matches:entry=>!editing&&(entry.field==='__new__'?!personal:!!entry.base),
    restore:entry=>{
      setTrashOpen(false);
      setRestored(entry);
      if(entry.field==='__new__')setInsertion((entry.value as {afterDispatchId?:string}).afterDispatchId??'');
      else{
        const record=entry.base as Dispatch;
        const field=entry.field==='ownerIds'?'owners':entry.field==='dueDate'?'deadline':entry.field as 'goal'|'execution';
        setActiveCell({record,field});
      }
      startEditing();
    },
    discard:dismiss,
  });
  const finish=()=>{persisted.finish();dismiss();};
  const cancel=()=>{persisted.cancel();};
  const track=(entry:DraftInput<unknown>)=>persisted.track(entry);
  const begin=(afterId:string)=>{insertionRecord.current=list.find(item=>item.id===afterId);setInsertion(afterId);startEditing();};
  const requestedDate=useRef(initialDate);
  useEffect(()=>{if(initialDate&&canIssue&&!personal&&!archived)begin('');},[]);
  const showInsertion=!personal&&!archived&&!showingDeleted;
  const draftRow=adding&&<DispatchDraftRow initialDate={requestedDate.current} revision={revision} owners={ownerOptions} mentionPeople={eligible} online={online} multipleOwners={multipleOwners} busy={busy}
    showActions={showActions} afterDispatchId={insertAtSupported?insertion:undefined} onSave={onChange} onRefresh={onRefresh}
    restored={restored?.field==='__new__'?restored:null} track={track} onCancel={cancel} onClose={finish}/>;
  return <section className={`tm-card tm-section dispatch-overview${archived?'':' dispatch-overview-primary'}${collapsed?' dispatch-collapsed':''}`} aria-label="交办事项">
    {!archived&&<div className="tm-sectionhead dispatch-overview-heading">
      <h2><span className="dispatch-overview-icon"><ClipboardList size={18} aria-hidden="true"/></span>交办事项</h2>
      <div className="tm-actions">
        <span className="dispatch-overview-count">{list.length} 项</span>
        {!collapsed&&settingsButton}
        {!collapsed&&showTrash&&<button type="button" className="tm-button" aria-pressed={showingDeleted} disabled={editing||busy}
          onClick={()=>{setActionError('');if(onOpenHistory&&!showingDeleted)onOpenHistory('dispatch');else setTrashOpen(!showingDeleted);}}>
          {showingDeleted?<RotateCcw size={14} aria-hidden="true"/>:<Trash2 size={14} aria-hidden="true"/>}
          {showingDeleted?'返回交办':`已删除 ${deletedRecords?.length||0}`}
        </button>}
        {collapsible&&!showingDeleted&&<button type="button" className="tm-button dispatch-expand"
          aria-expanded={!collapsed} aria-controls={tableId} disabled={editing||busy||settingsOpen}
          onClick={()=>setTeamExpanded(collapsed)}>
          {collapsed?'展开交办':'折叠交办'}<ChevronDown size={14} aria-hidden/>
        </button>}
      </div>
    </div>}
    {collapsed&&stageCounts&&<ul className="dispatch-team-summary" aria-label="团队交办摘要">
      {(Object.keys(stageCounts) as (keyof typeof stageCounts)[]).map(stage=>
        <li key={stage}>{dispatchLabels[stage]} <strong>{stageCounts[stage]}</strong></li>)}
    </ul>}
    {archived&&settingsButton}
    {personal&&<div className="dispatch-summary" aria-label="个人交办筛选">{categories.map(([key,label])=><div key={key}>
      <button type="button" className="tm-button" aria-pressed={category===key} disabled={editing||busy}
        onClick={()=>setCategory(category===key?null:key)}>{label}<strong>{rows[key].length}</strong></button>
    </div>)}</div>}
    {actionError&&<Alert className="dispatch-action-error" type="error" showIcon
      title={actionError} closable={{onClose:()=>setActionError('')}}/>}
    {pendingOutsideView&&<Alert className="dispatch-action-error" type="warning" showIcon
      title="正在编辑的交办已移出当前列表，输入仍保留。"/>}
    <div className="tm-tablewrap" id={tableId} hidden={collapsed}>
      <table className={`tm-table dispatch-team-list${editing?' dispatch-editing':''}${archived?' dispatch-archive-list':''}`} aria-label={archived?'交办归档清单':showingDeleted?'已删除交办清单':personal?'个人交办清单':'团队交办清单'}>
        <TableColumnHeader columns={columns} settings={settings} disabled={busy||editing||settingsOpen}
          attributes={id=>({'data-column-id':id} as ComponentPropsWithoutRef<'th'>)}
          onWidths={widths=>saveSettings({...settings,widths:{...settings.widths,...widths}})}/>
        <tbody>{records.map((item,index)=>{
          const focused=item.id===focusRequest?.id;
          const stage=dispatchDisplayStage(item);
          const age=elapsedShanghaiDays(item.createdAt,today);
          const canManage=showActions&&canManageDispatchRow(item,personId);
          const cell=(field:DispatchDetailField|'execution',allowed:boolean)=>{
            const active=activeCell?.record.id===item.id&&activeCell.field===field;
            return {active,busy,revision,onSave:onChange,onRefresh,track,cancel,
              restored:active&&restored?.rowId===item.id?restored:null,
              canEdit:allowed&&!archived&&!showingDeleted&&online&&!adding&&(!pendingOutsideView||pendingOutsideView.id!==item.id||!!pendingMatch),
              canStart:!activeCell,
              begin:()=>{setActiveCell({record:item,field});startEditing();},finish};
          };
          const canEditDetails=editDetails&&canEditDispatchDetails(item,personId);
          const operations:(keyof typeof rowActions)[]=[];
          if(canManage&&!showingDeleted&&!archived){
            if(rowActionsEnabled)operations.push('delete');
            if(archiveEnabled&&(rowActionsEnabled||item.stage==='closed'))operations.push('archive');
          }
          return <Fragment key={item.id}><tr data-dispatch-id={item.id} ref={focused?targetRow:undefined} tabIndex={focused?-1:undefined}>
            {formatCells(<>
            <td><span className="tm-badge dispatch-stage" data-stage={stage}>{dispatchLabels[stage]}</span></td>
            <td {...cellAddress('dispatches',item.id,'goal')}><DispatchDetailsCell {...cell('goal',canEditDetails)} field="goal" item={item} owners={ownerOptions}>
              <CellText className="dispatch-goal-text" text={item.goal} readOnly={!canEditDetails}><TaskReferenceText text={item.goal} links={false}/></CellText>
            </DispatchDetailsCell></td>
            <td {...cellAddress('dispatches',item.id,'ownerIds')}><DispatchDetailsCell {...cell('owners',canEditDetails)} field="owners" item={item} owners={ownerOptions}>
              <RelationDisplay names={dispatchOwnerIds(item).map(id=>people.get(id)??'')}/>
            </DispatchDetailsCell></td>
            <td className="dispatch-age"><DateDisplay value={item.createdAt}>{age===null?null:`${age} 天`}</DateDisplay></td>
            <td {...cellAddress('dispatches',item.id,'dueDate')}><DispatchDetailsCell {...cell('deadline',editDeadline&&canEditDispatchDetails(item,personId))} field="deadline" item={item} owners={ownerOptions}>
              <DateDisplay value={item.dueDate} relative={<TaskDeadline today={today}
                task={{dueDate:item.dueDate??'',status:item.stage==='closed'?'done':'in_progress'}}/>}>{item.dueDate?<time dateTime={item.dueDate}>{date(item.dueDate)}</time>:null}</DateDisplay>
            </DispatchDetailsCell></td>
            <td {...cellAddress('dispatches',item.id,'execution')}><DispatchExecutionCell {...cell('execution',editExecution&&canEditDispatchExecution(item,personId))} item={item} data={data}
              onTask={(id,archived)=>{if(!editing)onTask(id,archived);}}/></td>
            {archived&&<td><DateDisplay value={item.archivedAt}>{timestamp(item.archivedAt)}</DateDisplay></td>}
            {showActions&&<td className="dispatch-actions"><div className="tt-actions">{canManage&&(archived||showingDeleted
              ?<button type="button" className="tm-iconbtn" aria-label={`恢复交办：${referenceLabelText(item.goal)}`}
                title="恢复" disabled={actionsDisabled} onClick={()=>void saveAction(archived?'restore_archive':'restore_deleted',item)}>
                <RotateCcw size={14} aria-hidden="true"/><span className="sr-only">恢复</span>
              </button>
              :operations.length>0&&<Dropdown trigger={['click']} placement="bottomRight" autoFocus destroyOnHidden
                disabled={actionsDisabled} open={!actionsDisabled&&menuRowId===item.id}
                onOpenChange={open=>setMenuRowId(current=>open?item.id:current===item.id?null:current)}
                menu={{items:operations.map(operation=>{
                  const {label,icon:Icon}=rowActions[operation];
                  return {key:operation,label,icon:<Icon size={14} aria-hidden="true"/>,danger:operation==='delete',
                    onClick:()=>{setMenuRowId(null);void saveAction(operation,item);}};
                })}}>
                <button type="button" className="tm-iconbtn" title="更多操作" aria-haspopup="menu" aria-expanded={!actionsDisabled&&menuRowId===item.id}
                  aria-label={`更多交办操作：${referenceLabelText(item.goal)}`} disabled={actionsDisabled}
                  onKeyDown={event=>{
                    if(event.key!=='ArrowDown')return;
                    event.preventDefault();setMenuRowId(item.id);
                  }}>
                  <MoreHorizontal size={14} aria-hidden="true"/>
                </button>
              </Dropdown>)}</div></td>}
            </>)}
          </tr>
          {insertion===item.id?draftRow:insertAtSupported&&showInsertion&&!adding&&index<records.length-1&&
            <TableInsertRow colSpan={dispatchColumnCount} label={`在“${referenceLabelText(item.goal)}”后添加交办`}
              disabled={!canIssue||editing} onAdd={()=>begin(item.id)}/>}
          </Fragment>;
        })}
          {adding&&!records.some(item=>item.id===insertion)&&draftRow}
          {!adding&&!records.length&&<tr><td colSpan={dispatchColumnCount} className="tt-empty">{archived?'暂无已归档交办':showingDeleted?'暂无已删除交办':'暂无交办'}</td></tr>}
        </tbody>
        {showInsertion&&!adding&&<tfoot><TableInsertRow colSpan={dispatchColumnCount} title={!online||!personId?'连接管理员并关联本人姓名后可发起交办':undefined}
          disabled={!canIssue||editing} onAdd={()=>begin('')}/></tfoot>}
      </table>
    </div>
    {settingsOpen&&<TableColumnSettingsDialog settings={settings} available={available} populated={noDispatchFields}
      removed={[]} canManage={false} fieldScope="local" busy={busy}
      onSave={saveSettings} onClose={()=>setSettingsOpen(false)}/>}
  </section>;
}
