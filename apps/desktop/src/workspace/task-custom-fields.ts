import {z} from 'zod';
import type {Workspace} from './model.ts';

const id=z.string().uuid();
const clean=(max:number)=>z.string().trim().min(1).max(max);
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>
  !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value,'日期无效');
const dateRange=z.object({startDate:date.or(z.literal('')),dueDate:date.or(z.literal(''))}).strict();
const base={title:clean(40)};
export const taskCustomColumnConfig=z.discriminatedUnion('kind',[
  z.object({...base,kind:z.literal('progress')}).strict(),
  z.object({...base,kind:z.literal('text')}).strict(),
  z.object({...base,kind:z.literal('stars')}).strict(),
  z.object({...base,kind:z.literal('date')}).strict(),
  z.object({...base,kind:z.literal('select'),options:z.array(clean(80)).min(1).refine(
    options=>new Set(options.map(value=>value.toLowerCase())).size===options.length,'选项不能重复')}).strict(),
  z.object({...base,kind:z.literal('number'),format:z.enum(['number','money']),decimals:z.number().int().min(0).max(6)}).strict(),
  z.object({...base,kind:z.literal('date_range')}).strict(),
  z.object({...base,kind:z.literal('relation'),target:z.enum(['people','projects','tasks']),multiple:z.boolean()}).strict(),
  z.object({...base,kind:z.literal('checkbox')}).strict(),
]);
export const taskCustomColumn=z.object({id,config:taskCustomColumnConfig}).strict();
export const taskCustomValue=z.union([z.string(),z.number().finite(),z.boolean(),dateRange,z.array(id),z.null()]);
export const taskCustomValues=z.record(id,taskCustomValue);
export type TaskCustomColumn=z.infer<typeof taskCustomColumn>;
export type TaskCustomColumnConfig=z.infer<typeof taskCustomColumnConfig>;
export type TaskCustomValue=z.infer<typeof taskCustomValue>;
export type TaskCustomValues=z.infer<typeof taskCustomValues>;

export const TASK_CUSTOM_TYPES:Record<TaskCustomColumnConfig['kind'],string>={
  progress:'进度条',text:'文本',stars:'星标',date:'日期',select:'标签（单选）',
  number:'数字 / 金额',date_range:'日期范围',relation:'关联记录',checkbox:'勾选',
};

type RelationTarget='people'|'projects'|'tasks';
function taskRelationOptions(data:Workspace,target:RelationTarget) {
  return data[target].map(record=>({
    id:record.id,
    label:'title' in record?record.title:record.name,
    unavailable:!!record.deletedAt||('archived' in record&&record.archived)||('active' in record&&!record.active),
  }));
}

export function taskRelationResolver(data:Workspace){
  const known=new Map<RelationTarget,Map<string,ReturnType<typeof taskRelationOptions>[number]>>();
  return (target:RelationTarget)=>{
    let index=known.get(target);
    if(!index){
      index=new Map(taskRelationOptions(data,target).map(option=>[option.id,option]));
      known.set(target,index);
    }
    return index;
  };
}
export type TaskRelationResolver=ReturnType<typeof taskRelationResolver>;

export function validateCustomValue(resolve:TaskRelationResolver,column:TaskCustomColumn,value:TaskCustomValue,previous?:TaskCustomValue):TaskCustomValue{
  if(value===null)return null;
  const config=column.config;
  const fail=()=>{throw Error(`「${config.title}」的内容与表格设置不符`);};
  switch(config.kind){
    case 'text':
      return typeof value==='string'&&value.length<=5000?(value.trim()?value:null):fail();
    case 'progress':
    case 'stars': {
      const range=config.kind==='progress'?[0,100]:[1,5];
      return typeof value==='number'&&Number.isInteger(value)&&value>=range[0]&&value<=range[1]?value:fail();
    }
    case 'date':
      return date.safeParse(value).success?value:fail();
    case 'select':
      return typeof value==='string'&&config.options.includes(value)?value:fail();
    case 'number':
      return typeof value==='number'&&Number.isFinite(value)&&Number(value.toFixed(config.decimals))===value?value:fail();
    case 'date_range': {
      const parsed=dateRange.safeParse(value);
      if(!parsed.success)return fail();
      const {startDate,dueDate}=parsed.data;
      if(startDate&&dueDate&&startDate>dueDate)return fail();
      return startDate||dueDate?parsed.data:null;
    }
    case 'relation': {
      if(!Array.isArray(value)||(!config.multiple&&value.length>1)||new Set(value).size!==value.length)return fail();
      const options=resolve(config.target);
      for(const key of value){
        const option=options.get(key);
        if(!option||option.unavailable&&!(Array.isArray(previous)&&previous.includes(key)))return fail();
      }
      return value.length?value:null;
    }
    case 'checkbox':
      return typeof value==='boolean'?value:fail();
  }
}

export function patchTaskCustomValues(data:Workspace,current:TaskCustomValues,patch:TaskCustomValues,resolve=taskRelationResolver(data)):TaskCustomValues{
  const next={...current};
  for(const [id,value] of Object.entries(patch)){
    const column=data.taskCustomColumns?.find(column=>column.id===id);
    if(!column)throw Error('列不存在，请刷新后重试');
    const checked=validateCustomValue(resolve,column,value,current[id]);
    if(checked===null)delete next[id];
    else next[id]=checked;
  }
  return next;
}
