import {useEffect,useRef} from 'react';
import {Modal} from 'antd';
import type {OfficeRoster} from './office-room-roster';

const officeUrl=new URL('./office-room/index.html',document.baseURI);

export default function OfficeRoom({open,close,scope,roster}:{open:boolean;close:()=>void;scope:string;roster:OfficeRoster}){
  const frame=useRef<HTMLIFrameElement>(null);
  const payload=useRef({scope,...roster,visible:open});
  payload.current={scope,...roster,visible:open};
  const send=()=>frame.current?.contentWindow?.postMessage({type:'teammanager:office-roster',...payload.current},officeUrl.origin);
  const rosterKey=JSON.stringify({scope,...roster,visible:open});
  useEffect(()=>{
    const receive=(event:MessageEvent)=>{
      if(event.origin===officeUrl.origin&&event.source===frame.current?.contentWindow&&event.data?.type==='teammanager:office-ready')send();
    };
    window.addEventListener('message',receive);
    return ()=>window.removeEventListener('message',receive);
  },[]);
  useEffect(send,[rosterKey]);
  return <Modal title="团队办公室" open={open} onCancel={close} footer={null} width="min(1440px, calc(100vw - 28px))">
    <iframe title="办公室场景" src={officeUrl.href} ref={frame} onLoad={send}
      style={{display:'block',width:'100%',height:'min(78vh, 940px)',border:0,borderRadius:8}}/>
  </Modal>;
}
