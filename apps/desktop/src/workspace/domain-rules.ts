import {z} from 'zod';
import type {Procurement,Project,Task,Workspace} from './model.ts';

export class DomainError extends Error {}
export const MAX_WORKSPACE_BYTES=2_000_000;
export const CAPACITY_ERROR='工作台容量已达本版本上限，请导出归档记录';
declare const nativeUtf8Length:((text:string)=>number)|undefined;
export const jsonBytes=(value:unknown)=>{
  const json=JSON.stringify(value);
  return typeof nativeUtf8Length==='function'?nativeUtf8Length(json):new TextEncoder().encode(json).length;
};
export const workspaceBytes=({deviceBindings:_,...data}:Workspace)=>jsonBytes(data);
export const text = (max = 2000) => z.string().trim().max(max);
export const name = text(120).min(1, '请填写名称或标题');
export const id = z.string().uuid();
export const optionalId = z.union([id, z.literal('')]).default('');
export const ids = z.array(id).max(200).transform(v => [...new Set(v)]);
export const day = z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v, '日期无效')]).default('');
export const money = z.number().finite().min(0).max(1e12).refine(v => Math.abs(v * 100 - Math.round(v * 100)) < 0.001, '金额最多保留两位小数');
export const priority = z.enum(['low', 'medium', 'high', 'urgent']);

export function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new DomainError(result.error.issues[0]?.message || '输入格式无效');
  return result.data;
}
export function requireValue<T>(value:T|undefined,message:string):T {
  if(!value)throw new DomainError(message);
  return value;
}

export function dates(start:string,due:string){
  if(start&&due&&start>due)throw new DomainError('截止日期不能早于开始日期');
}

export function people(data:Workspace,refs:string[],existing:string[]=[]){
  for(const ref of refs.filter(Boolean)){
    const person=requireValue(data.people.find(person=>person.id===ref),'负责人或协作人员不存在，请刷新人员列表');
    if(person.deletedAt&&!existing.includes(ref))throw new DomainError('人员已删除，请先恢复人员或选择其他人员');
  }
}

export function activeProject(data:Workspace,projectId:string):Project {
  const project=requireValue(data.projects.find(project=>project.id===projectId),'项目不存在');
  if(project.deletedAt)throw new DomainError('项目已删除，请先恢复项目');
  if(project.archived)throw new DomainError('项目已归档，请先恢复项目');
  return project;
}

// Tasks remain independent and writable when their original project is soft-deleted.
export function taskProject(data:Workspace,projectId:string):Project {
  const project=requireValue(data.projects.find(project=>project.id===projectId),'项目不存在');
  if(project.archived)throw new DomainError('项目已归档，请先恢复项目');
  return project;
}
export function unfinished(task: Task) { return task.status !== 'done' && task.status !== 'cancelled'; }
export function unfinishedPurchase(p: Procurement) { return p.status !== 'completed' && p.status !== 'cancelled'; }
export function liveTasks(data: Workspace) { return data.tasks.filter(t => !t.deletedAt); }
