import {useId,useLayoutEffect,useRef,useState} from "react";
import {CalendarDays,ChevronLeft,ChevronRight} from "lucide-react";
import "./date-range-input.css";

type DateRange = {startDate:string;dueDate:string};
type Props = DateRange & {
  label:string;
  onChange:(range:DateRange)=>void;
  autoOpen?:boolean;
  disabled?:boolean;
  singleDate?:boolean;
};

const weekdays = ["一","二","三","四","五","六","日"];
const monthOf = (date:string) => date.slice(0,7)+"-01";
const dateLabel = (date:string) => date.split("-").map(Number).join("/");
const shanghaiToday = () => new Date().toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"});

function shiftMonth(month:string,offset:number) {
  const date = new Date(month);
  date.setUTCMonth(date.getUTCMonth()+offset);
  return date.toISOString().slice(0,10);
}

export default function DateRangeInput({startDate,dueDate,label,onChange,autoOpen=false,disabled=false,singleDate=false}:Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const today = shanghaiToday();
  const initialDate = startDate || dueDate || today;
  const [open,setOpen] = useState(autoOpen);
  const [month,setMonth] = useState(() => monthOf(initialDate));
  const [pending,setPending] = useState("");
  const monthDate = new Date(month);
  const firstWeekday = (monthDate.getUTCDay()+6)%7;
  const lastDate = new Date(month);
  lastDate.setUTCMonth(lastDate.getUTCMonth()+1,0);
  const monthTitle = `${monthDate.getUTCFullYear()}年${monthDate.getUTCMonth()+1}月`;
  const summary = singleDate ? dueDate ? dateLabel(dueDate) : "选择日期"
    : startDate && dueDate ? `${dateLabel(startDate)} 至 ${dateLabel(dueDate)}`
    : startDate ? `开始 ${dateLabel(startDate)}` : dueDate ? `结束 ${dateLabel(dueDate)}` : "选择日期";

  useLayoutEffect(() => {
    const popup = panel.current;
    const button = trigger.current;
    if (!open || disabled || !popup || !button) return;
    const position = () => {
      const anchor = button.getBoundingClientRect();
      const margin = 8;
      const left = Math.min(Math.max(margin,anchor.left),Math.max(margin,window.innerWidth-popup.offsetWidth-margin));
      const below = anchor.bottom+4;
      const above = anchor.top-popup.offsetHeight-4;
      const top = below+popup.offsetHeight <= window.innerHeight-margin ? below : Math.max(margin,above);
      popup.style.left = `${left}px`;
      popup.style.top = `${top}px`;
    };
    const closeOutside = (event:PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        setPending("");
        setOpen(false);
      }
    };
    // The top layer escapes the table's overflow while keeping focus inside the inline editor.
    button.focus({preventScroll:true});
    popup.showPopover();
    position();
    (popup.querySelector<HTMLButtonElement>("[data-initial-focus]") || button).focus({preventScroll:true});
    const resize = new ResizeObserver(position);
    resize.observe(popup);
    window.addEventListener("scroll",position,true);
    window.addEventListener("resize",position);
    document.addEventListener("pointerdown",closeOutside,true);
    return () => {
      resize.disconnect();
      window.removeEventListener("scroll",position,true);
      window.removeEventListener("resize",position);
      document.removeEventListener("pointerdown",closeOutside,true);
      popup.hidePopover();
    };
  },[open,disabled]);

  const close = () => {
    trigger.current?.focus({preventScroll:true});
    setPending("");
    setOpen(false);
  };
  const complete = (range:DateRange) => {
    onChange(range);
    close();
  };
  const pick = (date:string) => {
    if (singleDate) complete({startDate:"",dueDate:date});
    else if (!pending) setPending(date);
    else if (pending <= date) complete({startDate:pending,dueDate:date});
    else complete({startDate:date,dueDate:pending});
  };

  return <div ref={root} className="tm-date-range" onBlur={event => {
    if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
      setPending("");
      setOpen(false);
    }
  }} onKeyDown={event=>{
    if(event.key==='Escape'&&open){
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <button ref={trigger} className="tm-date-range-trigger tm-input" type="button" disabled={disabled}
      aria-label={label} aria-haspopup="dialog" aria-expanded={open && !disabled} aria-controls={id} title={summary}
      onClick={() => {
        if (open) close();
        else {
          setMonth(monthOf(initialDate));
          setOpen(true);
        }
      }}>
      <CalendarDays size={14} aria-hidden="true"/><span>{summary}</span>
    </button>
    <div ref={panel} id={id} className="tm-date-range-panel" popover="manual" role="dialog" aria-label={label}
      onMouseDown={event => { if (!(event.target as Element).closest("button")) event.preventDefault(); }}>
      <div className="tm-date-range-header">
        <button type="button" className="tm-date-range-nav" aria-label="上个月" disabled={month==="0000-01-01"} onClick={() => setMonth(current => shiftMonth(current,-1))}><ChevronLeft size={17}/></button>
        <strong aria-live="polite">{monthTitle}</strong>
        <button type="button" className="tm-date-range-nav" aria-label="下个月" disabled={month==="9999-12-01"} onClick={() => setMonth(current => shiftMonth(current,1))}><ChevronRight size={17}/></button>
      </div>
      <div className="tm-date-range-calendar">
        {weekdays.map(day => <span key={day} className="tm-date-range-weekday" aria-hidden="true">{day}</span>)}
        {Array.from({length:firstWeekday},(_,index) => <span key={index} aria-hidden="true"/>)}
        {Array.from({length:lastDate.getUTCDate()},(_,index) => {
          const day = index+1;
          const date = month.slice(0,7)+"-"+String(day).padStart(2,"0");
          const selected = pending ? date===pending : date===startDate || date===dueDate;
          const inRange = !pending && date>startDate && !!startDate && date<dueDate;
          return <button key={date} type="button" className={`tm-date-range-day${inRange?" is-in-range":""}`}
            data-date={date} data-initial-focus={date===initialDate || undefined} aria-label={dateLabel(date)}
            aria-pressed={selected} aria-current={date===today?"date":undefined} onClick={() => pick(date)}>{day}</button>;
        })}
      </div>
      <div className="tm-date-range-footer">
        <span aria-live="polite">{singleDate ? "选择截止日期" : pending ? `${dateLabel(pending)} · 再选一天` : "点选两个日期设定起止"}</span>
        {pending && <div className="tm-date-range-actions">
          <button type="button" onClick={() => complete({startDate:pending,dueDate:""})}>仅设开始</button>
          <button type="button" onClick={() => complete({startDate:"",dueDate:pending})}>仅设结束</button>
        </div>}
        {!pending && (startDate || dueDate) && <button type="button" onClick={() => complete({startDate:"",dueDate:""})}>清除日期</button>}
      </div>
    </div>
  </div>;
}
