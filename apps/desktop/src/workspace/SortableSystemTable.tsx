import {useEffect,useState} from 'react';
import {Table,type TableProps} from 'antd';
import type {ColumnType} from 'antd/es/table';
import {useRowDrag} from './useRowDrag';
import {showInfo} from './dialogs';
import {CellText} from './TableTextPreview';
import {TableToolbar,useColumnPreferences} from './ColumnSettings';
import {columnDisplay,TableColumnSettingsDialog,useColumnResize} from './TableColumnControls';
import {columnField,customColumns,orderedColumns,type TableColumn} from './table-columns';
import {BooleanDisplay,ColumnContent} from './TableDisplay';
import {columnPresentation,type ColumnPresentation} from './table-display';
import {useTableFieldSource} from './TableFieldSource';
import {CustomTableCell,UnavailableCustomDraft} from './CustomTableCell';

export type SystemColumn<T extends object> = ColumnType<T>&{title:string;dataType:string;presentation?:ColumnPresentation}&({key:string}|{dataIndex:string});
type ConfiguredTableProps<T extends object> = Omit<TableProps<T>,'columns'>&{
  scope:string;columns:SystemColumn<T>[];leadingColumn?:ColumnType<T>;rowLabel?:(row:T)=>string;
  onCellEditingChange?:(editing:boolean)=>void;
};

export function ConfiguredSystemTable<T extends object>({scope,columns,leadingColumn,rowLabel,onCellEditingChange,...props}:ConfiguredTableProps<T>){
  const [settingsOpen,setSettingsOpen]=useState(false);
  const source=useTableFieldSource(`system:${scope}`);
  const editing=!!source.editing;
  useEffect(()=>{onCellEditingChange?.(editing);},[editing,onCellEditingChange]);
  useEffect(()=>()=>onCellEditingChange?.(false),[onCellEditingChange]);
  const originals=new Map(columns.map(column=>[String(column.key??column.dataIndex),column]));
  const builtins=[...originals].map(([id,column],index):TableColumn=>({id,label:column.title,dataType:column.dataType,
    weight:10,min:index===0?58:30,pin:index===0?'first':id==='actions'||id==='trust-actions'?'last':undefined,
    presentation:column.presentation??columnPresentation(column.dataType,scope==='workgroup-devices'?'reported':'computed')}));
  const {settings,saveSettings}=useColumnPreferences(`system:${scope}`,builtins.map(column=>column.id));
  const available=[...builtins,...customColumns(source.fields.columns)];
  const shown=orderedColumns(settings,available).filter(column=>column.pin||!settings.hidden.includes(column.id));
  const locked=source.busy||!!source.editing||!!props.loading;
  const {width,handle}=useColumnResize(shown,settings,locked||settingsOpen,widths=>saveSettings({...settings,widths:{...settings.widths,...widths}}));
  const configured=shown.map((column,index):ColumnType<T>=>{
    const {id,label,custom}=column;
    const align=settings.alignments[id];
    const format=columnDisplay(column,settings);
    const title=<><span>{settings.labels[id]||label}</span>{handle(column,index)}</>;
    if(custom)return {key:id,title,width:width(column),align,render:(_,row)=>{
      const rowKey=props.rowKey??'id';
      const id=typeof rowKey==='function'?rowKey(row):row[rowKey as keyof T];
      return id==null?null:<ColumnContent format={format}><CustomTableCell row={{id:String(id),label:rowLabel?.(row)||String(id)}} column={custom} source={source} disabled={!!props.loading}/></ColumnContent>;
    }};
    const {dataType:_,presentation:__,...original}=originals.get(id)!;
    return {...original,key:id,title,width:width(column),align:align??(id==='actions'||id==='trust-actions'?'center':original.align),
      render:(value,row,index)=>{
        const content=original.render?original.render(value,row,index):value;
        if(!format)return content;
        return <ColumnContent format={format}>{columnField(column).result==='boolean'&&typeof value==='boolean'
          ?<BooleanDisplay value={value}>{content}</BooleanDisplay>:content}</ColumnContent>;
      }};
  });
  const minWidth=shown.some(column=>column.custom)?shown.reduce((sum,column)=>sum+column.min,leadingColumn?32:0):undefined;
  return <div className="tm-configured-table">
    <TableToolbar disabled={locked} onSettings={()=>setSettingsOpen(true)}/>
    <UnavailableCustomDraft source={source}/>
    <Table<T> {...props} className={`${props.className||''}${minWidth?' tm-system-custom-columns':''}`}
      scroll={minWidth?{...props.scroll,x:minWidth}:props.scroll} columns={leadingColumn?[leadingColumn,...configured]:configured}/>
    {settingsOpen&&<TableColumnSettingsDialog settings={settings} available={available} populated={source.populated}
      removed={source.fields.removed} canManage busy={source.busy} editLabel="编辑列" fieldScope="local"
      onChangeColumn={source.changeColumn} onSave={saveSettings} onClose={()=>setSettingsOpen(false)}/>}
  </div>;
}

// Device and diagnostic rows are live system information. Persist only their local display order.
export function SortableSystemTable<T extends object>({orderKey,rowId,label,columns,...props}:Omit<TableProps<T>,'rowKey'|'columns'>&{orderKey:string;rowId:(row:T)=>string;label:(row:T)=>string;columns:SystemColumn<T>[]}){
  const [order,setOrder]=useState<string[]>([]);
  const [editing,setEditing]=useState(false);
  const storageKey=`teammanager:system-row-order:v1:${orderKey}`;
  useEffect(()=>{try{const saved=JSON.parse(localStorage.getItem(storageKey)||'[]');setOrder(Array.isArray(saved)?saved.filter((id):id is string=>typeof id==='string').slice(0,10000):[]);}catch{setOrder([]);}},[storageKey]);
  const rank=new Map(order.map((id,index)=>[id,index]));
  const data=[...(props.dataSource||[])].sort((a,b)=>(rank.get(rowId(a))??Infinity)-(rank.get(rowId(b))??Infinity));
  const sort=useRowDrag({rows:data.map(row=>({id:rowId(row),label:label(row)})),disabled:!!props.loading||editing,onMove:async(id,target,placement)=>{
    const ids=data.map(rowId).filter(key=>key!==id);ids.splice(ids.indexOf(target)+(placement==='after'?1:0),0,id);setOrder(ids);
    const persisted=(()=>{try{localStorage.setItem(storageKey,JSON.stringify(ids));return true;}catch{return false;}})();
    if(!persisted)showInfo('顺序已调整，但本机未允许保存，重启后可能恢复原顺序。');
    return persisted;
  }});
  return <>{sort.status}<ConfiguredSystemTable<T> {...props} onCellEditingChange={setEditing} scope={orderKey} className={`responsive-system-table ${props.className||''}`} tableLayout="fixed" scroll={{...props.scroll,x:undefined}} rowKey={rowId} rowLabel={label} dataSource={data}
    leadingColumn={{key:'row-order',title:'',width:32,render:(_,row)=>sort.handle(rowId(row))}}
    columns={columns.map(column=>({...column,width:undefined,render:(value:unknown,row:T,index:number)=>{
      const content=column.render ? column.render(value,row,index) : value as React.ReactNode;
      return typeof content==="string" || typeof content==="number" ? <CellText readOnly text={String(content)}/> : content;
    }}))}
    onRow={(row,index)=>{const original=props.onRow?.(row,index)||{},drag=sort.rowProps(rowId(row));return {...original,...drag,className:[original.className,drag.className].filter(Boolean).join(' ')};}}/></>;
}
