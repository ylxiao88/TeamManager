import {z} from 'zod';
import {TASK_RISK_LEVELS,type Task,type Project,type Workspace} from './model.ts';
import {MAX_PLANNING_ROWS} from './project-planning.ts';
import {patchTaskCustomValues,taskCustomValues} from './task-custom-fields.ts';
import {CAPACITY_ERROR,MAX_WORKSPACE_BYTES,DomainError,activeProject,dates,day,id,ids,jsonBytes,liveTasks,name,optionalId,parse,people,priority,requireValue,taskProject,text,unfinished,workspaceBytes} from './domain-rules.ts';

const taskInput = z.object({ id: id.optional(), afterTaskId: id.optional(), beforeTaskId:id.optional(), projectId: id, parentTaskId: z.union([id,z.literal('')]).optional(), title: name, description: text(5000), executionNote:text(5000).optional(), executionMentionIds:z.array(id).max(20).optional(), ownerId: optionalId, collaboratorIds: ids, status: z.enum(['todo','in_progress','blocked','done','cancelled']), priority, riskLevel: z.enum(TASK_RISK_LEVELS).nullable().optional(), customFields:taskCustomValues.optional(), startDate: day, dueDate: day, progress: z.number().int().min(0).max(100), dependencyIds: ids, milestone: z.boolean() });
const addTasksInput=z.object({projectId:id, rows:z.array(z.object({
  title:name,ownerId:optionalId,startDate:day,dueDate:day,level:z.number().int().min(0).max(20),
}).strict()).min(1).max(MAX_PLANNING_ROWS)}).strict();

function taskAncestors(data: Workspace, task: Task, tasks=new Map(liveTasks(data).map(t => [t.id,t]))): Task[] {
  const chain: Task[] = []; const seen = new Set([task.id]);
  let parentId = task.parentTaskId;
  while (parentId) {
    if (seen.has(parentId)) throw new DomainError('父子任务不能形成循环');
    const parent = requireValue(tasks.get(parentId), '上级任务不存在或已删除，请先恢复上级任务');
    if (parent.projectId !== task.projectId) throw new DomainError('上级任务必须属于同一项目');
    seen.add(parentId); chain.push(parent); parentId = parent.parentTaskId;
  }
  return chain;
}
export function archiveTaskBranch(data:Workspace,root:Task,project:Project,at:string):number {
  const live=liveTasks(data),index=new Map(live.map(task=>[task.id,task]));
  const children=new Map<string,Task[]>();
  for(const task of live)if(task.parentTaskId){const siblings=children.get(task.parentTaskId)||[];siblings.push(task);children.set(task.parentTaskId,siblings);}
  const stack=[root],seen=new Set<string>();let count=0,bytes=workspaceBytes(data);
  if(bytes>MAX_WORKSPACE_BYTES)throw new DomainError(CAPACITY_ERROR);
  while(stack.length){
    const task=stack.pop()!;
    if(seen.has(task.id))throw new DomainError('父子任务不能形成循环');
    seen.add(task.id);
    if(task.projectId!==root.projectId)throw new DomainError('上级任务必须属于同一项目');
    stack.push(...(children.get(task.id)||[]));
    if(task.archived)continue;
    const saved:Task={...task,archived:true,updatedAt:at,archiveContext:{archivedAt:at,projectId:project.id,projectName:project.name,projectCode:project.code,ancestors:taskAncestors(data,task,index).reverse().map(parent=>({id:parent.id,title:parent.title}))}};
    // Bound each snapshot as it is built, before a deep subtree can allocate oversized archive paths.
    bytes+=jsonBytes(saved)-jsonBytes(task);
    if(bytes>MAX_WORKSPACE_BYTES)throw new DomainError(CAPACITY_ERROR);
    Object.assign(task,saved);count++;
  }
  return count;
}
export function writableTask(data: Workspace, task: Task) {
  if (task.deletedAt) throw new DomainError('任务已删除，请先从已删除列表恢复');
  if (taskAncestors(data,task).some(t => t.archived)) throw new DomainError('上级任务已归档，请先恢复上级任务');
}
function taskHierarchy(data: Workspace, task: Task) {
  const ancestors = taskAncestors(data,task);
  if (ancestors.some(t => t.archived)) throw new DomainError('上级任务已归档，请先恢复上级任务');
  if (unfinished(task) && ancestors.some(t => !unfinished(t))) throw new DomainError('上级任务已完成或取消，请先重新开启上级任务');
  if (!unfinished(task) && liveTasks(data).some(t => t.parentTaskId === task.id && unfinished(t))) throw new DomainError('请先完成或取消所有子任务，再关闭父任务');
}
export function taskGraph(data: Workspace) {
  // Completing a parent also depends on its children. Validate these implicit edges
  // together with explicit prerequisites so the two individually valid trees cannot deadlock.
  const tasks = liveTasks(data);
  const edges = new Map(tasks.map(t => [t.id,[...t.dependencyIds]]));
  for (const task of tasks) if (task.parentTaskId) edges.get(task.parentTaskId)?.push(task.id);
  const colors = new Map<string,number>();
  for (const task of tasks) {
    if (colors.get(task.id) === 2) continue;
    const stack = [{id:task.id,index:0}]; colors.set(task.id,1);
    while (stack.length) {
      const node = stack[stack.length - 1]; const next = edges.get(node.id) || [];
      if (node.index >= next.length) { colors.set(node.id,2); stack.pop(); continue; }
      const target = next[node.index++];
      if (!edges.has(target)) throw new DomainError('前置任务不存在或已删除，请先恢复前置任务');
      if (colors.get(target) === 1) throw new DomainError('父子关系与前置依赖不能形成循环');
      if (colors.get(target) !== 2) { colors.set(target,1); stack.push({id:target,index:0}); }
    }
  }
}
function dependencies(data: Workspace, task: Task) {
  for (const ref of task.dependencyIds) {
    const dependency = requireValue(data.tasks.find(t => !t.deletedAt && t.id === ref && t.projectId === task.projectId), '前置任务必须属于同一项目且未删除');
    if ((task.status === 'in_progress' || task.status === 'done') && dependency.status !== 'done') throw new DomainError('前置任务未完成，暂不能开始或完成此节点');
  }
  const seen = new Set<string>();
  const stack = [...task.dependencyIds];
  while (stack.length) {
    const current = stack.pop()!;
    if (current === task.id) throw new DomainError('任务依赖不能形成循环');
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...(data.tasks.find(t => t.id === current)?.dependencyIds || []));
  }
}

