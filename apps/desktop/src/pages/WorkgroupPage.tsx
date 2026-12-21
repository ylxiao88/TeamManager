import { Settings2 } from "lucide-react";
import {WorkspaceSetup} from "./GroupContentPanel";
import type {SharedData} from "../api/groupContent";
import {AvatarImage} from '../workspace/UserAvatar';
import {deviceAvatarId,devicePersonId} from '../workspace/device-people';
import DevicePersonSelect from "../workspace/DevicePersonSelect";
import {emptyWorkspace,type Snapshot} from "../workspace/model";
import {listDevices} from "../api/devices";
import {MembersPage} from "./MembersPage";
import {SortableSystemTable,type SystemColumn} from "../workspace/SortableSystemTable";
import {CellText} from "../workspace/TableTextPreview";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Card, Collapse, Descriptions, Form, Input, InputNumber, Modal, Space, Tag, Typography } from "antd";
import { createWorkgroup, getNetworkDiagnostics, getWorkgroupInvitation, getWorkgroupStatus, joinWorkgroup, openLogDirectory, refreshWorkgroupEntry, revokeWorkgroupDevice, rotateWorkgroupKey, startWorkgroup, stopWorkgroup } from "../api/workgroup";
import type { NetworkDiagnostics, NetworkInterfaceDiagnostic, WorkgroupDevice, WorkgroupInvitation, WorkgroupStatus,Device } from "../api/types";
import { ManualConnectionPanel } from "./NetworkPage";
import NetworkErrorAlert from "./NetworkErrorAlert";
import {memberConnectionNote} from "../workspace/workspace-sync-status";
import {NasSettingsCard} from "./NasSettingsCard";
import {setCommunicationPaused, type NasStatus} from "../api/nas";

type SetupValues = { name?: string; key?: string; displayName?: string; port?: number };

const STAGE_LABELS: Record<string, string> = {
  stopped: "端点未启动",
  endpoint_binding: "正在绑定端点",
  endpoint_started: "端点已启动",
  address_observation: "正在检查可用地址",
  address_ready: "发现可用地址",
  address_unavailable: "未发现可用地址",
  entry_refresh: "正在更新连接入口",
  entry_refreshed: "连接入口已更新",
  entry_refresh_failed: "连接入口更新失败",
  connected: "对端已连接",
  peer_dial: "正在连接对端",
};

function renderStage(stage: string | null) {
  if (!stage) return "—";
  return <Space size={6}><span>{STAGE_LABELS[stage] ?? "其他阶段"}</span><Typography.Text code>{stage}</Typography.Text></Space>;
}

type BindPerson = (deviceId: string, personId: string, revision: number) => Promise<boolean>;
type ClaimPerson = (personId: string, revision: number) => Promise<boolean>;

