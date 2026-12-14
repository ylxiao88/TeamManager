import type {Workspace,Task} from './model';

export type RowCollection='projects'|'tasks'|'people'|'procurements'|'marketOpportunities';
export type Placement='before'|'after';
type Row={id:string;archived?:boolean;deletedAt?:string;pinned?:boolean};
export function rowGroup(kind:RowCollection,row:Row):string {
  if(kind==='people')return '';
  const flags=`${!!row.archived}:${!!row.deletedAt}`;
  if(kind==='marketOpportunities'&&!row.deletedAt)return flags+':'+!!row.pinned;
  if(kind!=='tasks')return flags;
  const task=row as Task;
  // Historical paths remain distinct even if the current task has since moved or been renamed.
  return flags+':'+(task.archived&&task.archiveContext
    ?JSON.stringify([task.archiveContext.projectId,task.archiveContext.projectName,task.archiveContext.projectCode,task.archiveContext.ancestors])
    :task.parentTaskId||'root');
}
export function reorderRows(data:Workspace,kind:RowCollection,id:string,targetId:string,placement:Placement):string {
  const rows:Row[]=data[kind]||[];
  const source=rows.find(row=>row.id===id),target=rows.find(row=>row.id===targetId);
  if(!source||!target)throw Error('条目已变化，请刷新后重试');
  if(source===target)throw Error('请选择其他条目作为移动位置');
  if(rowGroup(kind,source)!==rowGroup(kind,target))throw Error('只能在同级、同一视图内调整顺序，任务层级请使用提升或降低一级');
  const branch=(root:string)=>{
    const ids=new Set([root]);
    if(kind==='tasks'){
      const task=data.tasks.find(item=>item.id===root)!;
      if(task.archived&&task.archiveContext){
        const saved=task.archiveContext,path=[...saved.ancestors,{id:task.id,title:task.title}];
        for(const child of data.tasks){const context=child.archived?child.archiveContext:undefined;
          if(context&&context.projectId===saved.projectId&&context.projectName===saved.projectName&&context.projectCode===saved.projectCode&&context.ancestors.length>=path.length&&JSON.stringify(context.ancestors.slice(0,path.length))===JSON.stringify(path))ids.add(child.id);
        }
        return ids;
      }
      const children=new Map<string,string[]>();
      for(const task of data.tasks){const parent=task.parentTaskId||'';let list=children.get(parent);if(!list){list=[];children.set(parent,list);}list.push(task.id);}
      const stack=[root];while(stack.length)for(const child of children.get(stack.pop()!)||[])if(!ids.has(child)){ids.add(child);stack.push(child);}
    }
    return ids;
  };
  const moving=branch(id),anchor=branch(targetId);
  if(moving.has(targetId)||anchor.has(id))throw Error('不能把任务拖入自己的子任务');
  const block=rows.filter(row=>moving.has(row.id)),remaining=rows.filter(row=>!moving.has(row.id));
  const anchors=remaining.map((row,index)=>anchor.has(row.id)?index:-1).filter(index=>index>=0);
  const index=placement==='before'?Math.min(...anchors):Math.max(...anchors)+1;
  remaining.splice(index,0,...block);
  // Only array position changes; every record and its historical metadata stays intact.
  Object.assign(data,{[kind]:remaining});
  const named=source as Row&{name?:string;title?:string;customer?:string};
  return named.name||named.title||named.customer||'表格条目';
}