export function newTask(projectId: string, title: string, at: string, id: string): Task {
  return {
    id, projectId, title, description:'', executionNote:'', ownerId:'', collaboratorIds:[],
    status:'todo', priority:'medium', startDate:'', dueDate:'', progress:0, dependencyIds:[],
    milestone:false, archived:false, updates:[], createdAt:at, updatedAt:at,
  };
}

export function addTasks(data: Workspace, payload: unknown, at: string, uuid: () => string) {
  const { projectId, rows } = parse(addTasksInput, payload);
  const project = activeProject(data, projectId);
  if (project.status === 'completed') throw new DomainError('请先将项目恢复为进行中，再添加未完成任务');
  const ancestors: string[] = [];
  for (const { level, ...row } of rows) {
    if (level > ancestors.length) throw new DomainError('子任务只能比上一行多缩进一级');
    people(data, [row.ownerId]);
    dates(row.startDate, row.dueDate);
    const task = { ...newTask(projectId, row.title, at, uuid()), ...row, parentTaskId: ancestors[level - 1] || '' };
    ancestors.length = level;
    ancestors.push(task.id);
    data.tasks.push(task);
  }
  return { target:`${project.name} · ${rows.length} 项任务`, project };
}


export function saveTask(data:Workspace,action:'save_task'|'save_task_with_fields',payload:unknown,at:string,uuid:()=>string){
  const { afterTaskId,beforeTaskId,executionMentionIds,riskLevel,customFields,...input } = parse(taskInput, payload);
  if(action==='save_task_with_fields' ? !customFields||!!input.id : customFields!==undefined)throw new DomainError('自定义值须与新任务一起保存，已有任务请直接编辑对应单元格');
  if (riskLevel !== undefined && !data.taskRiskColumn) throw new DomainError('请先添加风险等级列');
  const project = taskProject(data, input.projectId);
  const previous = input.id ? requireValue(data.tasks.find(t => t.id === input.id), '任务不存在') : undefined;
  if (previous) writableTask(data,previous);
  if (previous?.archived) throw new DomainError('任务已归档，请先恢复');
  if(afterTaskId&&beforeTaskId)throw new DomainError('只能选择一个任务插入位置');
  const anchorId=beforeTaskId||afterTaskId;
  const insertionAnchor = anchorId ? requireValue(liveTasks(data).find(t => t.id === anchorId), '插入位置不存在或已删除，请刷新后重试') : undefined;
  if (insertionAnchor) {
    if (previous) throw new DomainError('插入位置仅用于新建任务');
    writableTask(data,insertionAnchor);
    if (insertionAnchor.archived || insertionAnchor.projectId !== input.projectId || (insertionAnchor.parentTaskId || '') !== (input.parentTaskId || '')) throw new DomainError('插入位置必须是同一项目下的同级任务');
  }
  if (previous && previous.projectId !== input.projectId) throw new DomainError('不能将任务转移到其他项目');
  if (project.status === 'completed' && input.status !== 'done' && input.status !== 'cancelled') throw new DomainError('请先将项目恢复为进行中，再添加未完成任务');
  people(data,[input.ownerId],previous?[previous.ownerId]:[]);people(data,input.collaboratorIds,previous?.collaboratorIds); dates(input.startDate, input.dueDate);
  const saved: Task = { ...input, parentTaskId: input.parentTaskId ?? previous?.parentTaskId ?? '', id: previous?.id || uuid(), progress: input.status === 'done' ? 100 : input.status === 'todo' ? 0 : input.progress, archived: false, updates: previous?.updates || [], createdAt: previous?.createdAt || at, updatedAt: at };
  if(riskLevel !== undefined)saved.riskLevel=riskLevel;
  if(customFields){
    const fields=patchTaskCustomValues(data,{},customFields);
    if(Object.keys(fields).length)saved.customFields=fields;
  }
  if(executionMentionIds){
    const existing=previous?.executionMentions||[];
    people(data,executionMentionIds,existing.map(entry=>entry.personId));
    saved.executionMentions=[...new Set(executionMentionIds)].map(personId=>existing.find(entry=>entry.personId===personId)||{id:uuid(),personId,at});
  }else if(previous?.executionMentions)saved.executionMentions=previous.executionMentions;
  taskHierarchy(data,saved);
  dependencies(data, saved);
  if (saved.status !== 'done' && previous?.status === 'done' && liveTasks(data).some(t => t.dependencyIds.includes(saved.id) && (t.status === 'done' || t.status === 'in_progress'))) throw new DomainError('后续任务已开始，请先处理依赖此节点的任务');
  if (previous) Object.assign(previous, saved);
  else if (insertionAnchor) data.tasks.splice(data.tasks.indexOf(insertionAnchor)+(beforeTaskId?0:1),0,saved);
  else data.tasks.push(saved);
  taskGraph(data);
  return {task:saved,created:!previous};
}

export function changeTaskDeletion(data:Workspace,action:'delete_task'|'restore_task',payload:unknown,at:string){
  const input = parse(z.object({id}),payload);
  const task = requireValue(data.tasks.find(t => t.id === input.id),'任务不存在');
  const project = taskProject(data,task.projectId);
  if (action === 'delete_task') {
    writableTask(data,task);
    if (task.archived) throw new DomainError('归档任务只读，请先恢复任务');
    if (liveTasks(data).some(t => t.parentTaskId === task.id)) throw new DomainError('请先处理子任务，删除不会级联删除子任务');
    if (liveTasks(data).some(t => t.dependencyIds.includes(task.id))) throw new DomainError('该任务被其他任务依赖，请先解除依赖');
    task.deletedAt = at;
  } else {
    if (!task.deletedAt) throw new DomainError('任务未删除，无需恢复');
    if (project.status === 'completed' && unfinished(task)) throw new DomainError('请先将项目恢复为进行中，再恢复未完成任务');
    taskHierarchy(data,task); dependencies(data,task);
    delete task.deletedAt;
    taskGraph(data);
  }
  task.updatedAt=at;
  return task;
}
