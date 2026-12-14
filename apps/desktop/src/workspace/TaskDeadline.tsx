"use client";
import {useEffect,useState} from 'react';
import {nextShanghaiDayDelay,taskDeadline,todayInShanghai,type DeadlineTask} from './task-deadline';
import {DateDisplay} from './TableDisplay';

// One clock per table; equal day strings do not trigger a render each minute.
export function useDeadlineToday(){
  const [today,setToday]=useState(()=>todayInShanghai());
  useEffect(()=>{
    let timer:number;
    const refresh=()=>{
      window.clearTimeout(timer);
      const now=new Date();
      setToday(todayInShanghai(now));
      timer=window.setTimeout(refresh,Math.min(60_000,nextShanghaiDayDelay(now)));
    };
    refresh();
    window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
    return()=>{window.clearTimeout(timer);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);};
  },[]);
  return today;
}
export default function TaskDeadline({task,today}:{task:DeadlineTask;today?:string}){
  const value=taskDeadline(task,today);
  if(!task.dueDate)return null;
  return <span className={`tt-deadline tt-deadline--${value.tone}`} title={value.title} aria-label={`${value.label}，${value.title}`}>
    <DateDisplay value={task.dueDate}>{value.label}</DateDisplay>
  </span>;
}
