import type { Project, Task } from './model';
import { taskHierarchy } from './task-owner-groups';
import { taskProgressRollups } from './task-progress';
import ScheduleChart, { type ScheduleGroup,type ScheduleTree } from './ScheduleChart';

export default function ProjectSchedule({project,projects=[],tasks,visible,today,onTask,tree}:{
  project?:Project; projects?:Project[]; tasks:Task[]; visible?:ReadonlySet<string>; today:string; onTask:(id:string)=>void; tree?:ScheduleTree;
}){
  const live=tasks.filter(task=>!task.deletedAt&&!task.archived&&(!project||task.projectId===project.id));
  const {ordered,depths}=taskHierarchy(live);
  const rollups=taskProgressRollups(tasks);
  const progress=(task:Task)=>rollups.get(task.id)??task.progress;
  const byId=new Map(tasks.filter(task=>!task.deletedAt).map(task=>[task.id,task]));
  const byProject=new Map((project?[project]:projects).map(item=>[item.id,item]));
  const included=visible&&new Set(visible);
  if(visible&&included){
    const activeById=new Map(live.map(task=>[task.id,task]));
    for(const id of visible){
      const task=activeById.get(id);
      let parent=activeById.get(task?.parentTaskId||'');
      while(parent&&parent.projectId===task?.projectId&&!included.has(parent.id)){
        included.add(parent.id);
        parent=activeById.get(parent.parentTaskId||'');
      }
    }
  }
  const groups=new Map<string,ScheduleGroup>();
  for(const task of ordered){
    if(included&&!included.has(task.id))continue;
    const prerequisites=task.dependencyIds.map(id=>byId.get(id)).filter((item):item is Task=>!!item);
    const source=byProject.get(task.projectId);
    const taskProgress=progress(task);
    let group=groups.get(task.projectId);
    if(!group){
      group={id:task.projectId,title:source?.name||'未关联项目',code:source?.code,rows:[]};
      groups.set(task.projectId,group);
    }
    group.rows.push({
      id:task.id,title:task.title,startDate:task.startDate,dueDate:task.dueDate,depth:depths.get(task.id),
      progress:taskProgress,completed:taskProgress===100,cancelled:task.status==='cancelled',
      blocked:task.status==='blocked'||prerequisites.some(item=>progress(item)<100&&item.status!=='done'),
      milestone:task.milestone,
      detail:[source?.code,source?.name,prerequisites.length?`前置事项 ${prerequisites.map(item=>item.title).join('、')}`:''].filter(Boolean).join(' · '),
    });
  }
  return <ScheduleChart label={project?'项目排期':'任务甘特图'} entryLabel="项目 / 任务" groups={[...groups.values()]} today={today} onSelect={onTask}
    bounds={project?[project.startDate,project.dueDate]:[]} dependencies milestones tree={tree}/>;
}
