import {todayInShanghai} from './task-deadline.ts';

export const formatLabels={
  text:'普通文字',tag:'标签',list:'名称列表',mono:'等宽文字',number:'普通数字',grouped:'千分位',unit:'带单位',
  money:'金额',percent:'百分比',bar:'进度条',stars:'星级',date:'日期',dateTime:'日期时间',range:'起止区间',
  relative:'相对日期',icon:'图标',boolean:'文字',
} as const;
export type ColumnDisplay=keyof typeof formatLabels;
export type ColumnValueSource='entry'|'computed'|'event'|'reported'|'mixed';
export const sourceLabels:Record<ColumnValueSource,string>={
  entry:'手动录入',computed:'业务计算',event:'系统事件',reported:'设备上报',mixed:'手动录入与业务计算',
};
export type ColumnResult='text'|'state'|'identifier'|'relation'|'number'|'count'|'money'|'progress'|'rating'|'date'|'timestamp'|'range'|'relative-date'|'boolean'|'action';
export type ColumnPresentation={result:ColumnResult;source:ColumnValueSource;formats:readonly ColumnDisplay[]};

const compatible:Record<ColumnResult,readonly ColumnDisplay[]>={
  text:['text','tag'],state:['text','tag'],identifier:['text','mono'],relation:['list','tag'],
  number:['number','grouped'],count:['number','grouped','unit'],money:['number','grouped','money'],
  progress:['number','percent','bar'],rating:['number','stars'],date:['date'],timestamp:['date','dateTime'],
  range:['range','date'],'relative-date':['relative','date'],boolean:['icon','boolean'],action:[],
};

const resultsByLabel:Record<string,ColumnResult>={
  文本:'text',邮箱:'identifier',账号关联:'identifier',标识:'identifier',版本号:'identifier','IP 地址':'identifier',
  标签:'state',单选:'state','标签（单选）':'state',连接状态:'state',
  关联人员:'relation','关联人员（多选）':'relation',关联项目:'relation',关联记录:'relation',
  数字:'number',计数:'count',金额:'money',进度条:'progress',星标:'rating',日期:'date',日期时间:'timestamp',
  日期范围:'range',倒计时:'relative-date','是 / 否':'boolean',勾选:'boolean',操作按钮:'action',
};

export function columnPresentation(dataType:string,source:ColumnValueSource='entry',result=resultsByLabel[dataType]??'action'):ColumnPresentation{
  return {result,source,formats:compatible[result]};
}

export function isColumnDisplay(value:unknown):value is ColumnDisplay{
  return typeof value==='string'&&Object.prototype.hasOwnProperty.call(formatLabels,value);
}

export function formatDateValue(value:string):string{
  if(!value)return '';
  const date=/^\d{4}-\d{2}-\d{2}$/.test(value)?value:Number.isFinite(Date.parse(value))?todayInShanghai(new Date(value)):'';
  return date?date.split('-').map(Number).join('/'):'';
}

const shanghaiTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export function formatDateTimeValue(value:string):string{
  const date=formatDateValue(value);
  return date&&value.includes('T')?`${date} ${shanghaiTime.format(new Date(value))}`:date;
}

export function formatNumberValue(value:number,format:ColumnDisplay,options:{unit?:string;decimals?:number}={}){
  if(!Number.isFinite(value))return '';
  const decimals=options.decimals;
  const text=new Intl.NumberFormat('zh-CN',{
    useGrouping:format==='grouped'||format==='money',
    maximumFractionDigits:decimals??12,
    minimumFractionDigits:format==='money'?(decimals??2):0,
    ...(format==='money'?{style:'currency',currency:'CNY'}:{}),
  }).format(value);
  if(format==='percent'||format==='bar')return `${text}%`;
  return format==='unit'&&options.unit?`${text} ${options.unit}`:text;
}
