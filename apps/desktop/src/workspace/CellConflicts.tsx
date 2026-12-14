import {useEffect,useState} from 'react';
import {createPortal} from 'react-dom';
import type {WorkspaceSyncEdit} from '../api/groupContent';

type Marker={anchor:HTMLElement;id:string};
export function CellConflicts({edits,open,enabled}:{edits?:WorkspaceSyncEdit[];open:()=>void;enabled:boolean}){
  const [markers,setMarkers]=useState<Marker[]>([]);
  useEffect(()=>{
    const pending=edits?.filter(e=>e.own!==false&&e.issue&&e.details?.fields.length);
    if(!pending?.length){setMarkers([]);return;}
    const update=()=>{
      const result:Marker[]=[];
      for(const anchor of document.querySelectorAll<HTMLElement>('[data-cell-table][data-cell-row][data-cell-field]')){
        const {cellTable,cellRow,cellField,cellChild}=anchor.dataset;
        if(anchor.closest('.tt-cell-editor,button,input,textarea'))continue;
        const edit=pending.find(e=>e.details?.fields.some(f=>{
          const key=f.path[f.path.length-1];
          return f.recordId===cellRow&&f.table===cellTable&&(key===cellField||cellField==='dates'&&['startDate','dueDate'].includes(key))
            &&(cellChild?'@'+cellChild===f.path[1]:f.path.length===1);
        }));
        if(edit)result.push({anchor,id:edit.id});
      }
      setMarkers(old=>old.length===result.length&&old.every((m,i)=>m.anchor===result[i].anchor&&m.id===result[i].id)?old:result);
    };
    update();
    const observer=new MutationObserver(update);
    observer.observe(document.body,{subtree:true,childList:true});
    return ()=>observer.disconnect();
  },[edits]);
  return markers.map(({anchor,id},index)=>createPortal(
    <button className="tm-button" type="button" style={{color:'#9c341e',padding:'1px 5px',fontSize:12}}
      disabled={!enabled} onMouseDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();open();}}>冲突待处理</button>,anchor,id+index));
}
