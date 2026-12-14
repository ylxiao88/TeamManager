import {dispatchExecutionParts,type DispatchExecution,type DispatchExecutionPart} from './dispatch.ts';

type TaskSpan={taskId:string;start:number;end:number;storedLabel?:string};
export type ExecutionLine={value:string;tasks:TaskSpan[]};
export type ExecutionQuery={start:number;end:number;text:string};
export type ExecutionEditRange={start:number;end:number;inputType:string};
const lineBreaks=(value:string)=>value.replace(/\r\n?/g,'\n');

export function executionLine(value:DispatchExecution|undefined,title:(id:string)=>string):ExecutionLine{
  return lineFromParts(dispatchExecutionParts(value),part=>title(part.taskId));
}

export function lineFromParts<T extends {kind:'task';taskId:string;label?:string}>(parts:readonly ({kind:'text';text:string}|T)[],title:(part:T)=>string):ExecutionLine{
  const line:ExecutionLine={value:'',tasks:[]};
  for(const part of parts){
    if(part.kind==='text'){line.value+=lineBreaks(part.text);continue;}
    const start=line.value.length;
    line.value+='#'+lineBreaks(title(part));
    line.tasks.push({taskId:part.taskId,start,end:line.value.length,...(part.label?{storedLabel:part.label}:{})});
  }
  return line;
}

function replaceRange(line:ExecutionLine,start:number,end:number,text:string):ExecutionLine{
  const offset=text.length-(end-start);
  const tasks=line.tasks.flatMap(task=>task.end<=start?[task]:task.start>=end?
    [{...task,start:task.start+offset,end:task.end+offset}]:[]);
  return {value:line.value.slice(0,start)+text+line.value.slice(end),tasks};
}

export function editExecutionLine(line:ExecutionLine,value:string,caret:number,range?:ExecutionEditRange):ExecutionLine{
  if(line.value===value)return line;
  if(range){
    let {start,end}=range;
    if(start===end&&range.inputType.startsWith('delete')){
      if(range.inputType.endsWith('Backward'))start=caret;
      else end+=line.value.length-value.length;
    }
    const size=value.length-line.value.length+(end-start);
    if(size>=0&&line.value.slice(0,start)===value.slice(0,start)&&line.value.slice(end)===value.slice(start+size))
      return replaceRange(line,start,end,value.slice(start,start+size));
  }
  // Anchor the trailing text at the caret before matching a prefix, to avoid shifting identical labels.
  let start=0,tail=0;
  while(tail<value.length-caret&&tail<line.value.length&&
    line.value[line.value.length-1-tail]===value[value.length-1-tail])tail++;
  while(start<caret&&start<line.value.length-tail&&line.value[start]===value[start])start++;
  return replaceRange(line,start,line.value.length-tail,value.slice(start,value.length-tail));
}

export function executionQuery(line:ExecutionLine,caret:number):ExecutionQuery|null{
  if(caret<1)return null;
  const start=Math.max(line.value.lastIndexOf('#',caret-1),line.value.lastIndexOf('＃',caret-1));
  if(start<0||line.tasks.some(task=>task.start<caret&&task.end>start))return null;
  const text=line.value.slice(start+1,caret);
  return text.length>120||/[\r\n，。！？；、;!?@]/.test(text)?null:{start,end:caret,text:text.trim()};
}

export function insertExecutionTask(line:ExecutionLine,query:ExecutionQuery,taskId:string,title:string):ExecutionLine{
  const label='#'+lineBreaks(title);
  const next=replaceRange(line,query.start,query.end,label+' ');
  next.tasks.push({taskId,start:query.start,end:query.start+label.length});
  next.tasks.sort((a,b)=>a.start-b.start);
  return next;
}

export function lineParts(line:ExecutionLine){
  const parts:({kind:'text';text:string}|{kind:'task';taskId:string;label:string})[]=[];
  let cursor=0;
  for(const task of line.tasks){
    if(cursor<task.start)parts.push({kind:'text',text:line.value.slice(cursor,task.start)});
    parts.push({kind:'task',taskId:task.taskId,label:task.storedLabel??line.value.slice(task.start+1,task.end)});
    cursor=task.end;
  }
  if(cursor<line.value.length)parts.push({kind:'text',text:line.value.slice(cursor)});
  return parts;
}

export function executionFromLine(line:ExecutionLine):DispatchExecution|null{
  if(!line.tasks.length)return line.value.trim()?{kind:'note',text:line.value.trim()}:null;
  const parts:DispatchExecutionPart[]=lineParts(line).map(part=>part.kind==='task'?{kind:'task',taskId:part.taskId}:part);
  if(parts[0]?.kind==='text'){
    parts[0].text=parts[0].text.trimStart();
    if(!parts[0].text)parts.shift();
  }
  const last=parts[parts.length-1];
  if(last?.kind==='text'){
    last.text=last.text.trimEnd();
    if(!last.text)parts.pop();
  }
  if(parts.length===1&&parts[0].kind==='task')return parts[0];
  return {kind:'mixed',parts};
}
