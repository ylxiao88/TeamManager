import type {TaskCustomColumn} from './task-custom-fields';
import {customColumns,embeddedProjectCode,isCustomColumnId,readColumnSettings,type TableColumn,type TableColumnSettings} from './table-columns';
import {columnPresentation} from './table-display';

const definitions={
  title:{label:'任务',dataType:'文本',weight:35,min:145,pin:'first'},
  ownerId:{label:'负责人',dataType:'关联人员',weight:11,min:54},
  deadline:{label:'距截止',dataType:'倒计时',weight:10,min:48},
  progress:{label:'进度',dataType:'进度条',weight:12,min:50},
  dates:{label:'日期',dataType:'日期范围',weight:13,min:54},
  executionNote:{label:'执行情况',dataType:'文本',weight:12,min:64},
  riskLevel:{label:'风险等级',dataType:'单选',weight:12,min:60},
  actions:{label:'操作',dataType:'操作按钮',weight:7,min:44,pin:'last'},
} as const;

export type BuiltinTaskColumnId=keyof typeof definitions;
export type TaskColumnId=BuiltinTaskColumnId|typeof embeddedProjectCode.id|`custom:${string}`;
export type TaskColumn=TableColumn<TaskColumnId>;
export type TaskColumnSettings=TableColumnSettings;

export function readTaskColumnSettings(key:string){
  const settings=readColumnSettings(key,id=>Object.prototype.hasOwnProperty.call(definitions,id)||id===embeddedProjectCode.id||isCustomColumnId(id));
  settings.hidden=settings.hidden.filter(id=>id!=='title'&&id!=='actions');
  return settings;
}

export function availableTaskColumns(riskEnabled:boolean,custom:TaskCustomColumn[]):TableColumn<TaskColumnId>[] {
  const builtins=Object.keys(definitions) as BuiltinTaskColumnId[];
  return [
    ...builtins.filter(id=>id!=='riskLevel'||riskEnabled).map(id=>({id,...definitions[id],
      presentation:columnPresentation(definitions[id].dataType,id==='progress'?'mixed':id==='deadline'?'computed':'entry')})),
    {...embeddedProjectCode,presentation:columnPresentation('标识','computed')},
    ...customColumns(custom),
  ];
}
