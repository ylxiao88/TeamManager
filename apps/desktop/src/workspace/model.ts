import type {TaskCustomColumn,TaskCustomValues} from './task-custom-fields.ts';
import type {BusinessTable,TableFields,RemovedTaskColumn} from './table-fields.ts';
import type { ProjectTemplate } from './project-planning.ts';
import type { Dispatch } from './dispatch.ts';
import {averageTaskProgress,taskProgressRollups} from './task-progress.ts';

export type ProjectStatus = 'planning' | 'active' | 'paused' | 'completed';
export type TaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
export type Priority = 'low' | 'medium' | 'high' | 'urgent';
export const TASK_RISK_LEVELS = ['low','medium','high'] as const;
export type TaskRiskLevel = typeof TASK_RISK_LEVELS[number];
export type Person = { id: string; name: string; role: string; department: string; email: string; active: boolean; accountEmail?: string; accountUserId?: string; accountLinkedAt?: string; deletedAt?:string };
export type Project = { id: string; deletedAt?:string; name: string; code: string; description: string; ownerId: string; memberIds: string[]; status: ProjectStatus; priority: Priority; startDate: string; dueDate: string; budget: number; progress?: number; archived: boolean; createdAt: string; updatedAt: string };
export type Update = { id: string; text: string; author: string; at: string };
export type TaskArchiveContext = { archivedAt: string; projectId: string; projectName: string; projectCode: string; ancestors: { id: string; title: string }[] };
export type Task = { id: string; projectId: string; parentTaskId?: string; deletedAt?: string; title: string; description: string; executionNote?: string; executionMentions?:{id:string;personId:string;at:string}[]; ownerId: string; collaboratorIds: string[]; status: TaskStatus; priority: Priority; riskLevel?:TaskRiskLevel|null; customFields?:TaskCustomValues; startDate: string; dueDate: string; progress: number; dependencyIds: string[]; milestone: boolean; archived: boolean; archiveContext?: TaskArchiveContext; updates: Update[]; createdAt: string; updatedAt: string };
export type ProcurementStep = { id: string; name: string; ownerId: string; status: 'pending' | 'in_progress' | 'done'; dueDate: string; note: string };
export type Procurement = { id: string; projectId: string; title: string; description: string; ownerId: string; supplier: string; amount: number; dueDate: string; status: 'active' | 'completed' | 'cancelled'; steps: ProcurementStep[]; archived: boolean; updates: Update[]; createdAt: string; updatedAt: string };
export type MarketOpportunity = { id:string; customer:string; importance:number; requirement:string; ownerIds:string[]; status:string; counterpart:string; requirementIncomplete:boolean; createdAt:string; updatedAt:string; deletedAt?:string; sourceKey?:string; pinned?:boolean };
export type DevicePersonBinding={deviceId:string;personId:string};
export type TeamProfile={name:string;icon:string};
export type Workspace = { dispatches?:Dispatch[]; dispatchManualOrder?:true; projectTemplates?:ProjectTemplate[]; deviceBindings?:DevicePersonBinding[]; deviceAvatars?:{deviceId:string;avatarId:string}[]; teamProfile?:TeamProfile; taskRiskColumn?:true; taskCustomColumns?:TaskCustomColumn[]; removedTaskColumns?:RemovedTaskColumn[]; tableFields?:Partial<Record<BusinessTable,TableFields>>; people: Person[]; projects: Project[]; tasks: Task[]; procurements: Procurement[]; marketOpportunities?:MarketOpportunity[] };
export type ActivityRecord = {
  kind:'project'|'task'|'procurement'|'person'|'market'|'dispatch'|'projectTemplate';
  id:string;
  projectId?:string;
};
export type CellChange={table:string;id:string;field:string;before:unknown;after:unknown;childId?:string};
export type Activity = { operationId?:string;actorDeviceId?:string;source?:string;cellChanges?:CellChange[]; id: string; actor: string; action: string; target: string; at: string; dispatch?:true; record?:ActivityRecord };
export type Snapshot = { revision: number; data: Workspace; activities: Activity[]; viewer: { name: string; email: string; userId?: string; shared?:boolean } };
export const WORKSPACE_ACTIONS = [
  'change_dispatch','save_project_template','delete_project_template','create_project_from_template',
  'add_tasks','save_team_profile','save_device_avatar','bind_device_person','delete_person','restore_person',
  'reorder_rows','delete_project','restore_project','save_person','save_project','set_project_progress',
  'enable_task_risk','save_task_column','change_table_column','set_table_cell','set_task_field',
  'save_task_with_fields','save_task','save_procurement','archive','restore','add_update','delete_task',
  'restore_task','save_market','set_market_pin','delete_market','restore_market','import_market',
] as const;
export type Action = typeof WORKSPACE_ACTIONS[number];
export const PROJECT_STATUS: Record<ProjectStatus, string> = { planning: '筹备中', active: '进行中', paused: '已暂停', completed: '已完成' };
export const TASK_STATUS: Record<TaskStatus, string> = { todo: '待开始', in_progress: '进行中', blocked: '有阻塞', done: '已完成', cancelled: '已取消' };
export const PRIORITY: Record<Priority, string> = { low: '低', medium: '普通', high: '高', urgent: '紧急' };
export const DEFAULT_STEPS = ['采购申请', '需求审批', '询价与选型', '下单采购', '到货登记', '验收入库'];
export const emptyWorkspace = (): Workspace => ({ people: [], projects: [], tasks: [], procurements: [] });
export function projectProgress(project:Project,tasks:Task[],rollups?:ReadonlyMap<string,number>):number {
  if(project.progress!==undefined)return project.progress;
  const roots=tasks.filter(task=>task.projectId===project.id&&!task.parentTaskId&&!task.archived);
  return averageTaskProgress(roots,rollups??taskProgressRollups(tasks));
}
