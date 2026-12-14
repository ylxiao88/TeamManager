import {TaskReferenceText} from './TaskReferenceText';
import {Drawer} from 'antd';
import {ChevronRight} from 'lucide-react';
import type {Person,Task} from './model';

export default function TaskSidePanel({task,tasks,people,progress,onClose,onTask,timeline}:{
  timeline?:React.ReactNode;task:Task;tasks:Task[];people:Person[];progress:number;onClose:()=>void;onTask:(id:string)=>void;
}){
  const prerequisite=task.dependencyIds.flatMap(id=>tasks.find(item=>item.id===id&&!item.deletedAt)||[]);
  const successors=tasks.filter(item=>!item.deletedAt&&item.dependencyIds.includes(task.id));
  const incomplete=prerequisite.filter(item=>item.status!=='done');
  const links=(title:string,items:Task[])=><section>
    <h3>{title}</h3>
    {items.length?<ul>{items.map(item=><li key={item.id}>
      {item.archived?<span><TaskReferenceText text={item.title} links={false}/></span>:<button type="button" className="tm-button ghost" onClick={()=>onTask(item.id)}><TaskReferenceText text={item.title} links={false}/><ChevronRight size={14}/></button>}
      <small>{item.archived?'已归档':item.status==='done'?'已完成':'未完成'}</small>
    </li>)}</ul>:<p className="tm-secondary">无</p>}
  </section>;
  return <Drawer title={<TaskReferenceText text={task.title} links={false}/>} open size={420} onClose={onClose} className="tm-task-side" destroyOnHidden>
    {timeline}<dl><div><dt>进度</dt><dd>{progress}%</dd></div><div><dt>负责人</dt><dd>{people.find(person=>person.id===task.ownerId)?.name||''}</dd></div>
      <div><dt>截止日期</dt><dd>{task.dueDate?task.dueDate.split('-').map((v,i)=>i?String(Number(v)):v).join('/'):''}</dd></div></dl>
    {incomplete.length>0&&<p className="tm-warning" role="status">有 {incomplete.length} 项前置任务待完成</p>}
    {links('前置事项',prerequisite)}
    {links('后续任务',successors)}
    <section><h3>最新进展</h3><p><TaskReferenceText text={task.executionNote||'暂无进展'}/></p></section>
  </Drawer>;
}
