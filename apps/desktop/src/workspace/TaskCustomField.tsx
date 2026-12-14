import {TaskTextArea} from './TaskReferenceText';
import {useLayoutEffect,useRef} from 'react';
import DateRangeInput from './DateRangeInput';
import MarketRating from './MarketRating';
import {CellText} from './TableTextPreview';
import {BooleanDisplay,DateDisplay,NumberDisplay,RelationDisplay} from './TableDisplay';
import type {TaskRelationResolver,TaskCustomColumn,TaskCustomValue} from './task-custom-fields';

type FieldProps={column:TaskCustomColumn;resolveRelation:TaskRelationResolver;value:TaskCustomValue};

export function TaskCustomFieldValue({column,resolveRelation,value}:FieldProps){
  if(value===null)return null;
  const config=column.config;
  if(config.kind==='select'&&typeof value==='string')return <span className="tm-cell-option-tag" data-tone={Math.max(0,config.options.indexOf(value))%5} title={value}>{value}</span>;
  if(config.kind==='progress'&&typeof value==='number')return <NumberDisplay value={value}><div className="tt-custom-progress">
    <progress value={value} max={100} aria-label={config.title}/><span>{value}%</span>
  </div></NumberDisplay>;
  if(config.kind==='stars'&&typeof value==='number')return <NumberDisplay value={value}><span className="tt-custom-stars" aria-label={`${value}星`}>{'★'.repeat(value)}{'☆'.repeat(5-value)}</span></NumberDisplay>;
  if(config.kind==='number'&&typeof value==='number')return <NumberDisplay value={value} decimals={config.decimals}><CellText text={new Intl.NumberFormat('zh-CN',{
    ...(config.format==='money'?{style:'currency',currency:'CNY'}:{}),
    minimumFractionDigits:config.decimals,maximumFractionDigits:config.decimals,
  }).format(value)}/></NumberDisplay>;
  if(config.kind==='checkbox'&&typeof value==='boolean')return <BooleanDisplay value={value}><CellText text={value?'已勾选':'未勾选'}/></BooleanDisplay>;
  if(config.kind==='date'&&typeof value==='string')return <DateDisplay value={value}/>;
  if(config.kind==='date_range'&&typeof value==='object'&&!Array.isArray(value))return <DateDisplay value={value.dueDate} start={value.startDate}/>;
  if(config.kind==='relation'&&Array.isArray(value)){
    const names=resolveRelation(config.target);
    return <RelationDisplay names={value.map(id=>names.get(id)?.label||'记录不可用')}/>;
  }
  return <CellText text={typeof value==='string'?value:String(value)}/>;
}

export function TaskCustomFieldEditor({column,resolveRelation,value,form,disabled=false,autoFocus=false,onChange}:FieldProps&{
  form?:string;disabled?:boolean;autoFocus?:boolean;onChange:(value:TaskCustomValue)=>void;
}){
  const config=column.config;
  const root=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(autoFocus&&root.current&&!root.current.contains(document.activeElement)){
      root.current.querySelector<HTMLElement>('input:not(:disabled),select:not(:disabled),textarea:not(:disabled),button:not(:disabled)')?.focus();
    }
  },[autoFocus]);
  const controls={form,disabled,'aria-label':config.title};
  const cleared=<button type="button" className="tm-button tt-clear-value" disabled={disabled||value===null} aria-label={`清空${config.title}`} onClick={()=>onChange(null)}>清空</button>;
  const editor=()=>{
    switch(config.kind){
      case 'text':
        return <TaskTextArea {...controls} className="tm-textarea" maxLength={5000} rows={3} value={typeof value==='string'?value:''} onValueChange={value=>onChange(value||null)}/>;
      case 'progress':
        return <><input {...controls} type="range" min={0} max={100} value={typeof value==='number'?value:0}
          onChange={event=>onChange(event.currentTarget.valueAsNumber)}
          onPointerUp={event=>{if(value===null)onChange(event.currentTarget.valueAsNumber);}}
          onKeyUp={event=>{if(value===null&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key))onChange(event.currentTarget.valueAsNumber);}}/>
          <output>{value===null?'—':`${value}%`}</output>{cleared}</>;
      case 'stars':
        return <><MarketRating value={typeof value==='number'?value:0} label={config.title} disabled={disabled} onChange={onChange}/>{cleared}</>;
      case 'date':
        return <input {...controls} className="tm-input" type="date" value={typeof value==='string'?value:''} onChange={event=>onChange(event.target.value||null)}/>;
      case 'select':
        return <select {...controls} className="tm-select" value={typeof value==='string'?value:''} onChange={event=>onChange(event.target.value||null)}>
          <option value="">未设置</option>{config.options.map(option=><option key={option} value={option}>{option}</option>)}
        </select>;
      case 'number':
        return <input key={column.id} {...controls} className="tm-input" type="number" inputMode="decimal" step={10**(-config.decimals)}
          defaultValue={typeof value==='number'?value:''} onChange={event=>{
            const input=event.currentTarget;
            if(input.validity.badInput)return;
            if(!input.value)onChange(null);
            else if(Number.isFinite(input.valueAsNumber))onChange(input.valueAsNumber);
          }}/>;
      case 'date_range': {
        const range=value&&typeof value==='object'&&!Array.isArray(value)?value:{startDate:'',dueDate:''};
        return <DateRangeInput label={config.title} {...range} disabled={disabled} autoOpen={autoFocus}
          onChange={next=>onChange(next.startDate||next.dueDate?next:null)}/>;
      }
      case 'relation': {
        const selected=Array.isArray(value)?value:[];
        const choices=[...resolveRelation(config.target).values()].filter(option=>!option.unavailable||selected.includes(option.id));
        return <><select {...controls} className="tm-select" multiple={config.multiple} value={config.multiple?selected:selected[0]||''} onChange={event=>{
          const ids=Array.from(event.currentTarget.selectedOptions).map(option=>option.value).filter(Boolean);
          onChange(ids.length?ids:null);
        }}>
          {!config.multiple&&<option value="">未设置</option>}
          {choices.map(choice=><option key={choice.id} value={choice.id}>{choice.label}{choice.unavailable?'（原关联）':''}</option>)}
        </select>{config.multiple&&cleared}</>;
      }
      case 'checkbox':
        return <select {...controls} className="tm-select" value={value===null?'':value?'checked':'unchecked'}
          onChange={event=>onChange(event.target.value===''?null:event.target.value==='checked')}>
          <option value="">未设置</option><option value="checked">已勾选</option><option value="unchecked">未勾选</option>
        </select>;
    }
  };
  return <div className="tt-custom-editor" ref={root}>{editor()}</div>;
}
