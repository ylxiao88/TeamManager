import type {Project,Task} from './model';

export type ArchiveTreeNode={key:string;kind:'project'|'task';title:string;projectId:string;projectName:string;projectCode:string;task?:Task;historical:boolean;count:number;children:ArchiveTreeNode[]};
export type ArchiveTreeKeys=(parent:string,segment:string)=>string;
// Intern exact parent/segment pairs rather than storing quadratic full-path keys.
export function createArchiveTreeKeys():ArchiveTreeKeys{
  const parents=new Map<string,Map<string,string>>();let serial=0;
  return (parent,segment)=>{let children=parents.get(parent);if(!children){children=new Map();parents.set(parent,children);}let key=children.get(segment);if(!key){key=`archive-node-${++serial}`;children.set(segment,key);}return key;};
}
export function archiveTaskForest(tasks:Task[],projects:Project[],includeAll=false,keyFor=createArchiveTreeKeys()):ArchiveTreeNode[]{
  const byId=new Map(tasks.filter(t=>!t.deletedAt).map(t=>[t.id,t])),projectById=new Map(projects.map(p=>[p.id,p]));
  const groups=new Map<string,ArchiveTreeNode>(),children=new Map<string,Map<string,ArchiveTreeNode>>();
  for(const task of tasks){
    if(task.deletedAt||(!includeAll&&!task.archived))continue;
    const saved=task.archived?task.archiveContext:undefined,project=projectById.get(task.projectId);
    const projectId=saved?.projectId||task.projectId,projectName=saved?.projectName??project?.name??'未关联项目',projectCode=saved?.projectCode??project?.code??'';
    const signature=JSON.stringify([projectId,projectName,projectCode]);let group=groups.get(signature);
    if(!group){group={key:keyFor('root',signature),kind:'project',title:projectName,projectId,projectName,projectCode,historical:!!saved,count:0,children:[]};groups.set(signature,group);}
    let ancestors=saved?.ancestors;
    if(!ancestors){
      ancestors=[];const seen=new Set([task.id]);let parentId=task.parentTaskId;
      while(parentId&&!seen.has(parentId)){seen.add(parentId);const parent=byId.get(parentId);ancestors.push({id:parentId,title:parent?.title||'未知上级任务'});if(!parent||parent.projectId!==task.projectId)break;parentId=parent.parentTaskId;}
      ancestors.reverse();
    }
    let parent=group;
    for(const segment of [...ancestors,{id:task.id,title:task.title}]){
      let siblings=children.get(parent.key);if(!siblings){siblings=new Map();children.set(parent.key,siblings);}
      const segmentKey=JSON.stringify([segment.id,segment.title]);let node=siblings.get(segmentKey);
      if(!node){node={key:keyFor(parent.key,segmentKey),kind:'task',title:segment.title,projectId,projectName,projectCode,historical:!!saved,count:0,children:[]};siblings.set(segmentKey,node);parent.children.push(node);}
      parent=node;
    }
    if(!parent.task)group.count++;
    parent.task=task;parent.historical=!!saved;
  }
  return [...groups.values()];
}
export function archiveTreeRows(forest:ArchiveTreeNode[],collapsed:ReadonlySet<string>=new Set()):{node:ArchiveTreeNode;depth:number}[]{
  const rows:{node:ArchiveTreeNode;depth:number}[]=[],stack=forest.map(node=>({node,depth:0})).reverse();
  while(stack.length){const row=stack.pop()!;rows.push(row);if(!collapsed.has(row.node.key))for(let i=row.node.children.length-1;i>=0;i--)stack.push({node:row.node.children[i],depth:row.depth+1});}
  return rows;
}
export function createTaskRestoreCheck(tasks:Task[],projects:Project[]){
  const byId=new Map(tasks.map(task=>[task.id,task])),projectsById=new Map(projects.map(project=>[project.id,project]));
  return (task:Task):string=>{
    const project=projectsById.get(task.projectId);
    if(!project||project.archived)return '请先恢复所属项目';
    const seen=new Set([task.id]);let parentId=task.parentTaskId;
    while(parentId){
      if(seen.has(parentId))return '任务层级异常';
      seen.add(parentId);
      const parent=byId.get(parentId);
      if(!parent||parent.deletedAt||parent.archived)return '请先恢复上级任务';
      if(parent.projectId!==task.projectId)return '任务层级异常';
      parentId=parent.parentTaskId;
    }
    return '';
  };
}
