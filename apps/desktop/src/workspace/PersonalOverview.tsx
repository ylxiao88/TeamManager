import {TaskReferenceText} from './TaskReferenceText';
import {ArrowLeft,ChevronRight} from 'lucide-react';
import {useLayoutEffect,useRef,useState} from 'react';
import {PROJECT_STATUS,type Person,type Task,type Workspace} from './model';
import type {WorkReminderList} from './work-reminders';
import WorkReminders from './WorkReminders';
import './beta4-overview.css';

const categories={projects:'参与项目',tasks:'待办任务',purchases:'待办采购',market:'负责需求'} as const;
type Category=keyof typeof categories;
const byDeadline=(a:Task,b:Task)=>(a.dueDate||'9999').localeCompare(b.dueDate||'9999');

export default function PersonalOverview({person,data,reminders,today,formatDate,onTask,onProject,onDispatch,onMentionRead,onChooseName}:{
  person?:Person;data:Workspace;reminders:WorkReminderList;today:string;formatDate:(date:string)=>string;
  onTask:(id:string,archived:boolean)=>void;onDispatch:(id:string)=>void;onMentionRead?:(id:string)=>void;onChooseName?:()=>void;
  onProject?:(id:string)=>void;
}){
  const [selection,setSelection]=useState<{personId:string;category:Category}|null>(null);
  const selected=selection&&selection.personId===person?.id?selection.category:null;
  const listHeading=useRef<HTMLHeadingElement>(null);
  const statsTrigger=useRef<HTMLButtonElement|null>(null);
  const returnFocus=useRef(false);
  useLayoutEffect(()=>{
    if(selected){listHeading.current?.focus();return;}
    if(returnFocus.current){
      statsTrigger.current?.focus();
      returnFocus.current=false;
    }
  },[selected]);

  if(!person||person.deletedAt){
    return <section className="tm-card tm-section tm-personal-overview" aria-label="我的工作">
      <div className="tm-sectionhead"><h2>我的工作</h2></div>
      <p className="tm-secondary">{onChooseName?'选择本人姓名后即可查看个人工作。':'请管理员在「工作组与网络」中将此设备关联到人员，即可查看个人工作。'}</p>
      {onChooseName&&<button type="button" className="tm-button" onClick={onChooseName}>选择本人姓名</button>}
    </section>;
  }

  const projectById=new Map(data.projects.map(project=>[project.id,project]));
  const activeProjects=data.projects.filter(project=>!project.archived&&!project.deletedAt);
  const activeProjectIds=new Set(activeProjects.map(project=>project.id));
  const myProjects=activeProjects.filter(project=>project.ownerId===person.id||project.memberIds.includes(person.id));
  const {pending:myTasks,overdue,soon}=reminders.deadlines;
  const myPurchases=data.procurements.filter(purchase=>!purchase.archived&&purchase.status==='active'&&activeProjectIds.has(purchase.projectId)&&
    (purchase.ownerId===person.id||purchase.steps.some(step=>step.status!=='done'&&step.ownerId===person.id)));
  const myMarket=(data.marketOpportunities||[]).filter(item=>!item.deletedAt&&item.ownerIds.includes(person.id));
  const reminded=new Set([...overdue,...soon].map(task=>task.id));
  const otherTasks=myTasks.filter(task=>!reminded.has(task.id)).sort(byDeadline);
  const counts={projects:myProjects.length,tasks:myTasks.length,purchases:myPurchases.length,market:myMarket.length};
  const openList=(category:Category,button:HTMLButtonElement)=>{
    statsTrigger.current=button;
    setSelection({personId:person.id,category});
  };
  const taskRow=(task:Task)=><button type="button" key={task.id} className="tm-personal-task" onClick={()=>onTask(task.id,false)}>
    <span><strong><TaskReferenceText text={task.title} links={false}/></strong><small><TaskReferenceText text={projectById.get(task.projectId)?.name||""} links={false}/></small></span>
    <span>{task.dueDate?formatDate(task.dueDate):'未排期'}</span>
    <ChevronRight size={15} aria-hidden/>
  </button>;

  return <section className="tm-card tm-section tm-personal-overview" aria-label="我的工作">
    <div className="tm-sectionhead"><h2>我的工作</h2></div>
    <div className="tm-personal-stats" role="group" aria-label="个人工作统计">
      {(Object.keys(categories) as Category[]).map(category=><button type="button" className="tm-personal-stat"
        key={category} aria-pressed={selected===category} onClick={event=>openList(category,event.currentTarget)}>
        <span className="tm-personal-stat-label">{categories[category]}<ChevronRight size={14} aria-hidden/></span>
        <span className="tm-personal-stat-total">{counts[category]}
          {category==='tasks'&&overdue.length>0&&<small>{overdue.length} 项已逾期</small>}
          {category==='tasks'&&soon.length>0&&<small className="tm-deadline-soon-count">{soon.length} 项临期</small>}
        </span>
      </button>)}
    </div>
    {selected&&<div className="tm-personal-drilldown">
      <div className="tm-personal-list-head">
        <h3 tabIndex={-1} ref={listHeading}>{categories[selected]} <span className="tm-secondary">{counts[selected]} 项</span></h3>
        <button type="button" className="tm-button" onClick={()=>{returnFocus.current=true;setSelection(null);}}>
          <ArrowLeft size={14} aria-hidden/>返回我的工作
        </button>
      </div>
      {!counts[selected]&&<p className="tm-secondary">暂无{categories[selected]}</p>}
      <div className="tm-list">
        {selected==='tasks'&&[...myTasks].sort(byDeadline).map(taskRow)}
        {selected==='projects'&&myProjects.map(project=>{
          const content=<><span><strong><TaskReferenceText text={project.name} links={false}/></strong>
            <small>{[project.code,PROJECT_STATUS[project.status]].filter(Boolean).join(' · ')}</small></span>
            <span>{project.dueDate?formatDate(project.dueDate):'未排期'}</span></>;
          return onProject
            ?<button type="button" className="tm-personal-task" key={project.id} onClick={()=>onProject(project.id)}>{content}<ChevronRight size={15} aria-hidden/></button>
            :<div className="tm-personal-task tm-personal-list-record" key={project.id}>{content}</div>;
        })}
        {selected==='purchases'&&myPurchases.map(purchase=><div className="tm-personal-task tm-personal-list-record" key={purchase.id}>
          <span><strong><TaskReferenceText text={purchase.title} links={false}/></strong>
            <small><TaskReferenceText text={projectById.get(purchase.projectId)?.name||''} links={false}/></small></span>
          <span>{purchase.dueDate?formatDate(purchase.dueDate):'未排期'}</span>
        </div>)}
        {selected==='market'&&myMarket.map(item=><div className="tm-personal-task tm-personal-list-record" key={item.id}>
          <span><strong><TaskReferenceText text={item.requirement||item.customer} links={false}/></strong>
            <small>{item.requirement?item.customer:''}</small></span>
          <span>{item.status}</span>
        </div>)}
      </div>
    </div>}
    <div hidden={!!selected}>
      <h3>待处理提醒</h3>
      <WorkReminders reminders={reminders} today={today} onTask={onTask} onDispatch={onDispatch} onMentionRead={onMentionRead}/>
      {otherTasks.length>0&&<>
        <div className="tm-personal-list-head">
          <h3>其他待办任务</h3>
          {otherTasks.length>5&&<button type="button" className="tm-button" onClick={event=>openList('tasks',event.currentTarget)}>查看全部待办</button>}
        </div>
        <div className="tm-list">{otherTasks.slice(0,5).map(taskRow)}</div>
      </>}
    </div>
  </section>;
}
