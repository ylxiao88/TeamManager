import {useEffect,useState} from 'react';
import {Alert, Button, Modal, Space, Typography} from 'antd';
import {downloadUpdate, initializeSharedWorkspace, installUpdate, openPublishFolder, type SharedData, type UpdateOffer} from '../api/groupContent';
import {APP_NAME} from '../branding';
import {confirmAction} from '../workspace/dialogs';
import NetworkErrorAlert from './NetworkErrorAlert';

export function WorkspaceSetup({admin,onReady}: {admin:boolean;onReady:(snapshot:SharedData)=>void}) {
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const enable=async(copy:boolean)=>{
    const question=copy
      ? '把本机项目、任务、采购、市场开发和人员资料复制到共享工作台？有效成员可查看和编辑业务资料，符合条件的设备人员关联也会同步到组内。'
      : '创建空白共享工作台？工作组内所有有效成员都可查看和编辑。';
    if(!await confirmAction(question))return;
    setPending(true);
    setError('');
    try {onReady(await initializeSharedWorkspace(copy));}
    catch(e) {setError((e as Error).message);}
    finally {setPending(false);}
  };
  if(!admin)return <Typography.Paragraph type="secondary" className="workgroup-note">等待管理员开启团队数据。</Typography.Paragraph>;
  return <Space direction="vertical" className="workgroup-actions">
    <NetworkErrorAlert title="开启团队数据失败" detail={error}/>
    <Space wrap>
      <Button disabled={pending} onClick={()=>void enable(false)}>开启空白工作台</Button>
      <Button disabled={pending} onClick={()=>void enable(true)}>复制本机项目并开启</Button>
    </Space>
  </Space>;
}

export function ClientUpdateDialog({open,admin,nasUpdates,online,installing,systemAuthorization,offer,onCheck,onClose,onInstallingChange}: {
  open:boolean;admin:boolean;nasUpdates:boolean;online:boolean;installing:boolean;offer:UpdateOffer|null;onCheck:()=>Promise<UpdateOffer|null>;
  systemAuthorization:boolean;
  onClose:()=>void;onInstallingChange:(installing:boolean)=>void;
}) {
  const [downloaded,setDownloaded]=useState('');
  const [pending,setPending]=useState('');
  const [status,setStatus]=useState('');
  useEffect(()=>{
    if(open&&online)void onCheck().catch(()=>{ /* Keep background failures silent. */ });
  },[open,admin,nasUpdates,online,onCheck]);
  const run=async(key:string,operation:()=>Promise<void>)=>{
    setPending(key);
    setStatus('');
    try {await operation();}
    catch(e) {setStatus((e as Error).message);}
    finally {setPending('');}
  };
  const busy=installing||!!pending;
  return <Modal title="软件更新" open={open} centered footer={null} closable={!busy} mask={{closable:false}} keyboard={!busy} onCancel={()=>{if(!busy)onClose();}}>
    {admin&&<>
      {!nasUpdates&&<Typography.Paragraph type="secondary">管理员运行新版客户端后，在线成员可获取发布目录中的同版本签名包。</Typography.Paragraph>}
      <Button disabled={busy} loading={pending==='folder'} onClick={()=>void run('folder',openPublishFolder)}>打开发布目录</Button>
    </>}
    {<>
      {offer&&<Alert type="info" showIcon message={`可更新到 ${offer.version}`} description={`安装包 ${(offer.size/1024/1024).toFixed(1)} MB`}/>}
      <Space wrap style={{marginTop:8}}>
        <Button disabled={!online||busy} loading={pending==='check'} onClick={()=>void run('check',async()=>{
          if(!await onCheck())setStatus('当前没有可用的新版客户端。');
        })}>检查客户端更新</Button>
        {offer&&downloaded!==offer.digest&&<Button type="primary" disabled={!online||busy} loading={pending==='download'} onClick={()=>void run('download',async()=>{const ready=await downloadUpdate(offer.digest);setDownloaded(ready.digest);setStatus('下载完成，安装包校验通过。');})}>下载更新</Button>}
        {offer&&downloaded===offer.digest&&<Button type="primary" disabled={!online||busy} onClick={async()=>{
          onInstallingChange(true);
          try {
            const notice=systemAuthorization
              ? '程序会先备份数据。请在 Ubuntu 系统授权窗口确认，安装成功后重新打开程序。'
              : '程序将备份数据并退出，随后打开安装程序。';
            if(!await confirmAction(`安装 ${APP_NAME} ${offer.version}？${notice}`)){
              onInstallingChange(false);
              return;
            }
            await installUpdate(offer.digest);
          } catch(e) {
            setStatus((e as Error).message);
            onInstallingChange(false);
          }
        }}>确认安装</Button>}
      </Space>
      {!online&&<Typography.Paragraph type="secondary">连接工作组成员或配置 NAS 后可检查更新。</Typography.Paragraph>}
    </>}
    {status&&<Typography.Paragraph role="status" style={{marginTop:8}}>{status}</Typography.Paragraph>}
  </Modal>;
}
