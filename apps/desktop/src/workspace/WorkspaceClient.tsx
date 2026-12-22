import {editHistory,historyChanges,historyPayload,planEditRetry,submitWithRebase,remember as rememberEdit,advanceHistory,type EditStack} from './edit-recovery';
import {cellEdit} from './cell-history';
import {fields as cellNames} from './edit-recovery';
import {CellConflicts} from './CellConflicts';
import {CellTimeline} from './CellTimeline';
import {draftBase} from './edit-recovery';
import {resolveFields} from './resolve-fields';
import {DraftSessionContext,useDraftSession,type DraftEntry} from './draft-session';
import {EditPresence} from './edit-presence';
import {TaskTextInput,TaskTextArea,TaskReferenceProvider,TaskReferenceText} from './TaskReferenceText';
import PersonPicker from "./PersonPicker";
import {useTableEditing} from './table-editing';
import {useTableTextPreview} from "./TableTextPreview";
import UserAvatar from "./UserAvatar";
import PersonalOverview from "./PersonalOverview";
import WorkReminders from './WorkReminders';
import {buildWorkReminders} from './work-reminders';
import ThemeToggle from './ThemeToggle';
import {taskDeadline,teamTaskDeadlines,todayInShanghai} from "./task-deadline";
import {useDeadlineToday} from "./TaskDeadline";
import {WorkspaceFieldRuntime} from './TableFieldSource';
import {WorkspaceActivities} from './WorkspaceActivities';
import {WorkspaceRecovery,type RecoveryKind,type RecoveryRequest} from './WorkspaceRecovery';
import WorkspaceSyncPanel from './WorkspaceSyncPanel';
import {localWorkspaceEdits,workspaceSyncStatus} from './workspace-sync-status';
import {WorkspaceResponseOrder} from './workspace-response-order';
type RowAct=(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;
import {listen} from "@tauri-apps/api/event";
import {call,isIpcError} from "../api/client";
import {confirmAction,showInfo} from "./dialogs";
"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Undo2, Redo2, Archive, ArrowDown, ArrowLeft, ArrowUp, Bell, PanelLeftClose, PanelLeftOpen, Check, ChevronRight, Download, FileText, FolderKanban, ListTodo, LoaderCircle, Megaphone, MessageSquare, Plus, RefreshCw, Search, Settings2, ShoppingCart, Users, X } from "lucide-react";
import {Alert,App as AntApp,Button,Modal as AntModal} from 'antd';
import type { Activity as ActivityItem, Person, Project, Procurement, ProcurementStep, Snapshot, Task } from "./model";
import { DEFAULT_STEPS, PRIORITY, PROJECT_STATUS, TASK_STATUS, emptyWorkspace, projectProgress } from "./model";
import WorkCalendar from "./WorkCalendar";
import type {Kind} from "./calendar-items";
import TaskTable from "./TaskTable";
import ProjectTable from "./ProjectTable";
import PeopleTable from "./PeopleTable";
import ProjectMembersTable from "./ProjectMembersTable";
import MarketTable from "./MarketTable";
import ProcurementTable from "./ProcurementTable";
import {taskProgressRollups,withTaskProgress} from "./task-progress";
import TaskArchiveDetails from "./TaskArchiveDetails";
import ArchiveTaskTable from "./ArchiveTaskTable";

import {getWorkspace,mutateWorkspace} from "../api/workspace";
import {checkUpdate,discardOfflineEdits,getSharedWorkspace,readWorkspaceSync,saveWorkspaceAction,withdrawWorkspaceEdit,type OfflineWorkspace,type SharedData,type SharedStatus,type UpdateOffer} from '../api/groupContent';
import {getWorkgroupStatus} from '../api/workgroup';
import type {AppInfo,WorkgroupStatus} from "../api/types";
import {deviceAvatarId,devicePersonId} from './device-people';
import {GroupMessages,TeamAppearance} from './CollaborationPanels';
import {ClientUpdateDialog} from "../pages/GroupContentPanel";
import {WorkgroupPage} from "../pages/WorkgroupPage";
import {getNasStatus,type NasStatus} from "../api/nas";
import NetworkErrorAlert from "../pages/NetworkErrorAlert";
import SidebarNav,{type SidebarSection as Section} from "./SidebarNav";
import TaskViewControls from './TaskViewControls';
import WorkLocator,{workResults,type WorkResult} from './WorkLocator';
import TaskSidePanel from './TaskSidePanel';
import ProjectTemplateDialog from './ProjectTemplateDialog';
import {DispatchOverview} from './DispatchPanel';
import {eligibleDispatchPeople,type DispatchChange} from './dispatch';
import {emptyTaskFilters,readTaskViewLibrary,type SavedTaskView,type TaskFilters,type TaskTablePosition,type TaskViewLibrary} from './task-views';
import './workbench-interactions.css';
import './project-planning.css';
type Modal = { kind: "person" | "project" | "task" | "procurement" | "update" | "archive_view"; id?: string; targetKind?: "project" | "task" | "procurement"; targetId?: string } | null;
const fmtDate = (s?: string) => s ? new Date(`${s.slice(0,10)}T00:00:00`).toLocaleDateString("zh-CN", { year:"numeric", month:"numeric", day:"numeric" }) : "未设置";
const revisionDate = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'numeric',day:'numeric'});
const currency = (n:number) => new Intl.NumberFormat("zh-CN", { style:"currency", currency:"CNY", minimumFractionDigits:2, maximumFractionDigits:2 }).format(n || 0);
const dateNow = todayInShanghai;
const statusName = (s:string) => ({ ...PROJECT_STATUS, ...TASK_STATUS, active:"进行中", completed:"已完成", pending:"待处理" } as Record<string,string>)[s] || s;
type WorkLocation={section:Section;projectId:string|null;tab:string;viewId:string};
type WorkPosition={location:WorkLocation;search:string;filter:string;criteria:TaskFilters;layout?:TaskTablePosition;pageY:number;tableY:number;tableX:number};

const featureKeys=['peerOperations','marketPin','taskRisk','taskCustomFields','tableFields','projectType','planningTools','dispatches','dispatchInlineExecution','dispatchMultipleOwners','dispatchArchive','dispatchRowActions','dispatchEditDetails','dispatchDeadlineEdit','tableInsertAt','taskInsertBefore'] as const;
const featureSignature=(data:SharedData|SharedStatus)=>[...featureKeys.map(key=>!!data[key]),'enabled' in data?!!data.dailyVersion:data.dailyRevision!==undefined].join(',');

