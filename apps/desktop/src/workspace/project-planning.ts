import { z } from 'zod';
import type { Procurement, Project, Task } from './model.ts';

const DAY = 86_400_000;
const offset = z.number().int().min(-3_652_058).max(3_652_058).nullable();
const title = z.string().trim().min(1, '请填写名称或标题').max(120);
const description = z.string().max(5000);
const priority = z.enum(['low', 'medium', 'high', 'urgent']);
export const MAX_PLANNING_ROWS = 100;
export const MAX_PROJECT_TEMPLATES = 30;

export function shiftDate(anchor: string, days: number): string {
  const next = new Date(Date.parse(anchor) + days * DAY);
  if (!Number.isFinite(next.valueOf())) return '';
  const iso = next.toISOString();
  return /^\d{4}-/.test(iso) ? iso.slice(0, 10) : '';
}

const templateTask = z.object({
  title, description, priority, milestone: z.boolean(),
  start: offset, due: offset, parent: z.number().int().min(0).nullable(),
  dependencies: z.array(z.number().int().min(0)).max(MAX_PLANNING_ROWS),
}).strict();
const templatePurchase = z.object({
  title, description, due: offset,
  steps: z.array(z.object({ name: title, due: offset }).strict()).min(1).max(30),
}).strict();
export const projectTemplateSchema = z.object({
  id: z.string().uuid(), name: title, description, priority, due: offset,
  tasks: z.array(templateTask).max(MAX_PLANNING_ROWS),
  purchases: z.array(templatePurchase).max(MAX_PLANNING_ROWS),
}).strict().superRefine(({ tasks, purchases }, context) => {
  if (!tasks.length && !purchases.length) context.addIssue({code:'custom', message:'模板至少需要一个任务或采购流程'});
  if (tasks.length + purchases.length > MAX_PLANNING_ROWS) context.addIssue({code:'custom', message:'模板节点和采购流程合计最多 100 项'});
  const next = tasks.map(task => [...new Set(task.dependencies)]);
  tasks.forEach((task, index) => {
    if ([...(task.parent === null ? [] : [task.parent]), ...task.dependencies].some(ref => ref >= tasks.length)) {
      context.addIssue({code:'custom', message:'模板任务关联无效'});
      return;
    }
    if (task.parent !== null) next[task.parent].push(index);
  });
  const ready = next.map((refs, index) => refs.length ? -1 : index).filter(index => index >= 0);
  const parents = tasks.map((): number[] => []);
  next.forEach((refs, index) => refs.forEach(ref => parents[ref]?.push(index)));
  const counts = next.map(refs => refs.length);
  for (let cursor = 0; cursor < ready.length; cursor++) {
    for (const id of parents[ready[cursor]]) if (--counts[id] === 0) ready.push(id);
  }
  if (ready.length !== tasks.length) context.addIssue({code:'custom', message:'模板的层级和前置关系存在循环'});
});
export type ProjectTemplate = z.infer<typeof projectTemplateSchema>;

export function projectTemplateFrom(id: string, name: string, project: Project, tasks: Task[], purchases: Procurement[]): ProjectTemplate {
  const activeTasks = tasks.filter(task => task.projectId === project.id && !task.deletedAt && !task.archived);
  const activePurchases = purchases.filter(purchase => purchase.projectId === project.id && !purchase.archived);
  const dates = [
    project.dueDate, ...activeTasks.flatMap(task => [task.startDate, task.dueDate]),
    ...activePurchases.flatMap(purchase => [purchase.dueDate, ...purchase.steps.map(step => step.dueDate)]),
  ].filter(Boolean).sort();
  const anchor = project.startDate || dates[0] || '';
  const relative = (date: string) => date ? (Date.parse(date) - Date.parse(anchor)) / DAY : null;
  const indices = new Map(activeTasks.map((task, index) => [task.id, index]));
  return {
    id, name, description: project.description, priority: project.priority, due: relative(project.dueDate),
    tasks: activeTasks.map(task => ({
      title: task.title, description: task.description, priority: task.priority, milestone: task.milestone,
      start: relative(task.startDate), due: relative(task.dueDate), parent: indices.get(task.parentTaskId || '') ?? null,
      dependencies: task.dependencyIds.flatMap(dep => {
        const index = indices.get(dep);
        return index === undefined ? [] : [index];
      }),
    })),
    purchases: activePurchases.map(purchase => ({
      title: purchase.title, description: purchase.description, due: relative(purchase.dueDate),
      steps: purchase.steps.map(step => ({name:step.name,due:relative(step.dueDate)})),
    })),
  };
}

export function plannedDate(anchor: string, days: number | null): string {
  return days === null ? '' : shiftDate(anchor, days);
}

export function dayOffset(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY;
}
