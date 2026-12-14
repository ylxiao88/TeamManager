export type DraftTable='tasks'|'projects'|'people'|'procurements'|'marketOpportunities'|'dispatches';
export type DraftEntry<T=unknown>={
  id:string;table:DraftTable;rowId:string;childId?:string;field:string;view:string;revision:number;
  original:T;value:T;base?:unknown;column?:unknown;updatedAt:number;
};
export type DraftIdentity=Pick<DraftEntry,'table'|'rowId'|'childId'|'field'>;
export type DraftInput<T>=Omit<DraftEntry<T>,'id'|'updatedAt'|'table'|'view'|'rowId'>&{rowId?:string};
export type Scope={groupId:string;deviceId:string;userId:string};
type DraftView={active:DraftEntry[];recoverable:DraftEntry[];stored:string[];error:string|null};
type Editor={matches:(entry:DraftEntry)=>boolean;restore:(entry:DraftEntry)=>void};
const storagePrefix='teammanager:editor-drafts:v1:';
export const empty:DraftView={active:[],recoverable:[],stored:[],error:null};
export const same=(left:unknown,right:unknown)=>JSON.stringify(left)===JSON.stringify(right);
export const draftId=({table,rowId,childId,field}:DraftIdentity)=>JSON.stringify([table,rowId,childId??'',field]);

export function cellAddress(table:DraftTable,rowId:string,field:string,childId?:string){
  return {'data-cell-table':table,'data-cell-row':rowId,'data-cell-field':field,'data-cell-child':childId};
}

function validEntry(value:unknown):value is DraftEntry{
  if(!value||typeof value!=='object')return false;
  const entry=value as DraftEntry;
  return ['tasks','projects','people','procurements','marketOpportunities','dispatches'].includes(entry.table)
    &&typeof entry.rowId==='string'&&typeof entry.field==='string'&&typeof entry.view==='string'
    &&(entry.childId===undefined||typeof entry.childId==='string')&&typeof entry.id==='string'
    &&(entry.id===draftId(entry)||entry.id.startsWith(`${draftId(entry)}#`))
    &&Number.isSafeInteger(entry.revision)&&Number.isFinite(entry.updatedAt)&&'value'in entry&&'original'in entry;
}

function draftText(entry:DraftEntry){
  const {field}=entry;
  let {value,original}=entry;
  if(entry.table==='procurements'&&!field.startsWith('custom:')&&value&&typeof value==='object'&&'purchase'in value){
    type Purchase={steps?:Array<{id:string}>};
    const next=value.purchase as Purchase;
    const before=(original as {purchase?:Purchase}|null)?.purchase;
    value=entry.childId?next.steps?.find(step=>step.id===entry.childId):next;
    original=entry.childId?before?.steps?.find(step=>step.id===entry.childId):before;
  }
  if(typeof value==='string')return value;
  if(field==='execution'&&value&&typeof value==='object'&&'line'in value){
    const line=value.line as {value?:string};
    if(typeof line?.value==='string')return line.value;
  }
  if(value&&typeof value==='object'){
    const fields=value as Record<string,unknown>;
    const before=original as Record<string,unknown>|null;
    let changed=Object.entries(fields).filter(([key,item])=>!same(item,before?.[key]));
    if(!changed.length)changed=Object.entries(fields);
    const direct=changed.find(([key,item])=>key===field&&typeof item==='string');
    if(direct)return direct[1] as string;
    if(changed.length===1&&typeof changed[0][1]==='string')return changed[0][1];
    return JSON.stringify(Object.fromEntries(changed),null,2);
  }
  return JSON.stringify(value,null,2)??'';
}

