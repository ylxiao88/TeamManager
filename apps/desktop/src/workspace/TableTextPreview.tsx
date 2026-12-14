import {useEffect,useLayoutEffect,useRef,useState,type MouseEvent,type KeyboardEvent,type ReactNode} from "react";
import {X} from "lucide-react";
import {TaskReferenceText} from './TaskReferenceText';
import "./table-presentation.css";

export function CellText({text,className="",children,readOnly=false}:{text:string;className?:string;children?:ReactNode;readOnly?:boolean}) {
  return <span className={`tm-cell-text ${className}`} data-preview-text={text} tabIndex={readOnly && text ? 0 : undefined}>
    {children ?? <TaskReferenceText text={text}/>}
  </span>;
}

export function cellValue(content:ReactNode) {
  return typeof content === "string" || typeof content === "number" ? <CellText text={String(content)}/> : content;
}

type Preview = {anchor:HTMLElement;text:string;heading:string;edit?:HTMLElement};

function findPreview(target:HTMLElement):Preview|null {
  if (!target.closest("tbody") || target.closest("button,input,textarea,select,a,.ant-select,.tt-cell-editor")) return null;
  const cell = target.closest("td");
  if (!cell) return null;
  const text = target.closest<HTMLElement>(".tm-cell-text") ??
    (target.closest(".tt-editable-cell") || cell).querySelector<HTMLElement>(".tm-cell-text");
  if (!text?.dataset.previewText || (text.scrollWidth<=text.clientWidth+1 && text.scrollHeight<=text.clientHeight+1)) return null;
  const heading = cell.closest("table")?.tHead?.rows[0]?.cells[(cell as HTMLTableCellElement).cellIndex]?.textContent?.trim();
  const edit=text.closest<HTMLElement>('[data-click-edit]')??undefined;
  return {anchor:text,text:text.dataset.previewText,heading:heading || "单元格全文",edit};
}

function usesTextPreview(target:HTMLElement){
  return !!target.closest('.tm-cell-text')&&!!target.closest('td:is([data-column-format=text],[data-column-format=tag])');
}

export function useTableTextPreview() {
  const timer = useRef<number|undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const [preview,setPreview] = useState<Preview|null>(null);
  const cancelClick = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current),[]);

  useLayoutEffect(() => {
    const popup = panel.current;
    if (!preview || !popup || !preview.anchor.isConnected) return;
    const close = () => setPreview(null);
    const outside = (event:PointerEvent) => {if (!popup.contains(event.target as Node)) close();};
    const scroll = (event:Event) => {if (!popup.contains(event.target as Node)) close();};
    popup.showPopover();
    const rect = preview.anchor.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin,Math.min(rect.left,window.innerWidth-popup.offsetWidth-margin));
    const below = rect.bottom+5;
    const top = below+popup.offsetHeight < window.innerHeight-margin ? below : Math.max(margin,rect.top-popup.offsetHeight-5);
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;
    popup.focus({preventScroll:true});
    document.addEventListener("pointerdown",outside,true);
    window.addEventListener("scroll",scroll,true);
    window.addEventListener("resize",close);
    return () => {
      document.removeEventListener("pointerdown",outside,true);
      window.removeEventListener("scroll",scroll,true);
      window.removeEventListener("resize",close);
      popup.hidePopover();
    };
  },[preview]);

  const dismiss = () => {
    (preview?.anchor.closest<HTMLElement>(".tt-editable-cell[tabindex]") ?? preview?.anchor)?.focus({preventScroll:true});
    setPreview(null);
  };
  const onClickCapture = (event:MouseEvent<HTMLElement>) => {
    if (panel.current?.contains(event.target as Node)) {
      if(event.target instanceof Element&&event.target.closest('.tm-task-reference'))setPreview(null);
      return;
    }
    cancelClick();
    if (event.detail!==1 || !(event.target instanceof HTMLElement)) return;
    const candidate = findPreview(event.target);
    if(candidate?.edit){
      if(!usesTextPreview(event.target))return;
      event.stopPropagation();
    }
    if (candidate) timer.current = window.setTimeout(() => {
      if (candidate.anchor.isConnected && !candidate.anchor.closest("tr")?.querySelector(".tt-cell-editor")) setPreview(candidate);
    },230);
  };
  const onDoubleClickCapture = (event:MouseEvent<HTMLElement>) => {
    cancelClick();
    setPreview(null);
    if(event.target instanceof HTMLElement&&usesTextPreview(event.target))findPreview(event.target)?.edit?.click();
  };
  const onKeyDownCapture = (event:KeyboardEvent<HTMLElement>) => {
    if (!(event.target instanceof HTMLElement) || (event.key!==" " && !(event.key==="Enter" && event.target.matches(".tm-cell-text[tabindex]")))) return;
    const candidate = findPreview(event.target);
    if (!candidate) return;
    event.preventDefault();
    event.stopPropagation();
    cancelClick();
    setPreview(candidate);
  };
  const popup = <div ref={panel} popover="manual" className="tm-cell-preview" tabIndex={-1}
    role="dialog" aria-label="查看单元格全文" onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();dismiss();}}}>
    {preview && <><div className="tm-cell-preview-header"><strong>{preview.heading}</strong>
      {preview.edit&&usesTextPreview(preview.anchor)&&<button type="button" className="tm-button" onClick={()=>{setPreview(null);preview.edit?.click();}}>编辑</button>}
      <button type="button" className="tm-iconbtn" aria-label="关闭全文" onClick={dismiss}><X size={15}/></button></div>
      <div className="tm-cell-preview-text"><TaskReferenceText text={preview.text}/></div></>}
  </div>;
  return {previewEvents:{onClickCapture,onDoubleClickCapture,onKeyDownCapture},popup};
}