export default function WorkspaceClient({ initial,appInfo }: {initial:Snapshot;appInfo:AppInfo}) {
  const {previewEvents,popup:cellPreview}=useTableTextPreview();
  const tableEditingEvents=useTableEditing(previewEvents);
  const [savedLocal,setSavedLocal]=useState(initial);
  const [sharedData,setSharedData]=useState<SharedData|null>(null);
  const [sharedEnabled,setSharedEnabled]=useState<boolean|null>(null);
  const [avatarSyncSupported,setAvatarSyncSupported]=useState(false);
  const [customAvatarSyncSupported,setCustomAvatarSyncSupported]=useState(false);
  const [selfBindingSupported,setSelfBindingSupported]=useState(false);
  const [groupStatus,setGroupStatus]=useState<WorkgroupStatus|null>(null);
  const [nasStatus,setNasStatus]=useState<NasStatus|null>(null);
  const receiveNasStatus=useCallback((next:NasStatus)=>{
    setNasStatus(previous=>!previous||next.settings_revision>=previous.settings_revision?next:previous);
  },[]);
  const refreshNas=useCallback(()=>{
    void getNasStatus().then(receiveNasStatus).catch(()=>{});
  },[receiveNasStatus]);
  useEffect(()=>{
    refreshNas();
    const timer=window.setInterval(refreshNas,5000);
    return()=>window.clearInterval(timer);
  },[refreshNas]);
  const [offline,setOffline]=useState<OfflineWorkspace|null>(null);
  const [recoveryRequest,setRecoveryRequest]=useState<RecoveryRequest|null>(null);
  const recoverySequence=useRef(0);
  const [collaborationPanel,setCollaborationPanel]=useState<'appearance'|'messages'|'reminders'|'offline'|null>(null);
  const [dispatchFocus,setDispatchFocus]=useState<{id:string}|null>(null);
  const [dispatchStatusEditing,setDispatchStatusEditing]=useState(false);
  const [dispatchAccessDenied,setDispatchAccessDenied]=useState(false);
  const [readMentions,setReadMentions]=useState<{key:string;ids:string[]}>({key:'',ids:[]});
  const isAdmin=groupStatus?.role==='admin';
  const adminConnected=!!groupStatus?.devices.some(device=>device.role==='admin'&&device.connected&&!device.revoked);
  const adminVersion=groupStatus?.devices.find(device=>device.role==='admin'&&device.connected&&!device.revoked)?.software_version;
  const versionParts=adminVersion?.match(/^(\d+)\.(\d+)\.(\d+)(?:-beta\.?(\d+))?$/);
  const allowAutoReset=isAdmin||!!sharedData?.peerOperations||!!versionParts&&(
    Number(versionParts[1])>0||Number(versionParts[2])>2||
    Number(versionParts[2])===2&&(Number(versionParts[3])>44||
      Number(versionParts[3])===44&&(!versionParts[4]||Number(versionParts[4])>=5)));
  const nasUpdates=!!nasStatus?.updates_enabled;
  const updateSourceAvailable=!nasStatus?.paused&&(nasUpdates||!!groupStatus?.devices.some(device=>device.connected&&!device.revoked&&device.member_id!==groupStatus.local_member_id));
  const updateGroupId=groupStatus?.group_id&&updateSourceAvailable
    ?`${groupStatus.group_id}:${nasUpdates?nasStatus?.settings_revision:'peer'}`
    :null;
  const [navCompact,setNavCompact]=useState<boolean|null>(()=>{try{
    const saved=localStorage.getItem('tm-nav-compact');
    return saved===null?null:saved==='1';
  }catch{return null;}});
  const [narrow,setNarrow]=useState(()=>matchMedia('(max-width:980px)').matches);
  useEffect(()=>{
    const media=matchMedia('(max-width:980px)');
    const changed=()=>setNarrow(media.matches);
    media.addEventListener('change',changed);
    return ()=>media.removeEventListener('change',changed);
  },[]);
  const compact=navCompact??narrow;
  const toggleNav=()=>{
    setNavCompact(!compact);
    try{localStorage.setItem('tm-nav-compact',compact?'0':'1');}catch{/* Session only. */}
  };
  const [section,setSection] = useState<Section>("workgroup");
  const [calendarKind,setCalendarKind]=useState<Kind|''>('');
  const [calendarDate,setCalendarDate]=useState('');
  const [overviewView,setOverviewView]=useState<'team'|'personal'>('team');
  const [installing,setInstallingState]=useState(false);
  const installingRef=useRef(false);
  const setInstalling=(value:boolean)=>{installingRef.current=value;setInstallingState(value);};
  const personForDevice=(device:string)=>sharedData?.data.people.find(person=>person.id===devicePersonId(sharedData.data,device));
  const localPerson=personForDevice(initial.viewer.userId||'');
  // 使用 App 上下文弹窗，确保 Modal/message 跟随 ConfigProvider 的明暗主题。
  const {modal: appModal}=AntApp.useApp();
  const rosterAllowsDispatch=!!groupStatus?.local_member_id&&!groupStatus.quarantined
    &&(groupStatus.authorization_does_not_expire||(groupStatus.expires_at_ms??0)>Date.now());
  const dispatchReadable=!dispatchAccessDenied&&!!sharedData?.dispatches&&rosterAllowsDispatch
    &&groupStatus.devices.some(device=>device.device_id===initial.viewer.userId&&!device.revoked);
  const viewerName=localPerson?.name||'';
  const team=sharedData?.data.teamProfile;
  const mentionKey=localPerson&&groupStatus?.group_id?`tm-mentions:${groupStatus.group_id}:${localPerson.id}`:'';
  const today=useDeadlineToday();
  const reminderPerson=localPerson?.deletedAt?undefined:localPerson?.id;
  const reminders=useMemo(()=>buildWorkReminders(sharedData?.data||emptyWorkspace(),reminderPerson,today,dispatchReadable,readMentions.key===mentionKey?readMentions.ids:[]),[sharedData?.data,reminderPerson,today,dispatchReadable,readMentions,mentionKey]);
  const {deadlines,unreadMentions:unread,badgeCount:reminderCount}=reminders;
  const snapshot:Snapshot={
    ...(sharedData||{revision:0,data:emptyWorkspace(),activities:[]}),
    activities:(sharedData?.activities||[]).filter(activity=>!activity.dispatch||dispatchReadable),
    viewer:{name:viewerName,email:'',userId:`shared:${initial.viewer.userId}`,shared:true},
  };
  const [taskFocus,setTaskFocus]=useState<{id:string;sequence:number}|null>(null);
  const taskFocusSequence=useRef(0);
  const [projectId,setProjectId] = useState<string | null>(null);
  const [projectTab,setProjectTab] = useState("任务节点");
  const [modal,setModal] = useState<Modal>(null);
  const [planningDialog,setPlanningDialog] = useState<{project?:Project}|null>(null);
  const [search,setSearch] = useState("");
  const [filter,setFilter] = useState("all");
  const [criteria,setCriteria]=useState<TaskFilters>(emptyTaskFilters);
  const [viewId,setViewId]=useState('');
  const scope=groupStatus?.group_id||initial.viewer.userId||'local';
  const viewLibraryKey=`teammanager:saved-task-views:v1:${scope}:${initial.viewer.userId||'local'}`;
  const [savedLibrary,setSavedLibrary]=useState<{key:string;value:TaskViewLibrary}>();
  const library=useMemo(()=>{
    if(savedLibrary?.key===viewLibraryKey)return savedLibrary.value;
    try{return readTaskViewLibrary(localStorage.getItem(viewLibraryKey));}
    catch{return readTaskViewLibrary(null);}
  },[viewLibraryKey,savedLibrary]);
  const positions=useRef(new Map<string,WorkPosition>());
  const tableLayout=useRef<TaskTablePosition|undefined>(undefined);
  const contentRef=useRef<HTMLDivElement>(null);
  const [restoration,setRestoration]=useState<{sequence:number;position?:WorkPosition;createTask?:boolean;createProject?:boolean}>({sequence:0});
  const [returnStack,setReturnStack]=useState<WorkPosition[]>([]);
  const [locatorOpen,setLocatorOpen]=useState(false);
  const locatorTrigger=useRef<HTMLElement|null>(null);
  const [detailsTaskId,setDetailsTaskId]=useState('');
  const detailsTrigger=useRef<HTMLElement|null>(null);
  const initialHome=useRef('');
  const [busy,setBusy] = useState(false);
  const [taskDraftActive,setTaskDraftActive] = useState(false);
  const [projectDraftActive,setProjectDraftActive] = useState(false);
  const [peopleDraftActive,setPeopleDraftActive] = useState(false);
  const [marketDraftActive,setMarketDraftActive] = useState(false);
  const [procurementDraftActive,setProcurementDraftActive] = useState(false);
  const [customTableEditing,setCustomTableEditing]=useState(false);
  const tableDraftActive=taskDraftActive||projectDraftActive||peopleDraftActive||marketDraftActive||procurementDraftActive||customTableEditing||dispatchStatusEditing;
  const canOpenCollaboration=!busy&&!installing&&!tableDraftActive&&!modal&&!planningDialog;
  const canClaimName=selfBindingSupported&&groupStatus?.role==='member'&&adminConnected&&!offline?.edits.length;
  const confirmedAt=offline?.confirmedAt??sharedData?.revisionAt;
  const revisionTime=Date.parse(confirmedAt??sharedData?.activities[0]?.at??'');
  const dataVersionDate=Number.isFinite(revisionTime)?revisionDate.format(revisionTime):'';
  const dailyRevision=offline?.confirmedRevision??sharedData?.dailyRevision;
  const dataVersionLabel=dailyRevision?`${dailyRevision.date}.${dailyRevision.sequence}`:`${dataVersionDate?`${dataVersionDate} · `:''}版本 ${snapshot.revision}`;
  const closeStatus=useRef({busy:false,editing:false,modalEditing:false});closeStatus.current={busy:busy||installing,editing:tableDraftActive,modalEditing:!!planningDialog||!!modal&&modal.kind!=="archive_view"};
  const [closeGuardReady,setCloseGuardReady]=useState(false);
  const [updateError,setUpdateError]=useState("");
  const [notice,setNotice] = useState("");
  const [history,setHistory]=useState<EditStack>({past:[],future:[]});
  const undo=history.past[history.past.length-1],redo=history.future[history.future.length-1];
  useEffect(()=>setHistory({past:[],future:[]}),[groupStatus?.group_id,groupStatus?.local_member_id]);
  const recordEdit=(base:Snapshot|null,result:OfflineWorkspace,action:string,payload:Record<string,unknown>)=>{
    const entry=base&&result.snapshot&&groupStatus?.group_id&&(result.peerSync||!result.edits.length)&&!result.conflict
      ?editHistory(base.data,result.snapshot.data,action,payload,result.snapshot.revision,groupStatus.group_id):null;
    if(entry)entry.operationId=result.submittedOperationId;
    setHistory(stack=>rememberEdit(stack,entry));
  };
  useEffect(()=>{
    if(!sharedData)return;
    const ids=new Set(sharedData.activities.filter(a=>a.source!=='NAS'&&a.actorDeviceId===initial.viewer.userId).map(a=>a.operationId));
    const mark=(entry:typeof undo)=>entry&&entry.operationId&&ids.has(entry.operationId)&&!entry.confirmed?{...entry,confirmed:true}:entry!;
    setHistory(stack=>[...stack.past,...stack.future].some(e=>e.operationId&&ids.has(e.operationId)&&!e.confirmed)
      ?{past:stack.past.map(mark),future:stack.future.map(mark)}:stack);
  },[sharedData,initial.viewer.userId]);
  const [needsRefresh,setNeedsRefresh] = useState(false);
  const rejectedRevision=useRef<number|null>(null);
  const [sharedError,setSharedError]=useState('');
  const [syncRefreshing,setSyncRefreshing]=useState(false);
  const syncStatus=workspaceSyncStatus({
    ready:!!sharedData,configured:groupStatus?.configured,sharedEnabled,isAdmin,adminConnected,
    offline,error:sharedError,nas:nasStatus,refreshing:syncRefreshing,
  });
  const workspaceAvailability=groupStatus?.configured
    ?isAdmin?'开启共享工作台后即可使用团队项目':'等待获取团队项目'
    :'连接工作组后即可使用团队项目';
  const [checkedUpdate,setCheckedUpdate]=useState<{groupId:string;offer:UpdateOffer|null}|null>(null);
  const [dismissedUpdate,setDismissedUpdate]=useState('');
  const updateOffer=checkedUpdate?.groupId===updateGroupId?checkedUpdate.offer:null;
  const updateKey=updateOffer?`${updateGroupId}:${updateOffer.version}`:'';
  const updateCheck=useRef<{groupId:string;promise:Promise<UpdateOffer|null>}|null>(null);
  const [updateOpen,setUpdateOpen]=useState(false);
  const revisionRef=useRef<number|null>(null);
  const snapshotFeatures=useRef('');
  const refreshing=useRef<number|null>(null);
  const [responseOrder]=useState(()=>new WorkspaceResponseOrder());

  useEffect(()=>{
    if(!mentionKey)return;
    try{setReadMentions({key:mentionKey,ids:JSON.parse(localStorage.getItem(mentionKey)||'[]')});}
    catch{setReadMentions({key:mentionKey,ids:[]});}
  },[mentionKey]);

  const markMentionRead=(id?:string)=>{
    const prior=readMentions.key===mentionKey?readMentions.ids:[];
    const ids=[...new Set([...prior,...(id?[id]:reminders.mentionIds)])];
    setReadMentions({key:mentionKey,ids});
    if(mentionKey)try{localStorage.setItem(mentionKey,JSON.stringify(ids));}catch{/* In-memory state remains available. */}
  };
  const openReminders=()=>setCollaborationPanel('reminders');

  const drafts=useDraftSession({groupId:groupStatus?.group_id??'',deviceId:initial.viewer.userId??'',userId:groupStatus?.local_member_id??''});
  const liveDraft=useRef(drafts.session);
  liveDraft.current=drafts.session;
  const activeDraft=drafts.active[0];
  const saveLabel=drafts.error??(dispatchAccessDenied||groupStatus?.quarantined?'权限异常':
    activeDraft?drafts.stored.includes(activeDraft.id)?'草稿已保存':'编辑中':offline?.conflict?'冲突待处理':busy?'保存中':syncStatus.label);
  const [editorEpoch,setEditorEpoch]=useState(0);
  const deciding=useRef(false);
  const confirmDraftExit=useCallback(async(intent:'close'|'refresh')=>{
    if(deciding.current)return false;
    if(!closeStatus.current.editing&&!document.querySelector('.tt-cell-editor,.tt-draft-row'))return true;
    deciding.current=true;
    try{
      const closing=intent==='close';
      const session=liveDraft.current;
      if(closing&&session.readActive().length&&session.flush())return true;
      const input=document.activeElement;
      const selection=input instanceof HTMLTextAreaElement||input instanceof HTMLInputElement
        ?{input,start:input.selectionStart,end:input.selectionEnd}:null;
      let cancelled=false;
      return await new Promise<boolean>(resolve=>appModal.confirm({
        title:closing?'还有未保存的编辑，确定关闭？':'重新读取工作台数据？',
        content:<div data-preserve-table-draft>
          {closing&&session.readActive().length>0&&<><textarea aria-label="未保存的原文" readOnly style={{width:'100%'}} value={session.readActive().map(session.text).join('\n')}/><Button onClick={async()=>showInfo(await session.copy()?'已复制':'请选中原文手动复制')}>复制原文</Button></>}
          {closing?'草稿未能保存。关闭将放弃编辑框中未保存的输入。':'刷新成功后将放弃当前草稿。读取失败时会保留输入。'}
          已保存的修改和待同步队列不受影响。
        </div>,
        okText:closing?'放弃草稿并关闭':'放弃草稿并刷新',cancelText:'返回编辑',
        autoFocusButton:'cancel',okButtonProps:{danger:true},maskClosable:false,
        onOk:()=>{if(closing)for(const entry of session.readActive())session.discard(entry.id);resolve(true);},
        onCancel:()=>{cancelled=true;resolve(false);},
        afterClose:()=>{if(cancelled&&selection?.input.isConnected){
          selection.input.focus({preventScroll:true});
          if(selection.start!==null)selection.input.setSelectionRange(selection.start,selection.end);
        }},
      }));
    }finally{deciding.current=false;}
  },[]);
  useEffect(()=>{
    let disposed=false,closing=false;
    let stop:(()=>void)|undefined;
    void listen("workspace-close-requested",async()=>{
      if(disposed||closing||deciding.current)return;
      if(closeStatus.current.busy){showInfo("正在处理本机数据，请稍后关闭窗口。");return;}
      if(closeStatus.current.modalEditing){showInfo("请先保存或关闭当前编辑窗口，再关闭程序。");return;}
      closing=true;
      try{
        if(!await confirmDraftExit('close')||disposed||closeStatus.current.busy||closeStatus.current.modalEditing)return;
        await call("approve_workspace_close");
      }catch{showInfo('关闭失败，请重试。');}
      finally{closing=false;}
    }).then(async unlisten=>{
      if(disposed){unlisten();return;}
      stop=unlisten;
      await call("set_workspace_close_guard",{ready:true});
      if(!disposed)setCloseGuardReady(true);
    }).catch(()=>setNotice("关闭保护初始化失败，请重启程序后重试。"));
    return()=>{disposed=true;stop?.();void call("set_workspace_close_guard",{ready:false});};
  },[confirmDraftExit]);
  const receiveShared=useCallback((next:SharedData,reconcile=false)=>{
    if(installingRef.current||!reconcile&&next.revision<(revisionRef.current??0))return false;
    const first=revisionRef.current===null;
    revisionRef.current=next.revision;
    snapshotFeatures.current=featureSignature(next);
    setSharedData(next);
    setSharedEnabled(true);
    if(first)setSection(current=>current==='workgroup'?'overview':current);
    return true;
  },[]);
  const openShared=useCallback((next:SharedData)=>{
    responseOrder.invalidateReads();
    receiveShared(next);
  },[receiveShared,responseOrder]);
  const refreshLocal=useCallback(async()=>{
    const next=await getWorkspace();
    setSavedLocal(current=>next.revision>=current.revision?next:current);
  },[]);
  const refreshShared=useCallback(async(quiet=true,onLoaded?:(revision:number)=>void)=>{
    const publish=(value:SharedData,reconcile:boolean,cached=false)=>{
      // A disconnected member can receive the exact stale view again. A
      // local cache hit alone must never authorize clearing an editor.
      if(cached&&onLoaded&&(closeStatus.current.editing||rejectedRevision.current!==null)&&
        (value.revision===revisionRef.current||value.revision===rejectedRevision.current))return;
      if(!receiveShared(value,reconcile))return;
      if(!quiet){rejectedRevision.current=null;setNeedsRefresh(false);}
      onLoaded?.(value.revision);
    };
    if((quiet&&refreshing.current!==null)||installingRef.current)return;
    const generation=responseOrder.beginRead();
    refreshing.current=generation;
    const ready=()=>!installingRef.current&&responseOrder.canPublishRead(generation)&&
      (!quiet||!closeStatus.current.modalEditing);
    try {
      const state=await getWorkgroupStatus();
      if(!ready())return;
      setGroupStatus(state);
      if(!state.configured)return;
      let local:OfflineWorkspace|undefined;
      if(state.role==='member'){
        const connected=state.devices.some(device=>device.role==='admin'&&device.connected&&!device.revoked);
        local=await readWorkspaceSync();
        if(!ready())return;
        if(local.edits.length||local.nasMerged||!connected){
          setOffline(local);
          if(local.snapshot){publish(local.snapshot,!!local.peerSync,true);setDispatchAccessDenied(false);}
          setSharedError('');
          return;
        }
      }
      let next=await getSharedWorkspace(quiet?revisionRef.current??undefined:undefined);
      if(!ready())return;
      if(next.enabled&&!next.snapshot&&featureSignature(next)!==snapshotFeatures.current)next=await getSharedWorkspace();
      if(!ready())return;
      setAvatarSyncSupported(!!next.deviceAvatars);
      setCustomAvatarSyncSupported(!!next.customAvatars);
      setSelfBindingSupported(!!next.selfBinding);
      if(local?.peerSync&&next.snapshot){
        // The checkpoint may lag the member journal or race an upload.
        local=await readWorkspaceSync();
        if(!ready())return;
        setOffline(local);
        if(local.snapshot)publish(local.snapshot,true,true);
      }else if(next.snapshot){
        publish(next.snapshot,!!local?.peerSync);
        if(local)setOffline({...local,snapshot:next.snapshot,confirmedAt:next.snapshot.revisionAt,confirmedRevision:next.snapshot.dailyRevision});
      }else if(local){
        setOffline(local);
        if(local.snapshot)publish(local.snapshot,!!local.peerSync,true);
      }
      setDispatchAccessDenied(false);
      if(!next.enabled&&revisionRef.current===null)setSharedEnabled(false);
      setSharedError('');
    } catch(error) {
      if(!ready())return;
      if(isIpcError(error)&&['workgroup_unauthorized','workgroup_quarantined'].includes(error.code))setDispatchAccessDenied(true);
      setSharedError((error as Error).message);
    } finally {if(refreshing.current===generation)refreshing.current=null;}
  },[receiveShared,responseOrder]);
  const refresh=async()=>{
    if(closeStatus.current.busy||syncRefreshing||deciding.current)return;
    const editing=closeStatus.current.editing||!!document.querySelector('.tt-cell-editor,.tt-draft-row');
    if(editing&&!await confirmDraftExit('refresh'))return;
    if(closeStatus.current.busy||closeStatus.current.modalEditing)return;
    setBusy(true);
    setSyncRefreshing(true);
    try {
      if(section==='workgroup')await refreshLocal();
      let loaded=false;
      await refreshShared(false,()=>{
        loaded=true;
        if(editing){
          for(const entry of drafts.readActive())if(!drafts.discard(entry.id)){setNotice('本机草稿暂时无法清除，输入已保留');return;}
          // Reset the table only after explicit consent and an accepted snapshot.
          setRestoration(current=>({...current,createTask:false,createProject:false}));
          setEditorEpoch(epoch=>epoch+1);
        }
      });
      if(needsRefresh||editing)setNotice(loaded?'已刷新工作台数据':editing?'尚未取得新版本，已保留输入。请稍后再试。':'刷新未完成，请重试。');
    } catch(e){setNotice((e as Error).message);}
    finally{setSyncRefreshing(false);setBusy(false);}
  };
  useEffect(()=>{void refreshShared();},[refreshShared]);
  useEffect(()=>{const timer=window.setInterval(()=>{if(!modal&&!planningDialog&&!busy)void refreshShared();},5000);return()=>window.clearInterval(timer);},[modal,planningDialog,tableDraftActive,busy,refreshShared]);
  const checkClientUpdate=useCallback(()=>{
    if(!updateGroupId)return Promise.resolve(null);
    if(updateCheck.current?.groupId===updateGroupId)return updateCheck.current.promise;
    const promise=checkUpdate().then(offer=>{
      if(updateCheck.current?.promise===promise)setCheckedUpdate({groupId:updateGroupId,offer});
      return offer;
    }).finally(()=>{
      if(updateCheck.current?.promise===promise)updateCheck.current=null;
    });
    updateCheck.current={groupId:updateGroupId,promise};
    return promise;
  },[updateGroupId]);
  useEffect(()=>{
    if(!updateGroupId)return;
    const poll=()=>{
      if(!installingRef.current)void checkClientUpdate().catch(()=>{
        // Manual checks report the error in the update dialog.
      });
    };
    poll();
    const timer=window.setInterval(poll,45_000);
    return()=>window.clearInterval(timer);
  },[updateGroupId,checkClientUpdate]);
  useEffect(()=>{
    if(!notice)return;
    const timer=window.setTimeout(()=>{setNotice("");},undo?9000:4000);
    return()=>window.clearTimeout(timer);
  },[notice,undo]);
  const write=async(operation:()=>Promise<void|string>,onFailure?:(reason:string)=>void)=>{
    setBusy(true);
    setUpdateError("");
    try{const message=await operation();setNeedsRefresh(false);setNotice(message||'');setModal(null);return true;}
    catch(error){
      const e=error as Error&{code?:string};
      const conflict=e?.code==='conflict';
      const message=conflict?'数据已变化，请核对最新记录后重试。':e?.message||'保存失败，请稍后再试。';
      onFailure?.(message);
      if(modal?.kind==='update'){
        setUpdateError(message);
        return false;
      }
      if(conflict)setNeedsRefresh(true);
      setNotice(conflict?'数据版本已变化，输入已保留。请核对最新数据后再提交。':message);
      return false;
    }
    finally{setBusy(false);}
  };
  const runSharedMutation=async<T,>(command:()=>Promise<T>):Promise<T>=>{
    const generation=responseOrder.beginWrite();
    if(generation===null)throw new Error('正在保存，请稍后再试');
    try{return await command();}finally{responseOrder.endWrite(generation);}
  };
  const applySharedAction=(revision:number,action:string,payload:Record<string,unknown>)=>runSharedMutation(async()=>{
    if(action==='set_project_progress'&&payload.progress===null&&!allowAutoReset)
      throw new Error('恢复自动进度需要连接使用 0.2.44-beta5 或更高版本的管理员。');
    const creation=!payload.id&&action.startsWith('save_')?drafts.readActive().find(d=>d.rowId.startsWith('draft:')):undefined;
    const result=await saveWorkspaceAction(revision,action,payload,creation?.rowId.slice(6)).catch(error=>{
      if(isIpcError(error)&&error.code==='conflict')rejectedRevision.current=revision;
      throw error;
    });
    rejectedRevision.current=null;
    if(groupStatus?.role==='member')setOffline(result);
    if(result.snapshot)receiveShared(result.snapshot,!!result.peerSync);
    setSharedError('');
    return result;
  });
  const commitEdit=async(action:string,payload:Record<string,unknown>,expectedRevision:number)=>{
    const creating=drafts.readActive().find(d=>d.rowId.startsWith('draft:')&&d.revision===expectedRevision&&!payload.id&&
      ({tasks:'save_task',projects:'save_project',people:'save_person',procurements:'save_procurement',marketOpportunities:'save_market',dispatches:'change_dispatch'}[d.table]===action||d.table==='tasks'&&action==='save_task_with_fields'));
    if(creating)expectedRevision=snapshot.revision;
    const draft=drafts.readActive().find(d=>d.rowId===payload.id&&d.revision===expectedRevision);
    let base=expectedRevision===snapshot.revision?snapshot:null;
    if(draft){
      const original=draftBase(snapshot.data,action,payload,draft);
      if(original)base={...snapshot,data:original};
      else if(draft.base===undefined&&expectedRevision!==snapshot.revision){
        // 新建记录的草稿没有可逐字段 rebase 的行；按最新版本保存，避免草稿永久卡死。
        expectedRevision=snapshot.revision;base=snapshot;
      }
      else if(expectedRevision!==snapshot.revision||draft.column)throw Object.assign(new Error('字段配置已变化'),{code:'conflict'});
    }
    const rebase=async(latest:SharedData,peer:boolean,peerView?:OfflineWorkspace|null,
      plan=base&&planEditRetry(base.data,latest.data,action,payload))=>{
      if(!plan)throw Object.assign(new Error('记录已改变'),{code:'conflict'});
      const choice=plan.conflicts.length?await resolveFields(plan.conflicts,appModal):{};
      if(choice==='cancel')throw Object.assign(new Error('未提交，输入已保留'),{code:'conflict'});
      if(peerView)setOffline(peerView);
      const resolved={...plan.payload,...(choice==='latest'?Object.fromEntries(plan.conflicts.map(c=>[c.key,c.current])):choice)};
      if(choice==='latest'&&plan.conflicts.some(c=>c.key==='executionNote'))delete resolved.executionMentionIds;
      if(plan.noop||planEditRetry(latest.data,latest.data,action,resolved)?.noop){
        rejectedRevision.current=null;
        if(latest!==snapshot)receiveShared(latest,peer);
        return null;
      }
      base={...latest,viewer:snapshot.viewer};
      payload=resolved;
      return latest.revision;
    };
    const initialPlan=draft&&base&&planEditRetry(base.data,snapshot.data,action,payload);
    if(initialPlan){
      const revision=await rebase(snapshot,!!offline?.peerSync,null,initialPlan);
      if(revision===null)return;
      expectedRevision=revision;
    }else if(draft&&expectedRevision!==snapshot.revision){
      throw Object.assign(new Error('需要核对记录'),{code:'conflict'});
    }
    const result=await submitWithRebase(expectedRevision,
      revision=>applySharedAction(revision,action,payload),
      async(error,rejected,attempted)=>{
        if(!isIpcError(error)||!base||
          !groupStatus?.group_id||modal?.kind==='update'||!payload.id)throw error;
        const peerView=!isAdmin?await readWorkspaceSync():null;
        const peer=!!peerView?.peerSync;
        if(!isAdmin&&!peer&&(!adminConnected||peerView?.edits.length))throw error;
        const latest=peer?peerView?.snapshot:(await getSharedWorkspace()).snapshot;
        if(!latest||attempted.has(latest.revision)||(!peer&&latest.revision<rejected))throw error;
        return rebase(latest,peer,peerView);
      });
    if(!result)return;
    recordEdit(base,result,action,payload);
    if(result.edits.length&&!result.peerSync)return '已保存在本机，连上管理员后自动提交';
  };
  const act=(action:string,payload:Record<string,unknown>,expectedRevision=snapshot.revision,onFailure?:(reason:string)=>void)=>write(()=>commitEdit(action,payload,expectedRevision),onFailure);
  const dispatchOnline=dispatchReadable&&(isAdmin||!!sharedData?.peerOperations||adminConnected&&!offline?.edits.length);
  const dispatchData=useMemo(()=>dispatchReadable?withTaskProgress(snapshot.data):snapshot.data,[dispatchReadable,snapshot.data]);
  const dispatchPeople=useMemo(()=>eligibleDispatchPeople(snapshot.data,groupStatus?.devices.filter(device=>!device.revoked).map(device=>device.device_id)||[]),[snapshot.data,groupStatus]);
  const dispatchPersonId=dispatchPeople.find(person=>person.id===localPerson?.id)?.id||'';
  const dispatchSaving=useRef(false);
  const saveDispatch=async(change:DispatchChange,revision:number)=>{
    if(!dispatchOnline||!dispatchPersonId)throw new Error('请连接管理员并关联有效的成员姓名后再提交');
    if(dispatchSaving.current||busy)throw new Error('正在保存，请稍后再试');
    dispatchSaving.current=true;
    setBusy(true);
    try{
      await commitEdit('change_dispatch',change,revision);
      if(change.operation==='issue')for(const entry of drafts.readActive())if(entry.rowId===change.id)drafts.discard(entry.id);
    }
    catch(error){
      if(isIpcError(error)&&['workgroup_unauthorized','workgroup_quarantined'].includes(error.code))setDispatchAccessDenied(true);
      throw error;
    }
    finally{dispatchSaving.current=false;setBusy(false);}
  };
  const undoAvailable=!!groupStatus?.configured&&!busy&&!tableDraftActive&&!modal&&!installing&&
    (isAdmin||(!offline?.conflict&&(!!offline?.peerSync||!!sharedData?.peerOperations||adminConnected&&!offline?.edits.length)));
  const applyUndo=async(forward=false)=>{
    const candidate=forward?redo:undo;
    if(!candidate||!undoAvailable||!groupStatus)return;
    await write(async()=>{
      const view=isAdmin?await getSharedWorkspace():await readWorkspaceSync();
      const latest=view.snapshot;
      if(!latest||('conflict' in view&&view.conflict))throw new Error('请先核对同步状态及冲突记录。');
      if(candidate.operationId&&!candidate.confirmed&&!latest.activities.some(a=>a.operationId===candidate.operationId&&a.actorDeviceId===initial.viewer.userId)){
        if('edits'in view&&view.edits.some(edit=>edit.id===candidate.operationId))throw new Error('修改尚未确认生效，请等待同步。');
        setHistory(stack=>forward?{...stack,future:stack.future.slice(0,-1)}:{...stack,past:stack.past.slice(0,-1)});
        throw new Error('未找到本人实际生效的记录，已跳过此次操作。');
      }
      const payload=historyPayload(latest.data,candidate,latest.revision,groupStatus.group_id??"",true);
      if(!payload)throw new Error('团队数据已更新，已保留最新值。请核对后再修改。');
      if(!isAdmin||candidate.revision!==latest.revision){
        // A peer may have independently submitted the same value. This is
        // an explicit new team edit, not cancellation of a queued packet.
        if('edits' in view&&view.edits.some(edit=>edit.own!==false))
          throw new Error('本机修改尚未同步，请等自动同步完成后再操作。');
        const verb=forward?'重做':'撤销';
        const show=(v:unknown)=>v==null||v===''?'（空）':typeof v==='string'?v:JSON.stringify(v);
        const accepted=await new Promise<boolean>(resolve=>appModal.confirm({
          title:verb+candidate.title+'修改',centered:true,
          content:<div className="tm-edit-conflicts">
            <p>此操作将同步给团队。其他成员可能也提交了相同的值，请核对后再保存。</p>
            {historyChanges(candidate).map(c=><section key={c.label}><strong>{c.label}</strong>
              <div>当前值　{show(c.from)}</div><div>改为　{show(c.to)}</div></section>)}
          </div>,okText:verb+'并同步',cancelText:'取消',onOk:()=>resolve(true),onCancel:()=>resolve(false),
        }));
        if(!accepted)return '已取消'+verb;
      }
      const result=await applySharedAction(latest.revision,candidate.action,payload);
      if(result.snapshot&&!result.conflict&&(result.peerSync||!result.edits.length)){
        const revision=result.snapshot.revision;
        setHistory(stack=>advanceHistory(stack,forward,revision,result.submittedOperationId));
        return '已'+(forward?'重做':'撤销')+candidate.title+'修改'+(result.edits.length?'，将自动同步':'');
      }
      setHistory({past:[],future:[]});
      return result.conflict?'修改冲突，请在数据同步中核对':'已保存在本机，等待同步';
    });
  };
  useEffect(()=>{
    const historyKey=(event:KeyboardEvent)=>{
      if(!(event.ctrlKey||event.metaKey)||event.isComposing||event.defaultPrevented||event.altKey||
        !undoAvailable||busy||tableDraftActive||modal||installing||event.target instanceof Element&&
        event.target.closest('input,textarea,select,[contenteditable=true],[role=dialog]'))return;
      const key=event.key.toLowerCase();
      const forward=key==='y'||event.shiftKey;
      if(!['z','y'].includes(key)||!(forward?redo:undo)||
        Array.from(document.querySelectorAll('[role=dialog]')).some(el=>el.getClientRects().length))return;
      event.preventDefault();void applyUndo(forward);
    };
    window.addEventListener('keydown',historyKey);
    return ()=>window.removeEventListener('keydown',historyKey);
  });
  const bindLocalPerson=(deviceId:string,personId:string,revision:number)=>write(async()=>{
    const next=await mutateWorkspace('bind_device_person',{deviceId,personId},revision);
    setSavedLocal(current=>next.revision>=current.revision?next:current);
  });
  const claimSharedPerson=(personId:string,revision:number)=>write(async()=>{
    await applySharedAction(revision,'claim_device_person',{personId});
  });
  const archive = async (kind:"project"|"task"|"procurement",id:string,restore=false) => {
    if(tableDraftActive){setNotice("请先点击编辑区外保存，或按Esc放弃修改，再归档或恢复。");return;}
    if(!await confirmAction(restore?"确认恢复这条记录？":"确认归档这条记录？"))return;
    await act(restore?"restore":"archive",{kind,id});
  };
  const {people,projects,procurements}=snapshot.data;
  const market=(snapshot.data.marketOpportunities||[]).filter(x=>!x.deletedAt);
  const tasks=snapshot.data.tasks as (Task & {parentTaskId?:string;deletedAt?:string})[];
  const personById=(id:string)=>people.find(p=>p.id===id);
  const projectById=(id:string)=>projects.find(p=>p.id===id);
  const deletedProjects=new Set(projects.filter(p=>p.deletedAt).map(p=>p.id));
  const activeProjects=projects.filter(p=>!p.archived&&!p.deletedAt), activeTasks=tasks.filter(t=>!t.archived&&!t.deletedAt), activePurchases=procurements.filter(p=>!p.archived&&!deletedProjects.has(p.projectId));
  const selectedProject=projectId?projectById(projectId):undefined;
  const currentProjectTasks=selectedProject?activeTasks.filter(t=>t.projectId===selectedProject.id):[];
  const currentProjectPurchases=selectedProject?activePurchases.filter(p=>p.projectId===selectedProject.id):[];
  const canArchiveProject=selectedProject?.status==="completed"&&currentProjectTasks.every(t=>t.status==="done"||t.status==="cancelled")&&currentProjectPurchases.every(p=>p.status==="completed"||p.status==="cancelled");
  const location:WorkLocation={section,projectId,tab:projectTab,viewId};
  const locationKey=(place:WorkLocation)=>JSON.stringify([scope,place.section,place.projectId,place.tab,place.viewId]);
  const tableViewport=()=>contentRef.current?.querySelector<HTMLElement>('.tt-tablewrap,.tm-tablewrap,.ant-table-body,.tm-schedule-scroll,.tm-kanban-board');
  useLayoutEffect(()=>{
    const position=restoration.position;
    if(!position||taskFocus)return;
    const table=tableViewport();
    if(table){table.scrollTop=position.tableY;table.scrollLeft=position.tableX;}
    window.scrollTo(0,position.pageY);
  },[restoration,taskFocus]);
  const capture=():WorkPosition=>{
    const table=tableViewport();
    return {location,search,filter,criteria,layout:tableLayout.current,pageY:window.scrollY,tableY:table?.scrollTop||0,tableX:table?.scrollLeft||0};
  };
  const blank=(place:WorkLocation):WorkPosition=>({location:place,search:'',filter:'all',criteria:emptyTaskFilters,pageY:0,tableX:0,tableY:0});
  const remember=(position:WorkPosition)=>positions.current.set(locationKey(position.location),position);
  const showPosition=(position:WorkPosition,focusId?:string,createTask=false,createProject=false)=>{
    const {location:next,search:query,filter:status,criteria:filters,layout}=position;
    setDispatchFocus(null);
    setCalendarDate('');setCalendarKind('');setSection(next.section);setProjectId(next.projectId);setProjectTab(next.tab);setViewId(next.viewId);
    setSearch(query);setFilter(status);setCriteria(next.projectId?filters:emptyTaskFilters);tableLayout.current=layout;
    setTaskFocus(focusId?{id:focusId,sequence:++taskFocusSequence.current}:null);
    setRestoration(previous=>({sequence:previous.sequence+1,position,createTask,createProject}));
  };
  const canNavigate=()=>{
    if(!tableDraftActive&&(!modal||modal.kind==='archive_view')&&!planningDialog&&!busy&&!installing)return true;
    if(tableDraftActive)setNotice("请先点击编辑区外保存，或按Esc放弃修改，再切换位置。");
    return false;
  };
  const to=(place:WorkLocation,focusId?:string,temporary=false)=>{
    if((!sharedData&&place.section!=='workgroup')||!canNavigate())return false;
    if(!temporary&&!focusId&&locationKey(location)===locationKey(place))return true;
    const previous=capture();remember(previous);
    if(temporary)setReturnStack(stack=>[...stack.slice(-14),previous]);
    showPosition(section==='calendar'?blank(place):positions.current.get(locationKey(place))||blank(place),focusId);
    if(place.section==='workgroup')void refreshLocal().catch(e=>setNotice((e as Error).message));
    return true;
  };
  const openSavedView=(saved:SavedTaskView)=>{
    if(!canNavigate())return;
    const previous=capture();remember(previous);
    const place:WorkLocation={section:'tasks',projectId:null,tab:'任务节点',viewId:saved.id};
    const savedPosition=positions.current.get(locationKey(place));
    showPosition(savedPosition||{...blank(place),search:saved.search,filter:saved.status,
      layout:{view:saved.view,collapsed:[],collapsedOwners:[],deleted:false}});
    // showPosition resets criteria for the global task section; re-apply the view's own filters.
    setCriteria(saved.criteria??emptyTaskFilters);
  };
  const saveLibrary=(value:TaskViewLibrary)=>{
    try{localStorage.setItem(viewLibraryKey,JSON.stringify(value));setSavedLibrary({key:viewLibraryKey,value});return true;}
    catch{setNotice('本机未能保存任务视图。');return false;}
  };
  const changeView=(view:SavedTaskView,operation:'favorite'|'home'|'remove')=>{
    const value:TaskViewLibrary={views:operation==='remove'?library.views.filter(item=>item.id!==view.id)
      :operation==='favorite'?library.views.map(item=>item.id===view.id?{...item,favorite:!item.favorite}:item):library.views,
      homeId:operation==='home'?(library.homeId===view.id?'':view.id):operation==='remove'&&library.homeId===view.id?'':library.homeId};
    if(saveLibrary(value)&&operation==='remove'&&viewId===view.id)setViewId('');
  };
  const homeView=library.views.find(saved=>saved.id===library.homeId);
  useEffect(()=>{
    if(!sharedData||initialHome.current===scope)return;
    initialHome.current=scope;
    if(homeView&&section==='overview')openSavedView(homeView);
  },[scope,sharedData,homeView,section]);
  const page=(s:Section)=>{
    if(s==='overview'&&homeView){openSavedView(homeView);return;}
    to({section:s,projectId:null,tab:'任务节点',viewId:''});
  };
  const restoreDraft=(entry:DraftEntry)=>{
    if(!canNavigate())return;
    if(entry.view==='linked'){setNotice('关联任务需要从原交办事项打开，请先复制原文。');return;}
    const project=entry.view.startsWith('project:')?entry.view.slice(8):null;
    const section:Section=project?'projects':entry.table==='marketOpportunities'?'market':entry.table==='dispatches'?'overview':entry.table;
    if(section==='overview')setOverviewView(entry.view==='personal'?'personal':'team');
    const place:WorkLocation={section,projectId:project,tab:entry.table==='procurements'?'采购流程':entry.table==='people'?'项目成员':'任务节点',viewId:''};
    showPosition(blank(place),entry.rowId);
    setEditorEpoch(epoch=>epoch+1);
    window.setTimeout(()=>drafts.recover(entry.id),50);
  };
  const goProject=(id:string)=>to({section:'projects',projectId:id,tab:'任务节点',viewId:''});
  const createTaskFromOverview=()=>{
    if(!canNavigate()||!activeProjects.length)return;
    const previous=capture();remember(previous);
    setReturnStack(stack=>[...stack.slice(-14),previous]);
    const place:WorkLocation={section:'tasks',projectId:null,tab:'任务节点',viewId:''};
    showPosition({...blank(place),layout:{view:'hierarchy',collapsed:[],collapsedOwners:[],deleted:false,mode:'table'}},undefined,true);
  };
  const changeProjectTab=(tab:string)=>to({...location,tab});
  const returnToPosition=()=>{
    const previous=returnStack[returnStack.length-1];
    if(!previous||!canNavigate())return;
    remember(capture());setReturnStack(stack=>stack.slice(0,-1));showPosition(previous);
  };
  const currentTitle=selectedProject?selectedProject.name:({market:"市场开发",calendar:"工作日历",overview:"工作总览",workgroup:"工作组与网络",projects:"项目管理",tasks:"任务跟踪",procurements:"采购管理",people:"人员管理",archive:"归档档案",activity:"活动记录"} as Record<Section,string>)[section];
  const planningAvailable=!!sharedData?.planningTools;
  const canWritePlanning=planningAvailable&&canOpenCollaboration&&(isAdmin||!!sharedData?.peerOperations||adminConnected&&!offline?.edits.length);
  const openPlanning=(project?:Project)=>{
    if(!canWritePlanning)return;
    setNotice('');
    setPlanningDialog({project});
  };
  const pageDesc=selectedProject?"项目详情":({market:"跟进客户需求、负责人及市场开发进展",calendar:"查看交付节点与团队排期",overview:"个人工作与团队项目进展",workgroup:"管理工作组、设备连接与网络诊断",projects:"管理项目计划、团队与交付节奏",tasks:"跟踪任务进度、负责人和依赖关系",procurements:"管理采购流程、预算和验收节点",people:"维护项目团队成员信息",archive:"查看已归档和已删除的记录",activity:"团队最近的操作动态"} as Record<Section,string>)[section];
  const openRecovery=(view:RecoveryRequest['view'],kind:RecoveryKind)=>{
    if(to({section:'archive',projectId:null,tab:'任务节点',viewId:''},undefined,true)){
      setDispatchFocus(null);
      setRecoveryRequest({view,kind,sequence:++recoverySequence.current});
    }
  };
  const openReminderTask=(id:string)=>{
    const task=activeTasks.find(item=>item.id===id);
    if(!task){setNotice('该任务已归档或删除。');return;}
    const place:WorkLocation=selectedProject?.id===task.projectId
      ?{section:'projects',projectId:task.projectId,tab:'任务节点',viewId:''}
      :{section:'tasks',projectId:null,tab:'任务节点',viewId:section==='tasks'?viewId:''};
    if(to(place,id,true)){setCollaborationPanel(null);setDetailsTaskId('');setLocatorOpen(false);}
  };
  const openDispatchTask=(id:string,archived:boolean)=>{
    if(!canNavigate())return;
    setDispatchFocus(null);
    if(archived){setCollaborationPanel(null);setModal({kind:'archive_view',targetKind:'task',targetId:id});}
    else openReminderTask(id);
  };
  const showDispatchFromReminder=(id:string)=>{
    const item=dispatchReadable?dispatchData.dispatches?.find(record=>record.id===id):undefined;
    if(item&&to({section:item.archivedAt?'archive':'overview',projectId:null,tab:item.archivedAt?'交办':'任务节点',viewId:''})){
      if(!item.archivedAt)setOverviewView('team');
      setCollaborationPanel(null);setDispatchFocus({id});
    }
  };
  const openConflictRecord=(table:string,id:string,dryRun=false)=>{
    if(table==='tasks'&&activeTasks.some(task=>task.id===id)){
      if(!dryRun)openReminderTask(id);
      return true;
    }
    if(table==='projects'&&activeProjects.some(project=>project.id===id)){
      if(!dryRun&&to({section:'projects',projectId:id,tab:'任务节点',viewId:''},undefined,true))setCollaborationPanel(null);
      return true;
    }
    if((table==='people'||table==='procurements'||table==='marketOpportunities')&&snapshot.data[table]?.some(item=>item.id===id)){
      if(!dryRun&&to({section:table==='marketOpportunities'?'market':table,projectId:null,tab:'任务节点',viewId:''},id,true))setCollaborationPanel(null);
      return true;
    }
    if(table==='dispatches'&&dispatchReadable&&dispatchData.dispatches?.some(item=>item.id===id&&!item.deletedAt)){
      if(!dryRun)showDispatchFromReminder(id);
      return true;
    }
    return false;
  };
  const changeOverviewView=(view:typeof overviewView)=>{
    if(view===overviewView)return;
    setDispatchFocus(null);setOverviewView(view);
  };
  const showLocator=()=>{
    if(Array.from(document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open]')).some(el=>el.getClientRects().length))return;
    if(locatorOpen||modal||planningDialog||collaborationPanel||updateOpen||detailsTaskId||installing)return;
    locatorTrigger.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    setLocatorOpen(true);
  };
  const closeLocator=()=>{
    setLocatorOpen(false);
    requestAnimationFrame(()=>locatorTrigger.current?.isConnected&&locatorTrigger.current.focus({preventScroll:true}));
  };
  useEffect(()=>{
    const open=(event:KeyboardEvent)=>{
      if((event.ctrlKey||event.metaKey)&&event.key.toLocaleLowerCase()==='k'&&!event.isComposing){
        event.preventDefault();showLocator();
      }
    };
    window.addEventListener('keydown',open,true);
    return()=>window.removeEventListener('keydown',open,true);
  });
  const openResult=(result:WorkResult)=>{
    if(result.kind==='task')openReminderTask(result.id);
    else if(to({section:'projects',projectId:result.id,tab:'任务节点',viewId:''},undefined,true)){setLocatorOpen(false);}
  };
  const detailsTask=activeTasks.find(task=>task.id===detailsTaskId);
  const openDetails=(id:string,trigger:HTMLElement|null)=>{
    detailsTrigger.current=trigger;
    setDetailsTaskId(id);
  };
  const closeDetails=()=>{
    setDetailsTaskId('');
    requestAnimationFrame(()=>detailsTrigger.current?.isConnected&&detailsTrigger.current.focus({preventScroll:true}));
  };
  const locatorItems=useMemo(()=>workResults(projects,tasks,people),[projects,tasks,people]);
  const detailProgress=useMemo(()=>detailsTask?(taskProgressRollups(tasks).get(detailsTask.id)??detailsTask.progress):0,[detailsTask,tasks]);
  const taskControls=(project?:Project)=><TaskViewControls criteria={criteria} setCriteria={setCriteria}
    showAdvanced={!!project} people={people.filter(person=>!person.deletedAt)} canUseRisk={!!sharedData?.taskRisk||!!snapshot.data.taskRiskColumn}
    disabled={busy||tableDraftActive} library={library} selected={project?'':viewId} openView={openSavedView} changeView={changeView} reset={()=>{setViewId('');setSearch('');setFilter('all');setCriteria(emptyTaskFilters);}}/>;
  const taskNavigation=(project?:Project)=>({
    criteria:project?criteria:emptyTaskFilters,viewerPersonId:localPerson?.id,controls:taskControls(project),initialPosition:restoration.position?.layout,
    focusTaskId:taskFocus?.id,onPosition:(position:TaskTablePosition)=>{tableLayout.current=position;},onDetails:openDetails,onLocateInTable:openReminderTask,onOpenHistory:(kind:'task')=>openRecovery('deleted',kind)
  });

  if(!closeGuardReady)return <div className="browser-gate">正在准备工作台…{notice&&<p>{notice}</p>}</div>;
  const brandName=team?.name||'TeamManager';
  const ownDevice=initial.viewer.userId||'';
  const canSyncAvatar=!!ownDevice&&!!sharedData&&(avatarSyncSupported||!!sharedData.peerOperations)&&(isAdmin||sharedData.peerOperations||adminConnected&&!offline?.edits.length)&&canOpenCollaboration;
  const syncAvatar=async(avatarId:string):Promise<'saved'|'retry'|'wait'>=>{
    try{
      await applySharedAction(snapshot.revision,'save_device_avatar',{avatarId});
      return 'saved';
    }catch(error){return isIpcError(error)&&error.retryable&&error.code!=='conflict'?'retry':'wait';}
  };
  const brandContent=<>
    <span className="tm-brandmark" aria-hidden>{team?.icon?<img src={team.icon} alt=""/>:"TM"}</span>
    <strong className="tm-brand-name">{brandName}</strong>
  </>;
  const dispatchTable=(archived=false)=><DispatchOverview initialDate={archived?undefined:calendarDate} key={archived?'archive':overviewView}
    snapshot={{...snapshot,data:dispatchData}} personId={dispatchPersonId} eligible={dispatchPeople}
    personal={!archived&&overviewView==='personal'} archived={archived} archiveEnabled={!!sharedData?.dispatchArchive} rowActionsEnabled={!!sharedData?.dispatchRowActions} deletedRecords={sharedData?.deletedDispatches} insertAtSupported={!!sharedData?.tableInsertAt}
    online={dispatchOnline} editExecution={!!sharedData?.dispatchInlineExecution} editDetails={!!sharedData?.dispatchEditDetails} editDeadline={!!sharedData?.dispatchDeadlineEdit} multipleOwners={!!sharedData?.dispatchMultipleOwners} busy={busy}
    canIssue={dispatchOnline&&!!dispatchPersonId&&canOpenCollaboration} today={today}
    focusRequest={dispatchFocus} onTask={openDispatchTask}
    onChange={saveDispatch} onRefresh={()=>refreshShared(false)} onEditingChange={setDispatchStatusEditing} onOpenHistory={(kind)=>openRecovery('deleted',kind)}/>;
  return <DraftSessionContext.Provider value={drafts.session}><EditPresence groupId={sharedData?groupStatus?.group_id:undefined}/><WorkspaceFieldRuntime.Provider value={{data:snapshot.data,revision:snapshot.revision,groupScope:groupStatus?.group_id||snapshot.viewer.userId||'local',
    supported:!!sharedData?.tableFields,canManage:isAdmin,busy,editing:tableDraftActive,act,onEditingChange:setCustomTableEditing}}>
    <TaskReferenceProvider projects={projects} tasks={tasks} onOpen={(id,archived)=>{
      if(canNavigate()){
        if(modal?.kind==='archive_view'&&!archived)setModal(null);
        if(archived){setCollaborationPanel(null);setDetailsTaskId('');}
        openDispatchTask(id,archived);
      }
    }}><div className={`tm-shell app-shell${compact?" tm-compact":""}`}>
    <aside className="tm-sidebar" inert={installing}>
      {isAdmin&&sharedData
        ? <button type="button" className="tm-brand tm-brand-edit" title={`${brandName} · 编辑团队名称和图标`} aria-label={`${brandName}，编辑团队名称和图标`} disabled={!canOpenCollaboration} onClick={()=>setCollaborationPanel('appearance')}>
            {brandContent}<Settings2 size={13} aria-hidden/>
          </button>
        : <div className="tm-brand" title={brandName}>{brandContent}</div>}
      <SidebarNav ready={!!sharedData} active={section} viewerKey={snapshot.viewer.userId||snapshot.viewer.email} onNavigate={page} counts={{projects:activeProjects.length,market:market.length,tasks:activeTasks.length,procurements:activePurchases.filter(p=>p.status==="active").length}}/><UserAvatar viewerKey={ownDevice} name={viewerName} disabled={!canOpenCollaboration} canSync={canSyncAvatar} canSyncCustom={customAvatarSyncSupported||!!sharedData?.peerOperations} revision={snapshot.revision} recordedAvatarId={snapshot.data.deviceAvatars?.find(entry=>entry.deviceId===ownDevice)?.avatarId} sharedAvatarId={deviceAvatarId(snapshot.data,ownDevice)} syncAvatar={syncAvatar}/>
    </aside>
    <main className="tm-main"><header className="tm-top" inert={installing}>
        <button type="button" className="tm-iconbtn tm-collapse-nav" aria-expanded={!compact} aria-label={compact?"展开导航":"收起导航"} title={compact?"展开导航":"收起导航"} onClick={toggleNav}>{compact?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</button><div className="tm-actions">
          <button type="button" className="tm-iconbtn" aria-label="撤销" title={'撤销'+(undo?.title??'')+' Ctrl+Z'} disabled={!undoAvailable||!undo} onClick={()=>void applyUndo()}><Undo2 size={16}/></button>
          <button type="button" className="tm-iconbtn" aria-label="重做" title={'重做'+(redo?.title??'')+' Ctrl+Y / Ctrl+Shift+Z'} disabled={!undoAvailable||!redo} onClick={()=>void applyUndo(true)}><Redo2 size={16}/></button>
          <ThemeToggle/>
          <button type="button" className="tm-iconbtn" title="全局定位 Ctrl+K" aria-label="全局定位" onMouseDown={event=>event.preventDefault()} onClick={showLocator}><Search size={16}/></button><button type="button" className="tm-button ghost tm-sync-button" data-sync-tone={syncStatus.tone} aria-label="数据同步" title={syncStatus.detail} disabled={!canOpenCollaboration} onClick={()=>setCollaborationPanel('offline')}><RefreshCw size={15} aria-hidden/><span aria-live="polite">{saveLabel}</span></button>{groupStatus?.configured&&<button className="tm-iconbtn" title="软件更新" aria-label="软件更新" onClick={()=>setUpdateOpen(true)} disabled={busy||tableDraftActive||!!modal}><Download size={16}/></button>}{groupStatus?.configured&&<button className="tm-iconbtn" title="组内留言" aria-label="组内留言" disabled={!canOpenCollaboration} onClick={()=>setCollaborationPanel('messages')}><MessageSquare size={16}/></button>}{localPerson&&<button className="tm-iconbtn tm-notification" title="提醒" aria-label={`提醒，${unread} 条未读提及，${deadlines.overdue.length} 项逾期，${deadlines.soon.length} 项临期，${reminders.groups.accept.length} 项待承接，${reminders.groups.review.length} 项待确认`} disabled={!canOpenCollaboration} onClick={openReminders}><Bell size={16}/>{reminderCount>0&&<small>{reminderCount>99?"99+":reminderCount}</small>}</button>}</div></header>
      {installing&&<div className="tm-warning" role="status">正在准备安装，请稍候。</div>}
      <div ref={contentRef} className="tm-content" inert={installing} {...tableEditingEvents}>
        {updateOffer&&updateKey!==dismissedUpdate&&<Alert key={updateKey} className="tm-status-banner" type="info" showIcon
          title={`发现新版客户端 ${updateOffer.version}`}
          action={<Button size="small" disabled={!canOpenCollaboration||!!collaborationPanel} onClick={()=>setUpdateOpen(true)}>查看更新</Button>}
          closable={{'aria-label':'关闭更新提示',onClose:()=>setDismissedUpdate(updateKey)}}/>}
        <NetworkErrorAlert className="tm-status-banner" title={sharedData?"共享连接异常，当前显示上次读取的数据":"尚未读取共享项目"} detail={sharedError}/>
         {appInfo.using_user_data_fallback&&<div className="tm-warning" role="status">安装目录不可写，当前使用用户数据目录。</div>}{appInfo.recovered_from&&<div className="tm-warning">数据库已从备份恢复：{appInfo.recovered_from}</div>}
        {section!=="workgroup"&&<div className="tm-titlebar">
          <div>{returnStack.length>0&&<button type="button" className="tm-button ghost" onClick={returnToPosition}><ArrowLeft size={14}/>返回上一位置</button>}{section==='tasks'&&viewId&&viewId===library.homeId&&<button className="tm-button ghost" type="button" onClick={()=>to({section:'overview',projectId:null,tab:'任务节点',viewId:''})}>查看工作总览</button>}{selectedProject&&<button className="tm-button ghost" style={{padding:"0 0 8px",fontSize:11}} onClick={()=>page("projects")}><ArrowLeft size={14}/>返回项目列表</button>}<h1 className="tm-title"><TaskReferenceText text={currentTitle} links={false}/>{selectedProject?.code&&<> <span className="pt-code">{selectedProject.code}</span></>}</h1><p className="tm-subtitle">{pageDesc}</p></div>
          <div className="tm-actions">
            {!selectedProject&&(section==='tasks'||section==='procurements')&&<button className="tm-button" onClick={()=>{if(to({section:'calendar',projectId:null,tab:'任务节点',viewId:''}))setCalendarKind(section)}}>日历</button>}
            {section==='overview'&&<div className="tt-view-switch" role="group" aria-label="工作总览视图">
              <button type="button" aria-pressed={overviewView==='team'} disabled={dispatchStatusEditing||busy} onClick={()=>changeOverviewView('team')}>团队工作</button>
              <button type="button" aria-pressed={overviewView==='personal'} disabled={dispatchStatusEditing||busy} onClick={()=>changeOverviewView('personal')}>个人工作</button>
            </div>}
            {planningAvailable&&section==='projects'&&!selectedProject&&
              <button className="tm-button" type="button" disabled={!canWritePlanning} onClick={()=>openPlanning()}>项目模板</button>}
            {planningAvailable&&selectedProject&&!selectedProject.archived&&!selectedProject.deletedAt&&
              <button className="tm-button" type="button" disabled={!canWritePlanning||!currentProjectTasks.length&&!currentProjectPurchases.length}
                onClick={()=>openPlanning(selectedProject)}>保存为模板</button>}
            {selectedProject&&!selectedProject.deletedAt&&(selectedProject.archived
              ? <button className="tm-button" type="button" disabled={busy||tableDraftActive} onClick={()=>void archive("project",selectedProject.id,true)}><RefreshCw size={14}/>恢复项目</button>
              : <button className="tm-button" type="button" disabled={!canArchiveProject||busy||tableDraftActive} title={!canArchiveProject?"项目须已完成，且任务和采购均已结束":undefined} onClick={()=>void archive("project",selectedProject.id)}><Archive size={14}/>归档项目</button>)}
          </div>
        </div>}
        {!!sharedData&&drafts.recoverable.filter(d=>d.table!=='dispatches'||dispatchReadable).map(d=>
          <div key={d.id} className="tm-warning">
            <strong>本机草稿</strong>　{new Date(d.updatedAt).toLocaleString()}　{drafts.text(d).slice(0,48)}
            <Button disabled={busy||tableDraftActive} onClick={()=>restoreDraft(d)}>恢复编辑</Button>
            <Button onClick={async()=>{if(!await drafts.copy(d.id))appModal.info({title:'复制原文',content:<textarea readOnly value={drafts.text(d)}/>});else setNotice('已复制');}}>复制原文</Button>
            <Button danger onClick={async()=>{if(await confirmAction('放弃这条本机草稿？'))drafts.discard(d.id);}}>放弃</Button>
          </div>)}
        {(needsRefresh||activeDraft&&activeDraft.revision!==snapshot.revision)&&<div className="tm-warning" role="status">
          数据版本已变化。{tableDraftActive?'未保存的输入已保留，刷新前可以复制或返回编辑。':'请刷新后核对最新记录。'}
          <button type="button" className="tm-button" style={{marginLeft:10,padding:"5px 8px"}}
            onMouseDown={event=>event.preventDefault()} onClick={()=>void refresh()} disabled={busy||syncRefreshing||installing}>
            {syncRefreshing?'刷新中…':'立即刷新'}
          </button>
        </div>}
        <Fragment key={editorEpoch}>
        {selectedProject?<ProjectDetail project={selectedProject} taskCount={currentProjectTasks.length} purchaseCount={currentProjectPurchases.length} activities={snapshot.activities} tab={projectTab} setTab={changeProjectTab}
          taskTable={<TaskTable insertBeforeSupported={!!sharedData?.taskInsertBefore} settingsScope={groupStatus?.group_id||snapshot.viewer.userId||'local'} canManageColumns={isAdmin} riskEditable={!!sharedData?.taskRisk} customEditable={!!sharedData?.taskCustomFields} columnRemoval={!!sharedData?.tableFields} key={`project-tasks-${selectedProject.id}-${restoration.sequence}`} scopeProjectId={selectedProject.id} {...taskNavigation(selectedProject)} snapshot={snapshot} busy={busy||customTableEditing} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setTaskDraftActive}/>} purchaseTable={<ProcurementTable insertAtSupported={!!sharedData?.tableInsertAt} key={`project-purchases-${selectedProject.id}`} scopeProjectId={selectedProject.id} snapshot={snapshot} busy={busy||customTableEditing} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setProcurementDraftActive} onUpdate={id=>setModal({kind:"update",targetKind:"procurement",targetId:id})} onArchive={id=>void archive("procurement",id)}/>} memberTable={<ProjectMembersTable key={`project-members-${selectedProject.id}`} projectId={selectedProject.id} snapshot={snapshot} busy={busy||customTableEditing} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setPeopleDraftActive}/>}/>
          :section==="workgroup"?<WorkgroupPage clientVersion={appInfo.version} availableVersion={updateOffer?.version}
             pendingUploads={groupStatus?.role==='member'&&offline?localWorkspaceEdits(offline).filter(edit=>!edit.nasStored).length:undefined}
             snapshot={savedLocal} sharedSnapshot={sharedData} workspaceBusy={busy} bindLocalPerson={bindLocalPerson} bindSharedPerson={(deviceId,personId,revision)=>act('bind_device_person',{deviceId,personId},revision)} claimSharedPerson={canClaimName?claimSharedPerson:undefined} sharedEnabled={sharedEnabled} onPeople={sharedData?()=>page("people"):undefined} onWorkspaceRefresh={()=>{void refreshLocal().catch(()=>{});void refreshShared();refreshNas();}} onOpenShared={openShared} nasStatus={nasStatus} onNasChange={receiveNasStatus} onNasRefresh={refreshNas}/>
          :section==="calendar"?<WorkCalendar data={{...snapshot.data,dispatches:dispatchReadable?dispatchData.dispatches:[]}} today={today} me={localPerson?.id||''}
            revision={snapshot.revision} busy={busy} initial={calendarKind} save={act}
            dispatch={(id,dueDate)=>saveDispatch({operation:'set_deadline',id,dueDate},snapshot.revision)}
            editDeadline={!!sharedData?.dispatchDeadlineEdit&&dispatchOnline&&!!dispatchPersonId}
            canIssue={dispatchOnline&&!!dispatchPersonId&&canOpenCollaboration}
            open={(kind,id)=>{
              if(kind==='procurements')to({section:kind,projectId:null,tab:'任务节点',viewId:''},id,true);
              else openConflictRecord(kind,id);
            }}
            create={(kind,date)=>{
              if(to({section:kind==='dispatches'?'overview':kind,projectId:null,tab:'任务节点',viewId:''},undefined,true)){
                setOverviewView('team');setCalendarDate(date);
              }
            }}/>
          :section==="overview"?<>
             {dispatchReadable&&(overviewView==='team'?dispatchTable():<details open className="tm-card tm-section"><summary>我的交办</summary>{dispatchTable()}</details>)}
            {library.views.some(view=>view.favorite||view.id===library.homeId)&&<section className="tm-card tm-section">
              <div className="tm-sectionhead"><h2>常用任务视图</h2></div><div className="tm-task-view-actions">
                {library.views.filter(view=>view.favorite||view.id===library.homeId).map(view=><button className="tm-button" type="button" key={view.id} onClick={()=>openSavedView(view)}>{view.name}{view.id===library.homeId?' · 默认':''}</button>)}
              </div>
            </section>}
            {overviewView==='personal'
            ?<PersonalOverview onProject={goProject} person={localPerson} data={snapshot.data} reminders={reminders} today={today} formatDate={fmtDate} onChooseName={canClaimName&&!localPerson?()=>page("workgroup"):undefined} onTask={openDispatchTask} onDispatch={showDispatchFromReminder} onMentionRead={markMentionRead}/>
            :<Overview projects={activeProjects} taskProjects={projects} tasks={tasks} purchases={activePurchases} people={people} activities={snapshot.activities} personById={personById}
              marketCount={market.length} marketPriorityCount={market.filter(item=>item.importance===5).length} onPage={page}
              goProject={goProject} today={today} onTask={openReminderTask} onCreateTask={createTaskFromOverview} onCreateProject={()=>{
                if(!canNavigate())return;
                const previous=capture();remember(previous);
                setReturnStack(stack=>[...stack.slice(-14),previous]);
                showPosition(blank({section:'projects',projectId:null,tab:'任务节点',viewId:''}),undefined,false,true);
              }}/>}
          </>
           :section==="market"?<MarketTable snapshot={snapshot} busy={busy||customTableEditing} canPin={!!sharedData?.marketPin} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setMarketDraftActive} onOpenHistory={kind=>openRecovery('deleted',kind)}/>
           :section==="projects"?<ProjectTable allowAutoReset={allowAutoReset} key={restoration.sequence} initialCreate={restoration.createProject} snapshot={snapshot} typeOnCreate={!!sharedData?.projectType} busy={busy||customTableEditing} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onView={goProject} onEditingChange={setProjectDraftActive} onOpenHistory={kind=>openRecovery('deleted',kind)}/>
          :section==="tasks"?<TaskTable insertBeforeSupported={!!sharedData?.taskInsertBefore} key={`workbench-tasks-${restoration.sequence}`} {...taskNavigation()} initialDate={calendarDate} initialCreate={restoration.createTask||!!calendarDate} settingsScope={groupStatus?.group_id||snapshot.viewer.userId||'local'} canManageColumns={isAdmin} riskEditable={!!sharedData?.taskRisk} customEditable={!!sharedData?.taskCustomFields} columnRemoval={!!sharedData?.tableFields} snapshot={snapshot} busy={busy} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setTaskDraftActive}/>
          :section==="procurements"?<ProcurementTable focusPurchaseId={taskFocus?.id} initialDate={calendarDate} insertAtSupported={!!sharedData?.tableInsertAt} snapshot={snapshot} busy={busy||customTableEditing} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setProcurementDraftActive} onUpdate={id=>setModal({kind:"update",targetKind:"procurement",targetId:id})} onArchive={id=>void archive("procurement",id)}/>
           :section==="people"?<PeopleTable devices={groupStatus?.configured?groupStatus.devices:undefined} localMemberId={groupStatus?.local_member_id} snapshot={snapshot} busy={busy||customTableEditing} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setPeopleDraftActive} onOpenHistory={kind=>openRecovery('deleted',kind)}/>
          :section==="archive"?<WorkspaceRecovery act={act} revision={snapshot.revision} busy={busy} projects={projects} tasks={tasks} market={snapshot.data.marketOpportunities??[]} request={recoveryRequest} deletedDispatches={dispatchReadable&&sharedData?.dispatchRowActions?sharedData.deletedDispatches??[]:undefined} dispatchPersonId={dispatchPersonId} canRestoreDispatch={dispatchOnline} purchases={procurements} people={people} onRestore={archive} onView={(kind,id)=>setModal({kind:"archive_view",targetKind:kind,targetId:id})}
            dispatchArchive={dispatchReadable&&sharedData?.dispatchArchive?{
              count:dispatchData.dispatches?.filter(item=>item.archivedAt).length||0, focusedId:dispatchFocus?.id,
              content:dispatchTable(true),onLeave:()=>setDispatchFocus(null),
            }:undefined}/>
           :<WorkspaceActivities scope="team" activities={snapshot.activities}/>
        }
        {cellPreview}
        </Fragment>
      </div>
      <footer className="desktop-workspace-footer" data-workspace-revision={sharedData?.revision}>
         {appInfo.test_data?'测试数据 · ':''}{sharedData?<button type="button" className="tm-button ghost tm-sync-version" disabled={!canOpenCollaboration} onClick={()=>setCollaborationPanel('offline')}>团队数据 · {dataVersionLabel}</button>:workspaceAvailability}
        {" · 软件版本 "}{appInfo.version}
      </footer>
    </main>
    {collaborationPanel==='appearance'&&isAdmin&&<TeamAppearance initial={team} onSave={value=>act('save_team_profile',value)} onClose={()=>setCollaborationPanel(null)}/>}
    {collaborationPanel==='messages'&&<GroupMessages author={device=>personForDevice(device)?.name||groupStatus?.devices.find(row=>row.device_id===device)?.display_name||'工作组成员'} onClose={()=>setCollaborationPanel(null)}/>}
    {collaborationPanel==='reminders'&&<AntModal title="提醒" open footer={unread>0?<Button onClick={()=>markMentionRead()}>提及全部已读</Button>:null}
      focusable={{focusTriggerAfterClose:false}} onCancel={()=>setCollaborationPanel(null)}>
      <div className="tm-reminder-modal"><WorkReminders reminders={reminders} today={today} onTask={openDispatchTask} onDispatch={showDispatchFromReminder} onMentionRead={markMentionRead}/></div>
    </AntModal>}
    {collaborationPanel==='offline'&&<WorkspaceSyncPanel info={appInfo} offline={offline} adminConnected={adminConnected} ready={!!sharedData} busy={busy}
      version={dataVersionLabel} confirmedAt={confirmedAt} error={sharedError} status={syncStatus} nas={nasStatus} onClose={()=>setCollaborationPanel(null)} onRefresh={refresh}
      canOpenRecord={(table,id)=>openConflictRecord(table,id,true)} onOpenRecord={openConflictRecord}
      recordName={(table,id)=>table==='people'?personById(id)?.name:table==='projects'?projectById(id)?.name:tasks.find(task=>task.id===id)?.title}
      onResolve={async edit=>{
        const field=edit.details?.fields[0];
        if(!field?.recordId||edit.own===false||!edit.issue)return;
        const key=field.path[field.path.length-1];
        const cell={table:field.table,id:field.recordId,field:key,childId:field.path[1]?.startsWith('@')?field.path[1].slice(1):undefined,
          before:field.before,after:field.local};
        if(!cellEdit(snapshot.data,cell,field.local)){setNotice('请前往原记录重新编辑');return;}
        const choice=await resolveFields([{key,field:cellNames[key]??key,before:field.before,current:field.team,mine:field.local}],appModal);
        if(choice==='cancel')return;
        if(choice==='latest'){
          await write(async()=>{await runSharedMutation(()=>call('accept_workspace_team_value',{id:edit.id,revision:snapshot.revision}));
            await refreshShared(false);return '已采用团队值';});
        }else{
          const action=cellEdit(snapshot.data,cell,choice[key]??field.local);
          if(action)await write(async()=>{
            const result=await applySharedAction(snapshot.revision,action.action,action.payload);
            recordEdit(snapshot,result,action.action,action.payload);
            return '已提交修正，等待同步';
          });
        }
      }}
      onWithdraw={async(id)=>{if(await confirmAction('撤回这项待同步修改？如需保留内容，请先复制修改。'))await write(async()=>{await runSharedMutation(()=>withdrawWorkspaceEdit(id));await refreshShared(false);return '已撤回待同步修改';});}}
      onDiscard={async()=>{if(await confirmAction('清除本机待提交修改？请确认已复制需要保留的内容。'))await write(async()=>{
        await runSharedMutation(async()=>{
          await discardOfflineEdits();const local=await readWorkspaceSync();setOffline(local);
          if(local.snapshot)receiveShared(local.snapshot,true);
        });
        await refreshShared(false);return '已清除待提交修改';
      });}}/>}
    {groupStatus?.configured&&<ClientUpdateDialog open={updateOpen} admin={isAdmin} nasUpdates={nasUpdates} online={updateSourceAvailable} installing={installing} systemAuthorization={appInfo.ota_requires_system_auth} offer={updateOffer} onCheck={checkClientUpdate} onClose={()=>setUpdateOpen(false)} onInstallingChange={setInstalling}/>}
    {modal?.kind==="archive_view"&&<ArchiveViewModal act={act} busy={busy} kind={modal.targetKind!} id={modal.targetId!} snapshot={snapshot} close={()=>setModal(null)} onView={(kind,id)=>setModal({kind:"archive_view",targetKind:kind,targetId:id})}/>}
    {modal&&modal.kind!=="archive_view"&&<EditModal key={`${modal.kind}-${modal.id||"new"}-${modal.targetId||""}`} modal={modal as Exclude<Modal,null> & {kind:"person"|"project"|"task"|"procurement"|"update"}} snapshot={snapshot} busy={busy} act={act} error={updateError} close={()=>{setUpdateError("");setModal(null)}} refresh={loaded=>refreshShared(false,loaded)} />}
    {locatorOpen&&<WorkLocator items={locatorItems} editing={tableDraftActive||busy} onClose={closeLocator} onSelect={openResult}/>}
    <CellConflicts edits={offline?.edits} enabled={canOpenCollaboration} open={()=>setCollaborationPanel('offline')}/>
    <CellTimeline snapshot={snapshot} busy={busy||tableDraftActive} act={act}/>
    {detailsTask&&<TaskSidePanel timeline={<CellTimeline taskId={detailsTask.id} snapshot={snapshot} busy={busy||tableDraftActive} act={act}/>} task={detailsTask} tasks={tasks} people={people} progress={detailProgress} onClose={closeDetails} onTask={openReminderTask}/>}
    {planningDialog&&<ProjectTemplateDialog source={planningDialog.project}
      templates={snapshot.data.projectTemplates||[]} today={today} busy={busy} notice={notice} onClose={()=>setPlanningDialog(null)} onSave={act}/>}
    {notice&&<div className="tm-toast" role="status">{notice}</div>}
  </div></TaskReferenceProvider></WorkspaceFieldRuntime.Provider></DraftSessionContext.Provider>;
}

