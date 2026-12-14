import {cloneElement,isValidElement,useRef,useState,type ComponentPropsWithoutRef,type KeyboardEvent,type PointerEvent,type ReactNode} from 'react';
import {Modal} from 'antd';
import {ArrowDown,ArrowUp,Pencil,Plus,RotateCcw,Trash2} from 'lucide-react';
import {columnAlignments,columnDisplayOptions,columnField,defaultColumnSettings,orderedColumns,type ColumnAlignment,type ColumnDisplay,type TableColumn,type TableColumnSettings} from './table-columns';
import {TASK_CUSTOM_TYPES,taskCustomColumnConfig,type TaskCustomColumn,type TaskCustomColumnConfig} from './task-custom-fields';
import {ColumnSettingsGrid} from './ColumnSettings';
import {ColumnContent} from './TableDisplay';
import {formatLabels,sourceLabels} from './table-display';
import type {ColumnChange} from './table-fields';
import './task-columns.css';

type SettingsProps = {
  settings:TableColumnSettings;
  available:TableColumn[];
  populated:ReadonlySet<string>;
  removed:readonly TaskCustomColumn[];
  canManage:boolean;
  canRemove?:boolean;
  editLabel?:string;
  fieldScope?:'team'|'local';
  busy:boolean;
  onChangeColumn?:(change:ColumnChange)=>Promise<boolean>;
  onSave:(settings:TableColumnSettings)=>void;
  onClose:()=>void;
};

function CustomColumnForm({column,populated,busy,onCommit,onBack}:{
  column?:TaskCustomColumn;populated:boolean;busy:boolean;
  onCommit:(config:TaskCustomColumnConfig,id?:string)=>Promise<boolean>;onBack:()=>void;
}){
  const config=column?.config;
  const [title,setTitle]=useState(config?.title||'');
  const [kind,setKind]=useState<TaskCustomColumnConfig['kind']|''>(config?.kind||'');
  const [options,setOptions]=useState(config?.kind==='select'?config.options.join('\n'):'');
  const [format,setFormat]=useState<'number'|'money'>(config?.kind==='number'?config.format:'number');
  const [decimals,setDecimals]=useState(config?.kind==='number'?config.decimals:2);
  const [target,setTarget]=useState<'people'|'projects'|'tasks'>(config?.kind==='relation'?config.target:'people');
  const [multiple,setMultiple]=useState(config?.kind==='relation'&&config.multiple);
  const [error,setError]=useState('');
  return <form className="tt-column-form" onSubmit={async event=>{
    event.preventDefault();
    const extra=kind==='select'?{options:options.split(/\r?\n/).map(option=>option.trim()).filter(Boolean)}:
      kind==='number'?{format,decimals}:kind==='relation'?{target,multiple}:{};
    const parsed=taskCustomColumnConfig.safeParse({title,kind,...extra});
    if(!parsed.success){setError('请填写有效的标题、类型和选项。');return;}
    setError('');
    if(await onCommit(parsed.data,column?.id))onBack();
    else setError('保存未成功，输入已保留。');
  }}>
    <label>标题<input className="tm-input" aria-label="新列标题" required autoFocus maxLength={40} value={title} disabled={busy} onChange={e=>setTitle(e.target.value)}/></label>
    <label>数据类型<select className="tm-select" aria-label="新列内容类型" required disabled={busy||!title.trim()} value={kind} onChange={e=>setKind(e.target.value as typeof kind)}>
      <option value="">选择内容类型</option>{Object.entries(TASK_CUSTOM_TYPES).map(([id,name])=><option key={id} value={id}>{name}</option>)}
    </select></label>
    {kind==='select'&&<label>标签选项<textarea className="tm-textarea" aria-label="单选列选项" placeholder="每行一个标签" required rows={3} value={options} disabled={busy} onChange={e=>setOptions(e.target.value)}/></label>}
    {kind==='number'&&<div className="tt-column-type-options">
      <label>显示格式<select className="tm-select" aria-label="数字显示格式" disabled={busy} value={format} onChange={e=>setFormat(e.target.value as typeof format)}>
        <option value="number">数字</option><option value="money">金额（人民币）</option>
      </select></label>
      <label>小数位<select className="tm-select" aria-label="数字小数位" disabled={busy} value={decimals} onChange={e=>setDecimals(Number(e.target.value))}>
        {[0,1,2,3,4,5,6].map(value=><option key={value} value={value}>{value}</option>)}
      </select></label>
    </div>}
    {kind==='relation'&&<div className="tt-column-type-options">
      <label>关联对象<select className="tm-select" aria-label="关联对象" disabled={busy} value={target} onChange={e=>setTarget(e.target.value as typeof target)}>
        <option value="people">人员</option><option value="projects">项目</option><option value="tasks">任务</option>
      </select></label>
      <label>选择方式<select className="tm-select" aria-label="关联选择方式" disabled={busy} value={multiple?'multiple':'single'} onChange={e=>setMultiple(e.target.value==='multiple')}>
        <option value="single">单选</option><option value="multiple">多选</option>
      </select></label>
    </div>}
    {populated&&<p className="tm-secondary">原有值须能转换为新类型。标签选项须包含已使用的标签。</p>}
    {error&&<div role="alert" className="tm-warning">{error}</div>}
    <div className="tt-column-dialog-actions"><button className="tm-button" type="button" disabled={busy} onClick={onBack}>取消</button>
      <button className="tm-button primary" type="submit" disabled={busy||!title.trim()||!kind}>{column?'保存列':'确认添加'}</button></div>
  </form>;
}

