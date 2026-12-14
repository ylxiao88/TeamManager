import {useEffect,useMemo,useState,type ReactNode} from 'react';
import {FileText,RotateCcw} from 'lucide-react';
import ArchiveTaskTable from './ArchiveTaskTable';
import {createTaskRestoreCheck} from './archive-task-tree';
import {canManageDispatchRow,dispatchOwnerIds,type Dispatch} from './dispatch';
import {showInfo} from './dialogs';
import type {MarketOpportunity,Person,Procurement,Project,Task} from './model';
import WorkspaceTable,{FullWidthCell,WorkspaceTableRow} from './TableColumns';
import {RelationDisplay} from './TableDisplay';
import {CellText} from './TableTextPreview';
import {useWorkspaceRowDrag} from './useRowDrag';

type ArchivedKind='project'|'task'|'procurement'|'dispatch';
type ArchiveDetailsKind=Exclude<ArchivedKind,'dispatch'>;
type DeletedKind=Exclude<RecoveryKind,'procurement'>;
export type RecoveryKind=ArchivedKind|'person'|'market';
export type RecoveryRequest={view:'archived'|'deleted';kind:RecoveryKind;sequence:number};
type RecoverySelection=Pick<RecoveryRequest,'view'|'kind'>;
type RowAct=(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;
type Props={
  projects:Project[]; tasks:Task[]; purchases:Procurement[]; people:Person[]; market:MarketOpportunity[];
  busy?:boolean; revision:number; act:RowAct;
  onRestore:(kind:ArchiveDetailsKind,id:string,restore?:boolean)=>void;
  onView:(kind:ArchiveDetailsKind,id:string)=>void;
  dispatchArchive?:{count:number;focusedId?:string;content:ReactNode;onLeave:()=>void};
  deletedDispatches?:Dispatch[];dispatchPersonId?:string;canRestoreDispatch?:boolean;
  request?:RecoveryRequest|null;
};
type DeletedRow={id:string;name:string;detail?:string;owner?:string;project?:string;restoreBlock?:string};

const labels:Record<RecoveryKind,string>={project:'项目',task:'任务',procurement:'采购',dispatch:'交办',person:'人员',market:'市场开发'};
const restoreActions:Record<Exclude<DeletedKind,'dispatch'>,string>={project:'restore_project',task:'restore_task',person:'restore_person',market:'restore_market'};

export function WorkspaceRecovery({projects,tasks,purchases,people,market,act,revision,busy=false,onView,onRestore,
  dispatchArchive,deletedDispatches,dispatchPersonId,canRestoreDispatch,request}:Props){
  const [selection,setSelection]=useState<RecoverySelection>(request??{view:'archived',kind:'project'});
  const focusedDispatch=dispatchArchive?.focusedId;
  useEffect(()=>{if(request)setSelection(request);},[request]);
  useEffect(()=>{if(focusedDispatch)setSelection({view:'archived',kind:'dispatch'});},[focusedDispatch]);
  const archivedProjects=projects.filter(project=>project.archived&&!project.deletedAt);
  const archivedTasks=tasks.filter(task=>task.archived&&!task.deletedAt);
  const projectById=new Map(projects.map(project=>[project.id,project]));
  const taskRestoreBlock=useMemo(()=>createTaskRestoreCheck(tasks,projects),[tasks,projects]);
  const archivedPurchases=purchases.filter(purchase=>purchase.archived&&!projectById.get(purchase.projectId)?.deletedAt);
  const personName=new Map(people.map(person=>[person.id,person.name]));
  const archivedKinds:ArchivedKind[]=dispatchArchive?['project','task','procurement','dispatch']:['project','task','procurement'];
  const deletedKinds:DeletedKind[]=deletedDispatches?['project','task','dispatch','person','market']:['project','task','person','market'];
  const archivedCount={project:archivedProjects.length,task:archivedTasks.length,procurement:archivedPurchases.length,dispatch:dispatchArchive?.count??0};
  const deletedRows:Record<DeletedKind,DeletedRow[]>={
    project:projects.filter(project=>project.deletedAt).map(project=>({id:project.id,name:project.name,detail:project.code||project.description,owner:personName.get(project.ownerId)})),
    task:tasks.filter(task=>task.deletedAt).map(task=>({id:task.id,name:task.title,detail:task.description,owner:personName.get(task.ownerId),
      project:projectById.get(task.projectId)?.name,restoreBlock:taskRestoreBlock(task)})),
    person:people.filter(person=>person.deletedAt).map(person=>({id:person.id,name:person.name,detail:[person.role,person.department].filter(Boolean).join(' · ')})),
    market:market.filter(item=>item.deletedAt).map(item=>({id:item.id,name:item.customer,detail:item.requirement,owner:item.ownerIds.map(id=>personName.get(id)).filter(Boolean).join('、')})),
    dispatch:(deletedDispatches??[]).map(item=>({id:item.id,name:item.goal,owner:dispatchOwnerIds(item).map(id=>personName.get(id)).filter(Boolean).join('、'),
      restoreBlock:!canManageDispatchRow(item,dispatchPersonId??'')?'只有发起人可以恢复交办':!canRestoreDispatch?'当前无法提交交办修改':''})),
  };
  const archiveKind=archivedKinds.find(kind=>kind===selection.kind)??'project';
  const deletedKind=deletedKinds.find(kind=>kind===selection.kind)??'project';
  const archived=selection.view==='archived';
  const kind=archived?archiveKind:deletedKind;
  const kinds=archived?archivedKinds.map(kind=>({kind,count:archivedCount[kind]})):
    deletedKinds.map(kind=>({kind,count:deletedRows[kind].length}));
  const select=(next:RecoverySelection)=>{
    if(selection.view==='archived'&&kind==='dispatch'&&(next.view!=='archived'||next.kind!=='dispatch'))dispatchArchive?.onLeave();
    setSelection(next);
  };
  const restoreArchive=(kind:ArchiveDetailsKind,item:Project|Task|Procurement)=>{
    if('projectId' in item&&projectById.get(item.projectId)?.archived){showInfo('请先恢复所属项目，再恢复这条记录。');return;}
    onRestore(kind,item.id,true);
  };

  return <>
    <div className="tt-view-switch" role="group" aria-label="档案类别">
      <button type="button" aria-pressed={selection.view==='archived'} onClick={()=>select({view:'archived',kind})}>已归档</button>
      <button type="button" aria-pressed={selection.view==='deleted'} onClick={()=>select({view:'deleted',kind})}>已删除</button>
    </div>
    <div className="tm-tabs" role="group" aria-label="记录类型">
      {kinds.map(({kind:option,count})=><button type="button" key={option} className={`tm-tab ${kind===option?'active':''}`}
        aria-pressed={kind===option} onClick={()=>select({...selection,kind:option})}>
        {labels[option]}　{count}
      </button>)}
    </div>
    {!archived?<DeletedList kind={deletedKind} rows={deletedRows[deletedKind]} busy={busy}
      onView={deletedKind==='project'||deletedKind==='task'?id=>onView(deletedKind,id):undefined}
      onRestore={id=>deletedKind==='dispatch'?act('change_dispatch',{operation:'restore_deleted',id},revision):act(restoreActions[deletedKind],{id},revision)}/>:
      archiveKind==='dispatch'?dispatchArchive?.content:archiveKind==='task'?
        <ArchiveTaskTable tasks={tasks} projects={projects} people={people} busy={busy} revision={revision}
          onReorder={(id,targetId,placement,version)=>act('reorder_rows',{kind:'tasks',id,targetId,placement},version)}
          onView={id=>onView('task',id)} onRestore={task=>restoreArchive('task',task)}/>:
        <ArchivedList kind={archiveKind} rows={archiveKind==='procurement'?archivedPurchases:archivedProjects} busy={busy}
          revision={revision} act={act} personName={personName} projectById={projectById} onView={onView} onRestore={restoreArchive}/>}
  </>;
}

function DeletedList({kind,rows,busy,onRestore,onView}:{kind:DeletedKind;rows:DeletedRow[];busy:boolean;onRestore:(id:string)=>Promise<boolean>;onView?:(id:string)=>void}){
  return <WorkspaceTable kind="archives" scope={`deleted-${kind}`} className="tm-table archive-list-table" aria-label={`已删除${labels[kind]}`}><tbody>
    {rows.map(row=><WorkspaceTableRow key={row.id} row={{id:row.id,label:row.name}}>
      <td><CellText className="tm-primarytext" readOnly text={row.name}/><CellText className="tm-secondary" readOnly text={row.detail??''}/></td>
      <td>{labels[kind]}</td><td><RelationDisplay names={[row.owner??'']}/></td><td><RelationDisplay names={[row.project??'']}/></td>
      <td><span className="tm-badge red">已删除</span></td>
      <td><div className="tm-actions">
        {onView&&<button type="button" className="tm-button" disabled={busy} onClick={()=>onView(row.id)}><FileText size={13}/>查看详情</button>}
        <button type="button" className="tm-button" aria-label={`恢复已删除${labels[kind]}：${row.name}`} disabled={busy||!!row.restoreBlock}
          title={row.restoreBlock||undefined} onClick={()=>void onRestore(row.id)}><RotateCcw size={13}/>恢复</button>
      </div></td>
    </WorkspaceTableRow>)}
    {!rows.length&&<tr><FullWidthCell className="tt-empty">暂无已删除{labels[kind]}。</FullWidthCell></tr>}
  </tbody></WorkspaceTable>;
}

function ArchivedList({kind,rows,busy,revision,act,personName,projectById,onView,onRestore}:{
  kind:'project'|'procurement';rows:(Project|Procurement)[];busy:boolean;revision:number;act:RowAct;personName:Map<string,string>;
  projectById:Map<string,Project>;onView:Props['onView'];onRestore:(kind:'project'|'procurement',item:Project|Procurement)=>void;
}){
  const sort=useWorkspaceRowDrag(kind==='project'?'projects':'procurements',rows,revision,act,busy);
  return <>{sort.status}<WorkspaceTable key={kind} kind="archives" scope={`archive-${kind}`} className="tm-table archive-list-table" aria-label={`已归档${labels[kind]}`}><tbody>
    {rows.map(item=>{
      const name='name' in item?item.name:item.title;
      return <WorkspaceTableRow key={item.id} row={{id:item.id,label:name}} {...sort.rowProps(item.id)}>
        <td><div className="tm-sort-name">{sort.handle(item.id)}<div style={{minWidth:0}}>
          <CellText className="tm-primarytext" readOnly text={name}/>
          <CellText className="tm-secondary" readOnly text={('code' in item?item.code:item.supplier)||item.description}/>
        </div></div></td><td>{labels[kind]}</td><td><RelationDisplay names={[personName.get(item.ownerId)??'']}/></td>
        <td><RelationDisplay names={['projectId' in item?projectById.get(item.projectId)?.name??'':'']}/></td>
        <td><span className="tm-badge">只读档案</span></td>
        <td><div className="tm-actions"><button type="button" className="tm-button" disabled={busy} onClick={()=>onView(kind,item.id)}><FileText size={13}/>查看详情</button>
          <button type="button" className="tm-button" disabled={busy} onClick={()=>onRestore(kind,item)}><RotateCcw size={13}/>恢复</button></div></td>
      </WorkspaceTableRow>;
    })}
    {!rows.length&&<tr><FullWidthCell className="tt-empty">暂无已归档{labels[kind]}。</FullWidthCell></tr>}
  </tbody></WorkspaceTable></>;
}
