import {referenceLabelText} from './task-reference-text';
import {TaskTextInput,TaskTextArea} from './TaskReferenceText';
import {draftEditorKey,requestSaveOnBlur,runDraftSave,useDraftActivity} from './shared-draft';
import {cellAddress,remoteDraftChange,useRowDraft} from './draft-session';
import {CellText,cellValue} from "./TableTextPreview";
import TableSaveStatus from "./TableSaveStatus";
import WorkspaceTable,{WorkspaceTableRow,FullWidthCell,TableInsertRow,addTableRowLabel} from './TableColumns';
import PersonPicker from './PersonPicker';
import {useWorkspaceRowDrag} from './useRowDrag';
import {confirmAction} from "./dialogs";
"use client";
import {Fragment,useEffect,useRef,useState,type ReactNode,type FocusEvent as ReactFocusEvent,type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {MoreHorizontal,Pencil,Pin,PinOff,Plus,RotateCcw,Search,Trash2} from 'lucide-react';
import type {MarketOpportunity,Snapshot} from './model';
import MarketDraftRow,{type MarketDraft} from './MarketDraftRow';
import MarketRating from './MarketRating';
import {AdjustableNumberDisplay,NumberDisplay,RelationDisplay} from './TableDisplay';

type Field='customer'|'requirement'|'ownerIds'|'status'|'counterpart';
const labels:Record<Field,string>={customer:'需求方',requirement:'需求',ownerIds:'负责人',status:'当前状态',counterpart:'对接部门及对接人'};
type Props={snapshot:Snapshot;busy:boolean;canPin:boolean;search:string;setSearch:(v:string)=>void;filter:string;setFilter:(v:string)=>void;act:(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;onEditingChange:(v:boolean)=>void;onOpenHistory?:(kind:'market')=>void};
const blank=(revision:number,anchorId=''):MarketDraft=>({customer:'',importance:3,requirement:'',ownerIds:[],status:'',counterpart:'',requirementIncomplete:false,revision,anchorId,...(anchorId?{afterMarketId:anchorId}:{})});
const fromItem=(item:MarketOpportunity,revision:number):MarketDraft=>({id:item.id,customer:item.customer,importance:item.importance,requirement:item.requirement,ownerIds:[...item.ownerIds],status:item.status,counterpart:item.counterpart,requirementIncomplete:item.requirementIncomplete,revision,anchorId:item.id});
export default function MarketTable({snapshot,busy,canPin,search,setSearch,filter,setFilter,act,onEditingChange,onOpenHistory}:Props){
  const list=snapshot.data.marketOpportunities||[],people=snapshot.data.people;
  const [draft,setDraft]=useState<MarketDraft|null>(null),[field,setField]=useState<Field|null>(null),[saving,setSaving]=useState(false),[failed,setFailed]=useState(false);
  const original=useRef<MarketDraft|null>(null),submitting=useRef(false),cancelled=useRef(false),rowRef=useRef<HTMLTableRowElement>(null),formRef=useRef<HTMLFormElement>(null);
  const [menu,setMenu]=useState<{id:string;x:number;y:number}|null>(null),menuRef=useRef<HTMLDivElement>(null);
  const editing=!!draft,deleted=filter==='deleted';
  const dismiss=()=>{cancelled.current=true;setDraft(null);setField(null);};
  const persisted=useRowDraft('marketOpportunities','all',{
    value:draft,field,original,discard:dismiss,
    canRestore:entry=>!entry.field.startsWith('custom:'),
    restore:(next,key)=>{cancelled.current=false;setFailed(false);setDraft(next);setField(key as Field|null);},
  });
  useDraftActivity(editing,onEditingChange);
  useEffect(()=>{
    if(!menu)return;
    const close=()=>setMenu(null),outside=(e:PointerEvent)=>{if(!menuRef.current?.contains(e.target as Node))close();},key=(e:KeyboardEvent)=>{if(e.key==='Escape')close();};
    document.addEventListener('pointerdown',outside);document.addEventListener('keydown',key);window.addEventListener('scroll',close,true);window.addEventListener('resize',close);menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',key);window.removeEventListener('scroll',close,true);window.removeEventListener('resize',close);};
  },[menu]);
  const names=(item:MarketOpportunity)=>item.ownerIds.map(id=>people.find(p=>p.id===id)?.name||'未知人员');
  const query=search.trim().toLowerCase();
  const visible=list.filter(item=>!!item.deletedAt===deleted&&(item.id===draft?.id||((deleted||filter==='all'||String(item.importance)===filter)&&(!query||referenceLabelText(`${item.customer} ${item.requirement} ${item.status} ${item.counterpart} ${names(item).join(' ')}`).toLowerCase().includes(query)))));
  if(!deleted)visible.sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned));
  const pinnedCount=visible.filter(item=>item.pinned).length;
  const lastPinned=visible[pinnedCount-1];
  const canInsertAfter=(item:MarketOpportunity)=>!item.pinned||item===lastPinned;
  const sort=useWorkspaceRowDrag('marketOpportunities',visible,snapshot.revision,act,busy||editing);
  const anchorVisible=!!draft?.anchorId&&visible.some(x=>x.id===draft.anchorId);
  const patch=(value:Partial<MarketDraft>)=>setDraft(current=>current?{...current,...value}:current);
  const begin=(item?:MarketOpportunity,key?:Field)=>{
    if(draft||busy||deleted||item?.deletedAt)return;
    const next=item&&key?fromItem(item,snapshot.revision):blank(snapshot.revision,item?.id);
    original.current=structuredClone(next);persisted.start(next,key??null,key?item:undefined);
    cancelled.current=false;setMenu(null);setFailed(false);setDraft(next);setField(key||null);
  };
  const cancel=()=>{if(!submitting.current)persisted.cancel();};
  const save=async()=>{
    if(!draft||!draft.customer.trim()||!draft.requirement.trim()||submitting.current||cancelled.current)return;
    if(JSON.stringify(draft)===JSON.stringify(original.current)){cancel();return;}
    const item=draft.id&&list.find(item=>item.id===draft.id);
    if(draft.id&&(!item||item.deletedAt)){setFailed(true);return;}
    persisted.track(draft,field);
    setFailed(false);
    await runDraftSave(submitting,setSaving,async()=>{
      const {revision,anchorId,...payload}=draft;
      if(await act('save_market',payload,revision)){persisted.finish();dismiss();}else setFailed(true);
    });
  };
  const changeImportance=async(item:MarketOpportunity,importance:number)=>{
    if(editing||busy||submitting.current||item.deletedAt)return;
    await runDraftSave(submitting,setSaving,async()=>{
      await act('save_market',{...item,importance},snapshot.revision);
    });
  };
  const schedule=(form:HTMLFormElement,contains:(node:Node|null)=>boolean,next:Node|null)=>
    requestSaveOnBlur(form,contains,next,()=>cancelled.current||submitting.current||busy,()=>{
      if(!draft||JSON.stringify(draft)!==JSON.stringify(original.current))return false;
      cancel();return true;
    });
  const cellBlur=(e:ReactFocusEvent<HTMLFormElement>)=>{const form=e.currentTarget;schedule(form,node=>form.contains(node),e.relatedTarget as Node|null);};
  const rowBlur=(e:ReactFocusEvent<HTMLTableRowElement>)=>{if(formRef.current)schedule(formRef.current,node=>!!node&&!!rowRef.current?.contains(node),e.relatedTarget as Node|null);};
  const keyDown=(e:ReactKeyboardEvent<HTMLElement>)=>draftEditorKey(e,cancel,()=>
    (e.currentTarget instanceof HTMLFormElement?e.currentTarget:formRef.current)?.requestSubmit());
  const editor=()=>!draft||!field?null:<form className="tt-cell-editor market-cell-editor" aria-label={`编辑市场${labels[field]}`} onBlur={cellBlur} onKeyDown={keyDown} onDoubleClick={e=>e.stopPropagation()} onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}}><fieldset disabled={busy||saving}>
    {field==='customer'&&<TaskTextInput className="tm-input" aria-label="市场需求方" autoFocus required maxLength={120} value={draft.customer} onValueChange={value=>patch({customer:value})}/>}
    {field==='ownerIds'&&<PersonPicker label="市场负责人" people={people} autoOpen multiple disabled={busy||saving} value={draft.ownerIds} onChange={ownerIds=>patch({ownerIds})}/>}
    {(['requirement','status','counterpart'] as Field[]).includes(field)&&<TaskTextArea className="tm-textarea" aria-label={`市场${labels[field]}`} autoFocus required={field==='requirement'} maxLength={field==='requirement'?10000:field==='status'?5000:2000} value={String(draft[field])} onValueChange={value=>patch({[field]:value})}/>}
  </fieldset>{remoteDraftChange(persisted.base.current,list.find(item=>item.id===draft.id),field)&&<small role="status">团队已更新此字段，当前输入已保留</small>}<TableSaveStatus saving={busy || saving} failed={failed}/></form>;
  const cell=(item:MarketOpportunity,key:Field,content:ReactNode)=>{
    const active=draft?.id===item.id&&field===key&&anchorVisible;
    return <div {...cellAddress('marketOpportunities',item.id,key)} className={`tt-editable-cell${active?' is-editing':''}`} data-table-text-input={!deleted&&key!=="ownerIds"||undefined} data-table-edit-immediate={!deleted&&key==="ownerIds"||undefined} role={!active&&!deleted?'button':undefined} tabIndex={!draft&&!deleted?0:undefined} title={!active&&!deleted?`双击编辑${labels[key]}`:undefined} aria-label={!active&&!deleted?`编辑市场${labels[key]}：${item.customer}`:undefined} onDoubleClick={e=>{e.stopPropagation();begin(item,key);}} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==='Enter'||e.key==='F2')){e.preventDefault();begin(item,key);}}}>{active?editor():cellValue(content)}</div>;
  };
  const newRow=()=>draft&&!draft.id?<MarketDraftRow draft={draft} people={people} busy={busy||saving} failed={failed} rowRef={rowRef} formRef={formRef} onBlur={rowBlur} onKeyDown={keyDown} onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}} onPatch={patch}/>:null;
  const remove=async(item:MarketOpportunity)=>{if(editing||busy)return;setMenu(null);if(await confirmAction(`删除“${item.customer}”的这条需求？可从已删除列表恢复。`))await act('delete_market',{id:item.id},snapshot.revision);};
  const togglePin=(item:MarketOpportunity)=>{
    if(!canPin||editing||busy||item.deletedAt)return;
    setMenu(null);
    void act('set_market_pin',{id:item.id,pinned:!item.pinned},snapshot.revision);
  };
  const menuItem=menu&&!deleted?visible.find(x=>x.id===menu.id):undefined;
  const searchBox=<div className="tm-search"><Search size={15}/><TaskTextInput searchTasks className="tm-input" placeholder="搜索需求方、需求、负责人或状态" value={search} disabled={editing||busy} onValueChange={value=>setSearch(value)}/></div>;
  const toolbar=<div className="tt-toolbar"><div className="tm-filterbar"><select className="tm-select" style={{width:150}} aria-label="市场重要性筛选" value={filter} disabled={editing||busy}
    onChange={event=>{const next=event.target.value;if(next==='deleted'&&onOpenHistory)onOpenHistory('market');else setFilter(next);}}><option value="all">全部重要性</option>{[5,4,3,2,1].map(n=><option key={n} value={n}>{n}星</option>)}<option value="deleted">已删除</option></select><span className="tm-secondary">共 {visible.length} 条</span></div><div className="tt-toolbar-actions"><button className="tm-button primary" type="button" disabled={editing||busy||deleted} onClick={()=>begin()}><Plus size={14}/>添加市场信息</button></div></div>;
  return <section className="tt-wrap">
    {sort.status}<WorkspaceTable kind="market" toolbar={toolbar} searchBox={searchBox} draftLayout={!!draft&&!draft.id} scrollRows settingsDisabled={busy||editing} className="tm-table tt-table market-table"><tbody>
      {draft&&!draft.id&&!anchorVisible&&newRow()}{draft?.id&&field&&!anchorVisible&&<tr className="tt-editor"><FullWidthCell><strong>{draft.customer} · {labels[field]}</strong>{editor()}</FullWidthCell></tr>}
      {visible.map((item,index)=><Fragment key={item.id}><WorkspaceTableRow row={{id:item.id,label:item.customer,readOnly:!!item.deletedAt}} {...sort.rowProps(item.id)} className={`tt-task-row ${sort.rowProps(item.id).className}`} onContextMenu={e=>{if(editing||busy||deleted)return;e.preventDefault();setMenu({id:item.id,x:e.clientX,y:e.clientY});}}>
        <td><div className="tm-sort-name">{sort.handle(item.id)}<NumberDisplay value={index+1}>{index+1}</NumberDisplay></div></td>
        <td>{cell(item,'customer',!deleted&&item.pinned?<span className="market-pinned-name"><span className="market-pin" title="已置顶"><Pin size={12} role="img" aria-label="已置顶"/></span><CellText text={item.customer}/></span>:item.customer)}</td>
        <td {...cellAddress('marketOpportunities',item.id,'importance')}><AdjustableNumberDisplay value={item.importance} label={`调整${item.customer}的重要性`} editable={!editing&&!busy&&!saving&&!deleted}>
          <MarketRating value={item.importance} label={`${item.customer}的重要性`} disabled={editing||busy||saving||deleted} onChange={value=>void changeImportance(item,value)}/>
        </AdjustableNumberDisplay></td>
        <td>{cell(item,'requirement',<><CellText text={item.requirement}/></>)}</td>
        <td>{cell(item,'ownerIds',<RelationDisplay names={names(item)}/>)}</td>
        <td>{cell(item,'status',<CellText text={item.status}/>)}</td><td>{cell(item,'counterpart',<CellText text={item.counterpart}/>)}</td>
        <td><div className="tt-actions">{deleted?<button className="tm-iconbtn" type="button" title="恢复市场信息" aria-label={`恢复市场信息：${item.customer}`} disabled={busy} onClick={()=>void act('restore_market',{id:item.id},snapshot.revision)}><RotateCcw size={14}/></button>:<><button className="tm-iconbtn" type="button" title="删除市场信息" aria-label={`删除市场信息：${item.customer}`} disabled={editing||busy} onClick={()=>void remove(item)}><Trash2 size={14}/></button><button className="tm-iconbtn" type="button" aria-label={`更多市场操作：${item.customer}`} aria-haspopup="menu" disabled={editing||busy} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu({id:item.id,x:r.left,y:r.bottom});}}><MoreHorizontal size={14}/></button></>}</div></td>
      </WorkspaceTableRow>{draft&&!draft.id&&anchorVisible&&draft.anchorId===item.id&&newRow()}{!editing&&!deleted&&canInsertAfter(item)&&<TableInsertRow disabled={busy} label={`在第${index+1}条市场信息后添加`} onAdd={()=>begin(item)}/>}</Fragment>)}
      {!visible.length&&!draft&&<tr><FullWidthCell className="tt-empty">{query||filter!=='all'?'没有匹配的市场信息。':'暂无市场信息，点击添加开始填写。'}</FullWidthCell></tr>}
    </tbody></WorkspaceTable>
    {menu&&menuItem&&<div ref={menuRef} className="tt-context-menu" role="menu" style={{left:Math.max(8,Math.min(menu.x,window.innerWidth-216)),top:Math.max(8,Math.min(menu.y,window.innerHeight-160)),maxHeight:'calc(100vh - 16px)',overflowY:'auto'}} onKeyDown={e=>{const items=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')),i=items.indexOf(document.activeElement as HTMLButtonElement);if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();items[(i+(e.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();}}}>
      {canPin&&<button type="button" role="menuitem" disabled={editing||busy} onClick={()=>togglePin(menuItem)}>{menuItem.pinned?<PinOff size={14}/>:<Pin size={14}/>} {menuItem.pinned?'取消置顶':'置顶'}</button>}
      {canInsertAfter(menuItem)&&<button type="button" role="menuitem" onClick={()=>begin(menuItem)}><Plus size={14}/>{addTableRowLabel}</button>}
      <button type="button" role="menuitem" onClick={()=>begin(menuItem,'requirement')}><Pencil size={14}/>编辑需求</button><button type="button" role="menuitem" onClick={()=>void remove(menuItem)}><Trash2 size={14}/>删除（可恢复）</button></div>}
  </section>;
}
