import {Children,createContext,useContext,useState,type ComponentPropsWithoutRef,type CSSProperties,type ReactNode} from 'react';
import {Plus} from 'lucide-react';
import {TableToolbar,useColumnPreferences} from './ColumnSettings';
import {applyColumnFormatting,columnDisplay,TableColumnHeader,TableColumnSettingsDialog} from './TableColumnControls';
import {customColumns,embeddedProjectCode,orderedColumns,type TableColumn,type TableColumnSettings} from './table-columns';
import {useTableFieldSource,type ColumnRow,type TableFieldSource} from './TableFieldSource';
import {CustomTableCell,UnavailableCustomDraft} from './CustomTableCell';
import {PROJECT_TYPE_COLUMN_ID,defaultProjectTypeColumn} from './table-fields';
import type {BusinessTable} from './table-fields';
import {columnPresentation,type ColumnValueSource} from './table-display';
import {IdentifierDisplay} from './TableDisplay';
import {cellAddress} from './draft-session';

type Column = readonly [id:string,label:string,dataType:string,width:number,source?:ColumnValueSource];

const columns = {
  projects:[
    ['name','项目名称','文本',21],['classification','状态 / 优先级','单选',10],['owner','负责人','关联人员',8],
    ['progress','项目进度','进度条',10,'mixed'],['purchases','采购项','计数',6,'computed'],['schedule','计划周期','日期范围',11],
    ['budget','预算','金额',9],['description','项目说明','文本',14],['actions','操作','操作按钮',11],
  ],
  people:[
    ['name','姓名','文本',16],['role','岗位 / 角色','文本',12],['department','所属部门','文本',12],
    ['email','联系邮箱','邮箱',15],['account','关联账号','账号关联',19],['status','人员状态','单选',8],
    ['work','负责工作','计数',10,'computed'],['devices','关联设备','计数',9,'computed'],['actions','操作','操作按钮',8],
  ],
  market:[
    ['sequence','序号','数字',5,'computed'],['customer','需求方','文本',10],['importance','重要性','星标',10],
    ['requirement','需求','文本',24],['owner','负责人','关联人员（多选）',10],['status','当前状态','文本',19],
    ['counterpart','对接部门/对接人','文本',14],['actions','操作','操作按钮',8],
  ],
  procurements:[
    ['name','采购事项 / 节点','文本',23],['project','所属项目','关联项目',10],['status','状态','单选',9],
    ['owner','负责人','关联人员',8],['amount','金额','金额',9],['deadline','截止日期','日期',12],
    ['supplier','供应商','文本',9],['description','说明 / 执行情况','文本',13],['actions','操作','操作按钮',7],
  ],
  archiveTasks:[
    ['title','任务','文本',23],['projectCode','项目编号','标识',7],['status','原状态','单选',7],
    ['owner','负责人','关联人员',7],['progress','进度','进度条',8],['period','日期','日期范围',13],
    ['execution','执行情况','文本',15],['archivedAt','归档时间','日期时间',9,'event'],['actions','操作','操作按钮',11],
  ],
  archives:[
    ['name','档案名称','文本',35],['kind','类型','单选',10],['owner','负责人','关联人员',12],
    ['project','所属项目','关联项目',15],['status','归档状态','单选',12,'event'],['actions','操作','操作按钮',16],
  ],
  deviceDetails:[
    ['name','设备','文本',25,'reported'],['connection','连接状态','连接状态',18,'computed'],['system','操作系统','文本',17,'reported'],
    ['software','软件版本','版本号',18,'reported'],['data','数据版本','版本号',22,'reported'],
  ],
} satisfies Record<string,Column[]>;

type Props=ComponentPropsWithoutRef<'table'>&{
  kind:keyof typeof columns;scope?:string;scrollRows?:boolean;settingsDisabled?:boolean;unavailable?:readonly string[];
  toolbar?:ReactNode;searchBox?:ReactNode;draftLayout?:boolean|'child';alternateBody?:ReactNode;
};

const sourceTables:Partial<Record<keyof typeof columns,BusinessTable>>={projects:'projects',people:'people',market:'marketOpportunities',procurements:'procurements'};
const requiredDraftColumns:Partial<Record<keyof typeof columns,readonly string[]>>={
  projects:['budget'],market:['customer','requirement'],procurements:['project','amount'],
};
const TableRows=createContext<{visible:TableColumn[];positions:Map<string,number>;source:TableFieldSource;settings:TableColumnSettings;disabled:boolean;sharedTable?:BusinessTable}|null>(null);

export function WorkspaceProjectCode({children}:{children:ReactNode}){
  const layout=useContext(TableRows);
  return <IdentifierDisplay format={layout&&columnDisplay(embeddedProjectCode,layout.settings)||undefined}>{children}</IdentifierDisplay>;
}

export function WorkspaceTableRow({row,children,...props}:ComponentPropsWithoutRef<'tr'>&{row?:ColumnRow}){
  const layout=useContext(TableRows);
  if(!layout)return <tr {...props}>{children}</tr>;
  const cells=Children.toArray(children);
  return <tr {...props}>{layout.visible.map(column=>applyColumnFormatting(column.custom
    ? <td key={column.id} {...(row&&layout.sharedTable?cellAddress(layout.sharedTable,row.id,column.id,row.childId):{})}>{row&&(column.custom.id!==PROJECT_TYPE_COLUMN_ID||layout.source.fields.columns.some(item=>item.id===PROJECT_TYPE_COLUMN_ID))&&
      <CustomTableCell row={row} column={column.custom} source={layout.source} disabled={layout.disabled}/>}</td>
    : cells[layout.positions.get(column.id)!],column,layout.settings))}</tr>;
}

