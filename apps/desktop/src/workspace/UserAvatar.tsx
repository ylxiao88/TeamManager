import {useEffect,useId,useRef,useState} from 'react';
import {Modal} from 'antd';
import {Check} from 'lucide-react';
import {avatarById,avatarStorageKey,USER_AVATARS} from './avatar-catalog';
import {isAvatarValue,isUploadedAvatar} from './avatar-value';
import {prepareAvatarUpload} from './avatar-upload';
import './user-avatar.css';

function readAvatar(key:string):string|undefined{
  try{
    const value=localStorage.getItem(key);
    return isAvatarValue(value)?value:undefined;
  }
  catch{return undefined;}
}

export function AvatarImage({avatarId,name,compact=false}:{avatarId?:string;name:string;compact?:boolean}){
  const selected=avatarById(avatarId);
  const uploaded=isUploadedAvatar(avatarId);
  const source=uploaded?avatarId:selected?.src;
  const [failed,setFailed]=useState<string>();
  const initial=Array.from(name.trim())[0]||'?';
  const showImage=!!source&&source!==failed;
  return <span className={`tm-avatar tm-user-avatar${compact?' tm-avatar-compact':''}${showImage?'':' tm-avatar-initial'}`}>
    {showImage?<img key={source} src={source} alt={uploaded?'上传的头像':selected?.name} width={34} height={34} onError={()=>setFailed(source)}/>:initial}
  </span>;
}

export default function UserAvatar({viewerKey,name,disabled,canSync,canSyncCustom,revision,recordedAvatarId,sharedAvatarId,syncAvatar,onSelectionChange}:{
  viewerKey:string;name:string;disabled:boolean;canSync:boolean;canSyncCustom:boolean;revision:number;recordedAvatarId?:string;sharedAvatarId?:string;
  syncAvatar:(avatarId:string)=>Promise<'saved'|'retry'|'wait'>;
  onSelectionChange?:(avatarId:string|undefined)=>void;
}){
  const storageKey=avatarStorageKey(viewerKey),pendingKey=storageKey+':pending';
  const [saved,setSaved]=useState(()=>readAvatar(storageKey));
  const [pending,setPending]=useState(()=>readAvatar(pendingKey));
  const [draft,setDraft]=useState<string>();
  const [open,setOpen]=useState(false);
  const [reading,setReading]=useState(false);
  const [error,setError]=useState('');
  const uploadSequence=useRef(0);
  const radioName=useId();
  const selected=pending||sharedAvatarId||saved;
  useEffect(()=>onSelectionChange?.(selected),[onSelectionChange,selected]);
  const desired=pending||(!recordedAvatarId?saved:undefined);
  const displayName=name||'本机用户';
  const sync=useRef(syncAvatar);
  sync.current=syncAvatar;
  const attemptRef=useRef<{key:string;count:number;ready:boolean}|null>(null);
  const retryTimer=useRef<number|undefined>(undefined);
  const [retry,setRetry]=useState(0);
  const [syncing,setSyncing]=useState(false);

  useEffect(()=>()=>window.clearTimeout(retryTimer.current),[]);
  useEffect(()=>{
    if(!canSync||!canSyncCustom&&isUploadedAvatar(desired)){attemptRef.current=null;return;}
    if(!desired||syncing)return;
    const key=`${revision}:${desired}`;
    let attempt=attemptRef.current;
    if(attempt?.key!==key)attemptRef.current=attempt={key,count:0,ready:true};
    if(!attempt.ready||attempt.count>=3)return;
    attempt.count++;attempt.ready=false;
    setSyncing(true);
    const finished=(result:'saved'|'retry'|'wait')=>{
      setSyncing(false);
      if(result==='retry'&&attemptRef.current===attempt&&attempt.count<3){
        window.clearTimeout(retryTimer.current);
        retryTimer.current=window.setTimeout(()=>{
          if(attemptRef.current!==attempt)return;
          attempt.ready=true;setRetry(current=>current+1);
        },attempt.count*2500);
      }
      if(result!=='saved')return;
      try {
        if(readAvatar(pendingKey)===desired){
          localStorage.removeItem(pendingKey);
          setPending(undefined);
        }
      }catch{/* The same choice can be sent again after reconnecting. */}
    };
    if(desired===recordedAvatarId&&desired===sharedAvatarId)finished('saved');
    else void sync.current(desired).then(finished,()=>finished('wait'));
  },[canSync,canSyncCustom,desired,pendingKey,recordedAvatarId,retry,revision,sharedAvatarId,syncing]);

  const start=()=>{setDraft(selected);setError('');setOpen(true);};
  const close=()=>{uploadSequence.current++;setReading(false);setOpen(false);};
  const upload=async(file:File)=>{
    const sequence=++uploadSequence.current;
    setReading(true);setError('');
    try{
      const value=await prepareAvatarUpload(file);
      if(sequence===uploadSequence.current)setDraft(value);
    }catch(error){
      if(sequence===uploadSequence.current)setError(error instanceof Error?error.message:'无法读取图片，请重试。');
    }finally{
      if(sequence===uploadSequence.current)setReading(false);
    }
  };
  const save=()=>{
    if(disabled||reading||!viewerKey||!isAvatarValue(draft))return;
    try {
      localStorage.setItem(storageKey,draft);
      localStorage.setItem(pendingKey,draft);
      attemptRef.current=null;
      setSaved(draft);setPending(draft);close();
    }catch{setError('未能保存头像，请重试。当前选择仍保留在窗口中。');}
  };

  return <>
    <button type="button" className="tm-profile tm-avatar-profile" aria-label="选择头像" title={`${displayName} · 更换头像`} disabled={disabled||!viewerKey} onClick={start}>
      <AvatarImage avatarId={selected} name={displayName}/>
      <span className="tm-avatar-person"><b>{displayName}</b></span>
    </button>
    <Modal title="选择头像" open={open} centered width={620} okText="保存头像" cancelText="取消"
      onOk={save} onCancel={close} okButtonProps={{disabled:disabled||reading||!viewerKey||!draft}}>
      <div className="tm-avatar-upload">
        <AvatarImage avatarId={draft} name={displayName}/>
        <label className="tm-button tm-avatar-upload-button">
          {reading?'正在处理图片…':'上传图片'}
          <input type="file" aria-label="上传头像图片" accept="image/jpeg,image/png,image/webp" disabled={disabled||reading} onChange={event=>{
            const file=event.currentTarget.files?.[0];
            event.currentTarget.value='';
            if(file)void upload(file);
          }}/>
        </label>
        <small>JPG、PNG、WebP · 8 MB 以内</small>
      </div>
      <div className="tm-avatar-grid" role="radiogroup" aria-label="卡通头像">
        {USER_AVATARS.map(avatar=><label key={avatar.id} className={`tm-avatar-choice${draft===avatar.id?' selected':''}`}>
          <input type="radio" name={radioName} value={avatar.id} checked={draft===avatar.id} disabled={reading} onChange={()=>{setDraft(avatar.id);setError('');}}/>
          <img src={avatar.src} alt="" width={80} height={80} loading="lazy"/>
          <span>{avatar.name}</span>
          {draft===avatar.id&&<span className="tm-avatar-check" aria-hidden><Check size={13}/></span>}
        </label>)}
      </div>
      {error&&<p role="alert" className="tm-avatar-error">{error}</p>}
    </Modal>
  </>;
}
