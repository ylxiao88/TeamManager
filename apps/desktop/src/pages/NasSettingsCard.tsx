import {useState} from 'react';
import {Alert,App as AntApp,Button,Descriptions,Form,Input,Modal,Select,Space,Switch,Typography} from 'antd';
import {backupToNasNow,clearNasSettings,saveNasSettings,retryNasSync,testNasConnection,type NasSettings,type NasStatus} from '../api/nas';

export function NasSettingsCard({status,onChange,onRefresh,clientVersion,availableVersion,pendingUploads}: {
  clientVersion:string;
  availableVersion?:string;
  pendingUploads?:number;
  status: NasStatus | null;
  onChange: (status: NasStatus) => void;
  onRefresh: () => void;
}) {
  const [form] = Form.useForm<NasSettings>();
  const {modal}=AntApp.useApp();
  const [open,setOpen] = useState(false);
  const [pending,setPending] = useState<''|'save'|'test'|'sync'|'backup'|'clear'>('');
  const [error,setError] = useState('');
  const [tested,setTested] = useState<NasStatus>();
  const [caFile,setCaFile] = useState<File>();
  const wantsBackup = Form.useWatch('backup', form);
  const tunnel = Form.useWatch('transport', form) === 'quic';

  async function run(kind: Exclude<typeof pending,''>, action: () => Promise<NasStatus>) {
    if (pending) return false;
    setError('');
    setPending(kind);
    try {
      onChange(await action());
      return true;
    } catch (failure) {
      setError((failure as Error).message);
      onRefresh();
      return false;
    } finally {
      setPending('');
    }
  }

  function close() {
    setOpen(false);
    form.resetFields();
    setCaFile(undefined);
    setError('');
  }

  function edit() {
    form.setFieldsValue({
      transport: status?.tunnel_device_id ? 'quic' : 'https',
      endpointUrl: status?.endpoint ?? '',
      username: status?.username ?? '',
      password: '',
      backup: status?.backup_enabled ?? false,
      workspaceSync: status?.workspace_sync ?? false,
      resetCa: false,
      tunnelDeviceId: status?.tunnel_device_id ?? '',
      tunnelAddresses: status?.tunnel_addresses?.join('\n') ?? '',
    });
    setError('');
    setCaFile(undefined);
    setOpen(true);
  }

  const backupStatus = status?.nas_paused && status.backup_enabled ? '通信已暂停' : status?.backup_running ? '正在上传' : status?.backup_paused ? '自动重试已暂停' : status?.backup_enabled ? '已开启' : '已关闭';
  return <>
    <Descriptions size="small" column={1}>
      <Descriptions.Item label="客户端版本">{clientVersion}{availableVersion ? ' · 可更新至 '+availableVersion : ''}</Descriptions.Item>
      {status?.workspace_sync && pendingUploads!==undefined && <Descriptions.Item label="本机待补传至 NAS">{pendingUploads} 条</Descriptions.Item>}
      {status?.managed && <Descriptions.Item label="配置来源">管理员签发 · 成员间自动同步</Descriptions.Item>}
      <Descriptions.Item label="NAS 服务">{status?.endpoint ?? (status ? '未配置' : '正在读取')}</Descriptions.Item>
      {status?.endpoint && <Descriptions.Item label="NAS 账号">{status.username}</Descriptions.Item>}
      {status?.endpoint && <Descriptions.Item label="连接方式">
        {status.nas_paused ? '已暂停' : status.tunnel_device_id ? status.transport_path ?? '等待连接' : 'HTTPS 直连'}
      </Descriptions.Item>}
      {status?.tunnel_device_id && <Descriptions.Item label="NAS UDP 入口">{status.tunnel_addresses.join('，')}</Descriptions.Item>}
      {status?.private_ca && <Descriptions.Item label="HTTPS 信任">已配置此地址专用的私有 CA</Descriptions.Item>}
      {status?.endpoint && <Descriptions.Item label="工作台同步">{!status.workspace_sync?'未开启':status.nas_paused?'已暂停':status.sync_error?(status.sync_running || !status.retry_at ? '正在重试' : '预计 ' + new Date(status.retry_at).toLocaleTimeString() + ' 自动重试'):status.sync_at?'上次成功于 '+new Date(status.sync_at).toLocaleString():'等待首次同步'}</Descriptions.Item>}
      {status?.workspace_sync && status.sync_error && <Descriptions.Item label="同步提示">{status.sync_error}</Descriptions.Item>}
      {status && <Descriptions.Item label="本机设备标识"><Typography.Text code copyable>{status.device_id}</Typography.Text></Descriptions.Item>}
      {status?.can_backup && <>
        <Descriptions.Item label="自动备份">{backupStatus}</Descriptions.Item>
        {status.backup_enabled && <Descriptions.Item label="最近一次上传成功">
          {status.uploaded_at_ms ? new Date(status.uploaded_at_ms).toLocaleString() : '暂无成功记录'}
        </Descriptions.Item>}
        {status.backup_enabled && status.backup_paused && <Descriptions.Item label="再次备份">
          {status.retry_at_ms ? new Date(status.retry_at_ms).toLocaleString() : '更新设置或点击「立即备份」后重试'}
        </Descriptions.Item>}
      </>}
    </Descriptions>
    {(status?.settings_error || status?.backup_error || (!open && error)) && <Alert
      className="table-note" type="warning" showIcon title={!open && error || status?.settings_error || status?.backup_error}/>}
    {status?.endpoint && tested?.settings_revision === status.settings_revision && tested.probe_result && <Alert
      className="table-note" type={tested.probe_result.warning ? "warning" : "success"} showIcon title="NAS 服务可达"
      description={<>
        <div>同步 · {!status.workspace_sync ? "未开启" : status.sync_error ? "最近一次同步失败" : status.sync_at ? "上次成功于 " + new Date(status.sync_at).toLocaleString() : "等待首次同步回执"}</div>
        <div>备份 · {tested.probe_result.backup}</div>
        <div>更新 · {tested.probe_result.updates}</div>
      </>}/>}
    <Space wrap>
      <Button onClick={edit} disabled={!status || !!pending || status.nas_paused || status.backup_running}>{status?.endpoint ? '修改 NAS 设置' : '配置 NAS'}</Button>
      {status?.updates_enabled && <Button loading={pending==='test'} disabled={!!pending || status.backup_running} onClick={() => {
        setTested(undefined);
        void run('test',async () => {
          const result = await testNasConnection();
          setTested(result);
          return result;
        });
      }}>测试连接</Button>}
      {status?.workspace_sync && !status.nas_paused && status.sync_error && <Button
        loading={pending==='sync'}
        disabled={!!pending || status.sync_running}
        onClick={() => void run('sync',retryNasSync)}>立即重试同步</Button>}
      {status?.backup_enabled && <Button loading={pending==='backup' || status.backup_running} disabled={!!pending || status.nas_paused || status.backup_running}
        onClick={() => void run('backup',backupToNasNow)}>立即备份</Button>}
      {(status?.endpoint || status?.settings_error) && <Button loading={pending==='clear'} disabled={!!pending || status.backup_running} onClick={() => modal.confirm({
        title: '清除本机 NAS 设置？',
        content: (status?.can_backup && status.workspace_sync && status.tunnel_device_id ? '同时撤回成员的自动配置。' : '') + '此设备会移除 NAS 地址和本机保存的账号凭据，并停止 NAS 工作台同步、更新检查和自动备份。NAS 上已有的数据与备份不会删除。',
        okText: '清除',
        cancelText: '取消',
        onOk: () => run('clear',clearNasSettings).then(() => undefined),
      })}>清除设置</Button>}
    </Space>
    <Modal title="配置 NAS 服务" open={open} okText="保存" cancelText="取消" confirmLoading={pending==='save'}
      onCancel={close} onOk={() => form.submit()}>
      <Form form={form} layout="vertical" onFinish={async (values) => {
        if (await run('save',async () => saveNasSettings({
          ...values,
          caPem: caFile && !values.resetCa ? await caFile.text() : undefined,
        }))) close();
      }}>
        <Form.Item name="transport" label="连接方式">
          <Select options={[
            {value:'https', label:'HTTPS 直连'},
            {value:'quic', label:'QUIC 隧道'},
          ]} onChange={value => {
            form.setFieldValue('resetCa', false);
            form.setFieldValue('endpointUrl', value === 'quic'
              ? status?.tunnel_device_id ? status.endpoint : 'https://127.0.0.1:18766'
              : status?.tunnel_device_id ? '' : status?.endpoint ?? '');
          }}/>
        </Form.Item>
        <Form.Item name="endpointUrl" label="NAS 服务地址" rules={[{required:true,whitespace:true}]}
          extra={tunnel && 'QUIC 隧道使用 NAS HTTPS 证书对应的回环地址。'}>
          <Input placeholder={tunnel ? 'https://127.0.0.1:18766' : 'https://nas.example.com:18766'} maxLength={512}/>
        </Form.Item>
        {tunnel && <>
          <Form.Item name="tunnelDeviceId" label="NAS 节点标识" rules={[{required:true,whitespace:true}]}>
            <Input autoComplete="off" maxLength={52}/>
          </Form.Item>
          <Form.Item name="tunnelAddresses" label="NAS UDP 入口" rules={[{required:true,whitespace:true}]}
            extra="可填写多个地址。IPv6 地址加方括号，每行填写一个 IP 和端口。">
            <Input.TextArea rows={2} maxLength={512} placeholder={'192.0.2.1:18765\n[2001:db8::1]:18765'}/>
          </Form.Item>
        </>}
        <Form.Item name="username" label="NAS 账号" rules={[{required:true,whitespace:true}]}>
          <Input autoComplete="off" maxLength={128}/>
        </Form.Item>
        <Form.Item name="password" label="NAS 密码" rules={[{required:!status?.endpoint || !!(wantsBackup && status.device_auth), message:"请输入具有备份权限的 NAS 账号密码"}]}
          extra={status?.endpoint && '服务身份、地址和账号保持原值时，可留空继续使用已保存的密码。'}>
          <Input.Password autoComplete="new-password" maxLength={512}/>
        </Form.Item>
        <Form.Item name="workspaceSync" label="工作台同步" valuePropName="checked" extra={status?.can_backup && tunnel ? "开启后，自动向工作组成员下发节点标识、入口地址和公共 CA。账号、密码及备份权限仅保留在本机。关闭后撤回自动配置。" : status?.managed ? "手动保存后将使用本机配置，不再跟随管理员更新。" : "向已授权 NAS 同步共享工作台和成员修改。服务离线时保留本机数据与成员直连。"}>
          <Switch/>
        </Form.Item>
        {status?.can_backup && <Form.Item name="backup" label="每日自动备份" valuePropName="checked"
          extra={wantsBackup ? "保存前会核验本机备份权限。设备签名仅用于同步与更新，备份需填写有权限的账号和密码。" : undefined}>
          <Switch/>
        </Form.Item>}
        <Form.Item label={tunnel ? "NAS 私有 CA 公共证书" : "私有 CA 证书（可选）"} htmlFor="nas-ca-file"
          extra={tunnel ? 'QUIC 隧道需要 NAS 管理员提供的 PEM 公共 CA。' : '使用私有证书的 NAS 可导入受信任的 PEM 公共 CA。导入范围仅限此服务地址。'}>
          <input id="nas-ca-file" type="file" accept=".pem,.crt" key={String(open)} onChange={event => {
            const file = event.target.files?.[0];
            if (file && file.size > 64 * 1024) {
              setError('PEM 公共 CA 证书不能超过 64 KiB。');
              event.target.value = '';
              setCaFile(undefined);
              return;
            }
            setCaFile(file);
            form.setFieldValue('resetCa', false);
            setError('');
          }}/>
        </Form.Item>
        {status?.private_ca && !tunnel && <Form.Item name="resetCa" label="改用系统证书信任" valuePropName="checked"><Switch/></Form.Item>}
        <Typography.Paragraph type="secondary">账号凭据保存在本机系统凭据库。开启备份后，管理员设备运行时会自动将数据库快照上传到 NAS。</Typography.Paragraph>
        {error && <Alert type="error" showIcon title={error}/>}
      </Form>
    </Modal>
  </>;
}
