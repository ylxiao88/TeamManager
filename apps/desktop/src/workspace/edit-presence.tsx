import {useEffect,useState,type CSSProperties} from 'react';
import {createPortal} from 'react-dom';
import {invoke} from '@tauri-apps/api/core';

type Cell={table:string;record:string;field:string;child?:string};
type Editor={device:string;name:string;cell:Cell;remainingMs:number};
type Lease=Omit<Editor,'remainingMs'>&{expires:number};
type Badge={anchor:HTMLElement;key:string;editors:Lease[]};

const anchorSelector='[data-cell-table][data-cell-row][data-cell-field]';
const activeSelector='.tt-cell-editor,[data-cell-editing]';
const colors=['#285fba','#6f42ad','#ab355a','#087563','#835411','#126489'];
const badgeStyle:CSSProperties={
  display:'flex',alignItems:'center',flexWrap:'wrap',gap:'2px 6px',padding:'2px 3px',
  fontSize:'11px',lineHeight:1.25,fontWeight:600,pointerEvents:'none',maxWidth:'100%',
};

function readCell(anchor:HTMLElement|null):Cell|null {
  if(!anchor)return null;
  const {cellTable:table,cellRow:record,cellField:field,cellChild:child}=anchor.dataset;
  return table&&record&&field?{table,record,field,...(child?{child}:{})}:null;
}

function cellKey(cell:Cell|null){
  return cell?JSON.stringify([cell.table,cell.record,cell.field,cell.child??null]):'';
}

function activeCell():Cell|null {
  if(document.visibilityState==='hidden')return null;
  const active=document.activeElement?.closest(activeSelector);
  const focused=readCell(active?.closest<HTMLElement>(anchorSelector)??null);
  if(focused)return focused;
  for(const editor of document.querySelectorAll(activeSelector)){
    const cell=readCell(editor.closest<HTMLElement>(anchorSelector));
    if(cell)return cell;
  }
  return null;
}

function readBadges(leases:Lease[]):Badge[] {
  if(!leases.length)return [];
  const byCell=new Map<string,Lease[]>();
  for(const lease of leases){
    const key=cellKey(lease.cell);
    const same=byCell.get(key);
    if(same)same.push(lease);
    else byCell.set(key,[lease]);
  }
  const badges:Badge[]=[];
  const occurrences=new Map<string,number>();
  for(const anchor of document.querySelectorAll<HTMLElement>(anchorSelector)){
    const key=cellKey(readCell(anchor));
    const editors=byCell.get(key);
    const parent=anchor.parentElement?.closest<HTMLElement>(anchorSelector)??null;
    if(!editors||cellKey(readCell(parent))===key)continue;
    const index=occurrences.get(key)??0;
    occurrences.set(key,index+1);
    badges.push({anchor,key:`${key}:${index}`,editors});
  }
  return badges;
}

function sameBadges(a:Badge[],b:Badge[]){
  return a.length===b.length&&a.every((badge,index)=>{
    const next=b[index];
    return badge.anchor===next.anchor&&badge.editors.length===next.editors.length&&
      badge.editors.every((editor,i)=>editor.name===next.editors[i].name&&editor.device===next.editors[i].device);
  });
}

function color(device:string){
  let hash=0;
  for(const character of device)hash=(hash*31+character.charCodeAt(0))>>>0;
  return colors[hash%colors.length];
}

export function EditPresence({groupId}:{groupId?:string|null}){
  const [badges,setBadges]=useState<Badge[]>([]);
  useEffect(()=>{
    setBadges([]);
    if(!groupId)return;
    const group=groupId;
    let alive=true;
    let inFlight=false;
    let sentKey='';
    let releaseUntil=0;
    let expiry=0;
    let leases:Lease[]=[];

    const render=()=>{
      if(!alive)return;
      const now=performance.now();
      leases=leases.filter(lease=>lease.expires>now);
      const next=readBadges(leases);
      setBadges(current=>sameBadges(current,next)?current:next);
      window.clearTimeout(expiry);
      if(leases.length)expiry=window.setTimeout(render,Math.min(...leases.map(lease=>lease.expires-now))+1);
    };
    const exchange=async(force=false)=>{
      if(!alive||inFlight)return;
      const cell=activeCell();
      const key=cellKey(cell);
      if(!force&&sentKey===key)return;
      if(sentKey&&!key)releaseUntil=performance.now()+15000;
      sentKey=key;
      inFlight=true;
      try{
        const editors=await invoke<Editor[]>('edit_presence_exchange',{
          group,cell,update:!!key||releaseUntil>performance.now(),
        });
        if(!alive)return;
        const now=performance.now();
        leases=editors.filter(editor=>editor.remainingMs>0&&editor.remainingMs<=15000)
          .map(({remainingMs,...editor})=>({...editor,expires:now+remainingMs}));
        render();
      }catch{
        render();
      }finally{
        inFlight=false;
        if(alive&&sentKey!==cellKey(activeCell()))void exchange();
      }
    };
    const refresh=()=>{render();void exchange();};
    const observer=new MutationObserver(refresh);
    observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:[
      'class','data-cell-table','data-cell-row','data-cell-field','data-cell-child','data-cell-editing',
    ]});
    document.addEventListener('visibilitychange',refresh);
    const timer=window.setInterval(()=>void exchange(true),3000);
    void exchange(true);
    return ()=>{
      alive=false;
      observer.disconnect();
      document.removeEventListener('visibilitychange',refresh);
      window.clearInterval(timer);
      window.clearTimeout(expiry);
      if(sentKey||releaseUntil>performance.now())
        void invoke('edit_presence_exchange',{group,cell:null,update:true}).catch(()=>{});
    };
  },[groupId]);

  return <>{badges.map(({anchor,key,editors})=>createPortal(
    <span data-edit-presence style={badgeStyle} aria-label={`正在编辑：${editors.map(editor=>editor.name).join('、')}`}>
      {editors.map(editor=><span key={editor.device} style={{color:color(editor.device),minWidth:0,overflowWrap:'anywhere'}}>
        <span aria-hidden="true">● </span>{editor.name}正在编辑
      </span>)}
    </span>,anchor,key))}</>;
}
