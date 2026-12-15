import {z} from 'zod';
import type {Procurement,Workspace} from './model.ts';
import {tableRowKey} from './table-fields.ts';
import {DomainError,activeProject,day,id,money,name,optionalId,parse,people,requireValue,text} from './domain-rules.ts';

const stepInput = z.object({ id: z.string().min(1).max(80).optional(), name, ownerId: optionalId, status: z.enum(['pending','in_progress','done']), dueDate: day, note: text(2000) });
const procurementInput = z.object({ id: id.optional(), afterProcurementId: id.optional(), projectId: id, title: name, description: text(5000), ownerId: optionalId, supplier: text(200), amount: money, dueDate: day, status: z.enum(['active','completed','cancelled']), steps: z.array(stepInput).min(1,'至少保留一个采购节点').max(30) });

export function saveProcurement(data:Workspace,payload:unknown,at:string,uuid:()=>string):Procurement {
  const {afterProcurementId,...input} = parse(procurementInput, payload);
  const project = activeProject(data, input.projectId);
  const previous = input.id ? requireValue(data.procurements.find(p => p.id === input.id), '采购不存在') : undefined;
  const insertionAnchor=afterProcurementId?requireValue(data.procurements.find(p=>p.id===afterProcurementId&&!p.archived),'插入位置不存在或已归档，请刷新后重试'):undefined;
  if(previous&&insertionAnchor)throw new DomainError('插入位置仅用于新建采购');
  if(insertionAnchor){
    activeProject(data,insertionAnchor.projectId);
    if(insertionAnchor.projectId!==input.projectId)throw new DomainError('插入位置必须是同一项目下的采购');
  }
  if (previous?.archived) throw new DomainError('采购已归档，请先恢复');
  if (previous && previous.projectId !== input.projectId) throw new DomainError('不能将采购转移到其他项目');
  if (project.status === 'completed' && input.status === 'active') throw new DomainError('请先将项目恢复为进行中，再添加采购');
  people(data,[input.ownerId],previous?[previous.ownerId]:[]);
  for(const step of input.steps){const old=step.id?previous?.steps.find(item=>item.id===step.id):undefined;people(data,[step.ownerId],old?[old.ownerId]:[]);}
  const stepIds = input.steps.map(s => s.id).filter(Boolean);
  if (new Set(stepIds).size !== stepIds.length) throw new DomainError('采购节点标识不能重复');
  let pending = false; let running = false;
  for (const step of input.steps) {
    if (step.status === 'done' && pending) throw new DomainError('采购节点须按顺序完成');
    if (step.status === 'in_progress' && (pending || running)) throw new DomainError('先完成前面的采购节点');
    if (step.status === 'in_progress') running = true;
    if (step.status !== 'done') pending = true;
  }
  if (input.status === 'completed' && input.steps.some(s => s.status !== 'done')) throw new DomainError('全部采购节点完成后才能标记采购完成');
  const saved: Procurement = { ...input, steps: input.steps.map(s => ({ ...s, id: s.id || uuid() })), id: previous?.id || uuid(), archived: false, updates: previous?.updates || [], createdAt: previous?.createdAt || at, updatedAt: at };
  const cells=data.tableFields?.procurements?.cells;
  if(previous&&cells){
    const retained=new Set(saved.steps.map(step=>step.id));
    for(const step of previous.steps)if(!retained.has(step.id))delete cells[tableRowKey(previous.id,step.id)];
  }
  if (previous) Object.assign(previous, saved);
  else if(insertionAnchor)data.procurements.splice(data.procurements.indexOf(insertionAnchor)+1,0,saved);
  else data.procurements.push(saved);
  return saved;
}
