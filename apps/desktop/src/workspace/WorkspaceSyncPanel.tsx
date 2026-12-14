import {Alert,Button,Descriptions,Input,Modal} from 'antd';
import {useState} from 'react';
import type {OfflineWorkspace,WorkspaceConflictField,WorkspaceSyncEdit} from '../api/groupContent';
import type {NasStatus} from '../api/nas';
import type {AppInfo} from '../api/types';
import {isLocalEdit,localWorkspaceEdits,syncReason,syncStage,workspaceSyncDiagnosticSummary,type WorkspaceSyncStatus} from './workspace-sync-status';
import './workspace-sync.css';

type Props={info:AppInfo;offline:OfflineWorkspace|null;adminConnected:boolean;ready:boolean;busy:boolean;version:string;confirmedAt?:string|null;error:string;
  status:WorkspaceSyncStatus;nas:NasStatus|null;
  onResolve?:(edit:WorkspaceSyncEdit)=>void;
  onClose:()=>void;onRefresh:()=>Promise<void>;onWithdraw:(id:string)=>Promise<void>;onDiscard:()=>Promise<void>;
  canOpenRecord:(table:string,id:string)=>boolean;onOpenRecord:(table:string,id:string)=>void;
  recordName:(table:string,id:string)=>string|undefined};

const shanghaiTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'});
const time=(value?:string|null)=>value&&Number.isFinite(Date.parse(value))?shanghaiTime.format(new Date(value)):'—';
const bytes=(value:number)=> value<1024?`${value} B`:value<1048576?`${Math.floor(value/1024)} KiB`:`${Math.floor(value/104857.6)/10} MiB`;
const actionNames:Record<string,string>={save_task:'任务修改',save_project:'项目修改',save_person:'人员修改',save_procurement:'采购修改',
  save_market:'市场开发修改',change_dispatch:'交办修改',archive_task:'任务归档',delete_task:'删除任务',move_task:'移动任务'};
const fieldNames:Record<string,string>={title:'名称',name:'名称',goal:'交办目标',progress:'进度',executionNote:'执行情况',execution:'状态',
  description:'说明',startDate:'开始日期',dueDate:'截止日期',ownerId:'负责人',ownerIds:'负责人',collaboratorIds:'协作者',
  memberIds:'项目成员',parentTaskId:'上级任务',parentId:'上级条目',projectId:'所属项目',dependencyIds:'前置任务',status:'状态',stage:'阶段',code:'编号',archived:'归档状态',
  archivedAt:'归档时间',deletedAt:'删除时间',pinned:'置顶',importance:'重要性',requirement:'需求',amount:'金额',note:'备注',notes:'备注',
  active:'启用状态',department:'部门',role:'角色',customer:'需求方',category:'类型',contact:'对接人',contactDepartment:'对接部门'};
const fieldKey=(field:WorkspaceConflictField)=>field.path[field.path.length-1]??'';
const references:Record<string,string>={ownerId:'people',ownerIds:'people',collaboratorIds:'people',memberIds:'people',
  projectId:'projects',parentTaskId:'tasks',dependencyIds:'tasks'};
function fieldValue(field:WorkspaceConflictField,value:unknown,recordName:Props['recordName']){
  if(value===undefined||value===null||value===''||Array.isArray(value)&&!value.length)return '空白';
  const key=fieldKey(field);
  if(key==='progress'&&typeof value==='number')return `${value}%`;
  if(references[key])return (Array.isArray(value)?value:[value]).map(id=>
    id==='…'?'…':typeof id==='string'?(recordName(references[key],id)??'关联记录不可见'):'关联记录不可见').join('、');
  if(typeof value==='boolean')return value?'是':'否';
  return typeof value==='string'||typeof value==='number'?String(value):Array.isArray(value)?value.join('、'):'详情见本次修改';
}

