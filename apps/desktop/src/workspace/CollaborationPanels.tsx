import {useEffect,useRef,useState} from 'react';
import {Alert,Button,Input,Modal,Space,Typography} from 'antd';
import {listGroupMessages,postGroupMessage,type GroupMessage} from '../api/groupContent';
import type {TeamProfile} from './model';
import {TaskReferenceText,TaskTextArea} from './TaskReferenceText';

export function TeamAppearance({initial,onSave,onClose}:{initial?:TeamProfile;onSave:(value:TeamProfile)=>Promise<boolean>;onClose:()=>void}){
  const [name,setName]=useState(initial?.name||'');
  const [icon,setIcon]=useState(initial?.icon||'');
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const readIcon=async(file:File)=>{
    if(!['image/png','image/jpeg'].includes(file.type)||file.size>24_000){setError('请选择 24 KB 以内的 PNG 或 JPEG 图标。');return;}
    const reader=new FileReader();
    reader.onload=()=>{setIcon(String(reader.result));setError('');};
    reader.onerror=()=>setError('无法读取图标。');
    reader.readAsDataURL(file);
  };
  return <Modal title="团队名称和图标" open onCancel={onClose} cancelButtonProps={{disabled:saving}} confirmLoading={saving} onOk={async()=>{
    setSaving(true);try{if(await onSave({name:name.trim(),icon}))onClose();}finally{setSaving(false);}
  }}>
    <Space direction="vertical" style={{width:'100%'}}>
      {error&&<Alert type="error" title={error}/>}
      <label>团队名称<Input value={name} maxLength={40} placeholder="例如：工业AI团队" onChange={e=>setName(e.target.value)}/></label>
      {icon&&<img className="tm-team-icon-preview" src={icon} alt="团队图标预览"/>}
      <label>团队图标 <input type="file" accept="image/png,image/jpeg" onChange={e=>{const file=e.target.files?.[0];if(file)void readIcon(file);e.target.value='';}}/></label>
      {icon&&<Button onClick={()=>setIcon('')}>使用默认图标</Button>}
    </Space>
  </Modal>;
}

export function GroupMessages({author,onClose}:{author:(device:string)=>string;onClose:()=>void}){
  const [messages,setMessages]=useState<GroupMessage[]>([]);
  const [draft,setDraft]=useState('');
  const [error,setError]=useState('');
  const [sending,setSending]=useState(false);
  const reading=useRef(false);
  const refresh=async()=>{
    if(reading.current)return;
    reading.current=true;
    try{setMessages(await listGroupMessages());setError('');}catch(e){setError((e as Error).message);}finally{reading.current=false;}
  };
  useEffect(()=>{void refresh();const timer=window.setInterval(()=>void refresh(),6500);return()=>window.clearInterval(timer);},[]);
  return <Modal title="组内留言" open footer={null} onCancel={onClose}>
    {error&&<Alert type="error" title={error}/>}
    <div className="tm-collaboration-list">
      {messages.length===0&&<div className="tm-secondary" style={{padding:'4px 0 10px'}}>暂无留言</div>}
      {messages.map(row=><div key={row.device_id+row.message.id}>
        <Typography.Text strong>{author(row.device_id)}</Typography.Text><small className="tm-secondary">　{new Date(row.message.at).toLocaleString('zh-CN')}</small>
        <div className="tm-collaboration-text"><TaskReferenceText text={row.message.text} links={!draft.trim()&&!sending}/></div>
      </div>)}
    </div>
    <TaskTextArea className="tm-textarea" aria-label="留言内容" rows={3} maxLength={1500} value={draft} onValueChange={setDraft}/>
    <Space style={{marginTop:8}}>
      <Button type="primary" loading={sending} disabled={!draft.trim()} onClick={async()=>{setSending(true);try{await postGroupMessage(draft);setDraft('');await refresh();}catch(e){setError((e as Error).message);}finally{setSending(false);}}}>发送留言</Button>
      <Button onClick={()=>void refresh()}>刷新留言</Button>
    </Space>
  </Modal>;
}