function Empty({title,description,action}:{title:string;description:string;action?:React.ReactNode}){return <div className="tm-empty"><div className="tm-emptyicon"><FileText size={19}/></div><strong>{title}</strong><p>{description}</p>{action}</div>}
function Progress({value}:{value:number}){return <span style={{display:"flex",alignItems:"center",gap:7}}><span className="tm-progress"><span style={{width:`${Math.max(0,Math.min(100,value))}%`}}/></span><span style={{fontSize:10,color:"#758078"}}>{value}%</span></span>}
function Overview({projects,taskProjects,tasks,purchases,people,activities,personById,marketCount,marketPriorityCount,onPage,goProject,today,onTask,onCreateTask,onCreateProject}:{projects:Project[];taskProjects:Project[];tasks:Task[];purchases:Procurement[];people:Person[];activities:ActivityItem[];personById:(id:string)=>Person|undefined;marketCount:number;marketPriorityCount:number;onPage:(section:Section)=>void;goProject:(id:string)=>void;today:string;onTask:(id:string)=>void;onCreateTask:()=>void;onCreateProject:()=>void}){
 const rollups=taskProgressRollups(tasks);
 const archivedProjects=new Set(taskProjects.filter(project=>project.archived).map(project=>project.id));
 const visibleTasks=tasks.filter(task=>!task.archived&&!task.deletedAt);
 const activeTasks=visibleTasks.filter(task=>(rollups.get(task.id)??task.progress)!==100&&!archivedProjects.has(task.projectId));
 const activePurchases=purchases.filter(purchase=>purchase.status==="active");
 const {upcoming,overdueTasks}=teamTaskDeadlines(activeTasks,today);
 const recentTasks=[...overdueTasks,...upcoming];
 const entries=[
   {page:'projects',label:'项目管理',count:projects.length,note:`${projects.filter(project=>project.status==='active').length} 个进行中`,icon:FolderKanban},
   {page:'market',label:'市场开发',count:marketCount,note:`${marketPriorityCount} 条五星重点需求`,icon:Megaphone},
   {page:'tasks',label:'任务跟踪',count:visibleTasks.length,note:`${activeTasks.length} 项未完成`,icon:ListTodo},
   {page:'procurements',label:'采购管理',count:activePurchases.length,note:`进行中 · ${currency(activePurchases.reduce((sum,purchase)=>sum+purchase.amount,0))}`,icon:ShoppingCart},
   {page:'people',label:'人员管理',count:people.filter(person=>person.active&&!person.deletedAt).length,note:'当前有效成员',icon:Users},
 ] as const;
 return <><nav className="tm-overview-links" aria-label="工作总览快捷入口">
   {entries.map(({page,label,count,note,icon:Icon})=><button key={page} type="button" className="tm-card tm-overview-link" onClick={()=>onPage(page)}>
     <span className="tm-overview-link-label"><Icon size={15} aria-hidden="true"/>{label}</span>
     <strong>{count}</strong><span className="tm-overview-link-note">{note}</span>
     <ChevronRight className="tm-overview-link-arrow" size={15} aria-hidden="true"/>
   </button>)}
 </nav>
 <div className="tm-grid2"><section className="tm-card tm-section"><div className="tm-sectionhead"><div><h2>项目进展</h2><span>团队当前推进中的项目</span></div><button className="tm-button ghost" onClick={()=>onPage("projects")}>查看项目 <ChevronRight size={14}/></button></div>{projects.length?<div className="tm-list">{projects.slice(0,5).map(p=>{const progress=projectProgress(p,tasks,rollups);return <button key={p.id} className="tm-listitem" style={{border:0,background:"transparent",textAlign:"left",cursor:"pointer"}} onClick={()=>goProject(p.id)}><span className="tm-projectmark"><FolderKanban size={15}/></span><span style={{flex:1}}><span className="tm-primarytext"><TaskReferenceText text={p.name} links={false}/></span><span className="tm-secondary">负责人：{personById(p.ownerId)?.name||"未分配"} · 截止 {fmtDate(p.dueDate)}</span></span><span style={{width:130}}><Progress value={progress}/></span></button>})}</div>:<Empty title="还没有项目" description="创建第一个项目，开始组织团队工作。" action={<button className="tm-button primary" onClick={onCreateProject}><Plus size={14}/>创建项目</button>}/>}</section>
 <section className="tm-card tm-section" aria-label="近期任务">
   <div className="tm-sectionhead"><div><h2>近期任务</h2><span>{upcoming.length} 项 7 天内到期{overdueTasks.length>0&&<> · <span className="tm-overview-overdue">{overdueTasks.length} 项已逾期</span></>}</span></div>
     <button className="tm-button ghost" disabled={!projects.length} onClick={onCreateTask}>新建 <Plus size={14}/></button>
   </div>
   {recentTasks.length?<div className="tm-list" style={{maxHeight:320,overflowY:"auto"}}>{recentTasks.map(task=><button key={task.id} className="tm-listitem"
     style={{border:0,background:"transparent",textAlign:"left"}} title="定位到任务跟踪" onClick={()=>onTask(task.id)}>
     <span className="tm-timeline-dot"/><span style={{flex:1}}><span className="tm-primarytext"><TaskReferenceText text={task.title} links={false}/></span>
       <span className="tm-secondary">{projectByLabel(taskProjects,task.projectId)} · {personById(task.ownerId)?.name||"未分配"}</span></span>
     <span className="tm-secondary" style={{textAlign:"right"}}>{task.dueDate<today&&<><strong className="tm-overview-overdue">{taskDeadline(task,today).label}</strong><br/></>}{fmtDate(task.dueDate)}</span></button>)}</div>
     :<Empty title="暂无逾期或未来 7 天到期的任务" description=""/>}
 </section></div>
 <WorkspaceActivities scope="recent" activities={activities} onOpenAll={()=>onPage('activity')}/>
 </>;}
