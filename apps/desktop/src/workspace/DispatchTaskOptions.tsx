import type {Project,Task} from './model';
import {taskHierarchy} from './task-owner-groups';

type TaskGroup={id:string;label:string;tasks:{id:string;label:string;depth:number}[]};

export function dispatchTaskGroups(projects:Project[],tasks:Task[]){
  const byProject=new Map(projects.filter(project=>!project.archived).map(project=>[project.id,project]));
  const available=tasks.filter(task=>byProject.has(task.projectId)&&!task.deletedAt&&!task.archived&&task.status!=='cancelled');
  const {ordered,depths}=taskHierarchy(available);
  const groups=new Map<string,TaskGroup>();
  for(const task of ordered){
    const project=byProject.get(task.projectId)!;
    let group=groups.get(project.id);
    if(!group){
      group={id:project.id,label:[project.name,project.code].filter(Boolean).join(' · '),tasks:[]};
      groups.set(project.id,group);
    }
    group.tasks.push({id:task.id,label:task.title,depth:depths.get(task.id)??0});
  }
  return [...groups.values()];
}

