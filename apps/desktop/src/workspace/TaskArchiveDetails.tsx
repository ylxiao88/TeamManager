import type {Project,Task} from './model';

export default function TaskArchiveDetails({task,tasks,projects}:{task:Task;tasks:Task[];projects:Project[]}){
  const saved=task.archived?task.archiveContext:undefined;
  const current:{id:string;title:string}[]=[];const seen=new Set([task.id]);let parent=task.parentTaskId;
  while(!saved&&parent&&!seen.has(parent)){
    seen.add(parent);const item=tasks.find(t=>t.id===parent);
    current.unshift({id:parent,title:item?.title||'未知上级任务'});parent=item?.parentTaskId;
  }
  const ancestors=saved?.ancestors||current;
  const project=projects.find(p=>p.id===task.projectId);
  const projectLabel=saved?`${saved.projectCode?saved.projectCode+' · ':''}${saved.projectName}`:project?`${project.code?project.code+' · ':''}${project.name}`:'未关联项目';
  return <div className="tm-secondary ta-context">
    <div>{saved?'归档时上级路径':'上级路径（当前关联）'}：{ancestors.length?ancestors.map(t=>t.title).join(' / '):'顶级任务'}</div>
    <div>{saved?'归档时所属项目':'所属项目'}：{projectLabel}</div>
    {saved?<div>归档时间：{new Date(saved.archivedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}</div>:<div>{task.archived?'历史记录未保存归档时快照，以上为当前关联信息。':'此任务未单独归档，以上为当前关联信息。'}</div>}
  </div>;
}