function projectByLabel(projects:Project[],id:string){return projects.find(p=>p.id===id)?.name||"项目已归档"}
export function ProjectDetail({project,taskTable,memberTable,purchaseTable,taskCount,purchaseCount,activities,tab,setTab}:{
  project:Project;taskTable:React.ReactNode;memberTable:React.ReactNode;purchaseTable:React.ReactNode;
  taskCount:number;purchaseCount:number;activities:ActivityItem[];tab:string;setTab:(tab:string)=>void;
}){
 return <>
  {(project.archived||project.deletedAt)&&<div className="tm-archivebox">{project.deletedAt?"此项目已删除，请返回项目管理的已删除项目中恢复。":"此项目已归档，内容为只读。恢复项目后可以继续编辑。"}</div>}
  <div className="tm-tabs" aria-label="项目详情">
    {[{name:"任务节点",count:taskCount},{name:"采购流程",count:purchaseCount},{name:"项目成员"},{name:"动态记录"}].map(({name,count})=>
      <button type="button" className={`tm-tab ${tab===name?"active":""}`} key={name} aria-pressed={tab===name} onClick={()=>setTab(name)}>{name}{count===undefined?"":` · ${count}`}</button>)}
  </div>
 {tab==="任务节点"&&taskTable}
 {tab==="采购流程"&&purchaseTable}
 {tab==="项目成员"&&memberTable}
 {tab==="动态记录"&&<WorkspaceActivities key={project.id} scope="project" projectId={project.id} activities={activities}/>}
 </>;
}

