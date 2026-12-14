import type {Task,TaskRiskLevel} from './model.ts';
import type {PlanningViewMode} from './ScheduleChart';

export type TaskViewMode='hierarchy'|'owner';
export type TaskFilters={
  projectId:string; personId:string; involvement:'either'|'owner'|'collaborator';
  due:'any'|'week'|'overdue'|'range'; from:string; to:string;
  risk:TaskRiskLevel|'any'|'unset'; milestone:'any'|'yes'|'no';
};
export const emptyTaskFilters:TaskFilters={projectId:'',personId:'',involvement:'either',due:'any',from:'',to:'',risk:'any',milestone:'any'};
export type TaskTablePosition={
  view:TaskViewMode; collapsed:string[]; collapsedOwners:string[]; deleted:boolean; mode?:PlanningViewMode;
};
export type SavedTaskView={
  id:string; name:string; search:string; status:string; view:TaskViewMode; criteria:TaskFilters; favorite:boolean;
};
export type TaskViewLibrary={views:SavedTaskView[]; homeId:string};

export function hasTaskFilters(filter:TaskFilters) {
  return !!(filter.projectId||filter.personId||filter.due!=='any'||filter.risk!=='any'||filter.milestone!=='any');
}

export function taskMatchesFilters(task:Task, filter:TaskFilters, personId:string, today:string, progress:number) {
  if(filter.projectId&&task.projectId!==filter.projectId)return false;
  if(filter.personId){
    const id=filter.personId==='@me'?personId:filter.personId;
    if(!id)return false;
    const responsible=task.ownerId===id,collaborating=task.collaboratorIds.includes(id);
    if(!(filter.involvement==='owner'?responsible:filter.involvement==='collaborator'?collaborating:responsible||collaborating))return false;
  }
  if(filter.risk==='unset'?!!task.riskLevel:filter.risk!=='any'&&task.riskLevel!==filter.risk)return false;
  if(filter.milestone!=='any'&&task.milestone!==(filter.milestone==='yes'))return false;
  if(filter.due==='any')return true;
  if(!task.dueDate)return false;
  if(filter.due==='overdue')return task.dueDate<today&&progress<100;
  if(filter.due==='range')return (!filter.from||task.dueDate>=filter.from)&&(!filter.to||task.dueDate<=filter.to);
  const start=new Date(`${today}T00:00:00Z`);
  if(!Number.isFinite(start.valueOf()))return false;
  start.setUTCDate(start.getUTCDate()-(start.getUTCDay()+6)%7);
  const end=new Date(start);
  end.setUTCDate(start.getUTCDate()+6);
  return task.dueDate>=start.toISOString().slice(0,10)&&task.dueDate<=end.toISOString().slice(0,10);
}

export function readTaskViewLibrary(raw:string|null):TaskViewLibrary {
  try{
    const value=JSON.parse(raw||'null');
    const views:SavedTaskView[]=(Array.isArray(value?.views)?value.views:[]).filter((view:SavedTaskView)=>
      view&&typeof view.id==='string'&&typeof view.name==='string'&&typeof view.search==='string'&&
      ['all','in_progress','done'].includes(view.status)&&['hierarchy','owner'].includes(view.view)&&view.criteria
    ).slice(0,30).map((view:SavedTaskView)=>({...view,criteria:{...emptyTaskFilters,...view.criteria}}));
    return {views,homeId:views.some(view=>view.id===value?.homeId)?value.homeId:''};
  }catch{return {views:[],homeId:''};}
}

type UndoFields=Pick<Task,'ownerId'|'startDate'|'dueDate'|'collaboratorIds'>;
export type TaskUndo={id:string; title:string; expectedUpdatedAt:string; before:Partial<UndoFields>; after:Partial<UndoFields>};

export function taskUndo(before:Task,after:Task):TaskUndo|null {
  const prior:Partial<UndoFields>={}, updated:Partial<UndoFields>={};
  for(const key of ['ownerId','startDate','dueDate'] as const){
    if(before[key]!==after[key]){prior[key]=before[key];updated[key]=after[key];}
  }
  if(prior.ownerId!==undefined&&JSON.stringify(before.collaboratorIds)!==JSON.stringify(after.collaboratorIds)){
    prior.collaboratorIds=[...before.collaboratorIds];updated.collaboratorIds=[...after.collaboratorIds];
  }
  return Object.keys(prior).length?{id:after.id,title:after.title,expectedUpdatedAt:after.updatedAt,before:prior,after:updated}:null;
}

export function undoTaskPayload(task:Task|undefined,undo:TaskUndo){
  if(!task||task.deletedAt||task.archived||task.updatedAt!==undo.expectedUpdatedAt||
      Object.entries(undo.after).some(([key,value])=>JSON.stringify(task[key as keyof UndoFields])!==JSON.stringify(value)))return null;
  const {id,projectId,parentTaskId='',title,description,executionNote='',ownerId,collaboratorIds,status,priority,startDate,dueDate,progress,dependencyIds,milestone}=task;
  return {id,projectId,parentTaskId,title,description,executionNote,ownerId,collaboratorIds,status,priority,startDate,dueDate,progress,dependencyIds,milestone,...undo.before};
}
