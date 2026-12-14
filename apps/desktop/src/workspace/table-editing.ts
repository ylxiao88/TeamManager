import {useEffect,useRef,type CompositionEvent,type FocusEvent,type KeyboardEvent,type MouseEvent,type PointerEvent} from 'react';
import './table-editing.css';
import {observeTableEditorFocus} from './editor-focus';

const editableSelector='.tt-editable-cell:is(button,[role="button"],[tabindex],[data-table-edit-immediate])';
const inputSelector='button,input,textarea,select,a,summary,[contenteditable],[role="combobox"],[role="slider"]';
const cellEditorSelector='form.tt-cell-editor';

type PreviewEvents={
  onClickCapture:(event:MouseEvent<HTMLElement>)=>void;
  onDoubleClickCapture:(event:MouseEvent<HTMLElement>)=>void;
  onKeyDownCapture:(event:KeyboardEvent<HTMLElement>)=>void;
};

function editable(target:EventTarget|null,includeAriaDisabled=false):HTMLElement|null {
  if(!(target instanceof Element))return null;
  const control=target.closest<HTMLElement>(editableSelector);
  if(!control?.closest('td')||control.closest('.tt-cell-editor')||control.matches(':disabled,.is-editing')||
    (!includeAriaDisabled&&control.getAttribute('aria-disabled')==='true'))return null;
  const nested=target.closest(inputSelector);
  return nested&&nested!==control&&control.contains(nested)?null:control;
}

function openCell(control:HTMLElement) {
  if(control instanceof HTMLButtonElement)control.click();
  else control.dispatchEvent(new KeyboardEvent('keydown',{key:'F2',bubbles:true,cancelable:true}));
}

function navigationTarget(from:HTMLElement,key:string,reverse:boolean) {
  const cell=from.closest<HTMLTableCellElement>('td');
  const row=cell?.parentElement as HTMLTableRowElement|null;
  const section=row?.parentElement;
  if(!cell||!row||!section)return null;
  const rows=Array.from(section.children).filter((item):item is HTMLTableRowElement=>
    item instanceof HTMLTableRowElement&&item.getClientRects().length>0&&!item.matches('.tt-insert-row,.tt-draft-row,.tt-draft-details'));
  const controls=(candidate:HTMLTableRowElement)=>Array.from(candidate.querySelectorAll<HTMLElement>(editableSelector)).filter(control=>
    editable(control,true)&&control.closest('tr')===candidate&&control.getClientRects().length>0);
  const vertical=key==='ArrowUp'||key==='ArrowDown'||key==='Enter';
  if(vertical){
    const direction=key==='ArrowUp'||(key==='Enter'&&reverse)?-1:1;
    for(let index=rows.indexOf(row)+direction;index>=0&&index<rows.length;index+=direction){
      const next=controls(rows[index]).find(control=>control.closest<HTMLTableCellElement>('td')?.cellIndex===cell.cellIndex);
      if(next)return next;
    }
    return null;
  }
  const direction=key==='ArrowLeft'||reverse?-1:1;
  const candidates=controls(row).filter(control=>control.closest('td')===cell);
  const sameCell=candidates[candidates.indexOf(from)+direction];
  if(sameCell&&sameCell!==from&&cell.contains(from)&&candidates.includes(from))return sameCell;
  const ordered=controls(row).filter(control=>{
    const index=control.closest<HTMLTableCellElement>('td')?.cellIndex??-1;
    return direction>0?index>cell.cellIndex:index<cell.cellIndex;
  });
  const next=direction>0?ordered[0]:ordered[ordered.length-1];
  if(next||key!=='Tab')return next??null;
  for(let index=rows.indexOf(row)+direction;index>=0&&index<rows.length;index+=direction){
    const items=controls(rows[index]);
    const candidate=direction>0?items[0]:items[items.length-1];
    if(candidate)return candidate;
  }
  return null;
}

function replaceInitialText(control:HTMLElement,text:string) {
  const cell=control.closest('td');
  requestAnimationFrame(()=>{
    const input=cell?.querySelector<HTMLInputElement|HTMLTextAreaElement>(
      'form.tt-cell-editor :is(textarea,input:not([type]),input[type="text"],input[type="email"]):not(:disabled):not([readonly])');
    if(!input||input!==document.activeElement||input.closest('.tm-person-picker-panel'))return;
    const prototype=input instanceof HTMLInputElement?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value')?.set?.call(input,text);
    if(input.selectionStart!==null)input.setSelectionRange(text.length,text.length);
    input.dispatchEvent(new InputEvent('input',{bubbles:true,data:text,inputType:'insertReplacementText'}));
  });
}

