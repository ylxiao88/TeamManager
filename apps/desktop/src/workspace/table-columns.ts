import {TASK_CUSTOM_TYPES,type TaskCustomColumn,type TaskCustomColumnConfig} from './task-custom-fields.ts';
import {columnPresentation,isColumnDisplay,type ColumnDisplay,type ColumnPresentation,type ColumnResult} from './table-display.ts';

export type TableColumn<Id extends string=string>={id:Id;label:string;dataType:string;weight:number;min:number;pin?:'first'|'last';custom?:TaskCustomColumn;presentation?:ColumnPresentation;embedded?:boolean};
export const embeddedProjectCode={id:'embedded-project-code',label:'项目编号',dataType:'标识',weight:0,min:0,embedded:true} as const;
export type {ColumnDisplay} from './table-display';
export const columnAlignments={left:'左对齐',center:'居中',right:'右对齐'} as const;
export type ColumnAlignment=keyof typeof columnAlignments;
export type TableColumnSettings={order:string[];hidden:string[];labels:Partial<Record<string,string>>;widths:Partial<Record<string,number>>;displays:Partial<Record<string,ColumnDisplay>>;alignments:Partial<Record<string,ColumnAlignment>>};
export const defaultColumnSettings=():TableColumnSettings=>({order:[],hidden:[],labels:{},widths:{},displays:{},alignments:{}});

export const columnField=(column:TableColumn)=>column.presentation??columnPresentation(column.dataType);
export const columnDisplayOptions=(column:TableColumn)=>columnField(column).formats;
const formatStorageKey=(key:string)=>`${key}:formats:v1`;

export function readColumnSettings(key:string,allowed:(id:string)=>boolean,legacyTitlesKey?:string):TableColumnSettings{
  try{
    const json=localStorage.getItem(key);
    const stored=json?JSON.parse(json):{labels:legacyTitlesKey?JSON.parse(localStorage.getItem(legacyTitlesKey)||'{}'):undefined};
    const ownFormats=localStorage.getItem(formatStorageKey(key));
    let displays:Record<string,unknown>|undefined=stored.displays;
    if(ownFormats!==null){
      try{displays=JSON.parse(ownFormats)??{};}catch{/* Read the previous settings when the formats file is invalid. */}
    }
    const result=defaultColumnSettings();
    const valid=(id:unknown):id is string=>typeof id==='string'&&allowed(id);
    if(Array.isArray(stored.order))result.order=[...new Set<string>(stored.order.filter(valid))];
    if(Array.isArray(stored.hidden))result.hidden=[...new Set<string>(stored.hidden.filter(valid))];
    const keys=(map:unknown)=>map&&typeof map==='object'?Object.keys(map):[];
    for(const id of new Set([stored.labels,stored.widths,displays,stored.alignments].flatMap(keys).filter(valid))){
      const label=stored.labels?.[id],width=stored.widths?.[id],display=displays?.[id],alignment=stored.alignments?.[id];
      if(typeof label==='string'&&label.trim())result.labels[id]=label.trim().slice(0,40);
      if(typeof width==='number'&&Number.isFinite(width)&&width>0&&width<=160)result.widths[id]=width;
      if(isColumnDisplay(display))result.displays[id]=display;
      if(alignment==='left'||alignment==='center'||alignment==='right')result.alignments[id]=alignment;
    }
    return result;
  }catch{return defaultColumnSettings();}
}

export function writeColumnSettings(key:string,settings:TableColumnSettings){
  // Older clients can rewrite the layout key when changing widths or alignment.
  localStorage.setItem(formatStorageKey(key),JSON.stringify(settings.displays));
  const legacy=Object.fromEntries(Object.entries(settings.displays).filter(([,format])=>format==='text'||format==='tag'));
  localStorage.setItem(key,JSON.stringify({...settings,displays:legacy}));
}

export const isCustomColumnId=(id:string)=>/^custom:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

export function orderedColumns<Id extends string>(settings:TableColumnSettings,available:TableColumn<Id>[]):TableColumn<Id>[] {
  const movable=available.filter(column=>!column.pin);
  const indexed=new Map<string,TableColumn<Id>>(movable.map(column=>[column.id,column]));
  return [
    ...available.filter(column=>column.pin==='first'),
    ...[...new Set([...settings.order,...movable.map(column=>column.id)])].flatMap(id=>{const column=indexed.get(id);return column?[column]:[];}),
    ...available.filter(column=>column.pin==='last'),
  ];
}

export function customDataType(config:TaskCustomColumnConfig){
  if(config.kind==='number')return config.format==='money'?'金额':'数字';
  if(config.kind==='relation'){
    const target={people:'人员',projects:'项目',tasks:'任务'}[config.target];
    return `关联记录 · ${target}（${config.multiple?'多选':'单选'}）`;
  }
  return TASK_CUSTOM_TYPES[config.kind];
}

export function customColumns(columns:readonly TaskCustomColumn[]):TableColumn<`custom:${string}`>[] {
  const results:Record<TaskCustomColumnConfig['kind'],ColumnResult>={text:'text',select:'state',number:'number',progress:'progress',
    stars:'rating',checkbox:'boolean',date:'date',date_range:'range',relation:'relation'};
  return columns.map(column=>{
    const dataType=customDataType(column.config);
    const result=column.config.kind==='number'&&column.config.format==='money'?'money':results[column.config.kind];
    return {id:`custom:${column.id}`,label:column.config.title,dataType,weight:16,min:112,custom:column,
      presentation:columnPresentation(dataType,'entry',result)};
  });
}