export function FullWidthCell(props:ComponentPropsWithoutRef<'td'>){
  const layout=useContext(TableRows);
  return <td {...props} colSpan={layout?.visible.length??props.colSpan}/>;
}

export function WorkspaceTableDraftCells({children,leadingProjectType=false}:{children:ReactNode;leadingProjectType?:boolean}){
  const layout=useContext(TableRows);
  if(!layout)return <>{children}</>;
  const fields=Children.toArray(children);
  return <>{layout.visible.map(column=>{
    const index=layout.positions.get(column.id);
    const field=leadingProjectType&&column.custom?.id===PROJECT_TYPE_COLUMN_ID?fields[0]:
      index===undefined?undefined:fields[index+(leadingProjectType?1:0)];
    return applyColumnFormatting(field??<td key={column.id}/>,column,layout.settings);
  })}</>;
}

export const addTableRowLabel='添加一行';

export function TableInsertRow({colSpan,disabled,label,title,indent=0,onAdd}:{
  colSpan?:number;disabled?:boolean;label?:string;title?:string;indent?:number;onAdd:()=>void;
}){
  return <tr className="tt-insert-row" style={indent?{'--tt-insert-indent':`${indent}px`} as CSSProperties:undefined}>
    <FullWidthCell colSpan={colSpan} title={title}>
    <button type="button" className="tt-insert-button" aria-label={label} disabled={disabled} onClick={onAdd}>
      <Plus size={12}/>{addTableRowLabel}
    </button>
  </FullWidthCell></tr>;
}

export default function WorkspaceTable({kind,scope=kind,scrollRows,settingsDisabled,unavailable=[],toolbar,searchBox,draftLayout,alternateBody,children,...tableProps}:Props){
  const [settingsOpen,setSettingsOpen]=useState(false);
  const builtins=(columns[kind] as readonly Column[]).map(([id,label,dataType,weight,valueSource],index):TableColumn=>({
    id,label,dataType,weight,min:index===0?116:48,pin:index===0?'first':id==='actions'?'last':undefined,
    presentation:columnPresentation(dataType,valueSource,kind==='procurements'&&id==='deadline'?'relative-date':undefined),
  }));
  const positions=new Map(builtins.map((column,index)=>[column.id,index]));
  const implemented=kind==='projects'?[...builtins,embeddedProjectCode]:builtins;
  const {settings,saveSettings}=useColumnPreferences(scope,implemented.map(column=>column.id));
  const sharedTable=sourceTables[kind];
  const source=useTableFieldSource(scope,sharedTable);
  const projectType=kind==='projects'?{
    ...customColumns([source.fields.columns.find(column=>column.id===PROJECT_TYPE_COLUMN_ID)??defaultProjectTypeColumn])[0],
    weight:9,min:76,pin:'first' as const,
  }:undefined;
  const available=[...(projectType?[projectType]:[]),...implemented.filter(column=>!unavailable.includes(column.id)),
    ...customColumns(source.fields.columns.filter(column=>!projectType||column.id!==PROJECT_TYPE_COLUMN_ID))];
  const required=draftLayout===true?requiredDraftColumns[kind]??[]:[];
  const visible=orderedColumns(settings,available).filter(column=>
    !column.embedded&&(column.pin||required.includes(column.id)||!settings.hidden.includes(column.id)));
  const disabled=!!settingsDisabled||source.busy;
  const locked=disabled||!!source.editing;
  const minimumWidth=visible.some(column=>column.custom)?visible.reduce((sum,column)=>sum+column.min,0):undefined;
  return <div className="tm-configured-table">
    <TableToolbar searchBox={searchBox} disabled={locked} onSettings={alternateBody?undefined:()=>setSettingsOpen(true)}>{toolbar}</TableToolbar>
    <UnavailableCustomDraft source={source}/>
    {alternateBody??<div className={`tm-card tm-table-frame tm-tablewrap${scrollRows?' tt-tablewrap':''}`}><table {...tableProps} style={{...tableProps.style,minWidth:minimumWidth??tableProps.style?.minWidth}}>
      <TableColumnHeader columns={visible} settings={settings} disabled={locked||settingsOpen}
        attributes={id=>({'data-column-id':id} as ComponentPropsWithoutRef<'th'>)}
        onWidths={widths=>saveSettings({...settings,widths:{...settings.widths,...widths}})}/>
      <TableRows.Provider value={{visible,positions,source,settings,disabled,sharedTable}}>{children}</TableRows.Provider>
    </table></div>}
    {settingsOpen&&<TableColumnSettingsDialog settings={settings} available={available} populated={source.populated}
      removed={source.fields.removed} canManage={kind!=='deviceDetails'&&source.canManage} fieldScope={sharedTable?'team':'local'} editLabel={sharedTable?'编辑共享列':'编辑列'} busy={source.busy}
      onChangeColumn={source.changeColumn} onSave={saveSettings} onClose={()=>setSettingsOpen(false)}/>}
  </div>;
}
