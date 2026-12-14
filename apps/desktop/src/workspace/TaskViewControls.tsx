import type {Person} from './model';
import {TASK_RISK_LEVELS} from './model';
import {TASK_RISK_LABEL} from './TaskRiskSelect';
import {emptyTaskFilters,hasTaskFilters,type SavedTaskView,type TaskFilters,type TaskViewLibrary} from './task-views';

export default function TaskViewControls({criteria,setCriteria,showAdvanced,people,canUseRisk,disabled,library,selected,openView,changeView,reset}:{
  criteria:TaskFilters;setCriteria:(criteria:TaskFilters)=>void;showAdvanced:boolean;people:Person[];canUseRisk:boolean;disabled:boolean;
  library:TaskViewLibrary;selected:string;openView:(view:SavedTaskView)=>void;
  changeView:(view:SavedTaskView,operation:'favorite'|'home'|'remove')=>void;reset:()=>void;
}){
  if(!showAdvanced&&!library.views.length)return null;
  const current=library.views.find(view=>view.id===selected);
  const field=<K extends keyof TaskFilters>(key:K,value:TaskFilters[K])=>setCriteria({...criteria,[key]:value});
  const input=(label:string,key:'from'|'to')=><label>{label}<input className="tm-input" type="date" value={criteria[key]} onChange={event=>field(key,event.target.value)}/></label>;
  return <div className="tm-task-views">
    {showAdvanced&&<details>
      <summary>{hasTaskFilters(criteria)?'组合筛选 · 已应用':'组合筛选'}</summary>
      <fieldset disabled={disabled} className="tm-task-filters">
        <label>任务人员<select className="tm-select" value={criteria.personId} onChange={event=>field('personId',event.target.value)}><option value="">全部人员</option><option value="@me">本人</option>{people.map(person=><option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
        <label>参与方式<select className="tm-select" value={criteria.involvement} onChange={event=>field('involvement',event.target.value as TaskFilters['involvement'])}><option value="either">负责或协作</option><option value="owner">负责</option><option value="collaborator">协作</option></select></label>
        <label>截止日期<select className="tm-select" value={criteria.due} onChange={event=>field('due',event.target.value as TaskFilters['due'])}><option value="any">不限</option><option value="week">本周</option><option value="overdue">逾期未完成</option><option value="range">指定区间</option></select></label>
        {criteria.due==='range'&&<>{input('区间起日','from')}{input('区间止日','to')}</>}
        {canUseRisk&&<label>风险等级<select className="tm-select" value={criteria.risk} onChange={event=>field('risk',event.target.value as TaskFilters['risk'])}><option value="any">不限</option><option value="unset">未填写</option>{TASK_RISK_LEVELS.map(level=><option key={level} value={level}>{TASK_RISK_LABEL[level]}</option>)}</select></label>}
        <label>里程碑<select className="tm-select" value={criteria.milestone} onChange={event=>field('milestone',event.target.value as TaskFilters['milestone'])}><option value="any">不限</option><option value="yes">只看里程碑</option><option value="no">普通任务</option></select></label>
        <button type="button" className="tm-button" onClick={()=>setCriteria(emptyTaskFilters)}>清除组合筛选</button>
      </fieldset>
    </details>}
    {!!library.views.length&&<div className="tm-task-view-actions">
      <select aria-label="已保存的任务视图" className="tm-select" disabled={disabled} value={selected} onChange={event=>{
        const view=library.views.find(entry=>entry.id===event.target.value);
        if(view)openView(view);else reset();
      }}>
        <option value="">当前筛选</option>{[...library.views].sort((a,b)=>Number(b.favorite)-Number(a.favorite)).map(view=><option key={view.id} value={view.id}>{view.favorite?'★ ':''}{view.name}</option>)}
      </select>
      {current&&<>
        <button type="button" className="tm-button" disabled={disabled} onClick={()=>changeView(current,'favorite')}>{current.favorite?'取消收藏':'收藏视图'}</button>
        <button type="button" className="tm-button" disabled={disabled} onClick={()=>changeView(current,'home')}>{library.homeId===current.id?'取消默认入口':'设为工作总览入口'}</button>
        <button type="button" className="tm-button ghost" disabled={disabled} onClick={()=>changeView(current,'remove')}>移除视图</button>
      </>}
    </div>}
  </div>;
}