export function WorkgroupPage({clientVersion,availableVersion,pendingUploads,snapshot,sharedSnapshot,workspaceBusy,bindLocalPerson,bindSharedPerson,claimSharedPerson,sharedEnabled,onPeople,onWorkspaceRefresh,onOpenShared,nasStatus,onNasChange,onNasRefresh}:{clientVersion:string;availableVersion?:string;pendingUploads?:number;snapshot:Snapshot;sharedSnapshot:SharedData|null;workspaceBusy:boolean;bindLocalPerson:BindPerson;bindSharedPerson:BindPerson;claimSharedPerson?:ClaimPerson;sharedEnabled:boolean|null;onPeople?:()=>void;onWorkspaceRefresh:()=>void;onOpenShared:(snapshot:SharedData)=>void;nasStatus:NasStatus|null;onNasChange:(status:NasStatus)=>void;onNasRefresh:()=>void}) {
  const [legacyRevision,setLegacyRevision]=useState(0);
  const {modal,message:appMessage}=AntApp.useApp();
  const [devices,setDevices]=useState<Device[]>([]),[devicesError,setDevicesError]=useState("");
  const [status, setStatus] = useState<WorkgroupStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [mode, setMode] = useState<"create" | "join">("create");
  const [busy, setBusy] = useState(false);
  const [pauseBusy, setPauseBusy] = useState<"all"|"nas"|null>(null);
  const [setupForm] = Form.useForm<SetupValues>();
  const [diagnostics, setDiagnostics] = useState<NetworkDiagnostics | null>(null);
  const [diagnosticsError, setDiagnosticsError] = useState("");
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [entryOpen, setEntryOpen] = useState(false);
  const [entryBusy, setEntryBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [entryForm] = Form.useForm<{ key: string }>();
  const polling = useRef(false);

  const reload = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    try {
      const [next,registered] = await Promise.all([getWorkgroupStatus(),listDevices().then(rows=>{setDevicesError("");return rows;}).catch(error=>{setDevicesError((error as Error).message||"读取设备列表失败");return [] as Device[];})]);
      setDevices(registered);
      setStatus(next);
      setLoadError("");
    } catch (error) {
      setStatus(null);
      setLoadError((error as Error).message || "读取工作组状态失败");
    } finally {
      polling.current = false;
    }
  }, []);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => void reload(), 3000);
    return () => window.clearInterval(timer);
  }, [reload]);

  const refreshDiagnostics = useCallback(async () => {
    setDiagnosticsBusy(true);
    try {
      setDiagnostics(await getNetworkDiagnostics());
      setDiagnosticsError("");
    } catch (error) {
      setDiagnostics(null);
      setDiagnosticsError((error as Error).message || "读取网络诊断失败");
    } finally {
      setDiagnosticsBusy(false);
    }
  }, []);

  useEffect(() => { void refreshDiagnostics(); }, [refreshDiagnostics]);

  const run = async (operation: () => Promise<WorkgroupStatus>, success: string) => {
    setBusy(true);
    try {
      setStatus(await operation());
      setLoadError("");
      onWorkspaceRefresh();
      appMessage.success(success);
      return true;
    } catch (error) {
      appMessage.error((error as Error).message || "操作失败");
      await reload();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const showInvitation = (invitation: WorkgroupInvitation, rotated = false) => {
    modal.info({
      title: rotated ? "新邀请密钥" : "工作组邀请",
      okText: "完成",
      content: <Space direction="vertical" style={{ width: "100%" }}>
        <Typography.Text>工作组：{invitation.name}</Typography.Text>
        <Input value={invitation.key} readOnly addonAfter={<Typography.Text copyable={{ text: invitation.key }}>复制</Typography.Text>} />
        <Typography.Text type="secondary">请通过你们自己的安全渠道把密钥交给要加入的人。</Typography.Text>
      </Space>,
    });
  };

  const getInvitation = async () => {
    setBusy(true);
    try { showInvitation(await getWorkgroupInvitation()); }
    catch (error) { appMessage.error((error as Error).message || "获取邀请失败"); }
    finally { setBusy(false); }
  };

  const rotateKey = () => modal.confirm({
    title: "旋转邀请密钥？",
    content: "旧密钥将不能用于新设备入组；已经加入的设备仍可继续连接。",
    okText: "旋转密钥", cancelText: "取消", okButtonProps: { danger: true },
    onOk: async () => {
      setBusy(true);
      try { showInvitation(await rotateWorkgroupKey(), true); await reload(); }
      catch (error) { appMessage.error((error as Error).message || "旋转密钥失败"); }
      finally { setBusy(false); }
    },
  });

  const rows:WorkgroupDevice[]=!status?[]:status.configured?status.devices.filter(device=>!device.revoked):devices.map(device=>({device_id:device.device_id,member_id:device.member_id||"",display_name:device.display_name,role:device.is_local?"local":"legacy",revoked:device.trust_status==="revoked",connected:false,address:null,operating_system:device.is_local?status.local_operating_system:null}));
  const removed = status?.configured && status.role === "admin" ? status.devices.filter(device => device.revoked) : [];
  const localIds=new Set(devices.filter(device=>device.is_local).map(device=>device.device_id));
  const versionCell=(device:WorkgroupDevice,value?:string|null)=>({
    title:value&&!device.connected&&!device.revoked&&!localIds.has(device.device_id)&&device.member_id!==status?.local_member_id
      ?'离线，显示最后一次收到的版本':undefined,
  });
  const useSharedBindings=!!status?.configured&&sharedEnabled!==false;
  const bindingSnapshot=useSharedBindings?sharedSnapshot:snapshot;
  const bindingData=bindingSnapshot?.data||emptyWorkspace();
  const editBindings=!!bindingSnapshot&&status?.role!=="member"&&!busy&&!workspaceBusy&&!loadError&&(useSharedBindings||!devicesError);
  const selfDevice=sharedSnapshot&&status?.role==='member'&&rows.find(device=>device.device_id===snapshot.viewer.userId&&!device.revoked);
  const connectedToAdmin=!!status?.devices.some(device=>device.role==='admin'&&device.connected&&!device.revoked);
  const chooseName=!!claimSharedPerson&&connectedToAdmin&&!!selfDevice&&!devicePersonId(bindingData,selfDevice.device_id);
  const nameForDevice=(device:WorkgroupDevice)=>bindingData.people.find(person=>person.id===devicePersonId(bindingData,device.device_id,useSharedBindings?undefined:device.member_id))?.name||device.display_name;
  const columns: SystemColumn<WorkgroupDevice>[] = [
    {key:"person",dataType:"关联人员",title:"成员姓名",render:(_,device)=><div className="tm-member-avatar"><AvatarImage avatarId={deviceAvatarId(bindingData,device.device_id,device.member_id)} name={nameForDevice(device)} compact/><DevicePersonSelect data={bindingData} deviceId={device.device_id} memberId={useSharedBindings?undefined:device.member_id} deviceName={device.display_name} busy={!editBindings||device.revoked} onChange={personId=>{
      if(!bindingSnapshot||!editBindings||device.revoked)return;
      const bind=useSharedBindings?bindSharedPerson:bindLocalPerson;
      void bind(device.device_id,personId,bindingSnapshot.revision);
    }}/></div>},
    { dataType: "文本", title: "设备名称", dataIndex: "display_name", render: (name: string) => <CellText readOnly text={name}/> },
    { dataType: "文本", title: "操作系统", dataIndex: "operating_system" },
    { dataType: "单选", title: "身份", dataIndex: "role", render: (role: string) => role === "admin" ? <Tag color="blue">管理员</Tag> : <Tag>{role==="local"?"本机":role==="legacy"?"未入组":"成员"}</Tag> },
    { dataType: "连接状态", title: "连接", dataIndex: "connected", render: (connected: boolean, device) => { const isLocal = localIds.has(device.device_id)||!!device.member_id&&device.member_id === status?.local_member_id; return <Tag color={device.revoked ? "red" : isLocal || connected ? "green" : "default"}>{device.revoked ? "已撤销" : isLocal ? "本机" : connected ? "已连接" : status?.configured?"等待连接":"未连接"}</Tag>; } },
    { dataType: "版本号", title: "软件版本", dataIndex: "software_version", onCell:device=>versionCell(device,device.software_version) },
    { dataType: "版本号", title: "数据版本", dataIndex: "data_version", onCell:device=>versionCell(device,device.data_version) },
    { key: "actions", dataType: "操作按钮", title: "操作", width: 120, render: (_, device) => {
      if(!status?.configured)return null;
      if (status.role !== "admin") return <Typography.Text type="secondary">由管理员管理</Typography.Text>;
      if (device.role === "admin" || localIds.has(device.device_id) || device.member_id === status.local_member_id)
        return <Typography.Text type="secondary">不可删除</Typography.Text>;
      return <Button type="link" danger disabled={busy || !!loadError} onClick={() => modal.confirm({
        title: `删除成员“${nameForDevice(device)}”？`,
        content: <div>
          <p>仅移除设备“{device.display_name}”并撤销其工作组访问权限。人员档案、历史关联、任务及其他设备不受影响。</p>
          <Typography.Text type="secondary">尚未收到撤销名单的设备仍可能与它通信。</Typography.Text>
        </div>,
        okText: "确认删除", cancelText: "取消", okButtonProps: { danger: true },
        onOk: async () => { await run(() => revokeWorkgroupDevice(device.device_id), "成员已删除，设备授权已撤销"); },
      })}>删除</Button>;
    } },
  ];

  const setupEnabled = status?.configured === false;
  const setup = async () => {
    if (!setupEnabled) return;
    const values = await setupForm.validateFields();
    const displayName = values.displayName?.trim() || undefined;
    const port = values.port ?? 47840;
    const succeeded = await run(() => mode === "create"
      ? createWorkgroup(values.name?.trim() ?? "", displayName, port)
      : joinWorkgroup(values.key?.trim() ?? "", displayName, port), mode === "create" ? "工作组已创建" : "已加入工作组");
    if (succeeded) setupForm.resetFields();
  };

  const startStop = () => status?.running
    ? void run(stopWorkgroup, "工作组连接已停止")
    : void run(startWorkgroup, "工作组连接已启动");

  const updateEntry = async () => {
    if (status?.configured !== true || status.role !== "member") return;
    const values = await entryForm.validateFields();
    setEntryBusy(true);
    try {
      const next = await refreshWorkgroupEntry(values.key.trim());
      setStatus(next);
      setLoadError("");
      setEntryOpen(false);
      entryForm.resetFields();
      appMessage.success("连接入口已更新");
    } catch (error) {
      appMessage.error((error as Error).message || "更新连接入口失败");
      await reload();
    } finally {
      setEntryBusy(false);
    }
  };

  const diagnosticColumns: SystemColumn<NetworkInterfaceDiagnostic>[] = [
    { dataType: "文本", title: "网卡", dataIndex: "interface_name", width: 150, render: (name: string) => name || "—" },
    { dataType: "IP 地址", title: "地址", dataIndex: "address", render: (address: string) => <CellText readOnly text={address}><Typography.Text code copyable>{address}</Typography.Text></CellText> },
    { dataType: "单选", title: "类型", dataIndex: "address_kind", width: 105, render: (kind: string) => ({ global: "公网 IPv6", ula: "ULA IPv6", link_local: "链路本地", loopback: "回环", ipv4: "IPv4", other: "其他" }[kind] ?? kind) },
    { dataType: "单选", title: "状态", dataIndex: "operational_status", width: 115 },
    { dataType: "是 / 否", title: "候选", dataIndex: "eligible", width: 90, render: (eligible: boolean) => <Tag color={eligible ? "green" : "default"}>{eligible ? "纳入" : "排除"}</Tag> },
    { dataType: "文本", title: "判定说明", dataIndex: "reason", width: 240, render: (reason: string) => reason || "符合候选条件" },
  ];

  const stageTag = (passed: boolean, yes: string, no: string) => <Tag color={passed ? "green" : "default"}>{passed ? yes : no}</Tag>;
  const currentStageTag = (value: boolean | undefined, yes: string, no: string) => value === undefined
    ? <Tag>状态未能读取</Tag>
    : stageTag(value, yes, no);
  const paused = !!nasStatus?.paused;
  const nasPaused = !!nasStatus?.nas_paused;
  const changePause = async (all: boolean, pause: boolean) => {
    setPauseBusy(all ? "all" : "nas");
    try {
      onNasChange(await setCommunicationPaused(all, pause));
      await reload();
      onWorkspaceRefresh();
    } catch (error) {
      appMessage.error((error as Error).message || "无法切换通信状态");
      onNasRefresh();
    } finally { setPauseBusy(null); }
  };
  const nasIssue = nasStatus?.settings_error || nasStatus?.sync_error || nasStatus?.backup_error;
  const nasSummary = !nasStatus ? "读取中" : nasPaused ? "已暂停"
    : nasStatus.settings_error ? "配置异常" : nasStatus.backup_paused ? "备份暂停"
    : nasStatus.backup_error ? "备份失败" : nasStatus.sync_error ? "同步待重试"
    : !nasStatus.endpoint ? "未配置" : nasStatus.backup_running ? "正在备份"
    : nasStatus.tunnel_device_id && !status?.running ? "直连已停止"
    : !nasStatus.workspace_sync ? "同步未开启"
    : nasStatus.sync_at ? "上次同步 " + new Date(nasStatus.sync_at).toLocaleTimeString() : "等待首次同步";
  const diagnosticIssue = diagnosticsError || diagnostics?.inspection_error || diagnostics?.logging_error;
  const subtitle = !status ? "查看工作组连接和成员状态。"
    : !status.configured ? "粘贴管理员发来的邀请即可加入工作组。"
    : paused ? "本次运行已暂停工作组和 NAS 通信，重启软件后将恢复。"
    : status.role === "admin" ? "管理工作组成员与设备，通过邀请添加新成员。"
    : "查看成员与设备，连接入口失效时可使用新的邀请更新。";
  const waitingForAdmin=status?.role==='member'&&!status.devices.some(device=>device.role==='admin'&&device.connected&&!device.revoked);

  return <div className="page-stack workgroup-page">
    <div className="page-heading"><div><Typography.Title level={3}>工作组与网络</Typography.Title><Typography.Text type="secondary">{subtitle}</Typography.Text></div><Space>
        <Button onClick={() => void reload()}>刷新状态</Button>
        <Button icon={<Settings2 size={16} aria-hidden/>} aria-haspopup="dialog"
          onClick={() => setSettingsOpen(true)}>设置</Button>
      </Space>
    </div>
    <Modal title="工作组与网络设置" className="workgroup-settings-dialog" open={settingsOpen}
      onCancel={() => setSettingsOpen(false)} width={960} centered destroyOnHidden
      styles={{ body: { maxHeight: "calc(100dvh - 180px)", overflowY: "auto" } }}
      footer={<Button onClick={() => setSettingsOpen(false)}>关闭</Button>}>
      <Collapse className="surface-card connection-tools" items={[
        ...(status?.configured ? [{ key: "nas", label: "NAS 协作、备份与更新",
          extra: <Tag color={nasPaused ? "default" : nasIssue ? "warning" : "default"}>{nasSummary}</Tag>,
          children: <NasSettingsCard clientVersion={clientVersion} availableVersion={availableVersion} pendingUploads={pendingUploads} status={nasStatus} onChange={onNasChange} onRefresh={onNasRefresh}/>,
        }] : []),
        ...(status?.configured ? [{ key: "details", label: "连接详情与管理",
          extra: <Tag>{status.running ? "成员直连 " + status.connected_peer_count + " 台" : "成员直连已停止"}</Tag>, children: <>
          <Descriptions size="small" column={{ xs: 1, sm: 2 }}>
            <Descriptions.Item label="工作组 ID" span={2}><Typography.Text code copyable>{status.group_id}</Typography.Text></Descriptions.Item>
            <Descriptions.Item label="监听端口">{status.port}</Descriptions.Item>
            <Descriptions.Item label="工作组授权">
              {status.quarantined ? "已隔离" : !status.local_member_id ? "已撤销" : status.authorization_does_not_expire ? "长期有效" : status.expires_at_ms ? new Date(status.expires_at_ms).toLocaleString() : "暂未获取"}
            </Descriptions.Item>
            <Descriptions.Item label="候选连接地址" span={2}>{status.candidate_addresses.length ? status.candidate_addresses.map(address => <Typography.Text key={address} code copyable className="address-chip">{address}</Typography.Text>) : "暂无可用地址"}</Descriptions.Item>
            <Descriptions.Item label="最近阶段" span={2}>{renderStage(status.last_stage)}</Descriptions.Item>
          </Descriptions>
          {status.role === "admin" && <Button onClick={rotateKey} disabled={busy || paused || !status.running}>旋转邀请密钥</Button>}
          <Typography.Paragraph type="secondary" className="workgroup-note">旧入口失效或旧版授权过期时，请使用管理员的最新邀请更新连接入口。</Typography.Paragraph>
        </> }] : []),
        { key: "diagnostics", label: "网络诊断与日志",
          extra: <Tag color={diagnosticIssue ? "warning" : "default"}>{diagnosticsBusy ? "检查中" : diagnosticIssue ? "检查异常" : diagnostics ? "已检查" : "未检查"}</Tag>, children: <>
          <NetworkErrorAlert title="网络诊断读取失败" detail={diagnosticsError}/>
          <NetworkErrorAlert title="网卡检查不完整" detail={diagnostics?.inspection_error}/>
          <NetworkErrorAlert title="日志记录异常" detail={diagnostics?.logging_error}/>
          <Space wrap className="table-note"><Button onClick={() => void refreshDiagnostics()} loading={diagnosticsBusy}>刷新诊断</Button><Button disabled={!diagnostics?.log_directory} onClick={() => void openLogDirectory().catch(error => appMessage.error((error as Error).message || "打开日志目录失败"))}>打开日志目录</Button></Space>
          {diagnostics && <>
            <Descriptions size="small" column={{ xs: 1, sm: 2 }}>
              <Descriptions.Item label="IPv6 默认路由">{diagnostics.ipv6_default_route === null ? "未能检查" : diagnostics.ipv6_default_route ? "存在" : "不存在"}</Descriptions.Item>
              <Descriptions.Item label="可达性">{status ? status.connected_peer_count > 0 ? "对端 QUIC 认证已验证" : "未验证" : "状态未能读取"}</Descriptions.Item>
              <Descriptions.Item label="网卡检查时间" span={2}>{new Date(diagnostics.checked_at_ms).toLocaleString()}</Descriptions.Item>
              <Descriptions.Item label="日志目录" span={2}><Typography.Text code copyable>{diagnostics.log_directory}</Typography.Text></Descriptions.Item>
            </Descriptions>
            <Typography.Paragraph type="secondary">地址或默认路由存在不代表互联网可达，需以对端实际连接为准。</Typography.Paragraph>
            <SortableSystemTable orderKey="network-interfaces" rowId={item=>`${item.interface_name}|${item.address}`} label={item=>item.interface_name} size="small" dataSource={diagnostics.interfaces} columns={diagnosticColumns} pagination={{ pageSize: 6, hideOnSinglePage: true }} scroll={{ x: 850 }} locale={{ emptyText: "未发现网卡地址" }} />
          </>}
          {!diagnostics && !diagnosticsError && <Typography.Text type="secondary">正在读取本机网卡…</Typography.Text>}
        </> },
      ]} />
      {status?.configured && <div className="workgroup-pause-actions table-note">
        <Typography.Text type="secondary">通信控制 · 暂停仅对本次运行有效，保留本地修改和连接设置。</Typography.Text>
        <Space wrap>
          <Button danger={!paused} loading={pauseBusy==="all"} disabled={!!pauseBusy || busy || !nasStatus || !!nasStatus.backup_running}
            onClick={() => void changePause(true, !paused)}>{paused ? "恢复工作组通信" : "暂停全部通信"}</Button>
          {nasStatus?.endpoint && !paused && <Button loading={pauseBusy==="nas"} disabled={!!pauseBusy || busy || nasStatus.backup_running}
            onClick={() => void changePause(false, !nasPaused)}>{nasPaused ? "恢复 NAS 通信" : "暂停 NAS 通信"}</Button>}
        </Space>
      </div>}
    </Modal>
    <NetworkErrorAlert type="error" title="无法读取工作组状态" detail={loadError} action={<Button size="small" onClick={() => void reload()}>重试</Button>}/>
    {!status && !loadError && <Alert type="info" showIcon title="正在读取连接状态…" />}
    <NetworkErrorAlert title="最近一次连接错误" detail={status?.last_error}/>
    <Card className="surface-card" title={status?.configured ? status.name : "工作组连接状态"} extra={status?.configured ? <Tag color={status.role === "admin" ? "blue" : "default"}>{status.role === "admin" ? "管理员" : "成员"}</Tag> : undefined}>
      <div className="diagnostic-stages">
        <div><Typography.Text type="secondary">端点</Typography.Text><div>{currentStageTag(status?.endpoint_started, "端点已启动", "端点未启动")}</div></div>
        <div><Typography.Text type="secondary">地址</Typography.Text><div>{currentStageTag(status?.address_ready, "发现可用地址", "未发现可用地址")}</div></div>
        <div><Typography.Text type="secondary">对端</Typography.Text><div>{status ? stageTag(status.connected_peer_count > 0, `对端已连接(${status.connected_peer_count})`, "尚无对端连接") : <Tag>状态未能读取</Tag>}</div></div>
      </div>
      {status?.configured && <Space wrap className="workgroup-actions">
        {status.role === "admin" && <Button type="primary" onClick={() => void getInvitation()} disabled={busy || paused || !status.running}>获取邀请</Button>}
        {status.role === "member" && <Button onClick={() => { entryForm.resetFields(); setEntryOpen(true); }} disabled={busy || paused}>更新连接入口</Button>}
        {paused ? <Button loading={busy} onClick={() => void changePause(true, false)}>恢复工作组通信</Button>
          : <Button loading={busy} onClick={startStop}>{status.running ? "停止工作组直连" : "启动工作组直连"}</Button>}
      </Space>}
      <Typography.Paragraph type="secondary" className="workgroup-note">
        IPv4 / IPv6 直连 · 业务数据不经过公共中继
        {status?.configured && nasStatus?.endpoint && (nasPaused ? " · NAS 通信已暂停"
          : nasStatus.tunnel_device_id ? " · 停止直连时 NAS 隧道也会停止" : " · 停止直连后 NAS 仍可通过 HTTPS 通信")}
      </Typography.Paragraph>
      {!paused && waitingForAdmin && status?.running && !status.last_error && <Typography.Paragraph type="secondary" className="workgroup-note">
        {memberConnectionNote(nasStatus)}
      </Typography.Paragraph>}
      {!paused && !waitingForAdmin && status?.configured&&sharedEnabled===false&&<WorkspaceSetup admin={status.role==='admin'} onReady={onOpenShared}/>}
    </Card>
    {status?.configured === false && <Card title="创建或加入工作组" className="surface-card">
      <Space className="table-note" wrap>
        <Button type={mode === "create" ? "primary" : "default"} onClick={() => setMode("create")}>创建工作组</Button>
        <Button type={mode === "join" ? "primary" : "default"} onClick={() => setMode("join")}>加入工作组</Button>
      </Space>
      <Form form={setupForm} layout="vertical" onFinish={() => void setup()} initialValues={{ port: 47840 }}>
        {mode === "create" ? <Form.Item key="group-name" name="name" label="工作组名称" rules={[{ required: true, whitespace: true, message: "请输入工作组名称" }]}><Input maxLength={80} placeholder="例如：设计小组" /></Form.Item>
          : <Form.Item key="invitation" name="key" label="工作组邀请" rules={[{ required: true, whitespace: true, message: "请粘贴管理员发来的邀请" }]}><Input.Password autoComplete="new-password" placeholder="粘贴管理员发来的邀请" /></Form.Item>}
        <Collapse ghost items={[{ key: "advanced", label: "高级设置", children: <>
          <Form.Item name="displayName" label="本设备显示名称"><Input maxLength={80} placeholder="可选" /></Form.Item>
          <Form.Item name="port" label="监听端口" extra="默认 47840，需允许该端口的 UDP 入站连接。"><InputNumber min={1} max={65535} style={{ width: 180 }} /></Form.Item>
        </> }]} />
        <Button type="primary" htmlType="submit" loading={busy}>{mode === "create" ? "创建并启动" : "加入并连接"}</Button>
      </Form>
    </Card>}
    <Card title={`成员与设备（${rows.length}）`} className="surface-card" extra={<Space>
        {removed.length > 0 && <Button type="link" onClick={() => setHistoryOpen(true)}>删除记录（{removed.length}）</Button>}
        {onPeople&&<Button type="link" onClick={onPeople}>人员管理</Button>}
      </Space>}>
      {removed.length > 0 && <Modal title="成员删除记录" open={historyOpen} onCancel={() => setHistoryOpen(false)} footer={null}>
        {removed.map(device => <div key={device.device_id} style={{marginBottom:12}}>
          <Tag color="red">已撤销</Tag>{nameForDevice(device)} · {device.display_name}
          <div><Typography.Text type="secondary" copyable>{device.device_id}</Typography.Text></div>
        </div>)}
      </Modal>}
      <Typography.Paragraph type="secondary">{useSharedBindings?"姓名随人员管理更新，并显示在活动记录中。已有姓名关联可由管理员调整。":"同一人员可关联多台设备。"}</Typography.Paragraph>
      {chooseName&&selfDevice&&sharedSnapshot&&<Space wrap style={{marginBottom:12}}>
        <Typography.Text>本机姓名</Typography.Text>
        <div style={{width:240,maxWidth:'100%'}}><DevicePersonSelect selfChoice data={bindingData} deviceId={selfDevice.device_id} deviceName={selfDevice.display_name} busy={busy||workspaceBusy||!!loadError} onChange={personId=>{if(personId)void claimSharedPerson?.(personId,sharedSnapshot.revision);}}/></div>
        <Typography.Text type="secondary">可选择尚未关联设备的人员。</Typography.Text>
      </Space>}
      <SortableSystemTable orderKey="workgroup-devices" rowId={row=>row.device_id} label={row=>row.display_name} dataSource={rows} columns={columns} pagination={false} scroll={{ x: 550 }} locale={{ emptyText: "暂无已登记设备" }} expandable={{ expandedRowRender: device => <Descriptions size="small" column={1}>
        <Descriptions.Item label="设备标识"><Typography.Text code copyable>{device.device_id}</Typography.Text></Descriptions.Item>
        <Descriptions.Item label="成员标识"><Typography.Text code copyable>{device.member_id}</Typography.Text></Descriptions.Item>
        <Descriptions.Item label="连接地址">{device.address ? <Typography.Text code copyable>{device.address}</Typography.Text> : "暂无地址"}</Descriptions.Item>
      </Descriptions> }} />
    </Card>
    <NetworkErrorAlert title="读取设备列表失败" detail={devicesError}/>
    {status?.configured === false && <Collapse className="surface-card connection-tools" onChange={keys => setManualOpen(keys.length > 0)}
      items={[{ key: "manual", label: "手动连接（兼容旧设备）", children: manualOpen ? <><MembersPage embedded onChanged={()=>{setLegacyRevision(value=>value+1);void reload();onWorkspaceRefresh();}}/><ManualConnectionPanel key={legacyRevision}/></> : null }]} />}
    <Modal title="更新连接入口" open={entryOpen} okText="更新" cancelText="取消" confirmLoading={entryBusy} okButtonProps={{ disabled: !status || status.role !== "member" }} onCancel={() => setEntryOpen(false)} onOk={() => void updateEntry()}>
      <Form form={entryForm} layout="vertical"><Form.Item name="key" label="新邀请" rules={[{ required: true, whitespace: true, message: "请粘贴原工作组管理员发来的新邀请" }]}><Input.Password disabled={!status || status.role !== "member"} autoComplete="new-password" placeholder="粘贴原工作组管理员发来的新邀请" /></Form.Item></Form>
    </Modal>
  </div>;
}
