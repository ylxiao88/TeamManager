import {TASK_RISK_LEVELS,type TaskRiskLevel} from './model';

export const TASK_RISK_LABEL:Record<TaskRiskLevel,string> = {low:'低',medium:'中',high:'高'};
export const TASK_RISK_TONE:Record<TaskRiskLevel,string> = {low:'green',medium:'amber',high:'red'};

export default function TaskRiskSelect({value,onChange,label,autoFocus,form,disabled}:{
  value:TaskRiskLevel|null;
  onChange:(value:TaskRiskLevel|null)=>void;
  label:string;
  autoFocus?:boolean;
  form?:string;
  disabled?:boolean;
}) {
  return <select className="tm-select" aria-label={label} autoFocus={autoFocus} form={form} disabled={disabled}
    value={value??''} onChange={event=>{
      const level=TASK_RISK_LEVELS.find(id=>id===event.currentTarget.value);
      onChange(level??null);
    }}>
    <option value="">未设置</option>
    {TASK_RISK_LEVELS.map(id=><option key={id} value={id}>{TASK_RISK_LABEL[id]}</option>)}
  </select>;
}
