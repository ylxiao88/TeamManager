import {dispatchDisplayStage,dispatchOwnerIds} from './dispatch.ts';
import type {Task,Workspace} from './model.ts';
import {personalTaskDeadlines,type PersonalTaskDeadlines} from './task-deadline.ts';

export type ReminderGroup = 'accept'|'review'|'overdue'|'soon'|'mentions';
type WorkReminder = {
  id:string; targetId:string; kind:'task'|'dispatch'; title:string; context?:string;
  archived?:boolean; deadline?:Task; mentionedAt?:string; unread?:boolean;
};

export type WorkReminderList = {
  groups:Record<ReminderGroup,WorkReminder[]>;
  deadlines:PersonalTaskDeadlines;
  mentionIds:string[];
  unreadMentions:number;
  badgeCount:number;
};

export function buildWorkReminders(data:Workspace,personId:string|undefined,today:string,dispatchReadable:boolean,seenMentions:string[]):WorkReminderList {
  const deadlines=personalTaskDeadlines(data,personId,today);
  const groups:WorkReminderList['groups']={accept:[],review:[],overdue:[],soon:[],mentions:[]};
  const seen=new Set(seenMentions);
  const projectById=new Map(data.projects.map(project=>[project.id,project]));
  const taskReminder=(task:Task):WorkReminder=>({id:task.id,targetId:task.id,kind:'task',title:task.title,context:projectById.get(task.projectId)?.name,
    archived:task.archived||projectById.get(task.projectId)?.archived});
  for(const key of ['overdue','soon'] as const)groups[key]=deadlines[key].map(task=>({...taskReminder(task),deadline:task}));

  if(personId){
    for(const task of data.tasks){
      if(task.deletedAt)continue;
      for(const {id,personId:mentioned,at} of task.executionMentions||[]){
        if(mentioned===personId)groups.mentions.push({...taskReminder(task),id,mentionedAt:at,unread:!seen.has(id)});
      }
    }
    for(const item of dispatchReadable?data.dispatches||[]:[]){
      if(item.deletedAt)continue;
      const reminder:WorkReminder={id:item.id,targetId:item.id,kind:'dispatch',title:item.goal,context:'交办事项',archived:!!item.archivedAt};
      if(!item.archivedAt){
        const stage=dispatchDisplayStage(item);
        if(stage==='pending'&&dispatchOwnerIds(item).includes(personId))groups.accept.push(reminder);
        if(stage==='review'&&item.issuerId===personId)groups.review.push(reminder);
      }
      for(const {id,personId:mentioned,at} of item.mentions){
        if(mentioned===personId)groups.mentions.push({...reminder,id,mentionedAt:at,unread:!seen.has(id)});
      }
    }
  }
  groups.mentions.sort((left,right)=>(right.mentionedAt||'').localeCompare(left.mentionedAt||''));
  const mentionIds=groups.mentions.map(item=>item.id);
  const unreadMentions=groups.mentions.filter(item=>item.unread).length;
  const badgeCount=unreadMentions+groups.accept.length+groups.review.length+groups.overdue.length+groups.soon.length;
  return {groups,deadlines,mentionIds,unreadMentions,badgeCount};
}