type AnyRecord = Record<string, any>;
function EditModal({modal,snapshot,busy,act,close:dismiss,refresh,error}:{error:string;modal:Exclude<Modal,null> & {kind:"person"|"project"|"task"|"procurement"|"update"};snapshot:Snapshot;busy:boolean;act:(action:string,payload:Record<string,unknown>,expectedRevision?:number)=>Promise<boolean>;close:()=>void;refresh:(loaded:(revision:number)=>void)=>Promise<void>}){
 const editRevision=useRef(snapshot.revision).current;
 const [reviewedRevision,setReviewedRevision]=useState(editRevision);
 const [refreshingDraft,setRefreshingDraft]=useState(false);
 const [refreshFailed,setRefreshFailed]=useState(false);
 const reloadDraft=async()=>{
   setRefreshingDraft(true);
   let loaded=false;
   try{await refresh(revision=>{loaded=true;setReviewedRevision(revision);});}
   finally{setRefreshFailed(!loaded);setRefreshingDraft(false);}
 };
 const {people,projects,tasks,procurements}=snapshot.data;const existing=modal.id?({person:people,project:projects,task:tasks,procurement:procurements} as Record<string,AnyRecord[]>)[modal.kind]?.find(x=>x.id===modal.id):undefined;
 const relatedProject=modal.kind==="task"||modal.kind==="procurement"?projects.find(p=>p.id===(existing?.projectId||"")):undefined;
 const [form,setForm]=useState<AnyRecord>(()=>existing?{...existing,memberIds:[...(existing.memberIds||[])],collaboratorIds:[...(existing.collaboratorIds||[])],dependencyIds:[...(existing.dependencyIds||[])],steps:(existing.steps||[]).map((x:ProcurementStep)=>({...x}))}:initialForm(modal.kind,modal.targetKind,modal.targetId));
 const [comment,setComment]=useState("");const targetUpdates=modal.kind==="update"?(modal.targetKind==="task"?tasks.find(t=>t.id===modal.targetId)?.updates:procurements.find(p=>p.id===modal.targetId)?.updates)||[]:[];
 const automaticProgress=modal.kind==="task"&&form.id?taskProgressRollups(tasks).get(form.id):undefined;
 const set=(k:string,v:any)=>setForm((f:AnyRecord)=>({...f,[k]:v}));
 const title=modal.kind==="update"?"添加动态":`${existing?"编辑":"新建"}${({person:"成员",project:"项目",task:"任务节点",procurement:"采购事项"} as Record<string,string>)[modal.kind]}`;
 const parentArchived=relatedProject?.archived;
 const save=async(e:React.FormEvent)=>{e.preventDefault();if(refreshingDraft||refreshFailed||busy)return;
   if(modal.kind==="update"){if(!comment.trim())return;await act("add_update",{kind:modal.targetKind,id:modal.targetId,text:comment.trim()},reviewedRevision);return;}
   if(["project","task","procurement"].includes(modal.kind)&&!form.ownerId){showInfo("请选择负责人。");return;}
   if(modal.kind==="task"&&form.projectId){const deps=tasks.filter(t=>form.dependencyIds.includes(t.id));if(["in_progress","done"].includes(form.status)&&deps.some(t=>t.status!=="done")){showInfo("请先完成所有依赖任务，再启动或完成此节点。");return;}}
   if(modal.kind==="procurement"){form.steps=form.steps.map((s:AnyRecord)=>({...s}));}
   const payload={...form};delete payload.createdAt;delete payload.updatedAt;delete payload.archived;delete payload.updates;delete payload.archiveContext;
   await act(`save_${modal.kind}`,payload,editRevision);
 };
 const titleField=(label:string,key:string,opts:AnyRecord={})=><Field label={label} full={opts.full}>{!opts.type&&key!=="code"&&(modal.kind!=="person"||key!=="name")?<TaskTextInput className="tm-input" maxLength={key==="supplier"?200:120} required={opts.required!==false} excludeTaskId={modal.kind==="task"?modal.id:undefined} value={form[key]??""} onValueChange={value=>set(key,value)} placeholder={opts.placeholder}/>:<input className="tm-input" required={opts.required!==false} type={opts.type||"text"} step={opts.type==="number"?(opts.step||"0.01"):undefined} min={opts.type==="number"?(opts.min??0):undefined} value={form[key]??""} onChange={e=>set(key,opts.type==="number"?Number(e.target.value):e.target.value)} placeholder={opts.placeholder}/>}</Field>;
 const ownerField=(label:string)=><PersonPicker label={label} people={people} required disabled={busy} value={form.ownerId||""} onChange={id=>set("ownerId",id)}/>;
 const close=async()=>{
   if(busy)return;
   if(modal.kind==='update'&&comment.trim()&&!await confirmAction('新增动态尚未保存，确定放弃输入内容吗？'))return;
   dismiss();
 };
 const saveDisabled=busy||refreshingDraft||refreshFailed||(modal.kind==='update'&&!comment.trim())||!!parentArchived||(!people.length&&["project","task","procurement"].includes(modal.kind));
 return <div className="tm-modalback" onMouseDown={e=>{if(e.target===e.currentTarget)close();}}><form className="tm-modal" role="dialog" aria-label={title} onSubmit={save}><div className="tm-modalhead"><div><h2>{title}</h2><div className="tm-secondary">{modal.kind==="update"?"记录任务或采购的进展与讨论":parentArchived?"所属项目已归档，请先恢复项目":"信息将保存到团队工作区"}</div></div><button type="button" className="tm-iconbtn" onClick={close}><X size={16}/></button></div><div className="tm-modalbody">
 {needsNoData(people,projects,modal.kind)&&<div className="tm-warning">请先添加团队成员{["task","procurement"].includes(modal.kind)?"和项目":""}，再创建此记录。</div>}
 {modal.kind==="update"?<><section className="tm-card tm-section" style={{marginBottom:15}}><div className="tm-sectionhead"><h2>历史跟踪记录</h2><span>{targetUpdates.length} 条</span></div><HistoryList updates={targetUpdates}/></section><Field label="新增动态"><TaskTextArea autoFocus className="tm-textarea" required maxLength={2000} disabled={busy} value={comment} onValueChange={value=>setComment(value)} placeholder="记录进展、风险或需要协作的事项…"/> {comment&&!comment.trim()&&<span role="alert">请输入非空白内容</span>}
 {error&&<div className="tm-warning" role="alert">{refreshFailed?'未能读取新版本，输入已保留。':error} <button className="tm-button" type="button" disabled={busy||refreshingDraft} onClick={reloadDraft}>{refreshingDraft?'正在刷新…':'刷新记录并保留输入'}</button></div>}
 <span className="tm-secondary">动态将关联到对应的{modal.targetKind==="task"?"任务":"采购事项"}。</span></Field></>
 :modal.kind==="person"?<div className="tm-formgrid">{titleField("姓名","name")}{titleField("岗位 / 角色","role",{required:false})}{titleField("所属部门","department",{required:false})}{titleField("邮箱","email",{type:"email",required:false})}<Field label="成员状态"><select className="tm-select" value={form.active===false?"false":"true"} onChange={e=>set("active",e.target.value==="true")}><option value="true">在职</option><option value="false">已停用</option></select></Field></div>
 :modal.kind==="project"?<div className="tm-formgrid">{titleField("项目名称","name")}{titleField("项目编号","code",{required:false})}<Field label="项目负责人">{ownerField("项目负责人")}</Field><Field label="项目状态"><select className="tm-select" value={form.status} onChange={e=>set("status",e.target.value)}>{Object.entries(PROJECT_STATUS).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></Field><Field label="优先级"><select className="tm-select" value={form.priority} onChange={e=>set("priority",e.target.value)}>{Object.entries(PRIORITY).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></Field>{titleField("开始日期","startDate",{type:"date",required:false})}{titleField("计划完成日期","dueDate",{type:"date",required:false})}{titleField("项目预算（元）","budget",{type:"number",required:false})}<Field label="项目成员" full><PersonPicker label="项目成员" placeholder="选择项目成员" people={people} multiple disabled={busy} lockedPerson={{id:form.ownerId,reason:"项目负责人"}} value={form.memberIds||[]} onChange={ids=>set("memberIds",ids)}/></Field><Field label="项目说明" full><TaskTextArea className="tm-textarea" value={form.description||""} onValueChange={value=>set("description",value)} placeholder="项目目标、范围和交付说明"/></Field></div>
 :modal.kind==="task"?<div className="tm-formgrid">{titleField("任务名称","title",{full:true})}<Field label="所属项目">{projectSelect(form.projectId,set,"projectId",projects.filter(p=>!p.archived&&!p.deletedAt))}</Field><Field label="上级任务"><select className="tm-select" value={form.parentTaskId||""} onChange={e=>set("parentTaskId",e.target.value)}><option value="">根任务</option>{tasks.filter(t=>t.projectId===form.projectId&&t.id!==form.id&&!t.archived&&!t.deletedAt).map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></Field><Field label="任务状态"><select className="tm-select" value={form.status} onChange={e=>set("status",e.target.value)}>{Object.entries(TASK_STATUS).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></Field><Field label="负责人">{ownerField("负责人")}</Field><Field label="优先级"><select className="tm-select" value={form.priority} onChange={e=>set("priority",e.target.value)}>{Object.entries(PRIORITY).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></Field>{titleField("开始日期","startDate",{type:"date",required:false})}{titleField("截止日期","dueDate",{type:"date",required:false})}<Field label={`${automaticProgress===undefined?"进度":"自动进度"} · ${automaticProgress??form.progress??0}%`}><input className="tm-input" type="range" min="0" max="100" step="5" disabled={automaticProgress!==undefined} value={automaticProgress??form.progress??0} onChange={e=>set("progress",Number(e.target.value))}/>{automaticProgress!==undefined&&<span className="tm-secondary">按直属子项逐级汇总；已归档计入，删除/取消项排除。</span>}</Field><Field label="里程碑"><label className="tm-check"><input type="checkbox" checked={!!form.milestone} onChange={e=>set("milestone",e.target.checked)}/>标记为关键里程碑</label></Field><Field label="协作者" full><PersonPicker label="任务协作者" placeholder="选择协作者" people={people.filter(person=>person.id!==form.ownerId)} multiple disabled={busy} value={form.collaboratorIds||[]} onChange={ids=>set("collaboratorIds",ids)}/></Field><Field label="前置依赖" full><CheckGroup options={tasks.filter(t=>t.projectId===form.projectId&&t.id!==form.id&&!t.archived&&!t.deletedAt).map(t=>[t.id,t.title] as [string,string])} values={form.dependencyIds||[]} onChange={v=>set("dependencyIds",v)}/><span className="tm-secondary">只能选择同项目任务；启动或完成前需先完成依赖节点。</span></Field><Field label="执行情况" full><TaskTextArea className="tm-textarea" maxLength={5000} value={form.executionNote||""} onValueChange={value=>set("executionNote",value)} placeholder="记录当前进展、已完成事项或遇到的问题…"/></Field><Field label="任务说明" full><TaskTextArea className="tm-textarea" value={form.description||""} onValueChange={value=>set("description",value)} placeholder="任务范围与验收标准"/></Field></div>
 :<><div className="tm-formgrid">{titleField("采购事项","title",{full:true})}<Field label="所属项目">{projectSelect(form.projectId,set,"projectId",projects.filter(p=>!p.archived&&!p.deletedAt))}</Field><Field label="采购负责人">{ownerField("采购负责人")}</Field>{titleField("供应商","supplier",{required:false})}{titleField("预算金额（元）","amount",{type:"number",required:false})}{titleField("计划完成日期","dueDate",{type:"date",required:false})}<Field label="状态"><select className="tm-select" value={form.status} onChange={e=>set("status",e.target.value)}><option value="active">进行中</option><option value="completed" disabled={form.steps?.some((s:AnyRecord)=>s.status!=="done")}>已完成（需全部步骤完成）</option><option value="cancelled">已取消</option></select></Field><Field label="采购说明" full><TaskTextArea className="tm-textarea" value={form.description||""} onValueChange={value=>set("description",value)} placeholder="采购用途与规格说明"/></Field></div><div style={{display:"flex",justifyContent:"space-between",alignItems:"center",margin:"20px 0 10px"}}><div><b style={{fontSize:12}}>采购流程步骤</b><div className="tm-secondary">按顺序执行，仅可推进当前步骤</div></div><button type="button" className="tm-button" onClick={()=>set("steps",[...form.steps,{id:`new-${Date.now()}`,name:"新流程步骤",ownerId:form.ownerId||"",status:"pending",dueDate:"",note:""}])}><Plus size={13}/>添加步骤</button></div>{form.steps.map((step:AnyRecord,index:number)=><div className="tm-step" key={step.id}><span className="tm-stepnum">{index+1}</span><TaskTextInput className="tm-input" aria-label="步骤名称" maxLength={120} value={step.name} onValueChange={value=>patchStep(index,{name:value})}/><select className="tm-select" aria-label="步骤状态" value={step.status} onChange={e=>patchStep(index,{status:e.target.value})}>{stepOptions(form.steps,index).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select><input className="tm-input step-note" type="date" aria-label="步骤到期日" value={step.dueDate||""} onChange={e=>patchStep(index,{dueDate:e.target.value})}/><span className="tm-stepactions"><button type="button" className="tm-iconbtn" aria-label="上移步骤" disabled={index===0} onClick={()=>moveStep(index,-1)}><ArrowUp size={12}/></button><button type="button" className="tm-iconbtn" aria-label="下移步骤" disabled={index===form.steps.length-1} onClick={()=>moveStep(index,1)}><ArrowDown size={12}/></button><button type="button" className="tm-iconbtn" aria-label="删除步骤" onClick={()=>set("steps",form.steps.filter((_:AnyRecord,i:number)=>i!==index))}><X size={13}/></button></span><div/><PersonPicker label="步骤负责人" people={people} disabled={busy} value={step.ownerId||""} onChange={ownerId=>patchStep(index,{ownerId})}/><input className="tm-input step-note" style={{gridColumn:"span 2"}} placeholder="备注" value={step.note||""} onChange={e=>patchStep(index,{note:e.target.value})}/></div>)}</>}
 </div><div className="tm-modalfoot"><button type="button" className="tm-button" onClick={close}>取消</button><button className="tm-button primary" disabled={saveDisabled}>{busy?<LoaderCircle size={14} className="animate-spin"/>:<Check size={14}/>}保存</button></div></form></div>;
 function moveStep(index:number,direction:number){const next=[...form.steps];const target=index+direction;if(target<0||target>=next.length)return;[next[index],next[target]]=[next[target],next[index]];set("steps",next);}
 function patchStep(index:number,patch:AnyRecord){set("steps",form.steps.map((s:AnyRecord,i:number)=>i===index?{...s,...patch}:s));}
}
function initialForm(kind:string,_targetKind?:string,targetId?:string):AnyRecord{if(kind==="person")return{name:"",role:"",department:"",email:"",active:true};if(kind==="project")return{name:"",code:"",description:"",ownerId:"",memberIds:[],status:"planning",priority:"medium",startDate:dateNow(),dueDate:"",budget:0};if(kind==="task")return{projectId:targetId||"",title:"",description:"",ownerId:"",collaboratorIds:[],status:"todo",priority:"medium",startDate:dateNow(),dueDate:"",progress:0,dependencyIds:[],milestone:false};if(kind==="procurement")return{projectId:targetId||"",title:"",description:"",ownerId:"",supplier:"",amount:0,dueDate:"",status:"active",steps:DEFAULT_STEPS.map(name=>({id:`new-${Math.random().toString(36).slice(2)}`,name,ownerId:"",status:"pending",dueDate:"",note:""}))};return{};}
function Field({label,children,full=false}:{label:string;children:React.ReactNode;full?:boolean}){return <div className={`tm-field ${full?"full":""}`}><label>{label}</label>{children}</div>}
function projectSelect(value:string,set:(key:string,v:string)=>void,key:string,options:Project[]){return <select className="tm-select" required value={value||""} onChange={e=>set(key,e.target.value)}><option value="">请选择项目</option>{options.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}</select>}
function CheckGroup({options,values,onChange}:{options:[string,string][];values:string[];onChange:(s:string[])=>void}){return options.length?<div className="tm-checks">{options.map(([v,l])=><label className="tm-check" key={v}><input type="checkbox" checked={values.includes(v)} onChange={e=>onChange(e.target.checked?[...values,v]:values.filter(x=>x!==v))}/>{l}</label>)}</div>:<span className="tm-secondary">暂无可选成员或任务</span>}
function needsNoData(people:Person[],projects:Project[],kind:string){return ["task","procurement"].includes(kind)&&(!projects.some(p=>!p.archived)||!people.some(p=>p.active&&!p.deletedAt))||kind==="project"&&!people.some(p=>p.active&&!p.deletedAt)}
function stepOptions(steps:AnyRecord[],index:number):[string,string][]{const prevDone=steps.slice(0,index).every(s=>s.status==="done");const current=steps[index].status;const allowed=current==="pending"?["pending",...(prevDone?["in_progress"]:[])]:current==="in_progress"?["in_progress",...(prevDone?["done"]:[])]:[current];return [["pending","待处理"],["in_progress","进行中"],["done","已完成"]].filter(([v])=>allowed.includes(v)) as [string,string][];}

export function ArchiveViewModal({kind,id,snapshot,close,onView,act,busy}:{act:RowAct;busy:boolean;onView?:(kind:"project"|"task"|"procurement",id:string)=>void;kind:"project"|"task"|"procurement";id:string;snapshot:Snapshot;close:()=>void}){
 const {projects,tasks,procurements,people}=snapshot.data;const project=projects.find(x=>x.id===id);const task=tasks.find(x=>x.id===id);const purchase=procurements.find(x=>x.id===id);const item=kind==="project"?project:kind==="task"?task:purchase;const person=(pid:string)=>people.find(p=>p.id===pid);const title=item?("name" in item?item.name:item.title):"档案记录";const relatedTasks=project?tasks.filter(t=>t.projectId===project.id&&!t.deletedAt):[];const relatedPurchases=project?procurements.filter(p=>p.projectId===project.id):[];
 return <div className="tm-modalback" onMouseDown={e=>{if(e.target===e.currentTarget)close();}}><div className="tm-modal"><div className="tm-modalhead"><div><h2>{kind==="project"?"项目档案详情":kind==="task"?"任务档案详情":"采购档案详情"}</h2><div className="tm-secondary">{title} · 只读查看</div></div><button className="tm-iconbtn" onClick={close}><X size={16}/></button></div><div className="tm-modalbody">
 {!item?<Empty title="档案记录不存在" description="该记录可能已被移除或刷新。"/>:kind==="project"&&project?<><section className="tm-card tm-section"><div className="tm-detailmetrics"><Metric label="项目编号" value={project.code||"未设置"}/><Metric label="项目状态" value={statusName(project.status)}/><Metric label="负责人" value={person(project.ownerId)?.name||"未分配"}/><Metric label="计划周期" value={`${fmtDate(project.startDate)} – ${fmtDate(project.dueDate)}`}/><Metric label="预算" value={currency(project.budget)}/><Metric label="成员" value={project.memberIds.map(pid=>person(pid)?.name).filter(Boolean).join("、")||"暂无"}/></div><p className="tm-subtitle"><TaskReferenceText text={project.description||"暂无项目说明"}/></p></section><section className="tm-card tm-section" style={{marginTop:12}}><div className="tm-sectionhead"><h2>关联任务与完整跟踪</h2><span>{relatedTasks.length} 项</span></div>{relatedTasks.length?<ArchiveTaskTable tasks={relatedTasks} projects={projects} people={people} includeAll busy={busy} revision={snapshot.revision} onReorder={(id,targetId,placement,version)=>act("reorder_rows",{kind:"tasks",id,targetId,placement},version)} onView={onView?id=>onView("task",id):undefined}/>:<Empty title="没有关联任务" description="此项目没有任务记录。"/>}</section><section className="tm-card tm-section" style={{marginTop:12}}><div className="tm-sectionhead"><h2>关联采购及流程记录</h2><span>{relatedPurchases.length} 项</span></div>{relatedPurchases.length?relatedPurchases.map(p=><div className="tm-listitem" key={p.id} style={{display:"block"}}><b>{p.title}</b><div className="tm-secondary">{statusName(p.status)} · {person(p.ownerId)?.name||"未分配"} · {p.supplier||"供应商未填写"} · {currency(p.amount)}</div>{p.steps.map((s,i)=><div className="tm-secondary" key={s.id} style={{marginTop:5}}>{i+1}. {s.name} · {statusName(s.status)} · {person(s.ownerId)?.name||"未分配"} · {fmtDate(s.dueDate)}{s.note?` · ${s.note}`:""}</div>)}<HistoryList updates={p.updates}/></div>):<Empty title="没有关联采购" description="此项目没有采购记录。"/>}</section><WorkspaceActivities scope="project" projectId={project.id} activities={snapshot.activities}/></>
 :kind==="task"&&task?<><section className="tm-card tm-section"><TaskArchiveDetails task={task} tasks={tasks} projects={projects}/><div className="tm-detailmetrics"><Metric label="所属项目" value={projectByLabel(projects,task.projectId)}/><Metric label="状态" value={statusName(task.status)}/><Metric label="负责人" value={person(task.ownerId)?.name||"未分配"}/><Metric label="优先级" value={PRIORITY[task.priority]}/><Metric label="计划周期" value={`${fmtDate(task.startDate)} – ${fmtDate(task.dueDate)}`}/><Metric label="进度" value={`${task.progress}%`}/><Metric label="里程碑" value={task.milestone?"是":"否"}/></div><p className="tm-subtitle"><TaskReferenceText text={task.description||"暂无任务说明"}/></p><p className="tt-execution-detail"><b>执行情况</b><br/><TaskReferenceText text={task.executionNote||"暂无执行情况"}/></p><p className="tm-secondary">协作者：{task.collaboratorIds.map(pid=>person(pid)?.name).filter(Boolean).join("、")||"无"}　·　依赖：{task.dependencyIds.map(d=>tasks.find(x=>x.id===d)?.title||"未知").join("、")||"无"}</p></section><section className="tm-card tm-section" style={{marginTop:12}}><div className="tm-sectionhead"><h2>任务跟踪记录</h2><span>{task.updates.length} 条</span></div><HistoryList updates={task.updates}/></section></>
 :kind==="procurement"&&purchase?<><section className="tm-card tm-section"><div className="tm-detailmetrics"><Metric label="所属项目" value={projectByLabel(projects,purchase.projectId)}/><Metric label="状态" value={statusName(purchase.status)}/><Metric label="负责人" value={person(purchase.ownerId)?.name||"未分配"}/><Metric label="供应商" value={purchase.supplier||"未填写"}/><Metric label="金额" value={currency(purchase.amount)}/><Metric label="截止日期" value={fmtDate(purchase.dueDate)}/></div><p className="tm-subtitle"><TaskReferenceText text={purchase.description||"暂无采购说明"}/></p></section><section className="tm-card tm-section" style={{marginTop:12}}><div className="tm-sectionhead"><h2>采购步骤及跟踪记录</h2><span>{purchase.steps.length} 步 · {purchase.updates.length} 条动态</span></div>{purchase.steps.map((s,i)=><div className="tm-listitem" key={s.id}><span className="tm-timeline-dot"/><span style={{flex:1}}>{i+1}. {s.name}<span className="tm-secondary">{statusName(s.status)} · {person(s.ownerId)?.name||"未分配"} · {fmtDate(s.dueDate)}{s.note?` · ${s.note}`:""}</span></span></div>)}<HistoryList updates={purchase.updates}/></section></>:null}
 </div><div className="tm-modalfoot"><button className="tm-button" onClick={close}>关闭</button></div></div></div>;
}
function Metric({label,value}:{label:string;value:string}){return <div className="tm-metric"><span>{label}</span><strong>{value}</strong></div>}
function HistoryList({updates}:{updates:{id:string;text:string;author:string;at:string}[]}){return updates.length?<div className="tm-list" style={{marginTop:10}}>{updates.map(u=><div className="tm-listitem" key={u.id}><span className="tm-timeline-dot"/><span style={{flex:1}}><b className="tm-primarytext">{u.author}</b><span className="tm-secondary">{new Date(u.at).toLocaleString("zh-CN")}</span><p style={{margin:"6px 0 0",fontSize:12,lineHeight:1.55,whiteSpace:"pre-wrap"}}><TaskReferenceText text={u.text}/></p></span></div>)}</div>:<div className="tm-secondary" style={{padding:"8px 0"}}>暂无跟踪记录</div>}
