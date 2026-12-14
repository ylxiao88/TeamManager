import {useId,useLayoutEffect,useRef,useState} from 'react';
import {Check,ChevronDown,Search} from 'lucide-react';
import type {Person} from './model';
import './person-picker.css';

type Props={people:Person[];label:string;disabled?:boolean;autoOpen?:boolean;placeholder?:string;lockedPerson?:{id:string;reason:string}}&(
  {multiple:true;value:string[];onChange:(ids:string[])=>void}
  |{multiple?:false;value:string;onChange:(id:string)=>void;required?:boolean}
);

function optionLabel(person:Person){
  return person.name+(person.deletedAt?'（已删除）':person.active?'':'（已停用）');
}

export default function PersonPicker(props:Props){
  const {people,label,disabled,autoOpen=false,placeholder='选择负责人',lockedPerson}=props;
  const id=useId();
  const root=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const panel=useRef<HTMLDivElement>(null);
  const search=useRef<HTMLInputElement>(null);
  const [open,setOpen]=useState(autoOpen);
  const [query,setQuery]=useState('');
  const selected=props.multiple?props.value:props.value?[props.value]:[];
  const available=people.filter(person=>!person.deletedAt||selected.includes(person.id));
  const matched=available.filter(person=>`${person.name} ${person.department||''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const names=selected.map(id=>people.find(person=>person.id===id)).filter((person):person is Person=>!!person).map(optionLabel);
  const unknown=names.length!==selected.length;
  const summary=names.length?names.join('、')+(unknown?'、失效人员':''):unknown?'失效人员':placeholder;

  useLayoutEffect(()=>{
    const popup=panel.current,button=trigger.current;
    if(!open||disabled||!popup||!button)return;
    const position=()=>{
      const anchor=button.getBoundingClientRect();
      const left=Math.min(Math.max(8,anchor.left),Math.max(8,window.innerWidth-popup.offsetWidth-8));
      const below=anchor.bottom+4;
      const top=below+popup.offsetHeight<=window.innerHeight-8?below:Math.max(8,anchor.top-popup.offsetHeight-4);
      popup.style.left=`${left}px`;
      popup.style.top=`${top}px`;
    };
    const closeOutside=(event:PointerEvent)=>{
      if(!root.current?.contains(event.target as Node))setOpen(false);
    };
    // A native popover escapes scrolling table cells while focus stays in the editor's DOM.
    button.focus({preventScroll:true});
    popup.showPopover();
    position();
    search.current?.focus({preventScroll:true});
    const resize=new ResizeObserver(position);
    resize.observe(popup);
    window.addEventListener('scroll',position,true);
    window.addEventListener('resize',position);
    document.addEventListener('pointerdown',closeOutside,true);
    return ()=>{
      resize.disconnect();
      window.removeEventListener('scroll',position,true);
      window.removeEventListener('resize',position);
      document.removeEventListener('pointerdown',closeOutside,true);
      popup.hidePopover();
    };
  },[open,disabled]);

  const close=()=>{trigger.current?.focus({preventScroll:true});setOpen(false);};
  const pick=(id:string)=>{
    if(id===lockedPerson?.id)return;
    if(props.multiple){
      props.onChange(selected.includes(id)?selected.filter(personId=>personId!==id):[...selected,id]);
    }else{
      props.onChange(id);
      close();
    }
  };

  return <div className="tm-person-picker" ref={root} onBlur={event=>{
    if(event.relatedTarget&&!event.currentTarget.contains(event.relatedTarget as Node))setOpen(false);
  }} onKeyDown={event=>{
    if(event.key==='Escape'&&open&&!event.nativeEvent.isComposing){
      // Let the enclosing table cancel its draft before a blur can commit it.
      if(event.currentTarget.closest('.tt-cell-editor')&&!event.currentTarget.closest('.tt-draft-row'))return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <button className="tm-input tm-person-picker-trigger" ref={trigger} type="button" disabled={disabled}
      aria-label={label} aria-haspopup="dialog" aria-expanded={open&&!disabled} aria-controls={id}
      title={summary} value={props.multiple?undefined:props.value} onClick={()=>{
        if(open)close();
        else{setQuery('');setOpen(true);}
      }}>
      <span>{summary}</span><ChevronDown size={13} aria-hidden="true"/>
    </button>
    <div className="tm-person-picker-panel" ref={panel} id={id} popover="manual" role="dialog" aria-label={`${label}名单`}>
      <div className="tm-person-picker-search">
        <Search size={14} aria-hidden="true"/>
        <input ref={search} type="search" aria-label="搜索人员" placeholder="搜索姓名或部门" value={query}
          onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{
            if(event.key==='Enter'&&!event.ctrlKey&&!event.metaKey){
              event.preventDefault();event.stopPropagation();
              if(!event.nativeEvent.isComposing&&event.keyCode!==229&&query.trim()&&matched.length===1)pick(matched[0].id);
            }
          }}/>
      </div>
      <div className="tm-person-picker-options" role="listbox" aria-label="人员" aria-multiselectable={props.multiple||undefined}>
        {!props.multiple&&!props.required&&!query.trim()&&<button type="button" role="option" aria-selected={!selected.length} onClick={()=>pick('')}>
          <span>不指定负责人</span>{!selected.length&&<Check size={14} aria-hidden="true"/>}
        </button>}
        {matched.map(person=><button type="button" role="option" key={person.id} value={person.id} disabled={person.id===lockedPerson?.id}
          aria-selected={selected.includes(person.id)} onClick={()=>pick(person.id)}>
          <span>{optionLabel(person)}{person.id===lockedPerson?.id&&<small>{lockedPerson.reason}</small>}{person.department&&<small>{person.department}</small>}</span>
          {selected.includes(person.id)&&<Check size={14} aria-hidden="true"/>}
        </button>)}
      </div>
      {!matched.length&&<div className="tm-person-picker-empty">没有匹配的人员</div>}
      {props.multiple&&unknown&&<button type="button" className="tm-button" onClick={()=>props.onChange(selected.filter(id=>people.some(person=>person.id===id)))}>移除失效选择</button>}
    </div>
  </div>;
}
