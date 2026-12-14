import type {Person, Task} from './model';

export type TaskOwnerGroup = {ownerId:string;label:string;detail:string;tasks:Task[]};

export function taskHierarchy(tasks:readonly Task[],includeDeleted=false){
  const included=tasks.filter(task=>includeDeleted||!task.deletedAt);
  const byId=new Map(included.map(task=>[task.id,task]));
  const children=new Map<string,Task[]>();
  for(const task of included){
    const parent=task.parentTaskId?byId.get(task.parentTaskId):undefined;
    const parentId=parent?.projectId===task.projectId?parent.id:'';
    const siblings=children.get(parentId)??[];
    siblings.push(task);
    children.set(parentId,siblings);
  }
  const ordered:Task[]=[];
  const depths=new Map<string,number>();
  const visit=(roots:Task[])=>{
    const pending=roots.map(task=>({task,depth:0})).reverse();
    while(pending.length){
      const {task,depth}=pending.pop()!;
      if(depths.has(task.id))continue;
      depths.set(task.id,depth);
      ordered.push(task);
      const descendants=children.get(task.id)??[];
      for(let index=descendants.length-1;index>=0;index--){
        pending.push({task:descendants[index],depth:depth+1});
      }
    }
  };
  const roots=children.get('')??[];
  visit(roots);
  // Preserve visibility for any malformed legacy links that never reach a root.
  visit(included.filter(task=>!depths.has(task.id)));
  return {ordered,depths};
}

// Group by the task's own immutable owner ID, never its ancestor or display name.
export function taskOwnerGroups(tasks:readonly Task[],people:readonly Person[]):TaskOwnerGroup[]{
  const groups=new Map<string,Task[]>();
  for(const task of tasks){const id=task.ownerId||'';if(!groups.has(id))groups.set(id,[]);groups.get(id)!.push(task);}
  const order=[...people.map(person=>person.id),...[...groups.keys()].filter(id=>id&&!people.some(person=>person.id===id)),''];
  return order.filter(id=>groups.has(id)).map(ownerId=>{
    const person=people.find(item=>item.id===ownerId);
    return {ownerId,label:person?person.name+(person.deletedAt?'（已删除）':''):ownerId?'原负责人':'未指定负责人',detail:person?[person.department,person.role].filter(Boolean).join(' · '):ownerId,tasks:groups.get(ownerId)!};
  });
}

export function taskOwnerPath(task:Task,tasks:ReadonlyMap<string,Task>,projectName:string):string{
  const ancestors:string[]=[],seen=new Set([task.id]);
  let parent=task.parentTaskId?tasks.get(task.parentTaskId):undefined;
  while(parent&&!seen.has(parent.id)){seen.add(parent.id);ancestors.unshift(parent.title);parent=parent.parentTaskId?tasks.get(parent.parentTaskId):undefined;}
  return [projectName,...ancestors].filter(Boolean).join(' / ');
}
