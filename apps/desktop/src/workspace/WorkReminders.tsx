import {ChevronRight} from 'lucide-react';
import TaskDeadline from './TaskDeadline';
import {TaskReferenceText} from './TaskReferenceText';
import type {ReminderGroup,WorkReminderList} from './work-reminders';
import './task-deadline-reminders.css';

const reminderGroups:readonly [ReminderGroup,string][]=[['accept','待承接'],['review','待确认'],['overdue','已逾期'],['soon','7 天内到期'],['mentions','提及我的']];
const mentionTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short'});

export default function WorkReminders({reminders,today,onTask,onDispatch,onMentionRead}: {
  reminders:WorkReminderList;today:string;
  onTask:(id:string,archived:boolean)=>void;onDispatch:(id:string)=>void;onMentionRead?:(id:string)=>void;
}){
  const {groups}=reminders;
  if(!reminderGroups.some(([group])=>groups[group].length))return <p className="tm-secondary tm-deadline-empty">暂无待处理提醒</p>;
  return <div className="tm-deadline-reminders">
    {reminderGroups.filter(([group])=>groups[group].length).map(([group,label])=><section key={group} aria-label={label}
      data-reminder-group={group} data-deadline-group={group==='overdue'||group==='soon'?group:undefined}>
      <header><strong>{label}</strong><span>{groups[group].length} 项</span></header>
      {groups[group].map(item=><button key={item.id} type="button" className="tm-personal-task" data-reminder-target-id={item.targetId} onClick={()=>{
        if(item.unread)onMentionRead?.(item.id);
        if(item.kind==='dispatch')onDispatch(item.targetId);else onTask(item.targetId,!!item.archived);
      }}>
        <span><strong><TaskReferenceText text={item.title} links={false}/></strong>{item.context&&<small><TaskReferenceText text={item.context} links={false}/></small>}</span>
        {item.deadline?<span className="tm-deadline-reminder-date"><TaskDeadline task={{...item.deadline,status:'in_progress'}} today={today}/>
          <time dateTime={item.deadline.dueDate}>{item.deadline.dueDate.split('-').map(Number).join('/')}</time></span>
          :<span className="tm-deadline-reminder-date">{item.unread&&<small>未读</small>}
            {item.mentionedAt&&Number.isFinite(Date.parse(item.mentionedAt))&&<time dateTime={item.mentionedAt}>{mentionTime.format(new Date(item.mentionedAt))}</time>}</span>}
        <ChevronRight size={15} aria-hidden/>
      </button>)}
    </section>)}
  </div>;
}
