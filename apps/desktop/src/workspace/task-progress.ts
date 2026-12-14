import type {Task,Workspace} from './model';

// Only immediate children contribute weight, whether the parent is a project or a task.
export function averageTaskProgress(tasks:Task[],rollups:ReadonlyMap<string,number>):number{
  let sum=0,count=0;
  for(const task of tasks){
    if(task.deletedAt||task.status==='cancelled')continue;
    sum+=rollups.get(task.id)??(task.status==='done'?100:Math.max(0,Math.min(100,task.progress)));
    count++;
  }
  return count?Math.round(sum/count):0;
}

// Every heading averages its immediate children after those headings are resolved.
// Archived children remain included; deleted and cancelled children are excluded.
export function taskProgressRollups(tasks:Task[]):Map<string,number>{
  const live=tasks.filter(t=>!t.deletedAt);
  const byId=new Map(live.map(t=>[t.id,t]));
  const children=new Map<string,Task[]>();
  for(const task of live){
    const parent=task.parentTaskId?byId.get(task.parentTaskId):undefined;
    if(parent&&parent.projectId===task.projectId){const siblings=children.get(parent.id)||[];siblings.push(task);children.set(parent.id,siblings);}
  }
  const result=new Map<string,number>(),state=new Map<string,number>(),invalid=new Set<string>();
  for(const task of live){
    if(state.get(task.id)===2)continue;
    const stack=[{task,index:0}];state.set(task.id,1);
    while(stack.length){
      const frame=stack[stack.length-1],nested=children.get(frame.task.id)||[];
      if(frame.index<nested.length){
        const child=nested[frame.index++],status=state.get(child.id);
        if(status===1){invalid.add(child.id);invalid.add(frame.task.id);}
        else if(status!==2){state.set(child.id,1);stack.push({task:child,index:0});}
        else if(invalid.has(child.id))invalid.add(frame.task.id);
        continue;
      }
      if(nested.length&&!invalid.has(frame.task.id)){
        result.set(frame.task.id,averageTaskProgress(nested,result));
      }
      state.set(frame.task.id,2);stack.pop();
      if(invalid.has(frame.task.id)&&stack.length)invalid.add(stack[stack.length-1].task.id);
    }
  }
  return result;
}

// Read projection gives existing workspaces the new rule without a write or migration.
export function withTaskProgress(data:Workspace):Workspace{
  const values=taskProgressRollups(data.tasks);
  return {...data,tasks:data.tasks.map(t=>values.has(t.id)?{...t,progress:values.get(t.id)!}:t)};
}
