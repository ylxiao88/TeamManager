import {useEffect,type KeyboardEvent} from 'react';
import {draftComposing,workLocatorIsOpen} from './editor-focus';

export function useDraftActivity(active:boolean,onChange:(active:boolean)=>void){
  useEffect(()=>{onChange(active);},[active,onChange]);
  useEffect(()=>()=>onChange(false),[onChange]);
}

export function scheduleDraftBlur(
  root:HTMLElement,
  contains:(node:Node|null)=>boolean,
  next:Node|null,
  blocked:()=>boolean,
  commit:()=>void,
){
  if(contains(next)||workLocatorIsOpen())return;
  // Some native inputs and labels briefly report no new focus target.
  window.setTimeout(()=>{
    if(workLocatorIsOpen()||!root.isConnected||contains(document.activeElement)||draftComposing(contains)||blocked())return;
    commit();
  },0);
}

export function requestSaveOnBlur(
  form:HTMLFormElement,
  contains:(node:Node|null)=>boolean,
  next:Node|null,
  blocked:()=>boolean,
  discardUnchanged?:()=>boolean,
){
  scheduleDraftBlur(form,contains,next,blocked,()=>{
    if(!discardUnchanged?.())form.requestSubmit();
  });
}

export function draftEditorKey(event:KeyboardEvent<HTMLElement>,cancel:()=>void,submit:()=>void){
  if(event.defaultPrevented)return;
  if(event.nativeEvent.isComposing||event.keyCode===229||draftComposing(node=>node===event.target)){
    if(event.key==='Enter')event.preventDefault();
    return;
  }
  if(event.key==='Escape'){
    event.preventDefault();
    event.stopPropagation();
    cancel();
    return;
  }
  const target=event.target;
  if(event.key==='Enter'&&((target instanceof HTMLInputElement&&target.type!=='checkbox')||event.ctrlKey||event.metaKey)){
    event.preventDefault();
    submit();
  }
}

export async function runDraftSave(
  submitting:{current:boolean},
  setSaving:(value:boolean)=>void,
  save:()=>Promise<void>,
){
  if(submitting.current)return;
  submitting.current=true;
  setSaving(true);
  try{await save();}
  finally{
    submitting.current=false;
    setSaving(false);
  }
}
