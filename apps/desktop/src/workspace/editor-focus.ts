export function workLocatorIsOpen() {
  return !!document.querySelector('[data-preserve-table-draft]');
}

let composing:Node|null=null;

export function observeDraftComposition(){
  const start=(event:Event)=>{if(event.target instanceof Node)composing=event.target;};
  const end=(event:Event)=>{if(event.target===composing)composing=null;};
  document.addEventListener('compositionstart',start,true);
  document.addEventListener('compositionend',end,true);
  return ()=>{
    document.removeEventListener('compositionstart',start,true);
    document.removeEventListener('compositionend',end,true);
    composing=null;
  };
}

export function draftComposing(contains:(node:Node)=>boolean){
  return !!composing&&composing.isConnected&&contains(composing);
}

const address='[data-cell-table][data-cell-row][data-cell-field]';
const editable='input:not([type="hidden"]),textarea,select,[role="slider"],[role="combobox"]';
const tuple=(cell:HTMLElement)=>[cell.dataset.cellTable,cell.dataset.cellRow,cell.dataset.cellField,cell.dataset.cellChild];
const anchoredEditor=(input:HTMLElement)=>{
  const cell=input.closest<HTMLElement>(address);
  return cell&&(input.closest('.tt-cell-editor')||cell.hasAttribute('data-cell-editing'))?cell:null;
};

export function observeTableEditorFocus(){
  let saved:{input:HTMLElement;cell:HTMLElement;label:string|null;start:number|null;end:number|null;direction:'forward'|'backward'|'none'|null;
    scroll:{node:HTMLElement;top:number;left:number}[]}|null=null;
  const remember=()=>{
    const input=document.activeElement;
    if(!(input instanceof HTMLElement)||!input.matches(editable))return;
    const cell=anchoredEditor(input);
    if(!cell)return;
    if(saved&&!saved.input.isConnected&&saved.input!==input&&slotMatches(cell,saved.cell))return;
    const text=input instanceof HTMLInputElement||input instanceof HTMLTextAreaElement?input:null;
    const scroll=[];
    for(let node=cell.parentElement;node;node=node.parentElement)if(node.matches('.tm-tablewrap,.tm-main,.tm-content')){
      scroll.push({node,top:node.scrollTop,left:node.scrollLeft});
    }
    saved={input,cell,label:input.getAttribute('aria-label'),start:text?.selectionStart??null,end:text?.selectionEnd??null,
      direction:text?.selectionDirection??null,scroll};
  };
  const slotMatches=(left:HTMLElement,right:HTMLElement)=>tuple(left).every((value,index)=>value===tuple(right)[index]);
  const observer=new MutationObserver(records=>{
    const state=saved;
    if(!state||!records.some(record=>Array.from(record.removedNodes).some(node=>node===state.input||node.contains(state.input))))return;
    if(workLocatorIsOpen()||draftComposing(node=>node===state.input))return;
    const focused=document.activeElement;
    if(focused instanceof HTMLElement&&focused!==document.body&&focused!==state.input){
      const current=anchoredEditor(focused);
      if(!current||!slotMatches(current,state.cell))return;
    }
    const candidates=state.input.isConnected?[state.input]:Array.from(document.querySelectorAll<HTMLElement>(address))
      .filter(cell=>slotMatches(cell,state.cell)).flatMap(cell=>Array.from(cell.querySelectorAll<HTMLElement>(editable)))
      .filter(input=>anchoredEditor(input)&&input.getClientRects().length&&!input.matches(':disabled'));
    const next=candidates.find(input=>input.getAttribute('aria-label')===state.label)??candidates[0];
    if(!next)return;
    next.focus({preventScroll:true});
    if((next instanceof HTMLInputElement||next instanceof HTMLTextAreaElement)&&state.start!==null&&state.end!==null&&next.selectionStart!==null){
      next.setSelectionRange(state.start,state.end,state.direction??'none');
    }
    for(const {node,top,left} of state.scroll)if(node.isConnected){node.scrollTop=top;node.scrollLeft=left;}
    saved=null;
    remember();
  });
  const events=['focusin','selectionchange','input','select','scroll'];
  for(const event of events)document.addEventListener(event,remember,true);
  observer.observe(document.body,{childList:true,subtree:true});
  return ()=>{
    observer.disconnect();
    for(const event of events)document.removeEventListener(event,remember,true);
  };
}