export function useTableEditing(preview:PreviewEvents) {
  const selected=useRef<HTMLElement|null>(null);
  const composing=useRef<EventTarget|null>(null);
  const pending=useRef<{form:HTMLFormElement;cancel:()=>void}|null>(null);
  useEffect(()=>()=>pending.current?.cancel(),[]);
  useEffect(observeTableEditorFocus,[]);

  const select=(control:HTMLElement,focus=false)=>{
    if(!control.isConnected)return;
    delete selected.current?.dataset.tableSelected;
    control.dataset.tableSelected='';
    selected.current=control;
    if(focus)control.focus({preventScroll:true});
  };

  // Validation or failed persistence leaves the editor mounted. Move only after it closes.
  const submitThen=(form:HTMLFormElement,finish:()=>void,restoreFocus=false)=>{
    if(composing.current===document.activeElement||pending.current||!form.isConnected)return;
    const parent=form.closest('table');
    if(!parent||!form.reportValidity())return;
    const focusBefore=document.activeElement;
    const observer=new MutationObserver(()=>{
      if(form.isConnected){
        if(form.querySelector('.tt-row-save-state.is-error,.dispatch-execution-error'))cancel();
        return;
      }
      cancel();
      requestAnimationFrame(()=>{
        if(!parent.isConnected||document.querySelector('[data-preserve-table-draft]'))return;
        if(restoreFocus&&document.activeElement!==document.body&&document.activeElement!==focusBefore)return;
        finish();
      });
    });
    const cancel=()=>{
      window.clearTimeout(timeout);
      observer.disconnect();
      if(pending.current?.form===form)pending.current=null;
    };
    const timeout=window.setTimeout(cancel,30000);
    pending.current={form,cancel};
    observer.observe(parent,{childList:true,subtree:true});
    form.requestSubmit();
  };

  const onPointerDownCapture=(event:PointerEvent<HTMLElement>)=>{
    if(event.button!==0||!event.isPrimary)return;
    const control=editable(event.target,true);
    const form=control?.closest('table')?.querySelector<HTMLFormElement>(cellEditorSelector);
    if(form&&(form.contains(document.activeElement)||pending.current?.form===form))event.preventDefault();
  };
  const onClickCapture=(event:MouseEvent<HTMLElement>)=>{
    const control=editable(event.target,true);
    if(!control||event.detail===0||(event.target instanceof Element&&event.target.closest('[draggable="true"]'))){
      preview.onClickCapture(event);
      return;
    }
    const form=control.closest('table')?.querySelector<HTMLFormElement>(cellEditorSelector);
    if(form){
      event.preventDefault();event.stopPropagation();
      submitThen(form,()=>{
        if(editable(control)){select(control,true);openCell(control);}
      },true);
      return;
    }
    preview.onClickCapture(event);
    if(event.isPropagationStopped()||!editable(control))return;
    select(control,true);
    if(control.matches('button'))return;
    event.preventDefault();event.stopPropagation();
    if(control.hasAttribute('data-table-edit-immediate'))openCell(control);
  };
  const onDoubleClickCapture=(event:MouseEvent<HTMLElement>)=>{
    const control=editable(event.target);
    preview.onDoubleClickCapture(event);
    if(!control||!event.isTrusted||control.closest('table')?.querySelector(cellEditorSelector))return;
    event.preventDefault();event.stopPropagation();
    openCell(control);
  };
  const onKeyDownCapture=(event:KeyboardEvent<HTMLElement>)=>{
    preview.onKeyDownCapture(event);
    if(event.isPropagationStopped()||event.nativeEvent.isComposing||event.keyCode===229||composing.current===event.target||
      !(event.target instanceof HTMLElement))return;
    const {target,key,shiftKey,ctrlKey,metaKey,altKey}=event;
    const form=target.closest<HTMLFormElement>(cellEditorSelector);
    if(target instanceof HTMLTextAreaElement&&key==='Enter'&&(ctrlKey||metaKey)&&!altKey){
      const submitForm=form??target.form;
      if(submitForm&&(form||target.closest('.tt-draft-row,.tt-draft-details'))){
        event.preventDefault();event.stopPropagation();submitForm.requestSubmit();return;
      }
    }
    if(form){
      if(key==='Escape'){pending.current?.cancel();return;}
      if(target.closest('[popover]:popover-open,[role="combobox"],[role="listbox"],.ant-select')||
        form.querySelector('[popover]:popover-open,[role="listbox"]:not([hidden])'))return;
      const tab=key==='Tab'&&!ctrlKey&&!metaKey&&!altKey;
      const enter=key==='Enter'&&!altKey&&
        (target instanceof HTMLInputElement&&target.type!=='checkbox'||
          (ctrlKey||metaKey)&&target instanceof HTMLTextAreaElement);
      if(!tab&&!enter)return;
      if(tab&&target!==form&&form.contains(target)){
        const items=Array.from(form.querySelectorAll<HTMLElement>('input:not([type=hidden]):not(:disabled),textarea:not(:disabled),select:not(:disabled),button:not(:disabled)')).filter(item=>item.getClientRects().length>0);
        const index=items.indexOf(target);
        if(index>=0&&items[index+(shiftKey?-1:1)])return;
      }
      const cell=form.closest('td');
      if(!cell||!navigationTarget(cell,key,shiftKey))return;
      event.preventDefault();event.stopPropagation();
      submitThen(form,()=>{
        const next=navigationTarget(cell,key,shiftKey);
        if(next&&editable(next))select(next,true);
      },true);
      return;
    }
    const control=editable(target);
    if(!control||control!==target||target instanceof HTMLButtonElement)return;
    if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(key)&&!ctrlKey&&!metaKey&&!altKey){
      const next=navigationTarget(control,key,false);
      if(next&&editable(next)){event.preventDefault();event.stopPropagation();select(next,true);}
      return;
    }
    if(key.length===1&&key!==' '&&!ctrlKey&&!metaKey&&!altKey&&control.matches('[data-table-text-input]')){
      event.preventDefault();event.stopPropagation();
      openCell(control);replaceInitialText(control,key);
    }
  };
  return {
    onClickCapture,onDoubleClickCapture,onPointerDownCapture,onKeyDownCapture,
    onFocusCapture:(event:FocusEvent<HTMLElement>)=>{const control=editable(event.target);if(control)select(control);},
    onCompositionStartCapture:(event:CompositionEvent<HTMLElement>)=>{composing.current=event.target;},
    onCompositionEndCapture:(event:CompositionEvent<HTMLElement>)=>{if(composing.current===event.target)composing.current=null;},
  };
}
