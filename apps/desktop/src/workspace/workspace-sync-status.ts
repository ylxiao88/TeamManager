import type {OfflineWorkspace,WorkspaceSyncEdit} from '../api/groupContent';
import type {NasStatus} from '../api/nas';

export type WorkspaceSyncStatus = {label:string; tone:'normal'|'positive'|'pending'|'warning'; detail:string};

export function memberConnectionNote(nas:NasStatus|null) {
  if(nas?.paused)return null;
  const peer='暂未直连管理员。';
  if(nas?.nas_paused)return peer+'NAS 通信已暂停。';
  if(nas?.settings_error)return peer+'NAS 配置异常，请在设置中查看详情。';
  if(!nas?.workspace_sync)return peer+'客户端会自动重试直连。';
  if(nas.sync_error)return peer+'NAS 最近一次同步失败，请在设置中查看详情。';
  if(nas.sync_running)return peer+'正在与 NAS 同步。';
  if(!nas.sync_at)return peer+'正在等待首次 NAS 同步。';
  return peer+'最近一次 NAS 同步成功时间为 '+new Date(nas.sync_at).toLocaleString()+'。';
}

export const syncStages = {
  peer_fetch:'接收成员修改',
  authority_status:'查询管理员回执',
  authority_submit:'提交至管理员',
  authority_snapshot:'读取已确认数据',
};

export const syncReasons = {
  timeout:'本次连接超时',
  no_authority:'连接恢复后会自动继续同步',
  workgroup_network:'连接暂不可用',
  workgroup_unauthorized:'当前工作组授权不可用',
  workspace_rollback:'对端版本较旧，已保留本机数据',
  storage:'本机保存失败',
  receipt_missing:'管理员回执尚未核实，修改仍在队列中',
  snapshot_missing:'尚未收到与回执对应的团队数据',
};

export function syncReason(reason:string|null|undefined){
  if(!reason)return null;
  return Object.prototype.hasOwnProperty.call(syncReasons,reason)?syncReasons[reason as keyof typeof syncReasons]:'请检查连接和待同步修改';
}

export function syncStage(stage:string|null|undefined){
  if(!stage)return null;
  return Object.prototype.hasOwnProperty.call(syncStages,stage)?syncStages[stage as keyof typeof syncStages]:null;
}

export function isLocalEdit(edit:WorkspaceSyncEdit,peerSync:boolean|undefined){
  // The legacy queue contains only edits made on this device.
  return edit.own===true || (!peerSync && edit.own===undefined);
}

export function localWorkspaceEdits(offline:OfflineWorkspace|null){
  return offline?.edits.filter(edit=>isLocalEdit(edit,offline.peerSync))??[];
}

type SyncContext = {
  ready:boolean;
  configured:boolean|undefined;
  sharedEnabled:boolean|null;
  isAdmin:boolean;
  adminConnected:boolean;
  refreshing:boolean;
  error:string;
  offline:OfflineWorkspace|null;
  nas:Pick<NasStatus,'paused'|'nas_paused'|'sync_running'|'workspace_sync'|'sync_at'|'sync_error'>|null;
};

export function workspaceSyncStatus(context:SyncContext):WorkspaceSyncStatus{
  const {ready,configured,sharedEnabled,isAdmin,adminConnected,refreshing,error,offline,nas}=context;
  const local=localWorkspaceEdits(offline);
  if(nas?.paused){
    return {label:'通信已暂停',tone:'pending',detail:'本机数据已保留，恢复通信后继续同步。'};
  }
  if(offline?.conflict||local.some(edit=>edit.issue)){
    return {label:'修改冲突',tone:'warning',detail:'请核对你的修改与团队当前值，重新编辑后保存。'};
  }
  if(refreshing||(nas?.workspace_sync&&nas.sync_running&&(!ready||local.some(edit=>!edit.nasStored)))){
    return {label:'同步中',tone:'pending',detail:'正在刷新团队数据或上传待同步修改。'};
  }
  if(local.length){
    const nasSaved=local.filter(edit=>edit.nasStored).length;
    if(nasSaved===local.length){
      return {label:'已保存至 NAS',tone:'positive',detail:`${nasSaved} 项本机修改已收到 NAS 存储回执，正在校验修改。`};
    }
    if(local.every(edit=>edit.nasStored||(edit.peerCopies??0)>0)){
      return {label:'等待同步',tone:'pending',detail:'本机修改已送达成员设备或 NAS。'};
    }
    return {label:'本机已保存 · 待补传',tone:'pending',detail:'部分本机修改仍待补传，恢复连接后会自动提交。'};
  }
  if(offline?.edits.length){
    return {label:'等待同步',tone:'pending',detail:'收到的成员修改将在恢复连接后自动同步。'};
  }
  if(offline?.nasMerged && !nas?.sync_error && !nas?.nas_paused && !error && ready){
    return {label:'已同步',tone:'positive',detail:'NAS 上的签名修改已自动合并到工作台。'};
  }
  if(!isAdmin&&!adminConnected&&nas?.workspace_sync&&nas.nas_paused){
    return {label:'NAS 已暂停',tone:'pending',detail:'管理员离线，当前显示本机数据。成员直连仍可使用。'};
  }
  if(error)return {label:'同步异常',tone:'warning',detail:'请查看同步详情。'};
  if(!ready){
    if(configured===false)return {label:'未加入工作组',tone:'normal',detail:'创建或加入工作组后可同步团队数据。'};
    if(isAdmin&&sharedEnabled===false)return {label:'待开启共享',tone:'normal',detail:'请先开启共享工作台。'};
    return {label:'等待同步',tone:'pending',detail:'正在等待可用的团队数据。'};
  }
  if(!isAdmin&&!adminConnected){
    if(nas?.workspace_sync&&nas.sync_error){
      return {label:'同步异常',tone:'warning',detail:'NAS 最近一次同步失败，当前显示本机数据。'};
    }
    return nas?.workspace_sync&&nas.sync_at
      ?{label:'已读取 NAS',tone:'positive',detail:'显示从 NAS 读取的团队数据，管理员当前离线。'}
      :{label:'显示本机数据',tone:'pending',detail:'管理员当前离线，显示上次读取的团队数据。'};
  }
  return {label:'已同步',tone:'positive',detail:'本机没有待同步的修改。'};
}

function safeTime(value:string|null|undefined){
  if(!value)return null;
  const timestamp=Date.parse(value);
  return Number.isFinite(timestamp)?new Date(timestamp).toISOString():null;
}

function nonnegative(value:number|null|undefined){
  return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
}

export function workspaceSyncDiagnosticSummary(offline:OfflineWorkspace){
  const {diagnostics}=offline;
  const local=localWorkspaceEdits(offline);
  // Use a fixed list of fields. The payload, record names, IDs, and raw error messages can contain user data.
  return {
    本机待确认项数:local.length,
    已获NAS存储回执项数:local.filter(edit=>edit.nasStored).length,
    中转项数:offline.edits.length-local.length,
    需核对项数:offline.edits.filter(edit=>!!edit.issue).length,
    最近确认时间:safeTime(diagnostics?.lastSuccessfulConfirmationAt),
    最近尝试时间:safeTime(diagnostics?.lastAttemptAt),
    最近同步阶段:syncStage(diagnostics?.stage),
    最近同步说明:diagnostics?.awaitingAuthority?syncReasons.no_authority:syncReason(diagnostics?.reason),
    最近尝试耗时毫秒:nonnegative(diagnostics?.elapsedMs),
    连续未完成次数:nonnegative(diagnostics?.consecutiveFailures),
  };
}
