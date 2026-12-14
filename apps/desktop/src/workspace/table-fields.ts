import {z} from 'zod';
import {taskCustomColumn,taskCustomColumnConfig,taskCustomValue,taskCustomValues,validateCustomValue,taskRelationResolver,type TaskCustomColumn,type TaskCustomColumnConfig,type TaskCustomValue,type TaskRelationResolver} from './task-custom-fields.ts';
import type {Workspace} from './model.ts';

export const businessTable=z.enum(['projects','people','procurements','marketOpportunities']);
export type BusinessTable=z.infer<typeof businessTable>;
const id=z.string().uuid();
const rowKeySchema=z.string().min(1).max(1024);
export const tableFieldsSchema=z.object({
  columns:z.array(taskCustomColumn),
  removed:z.array(taskCustomColumn),
  cells:z.record(rowKeySchema,taskCustomValues),
}).strict();
export type TableFields=z.infer<typeof tableFieldsSchema>;
export const emptyTableFields=():TableFields=>({columns:[],removed:[],cells:{}});
export const PROJECT_TYPE_COLUMN_ID='07436fca-805b-4b22-8bb2-4509599bcf47';
export const defaultProjectTypeColumn:TaskCustomColumn={id:PROJECT_TYPE_COLUMN_ID,config:{kind:'select',title:'类型',options:[]}};
export const removedTaskColumn=z.object({column:taskCustomColumn,values:z.record(id,taskCustomValue)}).strict();
export type RemovedTaskColumn=z.infer<typeof removedTaskColumn>;

export const columnChange=z.discriminatedUnion('operation',[
  z.object({operation:z.literal('save'),id:id.optional(),config:taskCustomColumnConfig}).strict(),
  z.object({operation:z.literal('delete'),id}).strict(),
  z.object({operation:z.literal('restore'),id}).strict(),
]);
export type ColumnChange=z.infer<typeof columnChange>;
export const sharedColumnChange=z.object({table:z.union([businessTable,z.literal('tasks')]),change:columnChange}).strict();
export const tableCellChange=z.object({table:businessTable,id,childId:z.string().min(1).max(80).optional(),columnId:id,value:taskCustomValue}).strict();
export type TableCellChange=z.infer<typeof tableCellChange>;
export function tableRowKey(id:string,childId?:string){return childId?`${id}:${childId}`:id;}

export function configuredColumn(previous:TaskCustomColumn|undefined,config:TaskCustomColumnConfig,columns:TaskCustomColumn[],makeId:()=>string,reserved:readonly string[]=[]){
  const next=taskCustomColumnConfig.parse(config);
  const title=next.title.toLocaleLowerCase();
  if(reserved.includes(title)||columns.some(column=>column.id!==previous?.id&&column.config.title.toLocaleLowerCase()===title))throw Error('已有同名列');
  return {id:previous?.id||makeId(),config:next};
}

function convertValue(resolve:TaskRelationResolver,column:TaskCustomColumn,value:TaskCustomValue){
  let input=value;
  if(column.config.kind==='text'&&(typeof value==='number'||typeof value==='boolean'))input=String(value);
  if(['number','progress','stars'].includes(column.config.kind)&&typeof value==='string'&&value===String(Number(value)))input=Number(value);
  if(column.config.kind==='checkbox'&&(value==='true'||value==='false'))input=value==='true';
  return validateCustomValue(resolve,column,input,value);
}

export function changeTableColumn(fields:TableFields,change:ColumnChange,makeId:()=>string,reserved:readonly string[]=[],resolve?:TaskRelationResolver){
  const source=change.operation==='restore'?fields.removed:fields.columns;
  const previous=change.id?source.find(column=>column.id===change.id):undefined;
  if(change.id&&!previous)throw Error('列不存在，请刷新后重试');
  if(change.operation==='delete'&&previous){
    return {fields:{...fields,columns:fields.columns.filter(column=>column.id!==previous.id),removed:[...fields.removed,previous]},column:previous};
  }
  const config=change.operation==='save'?change.config:previous!.config;
  const column=configuredColumn(previous,config,fields.columns,makeId,reserved);
  let cells=fields.cells;
  if(previous&&change.operation==='save'&&JSON.stringify(taskCustomColumnConfig.parse({...previous.config,title:column.config.title}))!==JSON.stringify(column.config)){
    cells={...fields.cells};
    for(const [key,values] of Object.entries(fields.cells)){
      const value=values[column.id];
      if(value==null)continue;
      try{
        if(!resolve)throw Error();
        const converted=convertValue(resolve,column,value);
        if(converted===null)throw Error();
        cells[key]={...values,[column.id]:converted};
      }catch{throw Error('已有内容无法转换，请先调整不兼容的值或保留原选项');}
    }
  }
  const columns=fields.columns.some(item=>item.id===column.id)?fields.columns.map(item=>item.id===column.id?column:item):[...fields.columns,column];
  return {fields:{...fields,cells,columns,removed:fields.removed.filter(item=>item.id!==column.id)},column};
}

export function changeTableCell(data:Workspace,fields:TableFields,rowKey:string,columnId:string,value:TaskCustomValue){
  if(!rowKeySchema.safeParse(rowKey).success)throw Error('记录标识无效');
  const column=fields.columns.find(item=>item.id===columnId);
  if(!column)throw Error('列不存在，请刷新后重试');
  const cells={...fields.cells};
  const row={...(Object.prototype.hasOwnProperty.call(cells,rowKey)?cells[rowKey]:{})};
  const checked=validateCustomValue(taskRelationResolver(data),column,value,row[columnId]);
  if(checked===null)delete row[columnId];
  else row[columnId]=checked;
  if(Object.keys(row).length)Object.defineProperty(cells,rowKey,{value:row,enumerable:true,writable:true,configurable:true});
  else delete cells[rowKey];
  return {...fields,cells};
}
