import {lineFromParts,lineParts,type ExecutionLine} from './dispatch-execution-input.ts';

const token=/\[#((?:\\[\\\]]|[^\\\]\r\n]){1,600})\]\(task:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\)/gi;
const unavailable='关联任务暂不可用';
const unescapeLabel=(label:string)=>label.replace(/\\([\\\]])/g,'$1');
const singleLine=(label:string)=>label.replace(/[\r\n]+/g,' ');
export function taskReferenceParts(value:string){
  const parts:({kind:'text';text:string}|{kind:'task';taskId:string;label:string})[]=[];
  let end=0;
  for(const match of value.matchAll(token)){
    if(match.index>end)parts.push({kind:'text',text:value.slice(end,match.index)});
    parts.push({kind:'task',label:unescapeLabel(match[1]),taskId:match[2].toLowerCase()});
    end=match.index+match[0].length;
  }
  if(end<value.length)parts.push({kind:'text',text:value.slice(end)});
  return parts;
}

export function referenceLabelText(value:string,resolve?:(id:string)=>string|undefined){
  return value.includes('](task:')?taskReferenceParts(value).map(part=>part.kind==='text'?part.text:'#'+(resolve?resolve(part.taskId)||unavailable:part.label)).join(''):value;
}

export function referenceEditLine(value:string,resolve:(id:string)=>string|undefined){
  return lineFromParts(taskReferenceParts(value),part=>singleLine(resolve(part.taskId)||unavailable));
}

export function textFromReferenceLine(line:ExecutionLine){
  return lineParts(line).map(part=>{
    if(part.kind==='text')return part.text;
    const title=singleLine(part.label).replace(/[\\\]]/g,'\\$&');
    return `[#${title}](task:${part.taskId})`;
  }).join('');
}

export type TaskReferenceOption={id:string;label:string;depth:number;group:string};
const normalize=(value:string)=>value.normalize('NFKC').toLocaleLowerCase().trim();
export function indexTaskReferences(groups:readonly {label:string;tasks:readonly Omit<TaskReferenceOption,'group'>[]}[]){
  return groups.flatMap(group=>group.tasks.map(task=>{
    const label=singleLine(referenceLabelText(task.label)),project=singleLine(referenceLabelText(group.label));
    return {...task,label,group:project,titleKey:normalize(label),projectKey:normalize(project)};
  }));
}

type TaskReferenceIndex=ReturnType<typeof indexTaskReferences>;
function scoreTerm(term:string,value:string){
  if(value===term)return 0;
  const start=value.indexOf(term);
  if(start>=0)return start===0?1:2+Math.min(9,start)/10;
  if(term.length<2)return Infinity;
  let pos=0;
  let first=-1;
  for(const char of term){
    const found=value.indexOf(char,pos);
    if(found<0)return Infinity;
    if(first<0)first=found;
    pos=found+char.length;
  }
  return 5+Math.min(19,pos-first-term.length)/20;
}

export function searchTaskReferences(index:TaskReferenceIndex,query:string,limit=12){
  const normalized=normalize(query).replace(/^[#＃]/,'').trim();
  if(!normalized)return index.slice(0,limit);
  const terms=normalized.split(/\s+/);
  return index.flatMap(option=>{
    const score=terms.reduce((sum,term)=>sum+Math.min(scoreTerm(term,option.titleKey),scoreTerm(term,option.projectKey)+3),0);
    return Number.isFinite(score)?[{option,score}]:[];
  }).sort((a,b)=>a.score-b.score).slice(0,limit).map(({option})=>option);
}
