import {useState} from 'react';
import {ChevronRight,Search} from 'lucide-react';
import type {Activity} from './model';
import {TaskReferenceText,TaskTextInput} from './TaskReferenceText';
import {activitiesForProject,searchActivities} from './workspace-activity';

const dateTime=new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
});
type Props={activities:Activity[]} & (
  {scope:'recent';onOpenAll?:()=>void} |
  {scope:'project';projectId:string} |
  {scope:'team'}
);

export function WorkspaceActivities(props:Props){
  const [query,setQuery]=useState('');
  const {scope,activities}=props;
  const entries=scope==='project'?activitiesForProject(activities,props.projectId):activities;
  const visible=scope==='recent'?entries.slice(0,5):searchActivities(entries,query);
  const title=scope==='recent'?'最近动态':scope==='project'?'项目动态':'活动记录';
  return <section className="tm-card tm-section" aria-label={title}>
    <div className="tm-sectionhead">
      {scope==='team'?<span className="tm-secondary">共 {entries.length} 条动态</span>:<h2>{title}</h2>}
      {scope==='recent'&&props.onOpenAll&&<button type="button" className="tm-button ghost" onClick={props.onOpenAll}>查看全部 <ChevronRight size={14}/></button>}
      {scope!=='recent'&&<div className="tm-search"><Search size={15}/><TaskTextInput searchTasks className="tm-input"
        aria-label="搜索活动内容" placeholder="搜索活动内容" value={query} onValueChange={setQuery}/></div>}
    </div>
    {visible.length?<div className="tm-list">{visible.map(item=><ActivityRow key={item.id} item={item}/>)}</div>:
      <div className="tm-empty"><strong>{query.trim()?'没有匹配的活动记录':scope==='project'?'暂无本项目动态':'暂无活动记录'}</strong></div>}
  </section>;
}

function ActivityRow({item}:{item:Activity}){
  const date=new Date(item.at);
  return <div className="tm-listitem">
    <span className="tm-timeline-dot"/>
    <span style={{flex:1}}><span className="tm-primarytext">{item.actor}</span>{'　'}
      <span className="tm-secondary">{item.action}</span>{'　'}<b><TaskReferenceText text={item.target}/></b>
      {!Number.isNaN(date.getTime())&&<time className="tm-secondary" dateTime={item.at}>{dateTime.format(date)}</time>}
    </span>
  </div>;
}
