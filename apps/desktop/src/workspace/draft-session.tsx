import {createContext,useContext,useEffect,useLayoutEffect,useMemo,useRef,useSyncExternalStore,type RefObject} from 'react';
import {observeDraftComposition} from './editor-focus';

import {createDraftSession,draftId,empty,same,type DraftEntry,type DraftInput,type DraftSession,type DraftTable,type Scope} from './draft-store';
export {cellAddress,type DraftEntry,type DraftIdentity,type DraftInput,type DraftTable} from './draft-store';

export const DraftSessionContext=createContext<DraftSession|null>(null);

export function useDraftSession({groupId,deviceId,userId}:Scope){
  const session=useMemo(()=>createDraftSession({groupId,deviceId,userId}),[groupId,deviceId,userId]);
  const view=useSyncExternalStore(session.subscribe,session.getSnapshot,()=>empty);
  useEffect(observeDraftComposition,[]);
  useEffect(()=>{
    window.addEventListener('pagehide',session.flush);
    return ()=>{window.removeEventListener('pagehide',session.flush);session.flush();};
  },[session]);
  return {...view,...session,session};
}

export function useDraftBinding<T>(table:DraftTable|undefined,view:string,callbacks:{
  matches?:(entry:DraftEntry)=>boolean;restore:(entry:DraftEntry<T>)=>void;discard:()=>void;
}){
  const session=useContext(DraftSessionContext);
  const callbacksRef=useRef(callbacks);
  callbacksRef.current=callbacks;
  const currentId=useRef<string|null>(null);
  const currentAddress=useRef<string|null>(null);
  const tempId=useRef<string|null>(null);
  const previousSession=useRef(session);
  useLayoutEffect(()=>{
    if(previousSession.current!==session){
      previousSession.current=session;
      callbacksRef.current.discard();
    }
    if(!session||!table)return;
    const unregister=session.register({
      matches:entry=>entry.table===table&&entry.view===view&&(callbacksRef.current.matches?.(entry)??true),
      restore:entry=>{
        currentId.current=entry.id;
        currentAddress.current=draftId(entry);
        tempId.current=entry.rowId;
        callbacksRef.current.restore(entry as DraftEntry<T>);
      },
    });
    return ()=>{
      unregister();
      if(currentId.current)session.detach(currentId.current);
      currentId.current=null;
      currentAddress.current=null;
      tempId.current=null;
    };
  },[session,table,view]);
  return {
    track(input:DraftInput<T>){
      if(!session||!table)return;
      const rowId=input.rowId??(tempId.current??=`draft:${crypto.randomUUID()}`);
      const address=draftId({...input,table,rowId});
      if(currentId.current&&currentAddress.current!==address){session.detach(currentId.current);currentId.current=null;}
      currentAddress.current=address;
      currentId.current=session.publish({...input,table,view,rowId},()=>{
        currentId.current=null;
        currentAddress.current=null;
        tempId.current=null;
        callbacksRef.current.discard();
      },currentId.current??undefined);
    },
    finish(){
      if(currentId.current)session?.complete(currentId.current);
      currentId.current=null;
      currentAddress.current=null;
      tempId.current=null;
    },
    cancel(){
      if(currentId.current&&session)return session.discard(currentId.current);
      callbacksRef.current.discard();
      return true;
    },
  };
}

export function useRowDraft<T extends {id?:string;revision:number}>(table:DraftTable,view:string,options:{
  value:T|null;field:string|null;original:RefObject<T|null>;restore:(value:T,field:string|null)=>void;discard:()=>void;
  canRestore?:(entry:DraftEntry)=>boolean;
}){
  const base=useRef<unknown>(undefined);
  const column=useRef<unknown>(undefined);
  const binding=useDraftBinding<T>(table,view,{
    matches:entry=>!options.value&&(options.canRestore?.(entry)??true),
    restore:entry=>{
      options.original.current=entry.original;
      base.current=entry.base;
      column.current=entry.column;
      options.restore(entry.value,entry.field==='__new__'?null:entry.field);
    },
    discard:options.discard,
  });
  const track=(value:T,field:string|null)=>{
    if(options.original.current)binding.track({rowId:value.id,field:field??'__new__',revision:value.revision,
      original:options.original.current,value,base:base.current,column:column.current});
  };
  useLayoutEffect(()=>{if(options.value)track(options.value,options.field);});
  return {...binding,track,base,column,start:(value:T,field:string|null,record?:unknown,configuration?:unknown)=>{
    base.current=record;
    column.current=configuration;
    track(value,field);
  }};
}

export function remoteDraftChange(base:unknown,current:unknown,field:string,childId?:string){
  if(!base)return false;
  if(!current)return true;
  let before=base as Record<string,unknown>;
  let after=current as Record<string,unknown>;
  if(childId){
    const find=(record:Record<string,unknown>)=>(record.steps as Record<string,unknown>[]|undefined)?.find(step=>step.id===childId);
    const beforeStep=find(before),afterStep=find(after);
    if(!beforeStep||!afterStep)return beforeStep!==afterStep;
    before=beforeStep;
    after=afterStep;
  }
  if(field.startsWith('custom:')){
    const columnId=field.slice('custom:'.length);
    const value=(record:Record<string,unknown>)=>(record.customFields as Record<string,unknown>|undefined)?.[columnId]??null;
    return !same(value(before),value(after));
  }
  const keys=field==='dates'?['startDate','dueDate']:field==='executionNote'?['executionNote','executionMentions']:
    field==='accountEmail'?['accountEmail','accountUserId']:field==='ownerIds'?['ownerId','ownerIds']:[field];
  return keys.some(key=>!same(before[key],after[key]));
}
