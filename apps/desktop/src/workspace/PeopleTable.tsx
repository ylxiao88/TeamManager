import {referenceLabelText} from './task-reference-text';
import {TaskTextInput} from './TaskReferenceText';
import {draftEditorKey,requestSaveOnBlur,runDraftSave,useDraftActivity} from './shared-draft';
import {cellAddress,remoteDraftChange,useRowDraft} from './draft-session';
import {AvatarImage} from './UserAvatar';
import {personAvatarId,workgroupDevicesByPerson} from './device-people';
import {CellText,cellValue} from "./TableTextPreview";
import TableSaveStatus from "./TableSaveStatus";
import WorkspaceTable,{WorkspaceTableRow,FullWidthCell,TableInsertRow,addTableRowLabel} from './TableColumns';
import {NumberDisplay} from './TableDisplay';
import {confirmAction} from './dialogs';
import {useWorkspaceRowDrag} from './useRowDrag';
"use client";
import {Fragment,useEffect,useMemo,useRef,useState,type ReactNode,type FocusEvent as ReactFocusEvent,type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {Button,Modal} from 'antd';
import {Link2,MoreHorizontal,Pencil,Plus,Search,Trash2,RotateCcw} from 'lucide-react';
import type {WorkgroupDevice} from '../api/types';
import type {Person,Snapshot} from './model';
import PeopleDraftRow,{type PersonDraft} from './PeopleDraftRow';
import PersonAccountFields from './PersonAccountFields';

type Field='name'|'role'|'department'|'email'|'accountEmail'|'active';
const labels:Record<Field,string>={name:'人员姓名',role:'人员岗位',department:'人员部门',email:'联系邮箱',accountEmail:'账号关联',active:'人员状态'};
type Props={snapshot:Snapshot;busy:boolean;search:string;setSearch:(v:string)=>void;filter:string;setFilter:(v:string)=>void;act:(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;onEditingChange:(v:boolean)=>void;scopeProjectId?:string;readOnly?:boolean;toolbarAction?:ReactNode;beforeRows?:ReactNode;devices?:readonly WorkgroupDevice[];localMemberId?:string|null;onOpenHistory?:(kind:'person')=>void};
const blank=(revision:number,anchorId=''):PersonDraft=>({name:'',role:'',department:'',email:'',active:true,accountEmail:'',anchorId,revision,...(anchorId?{afterPersonId:anchorId}:{})});
const fromPerson=(p:Person,revision:number):PersonDraft=>({id:p.id,name:p.name,role:p.role,department:p.department,email:p.email,active:p.active,accountEmail:p.accountEmail||'',accountUserId:p.accountUserId||'',anchorId:p.id,revision});

export default function PeopleTable({snapshot,busy,search,setSearch,filter,setFilter,act,onEditingChange,scopeProjectId,readOnly=false,toolbarAction,beforeRows,devices,localMemberId,onOpenHistory}:Props){
  const shared=!!snapshot.viewer.shared;
  const hiddenField=(key?:Field)=>shared&&(key==='email'||key==='accountEmail');
  const {people:allPeople,projects,tasks}=snapshot.data;
  const showDevices=shared&&!scopeProjectId&&devices!==undefined;
  const unavailable=[...(shared?['email','account']:[]),...(showDevices?[]:['devices'])];
  const linkedDevices=useMemo(()=>workgroupDevicesByPerson(snapshot.data,devices||[]),[snapshot.data,devices]);
  const [devicePerson,setDevicePerson]=useState<string|null>(null);
  const selectedPerson=showDevices&&devicePerson?allPeople.find(person=>person.id===devicePerson):undefined;
  const scopedProject=projects.find(p=>p.id===scopeProjectId);
  const people=scopeProjectId?allPeople.filter(p=>scopedProject?.memberIds.includes(p.id)):allPeople;
  const scopeReadOnly=readOnly||!!scopeProjectId&&(!scopedProject||scopedProject.archived||!!scopedProject.deletedAt);
  const [draft,setDraft]=useState<PersonDraft|null>(null),[field,setField]=useState<Field|null>(null),[saving,setSaving]=useState(false),[failed,setFailed]=useState(false);
  const original=useRef<PersonDraft|null>(null),submitting=useRef(false),cancelled=useRef(false);
  const rowRef=useRef<HTMLTableRowElement>(null),formRef=useRef<HTMLFormElement>(null);
  const [menu,setMenu]=useState<{id:string;x:number;y:number}|null>(null),menuRef=useRef<HTMLDivElement>(null);
  const editing=!!draft,deleted=filter==='deleted';
  const dismiss=()=>{cancelled.current=true;setDraft(null);setField(null);};
  const persisted=useRowDraft('people',scopeProjectId?`project:${scopeProjectId}`:'all',{
    value:draft,field,original,discard:dismiss,
    canRestore:entry=>!scopeReadOnly&&!hiddenField(entry.field as Field)&&!entry.field.startsWith('custom:'),
    restore:(next,key)=>{cancelled.current=false;setFailed(false);setDraft(next);setField(key as Field|null);},
  });
  const removing=useRef(false);
  const remove=async(person:Person)=>{
    if(removing.current||busy||draft||scopeReadOnly||scopeProjectId||person.deletedAt)return;
    removing.current=true;setMenu(null);const revision=snapshot.revision;
    try{if(await confirmAction(`删除人员“${person.name}”？人员将移入“已删除”，保留原有项目、任务、采购关联及历史，可随时恢复。设备成员及访问权限不受影响。`))await act('delete_person',{id:person.id},revision);}
    finally{removing.current=false;}
  };
  const restore=(person:Person)=>{if(!busy&&!draft&&!scopeReadOnly&&!scopeProjectId)void act('restore_person',{id:person.id},snapshot.revision);};
  useDraftActivity(editing,onEditingChange);
  useEffect(()=>{
    if(!menu)return;
    const outside=(e:PointerEvent)=>{if(!menuRef.current?.contains(e.target as Node))setMenu(null);};
    const close=()=>setMenu(null),key=(e:KeyboardEvent)=>{if(e.key==='Escape')close();};
    document.addEventListener('pointerdown',outside);document.addEventListener('keydown',key);window.addEventListener('scroll',close,true);window.addEventListener('resize',close);
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',key);window.removeEventListener('scroll',close,true);window.removeEventListener('resize',close);};
  },[menu]);
  const query=search.trim().toLowerCase();
  const visible=people.filter(p=>!!p.deletedAt===deleted&&(p.id===draft?.id||((deleted||filter==='all'||p.active===(filter==='active'))&&(!query||referenceLabelText(`${p.name} ${p.role} ${p.department} ${p.email} ${p.accountEmail||''}`).toLowerCase().includes(query)))));
  const sort=useWorkspaceRowDrag('people',visible,snapshot.revision,act,busy||editing||readOnly);
  const anchorVisible=!!draft?.anchorId&&visible.some(p=>p.id===draft.anchorId);
  const patch=(value:Partial<PersonDraft>)=>setDraft(current=>current?{...current,...value}:current);
  const begin=(p?:Person,key?:Field)=>{
    if(hiddenField(key)||draft||busy||scopeReadOnly||deleted||p?.deletedAt||(scopeProjectId&&!p))return;
    const next=p&&key?fromPerson(p,snapshot.revision):blank(snapshot.revision,p?.id);
    original.current=structuredClone(next);persisted.start(next,key??null,key?p:undefined);
    cancelled.current=false;setFailed(false);setMenu(null);setDraft(next);setField(key||null);
  };
  const cancel=()=>{if(!submitting.current)persisted.cancel();};
  const save=async()=>{
    if(!draft||!draft.name.trim()||submitting.current||cancelled.current)return;
    if(JSON.stringify(draft)===JSON.stringify(original.current)){cancel();return;}
    const person=draft.id&&allPeople.find(item=>item.id===draft.id);
    if(scopeReadOnly||draft.id&&(!person||person.deletedAt)){setFailed(true);return;}
    persisted.track(draft,field);
    setFailed(false);
    await runDraftSave(submitting,setSaving,async()=>{
      const {anchorId,revision,accountUserId,...payload}=draft;
      const ok=await act('save_person',payload,revision);
      if(ok){persisted.finish();dismiss();}else setFailed(true);
    });
  };
  const schedule=(form:HTMLFormElement,contains:(n:Node|null)=>boolean,next:Node|null)=>
    requestSaveOnBlur(form,contains,next,()=>cancelled.current||submitting.current||busy,()=>{
      if(!draft||JSON.stringify(draft)!==JSON.stringify(original.current))return false;
      cancel();return true;
    });
  const cellBlur=(e:ReactFocusEvent<HTMLFormElement>)=>{const form=e.currentTarget;schedule(form,n=>form.contains(n),e.relatedTarget as Node|null);};
  const rowBlur=(e:ReactFocusEvent<HTMLTableRowElement>)=>{if(formRef.current)schedule(formRef.current,n=>!!n&&!!rowRef.current?.contains(n),e.relatedTarget as Node|null);};
  const keyDown=(e:ReactKeyboardEvent<HTMLElement>)=>draftEditorKey(e,cancel,()=>
    (e.currentTarget instanceof HTMLFormElement?e.currentTarget:formRef.current)?.requestSubmit());
  const editor=()=>!draft||!field?null:<form className="tt-cell-editor" aria-label={`编辑${labels[field]}`} onBlur={cellBlur} onKeyDown={keyDown} onDoubleClick={e=>e.stopPropagation()} onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}}>
    <fieldset disabled={busy||saving}>
      {(field==='role'||field==='department')&&<TaskTextInput className="tm-input" aria-label={labels[field]} autoFocus maxLength={80} value={String(draft[field])} onValueChange={value=>patch({[field]:value})}/>}
      {(field==='name'||field==='email')&&<input className="tm-input" aria-label={labels[field]} autoFocus required={field==='name'} maxLength={field==='name'?120:field==='email'?254:80} type={field==='email'?'email':'text'} value={String(draft[field])} onChange={e=>patch({[field]:e.target.value})}/>}
      {field==='active'&&<select className="tm-select" aria-label="人员状态" autoFocus value={draft.active?'active':'inactive'} onChange={e=>patch({active:e.target.value==='active'})}><option value="active">在职</option><option value="inactive">已停用</option></select>}
      {field==='accountEmail'&&<PersonAccountFields draft={draft} viewer={snapshot.viewer} busy={busy||saving} autoFocus onPatch={patch}/>}
    </fieldset>{remoteDraftChange(persisted.base.current,allPeople.find(person=>person.id===draft.id),field)&&<small role="status">团队已更新此字段，当前输入已保留</small>}<TableSaveStatus saving={busy || saving} failed={failed}/>
  </form>;
  const cell=(p:Person,key:Field,content:ReactNode)=>{
    if(hiddenField(key))return null;
    const active=draft?.id===p.id&&field===key&&anchorVisible,canEdit=!scopeReadOnly&&!p.deletedAt;
    return <div {...cellAddress('people',p.id,key)} className={`tt-editable-cell${active?' is-editing':''}`} data-table-text-input={canEdit&&key!=="active"||undefined} role={!active&&canEdit?'button':undefined} tabIndex={!draft&&canEdit?0:undefined} title={!active&&canEdit?`双击编辑${labels[key]}`:undefined} aria-label={!active&&canEdit?`编辑${labels[key]}：${p.name}`:undefined} onDoubleClick={e=>{e.stopPropagation();begin(p,key);}} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==='Enter'||e.key==='F2')){e.preventDefault();begin(p,key);}}}>{active?editor():cellValue(content)}</div>;
  };
  const newRow=()=>draft&&!draft.id?<PeopleDraftRow draft={draft} viewer={snapshot.viewer} busy={busy||saving} failed={failed} rowRef={rowRef} formRef={formRef} onBlur={rowBlur} onKeyDown={keyDown} onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}} onPatch={patch}/>:null;
  const menuPerson=menu?people.find(p=>p.id===menu.id):undefined;
  const searchBox=<div className="tm-search"><Search size={15}/><TaskTextInput searchTasks className="tm-input" placeholder={shared?"搜索姓名、岗位或部门":"搜索姓名、岗位、部门或账号"} value={search} disabled={editing||busy||readOnly} onValueChange={value=>setSearch(value)}/></div>;
  const toolbar=<div className="tt-toolbar"><div className="tm-filterbar"><select className="tm-select" style={{width:140}} aria-label="人员状态筛选" value={filter} disabled={editing||busy||readOnly} onChange={e=>{
    const next=e.target.value;
    if(next==='deleted'&&onOpenHistory)onOpenHistory('person');
    else setFilter(next);
  }}><option value="all">全部人员</option><option value="active">在职</option><option value="inactive">已停用</option>{!scopeProjectId&&<option value="deleted">已删除</option>}</select><span className="tm-secondary">共 {visible.length} 人</span></div>{scopeProjectId?toolbarAction:<button className="tm-button primary" type="button" disabled={busy||editing||deleted} onClick={()=>begin()}><Plus size={14}/>添加成员</button>}</div>;
  return <section className="tt-wrap">
    {deleted&&<div className="tt-edit-hint">可恢复已删除的人员，原有关联与历史保留。</div>}
    {!shared&&<div className="tm-secondary">当前登录{snapshot.viewer.userId==='local_seedy'?'（本地模拟账号）':''}：{snapshot.viewer.email}。填写账号邮箱后为“待关联”，由对应账号登录并确认关联。</div>}
    {sort.status}<WorkspaceTable kind="people" toolbar={toolbar} searchBox={searchBox} draftLayout={!!draft&&!draft.id} scope={scopeProjectId?'project-members':'people'} scrollRows settingsDisabled={busy||editing||readOnly}
      unavailable={unavailable} className="tm-table tt-table people-table"><tbody>
      {beforeRows}
      {draft&&!draft.id&&!anchorVisible&&newRow()}
      {draft?.id&&field&&!anchorVisible&&<tr className="tt-editor"><FullWidthCell><strong>{draft.name} · {labels[field]}</strong>{editor()}</FullWidthCell></tr>}
      {visible.map(p=>{
        const projectCount=projects.filter(x=>!x.archived&&!x.deletedAt&&x.ownerId===p.id).length;
        const taskCount=tasks.filter(x=>!x.deletedAt&&!x.archived&&x.ownerId===p.id&&x.progress!==100).length;
        const deviceCount=linkedDevices.get(p.id)?.length??0;
        return <Fragment key={p.id}><WorkspaceTableRow row={{id:p.id,label:p.name,readOnly:!!p.deletedAt||scopeReadOnly}} {...sort.rowProps(p.id)} className={`tt-task-row ${sort.rowProps(p.id).className}`} onContextMenu={e=>{if(draft||busy||scopeReadOnly)return;e.preventDefault();setMenu({id:p.id,x:e.clientX,y:e.clientY});}}>
        <td><div className="tm-sort-name">{sort.handle(p.id)}<AvatarImage avatarId={personAvatarId(snapshot.data,p.id)} name={p.name} compact/>{cell(p,'name',<CellText className="tm-primarytext" text={p.name}/>)}</div></td><td>{cell(p,'role',p.role||'')}</td><td>{cell(p,'department',p.department||'')}</td><td>{cell(p,'email',p.email||'')}</td>
        <td>{cell(p,'accountEmail',<><CellText text={p.accountEmail||''}/>{(p.accountEmail||p.accountUserId)&&<span className={`tm-badge ${p.accountUserId?'green':'amber'}`}>{p.accountUserId?'已关联':'待关联'}</span>}</>)}</td>
        <td className="tm-status-cell">{p.deletedAt?<span className="tm-badge red">已删除</span>:cell(p,'active',<span className={`tm-badge ${p.active?'green':''}`}>{p.active?'在职':'已停用'}</span>)}</td>
        <td title="自动统计负责的未归档项目和待办任务"><span className="tm-format-counts">项目 <NumberDisplay value={projectCount} unit="项">{projectCount}</NumberDisplay> · 待办 <NumberDisplay value={taskCount} unit="项">{taskCount}</NumberDisplay></span></td>
        <td>{showDevices&&(deviceCount>0
          ?<Button type="link" size="small" aria-label={`查看${p.name}的关联设备`} disabled={busy||editing} onClick={()=>setDevicePerson(p.id)}><NumberDisplay value={deviceCount} unit="台">{deviceCount} 台</NumberDisplay></Button>
          :<span className="tm-secondary"><NumberDisplay value={0} unit="台">0 台</NumberDisplay></span>)}</td>
        <td><div className="tt-actions">{!scopeProjectId&&(p.deletedAt?<button className="tm-iconbtn" type="button" title="恢复人员" aria-label={`恢复人员：${p.name}`} disabled={editing||busy||scopeReadOnly} onClick={()=>restore(p)}><RotateCcw size={14}/></button>:<button className="tm-iconbtn danger" type="button" title="删除人员" aria-label={`删除人员：${p.name}`} disabled={editing||busy||scopeReadOnly} onClick={()=>void remove(p)}><Trash2 size={14}/></button>)}<button className="tm-iconbtn" type="button" aria-label={`更多人员操作：${p.name}`} aria-haspopup="menu" disabled={editing||busy||scopeReadOnly} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu({id:p.id,x:r.left,y:r.bottom});}}><MoreHorizontal size={14}/></button></div></td>
      </WorkspaceTableRow>{draft&&!draft.id&&anchorVisible&&draft.anchorId===p.id&&newRow()}{!editing&&!deleted&&!scopeProjectId&&<TableInsertRow disabled={busy} label={`在“${p.name}”后添加成员`} onAdd={()=>begin(p)}/>}</Fragment>;})}
      {!visible.length&&!draft&&<tr><FullWidthCell className="tt-empty">{search||filter!=='all'?'没有匹配的人员。':scopeProjectId?'本项目暂无成员，可通过管理项目成员添加。':'还没有团队成员，点击添加成员开始填写。'}</FullWidthCell></tr>}
    </tbody></WorkspaceTable>
    {selectedPerson&&<Modal open title={`${selectedPerson.name}的关联设备`} width={620} footer={null} onCancel={()=>setDevicePerson(null)}>
      <WorkspaceTable kind="deviceDetails" scope="people-linked-devices" className="tm-table" aria-label="关联设备详情">
        <tbody>{(linkedDevices.get(selectedPerson.id)||[]).map(device=>{
          const local=device.device_id===snapshot.viewer.userId||Boolean(localMemberId&&device.member_id===localMemberId);
          const status=device.revoked?'已撤销':local?'本机':device.connected?'已连接':'离线';
          const color=device.revoked?'red':local||device.connected?'green':'';
          const previousVersion=status==='离线'?'离线，显示最后一次收到的版本':undefined;
          return <WorkspaceTableRow key={device.device_id}>
            <td><CellText readOnly text={device.display_name}/></td><td><span className={`tm-badge ${color}`}>{status}</span></td>
            <td><CellText readOnly text={device.operating_system??''}/></td><td title={device.software_version?previousVersion:undefined}><CellText readOnly text={device.software_version??''}/></td>
            <td title={device.data_version?previousVersion:undefined}><CellText readOnly text={device.data_version??''}/></td>
          </WorkspaceTableRow>;
        })}</tbody>
      </WorkspaceTable>
    </Modal>}
    {menu&&menuPerson&&<div ref={menuRef} className="tt-context-menu" role="menu" style={{left:Math.max(8,Math.min(menu.x,window.innerWidth-216)),top:Math.max(8,Math.min(menu.y,window.innerHeight-150)),maxHeight:'calc(100vh - 16px)',overflowY:'auto'}} onKeyDown={e=>{const buttons=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));const i=buttons.indexOf(document.activeElement as HTMLButtonElement);if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();buttons[(i+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length]?.focus();}}}>
      {menuPerson.deletedAt?!scopeProjectId&&<button type="button" role="menuitem" onClick={()=>{setMenu(null);restore(menuPerson);}}><RotateCcw size={14}/>恢复人员</button>:<>{!scopeProjectId&&<button type="button" role="menuitem" onClick={()=>begin(menuPerson)}><Plus size={14}/>{addTableRowLabel}</button>}<button type="button" role="menuitem" onClick={()=>begin(menuPerson,'name')}><Pencil size={14}/>编辑姓名</button>{!shared&&<button type="button" role="menuitem" onClick={()=>begin(menuPerson,'accountEmail')}><Link2 size={14}/>编辑账号关联</button>}{!scopeProjectId&&<button className="danger" type="button" role="menuitem" onClick={()=>void remove(menuPerson)}><Trash2 size={14}/>删除人员</button>}</>}
    </div>}
  </section>;
}
