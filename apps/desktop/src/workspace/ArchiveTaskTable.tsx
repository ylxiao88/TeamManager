import {CellText} from "./TableTextPreview";
import {tableProgressTone, tableStatusTone} from "./table-status";
import WorkspaceTable,{WorkspaceTableRow,FullWidthCell} from './TableColumns';
import {DateDisplay,NumberDisplay,RelationDisplay} from './TableDisplay';
import {useRowDrag} from './useRowDrag';
import {rowGroup,type Placement} from './row-order';
"use client";
import {useMemo,useState,type CSSProperties} from 'react';
import {ChevronDown,ChevronRight,FileText,FolderKanban,RefreshCw} from 'lucide-react';
import {TASK_STATUS,type Person,type Project,type Task} from './model';
import {archiveTaskForest,archiveTreeRows,createArchiveTreeKeys,createTaskRestoreCheck} from './archive-task-tree';

const date=(value?:string)=>value?new Date(`${value.slice(0,10)}T00:00:00`).toLocaleDateString('zh-CN',{year:'numeric',month:'numeric',day:'numeric'}):'';
type Props={tasks:Task[];projects:Project[];people:Person[];busy?:boolean;includeAll?:boolean;onView?:(id:string)=>void;onRestore?:(task:Task)=>void;revision?:number;onReorder?:(id:string,targetId:string,placement:Placement,revision:number)=>Promise<boolean>};
export default function ArchiveTaskTable({tasks,projects,people,busy=false,includeAll=false,onView,onRestore,onReorder,revision=0}:Props){
  const [keys]=useState(()=>createArchiveTreeKeys()),[collapsed,setCollapsed]=useState<Set<string>>(()=>new Set());
  const forest=useMemo(()=>archiveTaskForest(tasks,projects,includeAll,keys),[tasks,projects,includeAll,keys]);
  const restoreBlock=useMemo(()=>createTaskRestoreCheck(tasks,projects),[tasks,projects]);
  const rows=archiveTreeRows(forest,collapsed),allRows=archiveTreeRows(forest),count=forest.reduce((sum,node)=>sum+node.count,0);
  const sort=useRowDrag({rows:rows.filter(row=>row.node.task).map(({node})=>({id:node.task!.id,label:node.title,group:rowGroup('tasks',node.task!)})),disabled:busy||!onReorder,revision,onMove:(id,target,placement,version)=>onReorder?onReorder(id,target,placement,version):Promise.resolve(false)});
  const toggle=(key:string)=>setCollapsed(current=>{const next=new Set(current);next.has(key)?next.delete(key):next.add(key);return next;});
  const toolbar=<div className="tt-toolbar"><span className="tm-secondary">共 {count} 项任务 · 保留上级层级</span><div className="tm-actions"><button className="tm-button" type="button" disabled={!count} onClick={()=>setCollapsed(new Set())}>全部展开</button><button className="tm-button" type="button" disabled={!count} onClick={()=>setCollapsed(new Set(allRows.filter(row=>row.node.children.length).map(row=>row.node.key)))}>全部收起</button></div></div>;
  return <section className="tt-wrap archive-tree">
    {sort.status}<WorkspaceTable kind="archiveTasks" toolbar={toolbar} scope={includeAll?'archive-project-tasks':'archiveTasks'} className="tm-table tt-table archive-task-table" aria-label="归档任务层级"><tbody>{rows.map(({node,depth})=>{
      const expanded=!collapsed.has(node.key),branch=!!node.children.length;
      const expand=<button className="tt-expand" type="button" disabled={!branch} aria-label={`${expanded?'收起':'展开'}：${node.title}`} aria-expanded={branch?expanded:undefined} onClick={()=>toggle(node.key)}>{branch?(expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>):<span/>}</button>;
      if(node.kind==='project')return <tr className="archive-project-row" key={node.key}><FullWidthCell><div className="tt-title-cell">{expand}<FolderKanban size={15}/><CellText readOnly text={node.title}><strong>{node.title}</strong></CellText>{node.projectCode&&<span className="tm-badge">{node.projectCode}</span>}<span className="tm-secondary">{node.count} 项</span></div></FullWidthCell></tr>;
      const task=node.task,block=task?restoreBlock(task):'';
      return <WorkspaceTableRow row={task?{id:task.id,label:task.title}:undefined} key={node.key} {...(task?sort.rowProps(task.id):{})} className={`tt-tree-row ${task?'archive-task-row':'archive-context-row'} ${task?sort.rowProps(task.id).className:''}`} data-task-id={task?.id} data-level={depth}>
        <td><div className="tt-title-cell tt-tree-title" style={{'--tt-depth':Math.min(depth-1,8)} as CSSProperties}>
          {task&&onReorder&&sort.handle(task.id)}{expand}<div className="tt-tree-label"><CellText className="tt-title" readOnly text={node.title}/>{!task&&<span className="tm-badge" title="保留原始上级层级的上下文信息">上级信息</span>}{task&&!node.historical&&<span className="tm-badge" title="未保存当前归档的上级快照，按当前关联展示">当前关联</span>}</div>
        </div></td>
        <td><CellText readOnly text={task&&depth===1?node.projectCode:''}/></td>
        <td className="tm-status-cell">{task&&<span className={`tm-badge ${tableStatusTone(task.status)}`}>{TASK_STATUS[task.status]}</span>}</td>
        <td><RelationDisplay names={[task?people.find(p=>p.id===task.ownerId)?.name||'':'']}/></td>
        <td data-progress-tone={task?tableProgressTone(task.progress,task.status==="cancelled"):undefined}>{task&&<NumberDisplay value={task.progress}>
          <div className="tt-auto-progress"><span className="tt-progress"><span style={{width:`${Math.max(0,Math.min(100,task.progress))}%`}}/></span><small>{task.progress}%</small></div>
        </NumberDisplay>}</td>
        <td>{task&&<DateDisplay start={task.startDate} value={task.dueDate}>{[date(task.startDate),date(task.dueDate)].filter(Boolean).join(' – ')}</DateDisplay>}</td>
        <td className="tt-execution-cell"><CellText readOnly text={task?.executionNote||''}/></td>
        <td>{task&&node.historical&&<DateDisplay value={task.archiveContext?.archivedAt}/>}</td>
        <td>{task&&<div className="tm-actions">{onView&&<button className="tm-button" type="button" disabled={busy} aria-label={`查看归档任务：${task.title}`} onClick={()=>onView(task.id)}><FileText size={13}/>详情</button>}{onRestore&&task.archived&&<button className="tm-button" type="button" disabled={busy||!!block} title={block||'恢复本项，保留原历史'} aria-label={`恢复归档任务：${task.title}`} onClick={()=>onRestore(task)}><RefreshCw size={13}/>恢复</button>}</div>}</td>
      </WorkspaceTableRow>;
    })}{!rows.length&&<tr><FullWidthCell className="tt-empty">暂无归档任务。</FullWidthCell></tr>}</tbody></WorkspaceTable>
  </section>;
}