export function TableColumnSettingsDialog({settings,available,populated,removed,canManage,canRemove=canManage,editLabel='编辑共享列',fieldScope='team',busy,onChangeColumn,onSave,onClose}:SettingsProps) {
  const [draft,setDraft]=useState(settings);
  const [form,setForm]=useState<{column?:TaskCustomColumn}|null>(null);
  const [deleting,setDeleting]=useState<TaskCustomColumn|null>(null);
  const [operationError,setOperationError]=useState('');
  const [adding,setAdding]=useState(false);
  const columns=orderedColumns(draft,available);
  const movable=columns.filter(column=>!column.pin&&!column.embedded).map(column=>column.id);
  const disabled=busy||adding;
  const changeColumn=async(change:ColumnChange)=>{
    setOperationError('');
    setAdding(true);
    try{
      const saved=await onChangeColumn?.(change)??false;
      if(!saved&&change.operation!=='save')setOperationError(change.operation==='delete'?'删除未成功。':'恢复未成功。');
      return saved;
    }finally{setAdding(false);}
  };
  const move=(id:string,direction:-1|1)=>{
    const index=movable.indexOf(id);
    const next=[...movable];
    [next[index],next[index+direction]]=[next[index+direction],next[index]];
    setDraft(current=>({...current,order:next}));
  };
  const apply=()=>{
    const labels=Object.fromEntries(Object.entries(draft.labels).flatMap(([id,label])=>label?.trim()?[[id,label.trim()]]:[]));
    onSave({...draft,labels});
    onClose();
  };
  return <Modal title={deleting?'删除列':form?(form.column?'编辑列':'添加列'):'表格设置'} open width={740}
    onCancel={deleting?()=>{setOperationError('');setDeleting(null);}:form?()=>setForm(null):onClose} closable={!disabled} keyboard={!disabled} mask={{closable:!disabled}}
    footer={deleting?<div className="tt-column-dialog-actions">
      <button className="tm-button" type="button" disabled={disabled} onClick={()=>{setOperationError('');setDeleting(null);}}>取消</button>
      <button className="tm-button danger" type="button" disabled={disabled} onClick={async()=>{
        if(await changeColumn({operation:'delete',id:deleting.id}))setDeleting(null);
      }}>确认删除</button>
    </div>:form?null:<div className="tt-column-dialog-actions">
      <button type="button" className="tm-button" disabled={disabled} onClick={()=>setDraft(defaultColumnSettings())}>恢复默认</button>
      <button type="button" className="tm-button primary" disabled={disabled} onClick={apply}>应用</button>
    </div>}>
    {operationError&&<div role="alert" className="tm-warning">{operationError}</div>}
    {deleting?<p>删除「{deleting.config.title}」列？稍后可从「已删除列」恢复原有内容。</p>:form?<CustomColumnForm column={form.column} populated={!!form.column&&populated.has(form.column.id)} busy={disabled} onBack={()=>setForm(null)} onCommit={(config,id)=>changeColumn({operation:'save',config,...(id?{id}:{})})}/>:<>
      <div className="tm-column-settings-toolbar">
        <p className="tm-secondary">拖动表头分隔线可调整列宽。{fieldScope==='team'&&(canManage||canRemove)&&'字段修改会同步给工作组成员。'}</p>
        {canManage&&<button className="tm-button" type="button" disabled={disabled} onClick={()=>setForm({})}><Plus size={14}/>添加列</button>}
      </div>
      <ColumnSettingsGrid>
        {columns.map(column=>{
          const {id,label,dataType,pin,custom}=column;
          const index=movable.indexOf(id);
          const pinned=!!pin||column.embedded;
          const choices=columnDisplayOptions(column);
          return <tr key={id}>
            <td><input type="checkbox" aria-label={`显示${label}`} checked={!draft.hidden.includes(id)} disabled={disabled||pinned}
              onChange={event=>{const visible=event.currentTarget.checked;setDraft(current=>({...current,hidden:visible?current.hidden.filter(value=>value!==id):[...current.hidden,id]}));}}/></td>
            <td><input className="tm-input" aria-label={`${label}表头`} placeholder={label} maxLength={40} value={draft.labels[id]??''} disabled={disabled||column.embedded}
              onChange={event=>{const value=event.currentTarget.value;setDraft(current=>({...current,labels:{...current.labels,[id]:value}}));}}/></td>
            <td title={sourceLabels[columnField(column).source]}>{choices.length>0?<select className="tm-select" aria-label={`${label}显示类型`} value={columnDisplay(column,draft)||''} disabled={disabled}
              onChange={event=>{const value=event.currentTarget.value as ColumnDisplay|'';setDraft(current=>({...current,displays:{...current.displays,[id]:value||undefined}}));}}>
              <option value="">{dataType}（默认）</option>{choices.map(choice=><option key={choice} value={choice}>{choice==='date'&&columnField(column).result==='range'?'结束日期':formatLabels[choice]}</option>)}
            </select>:<span>{dataType}</span>}
              {custom?.config.kind==='select'&&<small className="tm-column-setting-options" title={custom.config.options.join('、')}>{custom.config.options.join('、')}</small>}
            </td>
            <td><select className="tm-select tm-column-alignment-select" aria-label={`${label}文字对齐`} value={draft.alignments[id]||''} disabled={disabled||column.embedded}
              onChange={event=>{const alignment=event.currentTarget.value as ColumnAlignment|'';setDraft(current=>({...current,alignments:{...current.alignments,[id]:alignment||undefined}}));}}>
              <option value="">默认</option>{Object.entries(columnAlignments).map(([value,text])=><option key={value} value={value}>{text}</option>)}
            </select></td>
            <td><div className="tt-column-move">
              {!pinned&&<>
              <button className="tm-iconbtn" type="button" aria-label={`上移${label}列`} disabled={disabled||index===0} onClick={()=>move(id,-1)}><ArrowUp size={14}/></button>
              <button className="tm-iconbtn" type="button" aria-label={`下移${label}列`} disabled={disabled||index===movable.length-1} onClick={()=>move(id,1)}><ArrowDown size={14}/></button>
              </>}
              {custom&&canManage&&<button className="tm-iconbtn" type="button" title={editLabel} aria-label={`${editLabel}：${label}`} disabled={disabled} onClick={()=>setForm({column:custom})}><Pencil size={14}/></button>}
              {custom&&canRemove&&!pin&&<button className="tm-iconbtn" type="button" title="删除列" aria-label={`删除列：${label}`} disabled={disabled} onClick={()=>setDeleting(custom)}><Trash2 size={14}/></button>}
            </div></td>
          </tr>;
        })}
      </ColumnSettingsGrid>
      {canRemove&&removed.length>0&&<details className="tm-removed-columns"><summary>已删除列（{removed.length}）</summary>
        <ul>{removed.map(column=><li key={column.id}><span>{column.config.title}</span><button className="tm-button" type="button" disabled={disabled}
          aria-label={`恢复列：${column.config.title}`} onClick={()=>void changeColumn({operation:'restore',id:column.id})}><RotateCcw size={13}/>恢复</button></li>)}</ul>
      </details>}
    </>}
  </Modal>;
}