export default function WorkspaceSyncPanel({info,offline,adminConnected,ready,busy,version,confirmedAt,error,status,nas,onClose,onRefresh,onResolve,onWithdraw,onDiscard,canOpenRecord,onOpenRecord,recordName}:Props){
  const [rawEditId,setRawEditId]=useState<string|null>(null);
  const diagnostics=offline?.diagnostics;
  const remaining=diagnostics?.localCapacity;
  const nearCapacity=remaining&&(remaining.remainingItems<=4||remaining.remainingBytes<=850000);
  const local=localWorkspaceEdits(offline);
  const nasSaved=local.filter(edit=>edit.nasStored).length;
  const stage=syncStage(diagnostics?.stage);
  const nasSync=nas?.nas_paused?'已暂停':nas?.sync_running?'正在同步':nas?.sync_error?'最近一次同步未完成':nas?.sync_at?'最近一次同步成功':'等待首次同步';
  return <Modal title="数据同步" width={620} open footer={null} onCancel={onClose}>
    <Descriptions column={1} size="small">
      <Descriptions.Item label="数据来源">{info.test_data?'测试数据':'工作组数据'}</Descriptions.Item>
      {info.test_data&&<Descriptions.Item label="从正式版同步">{time(info.preview_source?.copied_at)}</Descriptions.Item>}
      <Descriptions.Item label="团队快照版本">{ready?version:'—'}</Descriptions.Item>
      <Descriptions.Item label="最近快照时间">{time(confirmedAt)}</Descriptions.Item>
      <Descriptions.Item label="同步状态">{status.label} · {status.detail}</Descriptions.Item>
      {nas?.workspace_sync&&<Descriptions.Item label="NAS 同步">{nasSync}{nas.sync_at&&` · 最近成功于 ${shanghaiTime.format(new Date(nas.sync_at))}`}</Descriptions.Item>}
      {!!offline?.nasMerged&&<Descriptions.Item label="已自动合并">{offline.nasMerged} 项 NAS 修改已在当前工作台生效</Descriptions.Item>}
      {(nas?.workspace_sync||nasSaved>0)&&local.length>0&&<Descriptions.Item label="本机修改">{nasSaved} 项已存至 NAS · {local.length-nasSaved} 项未收到 NAS 回执</Descriptions.Item>}
      {diagnostics&&<>
        <Descriptions.Item label="待处理修改">本机 {diagnostics.queuedLocal} 项 · 中转 {diagnostics.queuedRelay} 项</Descriptions.Item>
        {remaining&&<Descriptions.Item label="本机队列余量">{remaining.remainingItems} 项 · {bytes(remaining.remainingBytes)}</Descriptions.Item>}
        <Descriptions.Item label="最近快照回执">{time(diagnostics.lastSuccessfulConfirmationAt)}</Descriptions.Item>
        {diagnostics.lastAttemptAt&&<Descriptions.Item label="最近尝试">{time(diagnostics.lastAttemptAt)}{stage&&` · ${stage}`}{diagnostics.elapsedMs!==null&&` · ${(diagnostics.elapsedMs/1000).toFixed(1)} 秒`}</Descriptions.Item>}
        {offline?.edits.length!==0&&(diagnostics.awaitingAuthority||diagnostics.reason)&&<Descriptions.Item label="同步说明">{syncReason(diagnostics.awaitingAuthority?'no_authority':diagnostics.reason)}{diagnostics.consecutiveFailures>0&&` · 连续 ${diagnostics.consecutiveFailures} 次未完成`}</Descriptions.Item>}
      </>}
    </Descriptions>
    {nearCapacity&&<Alert type="warning" title="离线修改队列接近容量上限" description="连接恢复并完成同步后会释放空间。" showIcon style={{marginBottom:12}}/>}
    {error&&<Alert type="info" title={error} showIcon style={{marginBottom:12}}/>}
    <Button type="primary" disabled={busy} onClick={()=>void onRefresh()}>刷新数据</Button>
    {offline?.edits.length? <section className="tm-sync-queue" aria-label="待处理修改">
      <h3>待处理修改（{offline.edits.length}）</h3>
      {offline.conflict&&!offline.edits.some(edit=>edit.issue)&&<Alert type="warning" title={offline.conflict}/>}
      <ul className="tm-sync-edits">{offline.edits.map(edit=>{
        const {action,issue,nasStored,peerCopies}=edit;
        const own=isLocalEdit(edit,offline.peerSync);
        const details=own?edit.details:undefined;
        const label=details?.recordTitle||actionNames[action]||'工作台修改';
        const target=details?.fields.find(field=>field.recordId&&canOpenRecord(field.table,field.recordId));
        const state=issue?'修改冲突':own?(nasStored?'已存至 NAS，待校验':peerCopies?`已到达 ${peerCopies} 台成员设备`:'本机已保存，待补传'):'来自成员设备';
        return <li key={edit.id} className="tm-sync-edit" data-sync-conflict={issue?true:undefined}>
          <header><strong>{label}</strong><span className={`tm-badge ${issue?'amber':'blue'}`}>{state}</span></header>
          {issue&&own&&<p className="tm-sync-issue">{issue}</p>}
          {!!details?.fields.length&&<table className="tm-sync-comparison">
            <thead><tr><th scope="col">字段</th><th scope="col">编辑前</th><th scope="col">本次修改</th><th scope="col">团队当前值</th></tr></thead>
            <tbody>{details.fields.map(field=><tr key={JSON.stringify([field.table,field.recordId,field.path])}>
              <th scope="row">{fieldNames[fieldKey(field)]??'其他字段'}</th>
              <td>{fieldValue(field,field.before,recordName)}</td>
              <td>{fieldValue(field,field.local,recordName)}</td>
              <td>{field.teamAvailable?fieldValue(field,field.team,recordName):'暂无可比值'}</td>
            </tr>)}</tbody>
          </table>}
          {own&&<div className="tm-sync-edit-actions">
            {issue&&edit.canResolve&&details?.fields.length===1&&onResolve&&<Button size="small" disabled={busy} onClick={()=>onResolve(edit)}>处理冲突</Button>}
            {target?.recordId&&<Button size="small" disabled={busy} onClick={()=>onOpenRecord(target.table,target.recordId!)}>前往重新编辑</Button>}
            {offline.peerSync&&own&&issue&&<Button size="small" disabled={busy||!adminConnected} onClick={()=>void onWithdraw(edit.id)}>撤回我的修改</Button>}
            <Button size="small" aria-expanded={rawEditId===edit.id} onClick={()=>setRawEditId(id=>id===edit.id?null:edit.id)}>{rawEditId===edit.id?'收起修改原文':'查看我的修改原文'}</Button>
          </div>}
          {own&&rawEditId===edit.id&&<Input.TextArea aria-label="我的修改原文" readOnly rows={6} value={JSON.stringify({action,payload:edit.payload},null,2)}/>}
        </li>;
      })}</ul>
      {!offline.peerSync&&<Button danger disabled={busy||!offline.conflict} onClick={()=>void onDiscard()}>清除待提交修改</Button>}
    </section>:null}
    {offline&&<details className="tm-sync-raw"><summary>诊断详情（已脱敏）</summary>
      <Input.TextArea aria-label="脱敏同步诊断" readOnly rows={8} value={JSON.stringify(workspaceSyncDiagnosticSummary(offline),null,2)}/>
    </details>}
  </Modal>;
}
