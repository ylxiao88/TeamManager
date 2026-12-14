import {createContext,useContext,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {CellText,cellValue} from './TableTextPreview';
import {formatDateTimeValue,formatDateValue,formatNumberValue,type ColumnDisplay} from './table-display';

const DisplayContext=createContext<ColumnDisplay|undefined>(undefined);
export const useTableDisplay=()=>useContext(DisplayContext);

export function ColumnContent({format,children}:{format?:ColumnDisplay;children:ReactNode}){
  const styled=format==='tag'||format==='text'||format==='list'||format==='mono';
  return <DisplayContext.Provider value={format}>{styled
    ?<div className={`tm-column-display-${format}`}>{children}</div>
    :children}</DisplayContext.Provider>;
}

export function NumberDisplay({value,unit,decimals,children}:{
  value:number|null|undefined;unit?:string;decimals?:number;children?:ReactNode;
}){
  const format=useTableDisplay();
  if(value==null)return null;
  if(!format&&children!==undefined)return cellValue(children);
  const text=formatNumberValue(value,format??'number',{unit,decimals});
  if(format==='bar')return <div className="tt-auto-progress">
    <progress className="tm-format-meter" max={100} value={value} aria-label="进度"/><span>{text}</span>
  </div>;
  if(format==='stars'){
    const filled=Math.max(0,Math.min(5,Math.trunc(value)));
    return <span className="tt-custom-stars" aria-label={`${value}星`}>{'★'.repeat(filled)}{'☆'.repeat(5-filled)}</span>;
  }
  return <CellText text={text}/>;
}

export function DateDisplay({value,start,relative,children}:{value?:string|null;start?:string|null;relative?:ReactNode;children?:ReactNode}){
  const format=useTableDisplay();
  if(!format&&children!==undefined)return cellValue(children);
  if(format==='relative')return cellValue(relative??children??null);
  const date=value??'';
  const text=format==='range'||!format&&start!==undefined?[formatDateValue(start??''),formatDateValue(date)].filter(Boolean).join(' – ')
    :format==='dateTime'?formatDateTimeValue(date):formatDateValue(date||(!format?start??'':''));
  return text?<CellText text={text}/>:null;
}

export function RelationDisplay({names}:{names:readonly string[]}){
  const format=useTableDisplay();
  const joined=names.filter(Boolean).join('、');
  if(!joined)return null;
  return <CellText text={joined}>{format==='tag'?names.filter(Boolean).map((name,index)=>
    <span key={index} className="tm-format-relation-tag">{name}</span>):undefined}</CellText>;
}

export function BooleanDisplay({value,children}:{value:boolean|null|undefined;children?:ReactNode}){
  const format=useTableDisplay();
  if(value==null)return null;
  if(!format&&children!==undefined)return cellValue(children);
  const text=value?'是':'否';
  return format==='icon'?<span role="img" aria-label={text} title={text} className="tm-format-boolean">{value?'✓':'✕'}</span>:<CellText text={text}/>;
}

export function IdentifierDisplay({format,children}:{format?:ColumnDisplay;children:ReactNode}){
  return format?<span className={`tm-identifier-${format}`}>{children}</span>:children;
}

export function AdjustableNumberDisplay({value,label,editable,editing=false,children}:{
  value:number;label:string;editable:boolean;editing?:boolean;children:ReactNode;
}){
  const format=useTableDisplay();
  const [open,setOpen]=useState(false);
  const target=useRef<HTMLDivElement>(null);
  const lastInput=useRef({editing,value});
  const alternate=format==='number'||format==='percent';
  useLayoutEffect(()=>{
    if(open&&alternate)target.current?.querySelector<HTMLElement>('button:not(:disabled),[role=slider][tabindex="0"],input:not(:disabled)')?.focus();
  },[open,alternate]);
  useLayoutEffect(()=>{
    const previous=lastInput.current;
    lastInput.current={editing,value};
    if(!editing&&(previous.editing||previous.value!==value))setOpen(false);
  },[editing,value]);
  if(!alternate)return children;
  const number=formatNumberValue(value,format);
  if(open||editing)return <div ref={target} onKeyDown={event=>{if(event.key==='Escape')setOpen(false);}}
    onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))setOpen(false);}}>{children}</div>;
  return editable?<button className="tm-format-number-button" type="button" aria-label={label} onClick={()=>setOpen(true)}>{number}</button>:<CellText text={number}/>;
}