export function columnDisplay(column:TableColumn,settings:TableColumnSettings){
  const saved=settings.displays[column.id];
  const display=saved==='text'&&columnField(column).result==='relation'?'list':saved;
  return display&&columnDisplayOptions(column).includes(display)?display:undefined;
}

export function applyColumnFormatting(cell:ReactNode,column:TableColumn,settings:TableColumnSettings){
  const format=columnDisplay(column,settings);
  const alignment=settings.alignments[column.id];
  if(!isValidElement<{children?:ReactNode;'data-column-align'?:ColumnAlignment;'data-column-format'?:ColumnDisplay}>(cell))return cell;
  const props={'data-column-align':alignment,'data-column-format':format};
  return format?cloneElement(cell,props,<ColumnContent format={format}>{cell.props.children}</ColumnContent>):cloneElement(cell,props);
}

type Resize = {
  pointer:number;
  x:number;
  width:number;
  adjacentWidth:number;
  left:HTMLTableColElement;
  right:HTMLTableColElement;
  originalLeft:string;
  originalRight:string;
};

export function useColumnResize(columns:TableColumn[],settings:TableColumnSettings,disabled:boolean,onWidths:(widths:TableColumnSettings['widths'])=>void){
  const resize=useRef<Resize|null>(null);
  const weight=(column:TableColumn)=>settings.widths[column.id]??column.weight;
  const total=columns.reduce((sum,column)=>sum+weight(column),0);
  const percent=(amount:number)=>`${amount/total*100}%`;
  const widths=(column:TableColumn,next:TableColumn,start:Pick<Resize,'width'|'adjacentWidth'>,delta:number)=>{
    const pair=start.width+start.adjacentWidth;
    const min=Math.min(column.min,start.width);
    const max=pair-Math.min(next.min,start.adjacentWidth);
    const combined=weight(column)+weight(next);
    const left=Math.max(min,Math.min(max,start.width+delta))/pair*combined;
    return {[column.id]:left,[next.id]:combined-left};
  };
  const restore=()=>{
    const start=resize.current;
    if(!start)return;
    start.left.style.width=start.originalLeft;
    start.right.style.width=start.originalRight;
    resize.current=null;
  };
  const sizes=(handle:HTMLDivElement)=>{
    const header=handle.closest('th');
    const tracks=header?.closest('table')?.querySelector('colgroup')?.children;
    if(!header||!tracks)return;
    const left=tracks[header.cellIndex],right=tracks[header.cellIndex+1];
    if(!(left instanceof HTMLTableColElement)||!(right instanceof HTMLTableColElement))return;
    const width=left.getBoundingClientRect().width,adjacentWidth=right.getBoundingClientRect().width;
    if(width>0&&adjacentWidth>0)return {left,right,width,adjacentWidth};
  };
  const begin=(event:PointerEvent<HTMLDivElement>)=>{
    if(disabled||event.button!==0||resize.current)return;
    const start=sizes(event.currentTarget);
    if(!start)return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resize.current={...start,x:event.clientX,pointer:event.pointerId,originalLeft:start.left.style.width,originalRight:start.right.style.width};
  };
  const adjust=(event:PointerEvent<HTMLDivElement>,column:TableColumn,next:TableColumn,commit:boolean)=>{
    const start=resize.current;
    if(!start||start.pointer!==event.pointerId)return;
    const delta=event.clientX-start.x;
    const updated=widths(column,next,start,delta);
    if(commit){
      restore();
      if(!disabled&&Math.abs(delta)>=1)onWidths(updated);
    }else if(!disabled){
      start.left.style.width=percent(updated[column.id]);
      start.right.style.width=percent(updated[next.id]);
    }
  };
  const keyboardResize=(event:KeyboardEvent<HTMLDivElement>,column:TableColumn,next:TableColumn)=>{
    if(disabled||(event.key!=='ArrowLeft'&&event.key!=='ArrowRight'))return;
    const start=sizes(event.currentTarget);
    if(!start)return;
    event.preventDefault();
    onWidths(widths(column,next,start,event.key==='ArrowLeft'?-12:12));
  };
  const handle=(column:TableColumn,index:number)=>{
    const next=columns[index+1];
    const label=settings.labels[column.id]||column.label;
    return next&&<div className="tt-column-resizer" role="separator" aria-orientation="vertical" aria-label={`调整${label}列宽`}
      aria-valuenow={Math.round(weight(column)/total*100)} aria-disabled={disabled} tabIndex={disabled?-1:0}
      onClick={event=>event.stopPropagation()} onPointerDown={begin} onPointerMove={event=>adjust(event,column,next,false)}
      onPointerUp={event=>adjust(event,column,next,true)} onPointerCancel={restore} onLostPointerCapture={restore}
      onKeyDown={event=>keyboardResize(event,column,next)}/>;
  };
  return {width:(column:TableColumn)=>percent(weight(column)),handle};
}

export function TableColumnHeader<Id extends string>({columns,settings,disabled,onWidths,attributes}:{
  columns:TableColumn<Id>[];settings:TableColumnSettings;disabled:boolean;
  onWidths:(widths:TableColumnSettings['widths'])=>void;
  attributes?:(id:Id)=>ComponentPropsWithoutRef<'th'>;
}){
  const {width,handle}=useColumnResize(columns,settings,disabled,onWidths);
  return <>
    <colgroup>{columns.map(column=><col key={column.id} style={{width:width(column)}}/>)}</colgroup>
    <thead><tr>{columns.map((column,index)=><th key={column.id} scope="col" {...attributes?.(column.id)} data-column-align={settings.alignments[column.id]}>
      <span>{settings.labels[column.id]||column.label}</span>{handle(column,index)}
    </th>)}</tr></thead>
  </>;
}
