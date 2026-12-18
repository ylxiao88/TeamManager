import {useEffect,useState} from 'react';
import {App as AntApp,Button,Modal} from 'antd';
import type {Snapshot} from './model';
import {cellEdit} from './cell-history';
import {fields} from './edit-recovery';

type Target={table:string;id:string;field?:string;childId?:string};
export function CellTimeline({snapshot,taskId,busy,act}:{snapshot:Snapshot;taskId?:string;busy:boolean;act:(action:string,payload:Record<string,unknown>,revision:number)=>Promise<boolean>}){
  const {modal}=AntApp.useApp();
  const [target,setTarget]=useState<Target|null>(null);
  const [menu,setMenu]=useState<{anchor:HTMLElement;x:number;y:number;target:Target}|null>(null);
  useEffect(()=>{
    if(taskId)return;
    const context=(event:MouseEvent)=>{
      if(event.detail===471)return;
      if(!(event.target instanceof Element)||event.target.closest('input,textarea,[contenteditable=true],.tt-cell-editor'))return;
      const anchor=event.target.closest<HTMLElement>('[data-cell-table]');
      if(!anchor||event.defaultPrevented)return;
      const {cellTable:table,cellRow:id,cellField:field,cellChild:childId}=anchor.dataset;
      if(!table||!id||!field)return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({anchor,x:event.clientX,y:event.clientY,target:{table,id,field,childId}});
    };
    const clear=()=>setMenu(null);
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape')clear();};
    document.addEventListener('contextmenu',context,true);
    document.addEventListener('click',clear);
    document.addEventListener('scroll',clear,true);
    document.addEventListener('keydown',key);
    return ()=>{document.removeEventListener('contextmenu',context,true);document.removeEventListener('click',clear);
      document.removeEventListener('scroll',clear,true);document.removeEventListener('keydown',key);};
  },[taskId]);
  if(menu)return <div role="menu" style={{position:'fixed',background:'var(--surface, #fff)',boxShadow:'0 3px 18px var(--sh-22334430, #22334430)',borderRadius:8,padding:6,display:'grid',zIndex:2000,left:Math.max(0,Math.min(menu.x,window.innerWidth-155)),top:Math.max(0,Math.min(menu.y,window.innerHeight-130))}}>
    <Button role="menuitem" type="text" onClick={()=>setTarget(menu.target)}>单元格历史</Button>
    <Button role="menuitem" type="text" onClick={()=>setTarget({table:menu.target.table,id:menu.target.id})}>记录时间线</Button>
    <Button role="menuitem" type="text" onClick={()=>menu.anchor.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,detail:471,clientX:menu.x,clientY:menu.y}))}>更多行操作</Button>
  </div>;
  if(!target)return taskId?<Button onClick={()=>setTarget({table:'tasks',id:taskId})}>记录时间线</Button>:null;
  const display=(v:unknown)=>v==null||v===''?'（空）':Array.isArray(v)?v.map(displayValue).join('、'):displayValue(v);
  function displayValue(v:unknown):string{return typeof v==='string'?snapshot.data.people.find(p=>p.id===v)?.name??v:JSON.stringify(v);}
  const rows=snapshot.activities.flatMap(activity=>(activity.cellChanges??[]).flatMap(cell=>{
    if(cell.id!==target.id||cell.table!==target.table||target.field&&(target.field!==cell.field&&!(target.field==='dates'&&['startDate','dueDate'].includes(cell.field))||target.childId!==cell.childId))return [];
    const edit=cellEdit(snapshot.data,cell,cell.before);
    if(!edit)return [];
    return <section key={JSON.stringify([activity.id,cell.childId,cell.field])}>
      <strong>{fields[cell.field]??cell.field}</strong>　{activity.actor} · {new Date(activity.at).toLocaleString()} · {activity.source??'工作组'}
      <div>修改前　{display(cell.before)}</div><div>修改后　{display(cell.after)}</div>
      <Button size="small" disabled={busy} onClick={()=>modal.confirm({title:'恢复此字段的修改前值？',
        content:'将以新修改提交，其他字段保持当前值。',okText:'确认恢复',cancelText:'取消',
        onOk:async()=>{if(await act(edit.action,edit.payload,snapshot.revision))setTarget(null);}
      })}>恢复修改前的值</Button>
    </section>;
  }));
  return <Modal open title={target.field?'单元格历史':'记录时间线'} footer={null} onCancel={()=>setTarget(null)}>
    {target.field&&<Button onClick={()=>setTarget({table:target.table,id:target.id})}>记录时间线</Button>}
    <div className="tm-edit-conflicts">{rows.length?rows:'最近 100 条动态中暂无可查看的字段修改'}</div>
  </Modal>;
}
