import type {Activity} from './model.ts';
import {referenceLabelText} from './task-reference-text.ts';

export function activitiesForProject(activities:Activity[],projectId:string):Activity[] {
  return activities.filter(entry=>entry.record?.projectId===projectId||
    (entry.record?.kind==='project'&&entry.record.id===projectId));
}

export function searchActivities(activities:Activity[],query:string):Activity[] {
  const search=query.trim().toLocaleLowerCase();
  return search?activities.filter(({actor,action,target})=>
    `${actor} ${action} ${referenceLabelText(target)}`.toLocaleLowerCase().includes(search)):activities;
}