export function createDraftSession(scope:Scope,storage:()=>Storage=()=>localStorage){
  const storageKey=storagePrefix+JSON.stringify([scope.groupId,scope.deviceId,scope.userId]);
  const entries=new Map<string,DraftEntry>();
  const persisted=new Map<string,DraftEntry>();
  const active=new Map<string,{entry:DraftEntry;cancel:()=>void}>();
  const listeners=new Set<()=>void>();
  const editors=new Set<Editor>();
  let snapshot=empty;
  let error:string|null=null;
  let dirty=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let recovering:string|null=null;
  try{
    const raw=storage().getItem(storageKey);
    if(raw){
      const saved:unknown=JSON.parse(raw);
      if(!Array.isArray(saved)||!saved.every(validEntry))throw new Error('草稿格式无效');
      for(const entry of saved){entries.set(entry.id,entry);persisted.set(entry.id,entry);}
    }
  }catch{
    error='无法读取本机草稿';
  }
  const changed=()=>{
    snapshot={active:[...active.values()].map(item=>item.entry),recoverable:[...entries.values()].filter(entry=>!active.has(entry.id)),
      stored:[...entries.values()].filter(entry=>persisted.get(entry.id)===entry).map(entry=>entry.id),error};
    for(const listener of listeners)listener();
  };
  changed();
  const flush=()=>{
    clearTimeout(timer);
    timer=undefined;
    if(!dirty)return !error;
    try{
      if(entries.size)storage().setItem(storageKey,JSON.stringify([...entries.values()]));
      else storage().removeItem(storageKey);
      persisted.clear();
      for(const entry of entries.values())persisted.set(entry.id,entry);
      dirty=false;
      error=null;
      changed();
      return true;
    }catch{
      if(error!=='本机草稿保存失败'){
        error='本机草稿保存失败';
        changed();
      }
      return false;
    }
  };
  const schedule=()=>{
    dirty=true;
    clearTimeout(timer);
    timer=setTimeout(flush,500);
  };
  const complete=(id:string)=>{
    active.delete(id);
    if(entries.delete(id))dirty=true;
    changed();
    return flush();
  };
  const discard=(id?:string)=>{
    const targets=id?[id]:[...new Set([...active.keys(),...entries.keys()])];
    const removed=targets.flatMap(key=>{const entry=entries.get(key);return entry?[entry]:[];});
    for(const key of targets)if(entries.delete(key))dirty=true;
    if(removed.length&&!flush()){
      for(const entry of removed)entries.set(entry.id,entry);
      changed();
      return false;
    }
    for(const key of targets){
      const binding=active.get(key);
      active.delete(key);
      if(recovering===key)recovering=null;
      binding?.cancel();
    }
    changed();
    return true;
  };
  const tryRecover=()=>{
    const entry=recovering&&entries.get(recovering);
    if(!entry||active.has(entry.id))return;
    const editor=[...editors].find(item=>item.matches(entry));
    if(editor){
      recovering=null;
      editor.restore(entry);
    }
  };
  return {
    subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener);};},
    getSnapshot:()=>snapshot,
    readActive:()=>snapshot.active,
    flush,complete,discard,
    text:draftText,
    copy:async(id?:string)=>{
      const selected=id?[active.get(id)?.entry??entries.get(id)].filter((item):item is DraftEntry=>!!item):[...active.values()].map(item=>item.entry);
      if(!selected.length)return false;
      try{await navigator.clipboard.writeText(selected.map(draftText).join('\n\n'));return true;}
      catch{return false;}
    },
    recover:(id:string)=>{if(entries.has(id)){recovering=id;tryRecover();}},
    register:(editor:Editor)=>{editors.add(editor);tryRecover();return ()=>{editors.delete(editor);};},
    publish<T>(input:Omit<DraftEntry<T>,'id'|'updatedAt'>,cancel:()=>void,existingId?:string){
      const address=draftId(input);
      const id=existingId??(entries.has(address)||active.has(address)?`${address}#${crypto.randomUUID()}`:address);
      const previous=active.get(id)?.entry;
      if(previous&&same(input.value,previous.value)&&same(input.original,previous.original)&&input.revision===previous.revision)return id;
      const entry={...input,id,updatedAt:Date.now()};
      active.set(id,{entry,cancel});
      if(!same(entry.value,entry.original)){
        entries.set(id,entry);
        schedule();
      }else if(previous&&entries.delete(id))schedule();
      changed();
      return id;
    },
    detach(id:string){if(active.delete(id))changed();},
  };
}

export type DraftSession=ReturnType<typeof createDraftSession>;
