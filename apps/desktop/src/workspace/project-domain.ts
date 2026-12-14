import {z} from 'zod';
import type {Project,Workspace} from './model.ts';
import {taskCustomValue} from './task-custom-fields.ts';
import {PROJECT_TYPE_COLUMN_ID,changeTableCell} from './table-fields.ts';
import {MAX_PROJECT_TEMPLATES,plannedDate,projectTemplateFrom,projectTemplateSchema} from './project-planning.ts';
import {newTask} from './task-domain.ts';
import {DomainError,activeProject,dates,day,id,ids,liveTasks,money,name,optionalId,parse,people,priority,requireValue,text,unfinished,unfinishedPurchase} from './domain-rules.ts';

const projectInput = z.object({ id: id.optional(), afterProjectId: id.optional(), projectTypeValue:taskCustomValue.optional(), name, code: text(40), description: text(5000), ownerId: optionalId, memberIds: ids, status: z.enum(['planning','active','paused','completed']), priority, startDate: day, dueDate: day, budget: money });
const projectProgressInput = z.object({id,progress:z.number().int().min(0).max(100).nullable()});
const createTemplateInput=z.object({name,sourceProjectId:id}).strict();
const useTemplateInput=z.object({templateId:id,name,code:text(40),startDate:day.refine(Boolean,'请填写项目启动日期')}).strict();

export function saveProject(data: Workspace, payload: unknown, at: string, uuid: () => string): Project {
  const { afterProjectId, projectTypeValue, ...input } = parse(projectInput, payload);
  const previous = input.id ? requireValue(data.projects.find(p => p.id === input.id), '项目不存在') : undefined;
  if (previous?.deletedAt) throw new DomainError('项目已删除，请先恢复项目');
  if (previous?.archived) throw new DomainError('项目已归档，请先恢复');
  const insertionAnchor = afterProjectId ? requireValue(data.projects.find(p => p.id === afterProjectId && !p.archived && !p.deletedAt),'插入位置不存在、已删除或已归档，请刷新后重试') : undefined;
  if (insertionAnchor && previous) throw new DomainError('插入位置仅用于新建项目');
  people(data,[input.ownerId],previous?[previous.ownerId]:[]);people(data,input.memberIds,previous?.memberIds); dates(input.startDate, input.dueDate);
  const codeOwner=input.code?data.projects.find(p=>p.id!==input.id&&p.code.toLowerCase()===input.code.toLowerCase()):undefined;
  if(codeOwner)throw new DomainError(codeOwner.deletedAt?'项目编号已被已删除项目保留，请先恢复该项目或使用其他编号':'项目编号已存在');
  if (input.status === 'completed' && (liveTasks(data).some(t => t.projectId === input.id && unfinished(t)) || data.procurements.some(p => p.projectId === input.id && unfinishedPurchase(p)))) throw new DomainError('项目还有未完成的任务或采购，请先处理');
  const saved = { ...input, id: previous?.id || uuid(), memberIds: [...new Set([...input.memberIds, ...input.ownerId ? [input.ownerId] : []])], archived: false, createdAt: previous?.createdAt || at, updatedAt: at };
  if (previous) Object.assign(previous, saved);
  else if (insertionAnchor) data.projects.splice(data.projects.findIndex(p => p.id === insertionAnchor.id) + 1,0,saved);
  else data.projects.push(saved);
  if(projectTypeValue!==undefined){
    const fields=requireValue(data.tableFields?.projects,'请先在表格设置中配置项目类型');
    data.tableFields!.projects=changeTableCell(data,fields,saved.id,PROJECT_TYPE_COLUMN_ID,projectTypeValue);
  }
  return saved;
}

export function createProjectFromTemplate(data: Workspace, payload: unknown, at: string, uuid: () => string): Project {
  const { templateId, name, code, startDate } = parse(useTemplateInput, payload);
  const template = parse(projectTemplateSchema, requireValue(data.projectTemplates?.find(item => item.id === templateId), '项目模板已移除，请刷新列表'));
  const move = (days: number | null): string => {
    const date = plannedDate(startDate, days);
    if (days !== null && !date) throw new DomainError('所选启动日会使模板日期超出有效范围');
    return date;
  };
  const project = saveProject(data, {
    name, code, startDate, dueDate:move(template.due), description:template.description,
    priority:template.priority, ownerId:'', memberIds:[], status:'planning', budget:0,
  }, at, uuid);
  const ids = template.tasks.map(uuid);
  const tasks = template.tasks.map((node, index) => {
    const startDate = move(node.start), dueDate = move(node.due);
    dates(startDate, dueDate);
    return { ...newTask(project.id, node.title, at, ids[index]), description:node.description,
      priority:node.priority, milestone:node.milestone, startDate, dueDate,
      parentTaskId:node.parent === null ? '' : ids[node.parent],
      dependencyIds:[...new Set(node.dependencies.map(ref => ids[ref]))] };
  });
  data.tasks.push(...tasks);
  data.procurements.push(...template.purchases.map(purchase => ({
    id:uuid(), projectId:project.id, title:purchase.title, description:purchase.description,
    ownerId:'', supplier:'', amount:0, dueDate:move(purchase.due), status:'active' as const,
    steps:purchase.steps.map(step => ({id:uuid(),name:step.name,ownerId:'',status:'pending' as const,dueDate:move(step.due),note:''})),
    archived:false, updates:[], createdAt:at, updatedAt:at,
  })));
  return project;
}


export function createProjectTemplate(data:Workspace,payload:unknown,uuid:()=>string){
  const input = parse(createTemplateInput, payload);
  const templates = data.projectTemplates ?? [];
  if (templates.length >= MAX_PROJECT_TEMPLATES) throw new DomainError('项目模板最多 30 个，请先移除不再使用的模板');
  if (templates.some(item => item.name.toLowerCase() === input.name.toLowerCase())) throw new DomainError('项目模板名称已存在');
  const project = activeProject(data, input.sourceProjectId);
  const template = parse(projectTemplateSchema, projectTemplateFrom(uuid(), input.name, project, data.tasks, data.procurements));
  data.projectTemplates = [...templates, template];
  return {template,project};
}

export function removeProjectTemplate(data:Workspace,payload:unknown){
  const input = parse(z.object({id}).strict(), payload);
  const template = requireValue(data.projectTemplates?.find(item => item.id === input.id), '项目模板已移除');
  data.projectTemplates = data.projectTemplates?.filter(item => item.id !== input.id);
  return template;
}

export function updateProjectProgress(data:Workspace,payload:unknown,at:string){
  const {id,progress}=parse(projectProgressInput,payload);
  const project=activeProject(data,id);
  if(progress===null) delete project.progress;
  else project.progress=progress;
  project.updatedAt=at;
  return project;
}

export function changeProjectDeletion(data:Workspace,action:'delete_project'|'restore_project',payload:unknown,at:string){
  const input=parse(z.object({id}),payload),project=requireValue(data.projects.find(p=>p.id===input.id),'项目不存在');
  if(action==='delete_project'){
    if(project.deletedAt)throw new DomainError('项目已删除，无需重复删除');
    if(project.archived)throw new DomainError('项目已归档，请先恢复项目');
    project.deletedAt=at;
  }else{
    if(!project.deletedAt)throw new DomainError('项目未删除，无需恢复');
    delete project.deletedAt;
  }
  project.updatedAt=at;
  return project;
}
