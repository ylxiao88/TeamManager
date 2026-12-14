import {workLocatorIsOpen} from './editor-focus';
"use client";
import {useEffect,useRef,useState,type KeyboardEvent} from "react";
import {Users} from "lucide-react";
import type {Project,Snapshot} from "./model";
import TableSaveStatus from "./TableSaveStatus";
import PeopleTable from "./PeopleTable";
import PersonPicker from "./PersonPicker";
import {FullWidthCell} from './TableColumns';

type Draft={project:Project;revision:number;memberIds:string[]};
type Props={snapshot:Snapshot;projectId:string;busy:boolean;search:string;setSearch:(value:string)=>void;filter:string;setFilter:(value:string)=>void;act:(action:string,payload:Record<string,unknown>,revision?:number)=>Promise<boolean>;onEditingChange:(value:boolean)=>void};
export default function ProjectMembersTable({snapshot,projectId,busy,search,setSearch,filter,setFilter,act,onEditingChange}:Props){
  const project=snapshot.data.projects.find(p=>p.id===projectId);
  const [personEditing,setPersonEditing]=useState(false),[draft,setDraft]=useState<Draft|null>(null),[saving,setSaving]=useState(false),[failed,setFailed]=useState(false);
  const submitting=useRef(false),cancelled=useRef(false);
  const editing=personEditing||!!draft;
  useEffect(()=>{onEditingChange(editing);},[editing,onEditingChange]);
  useEffect(()=>()=>onEditingChange(false),[onEditingChange]);
  const cancel=()=>{if(submitting.current)return;cancelled.current=true;setDraft(null);};
  const save=async()=>{
    if(!draft||submitting.current||cancelled.current)return;
    if(JSON.stringify(draft.memberIds)===JSON.stringify(draft.project.memberIds)){cancel();return;}
    submitting.current=true;setSaving(true);setFailed(false);
    try{
      const ok=await act("save_project",{...draft.project,memberIds:draft.memberIds},draft.revision);
      if(ok)setDraft(null);else setFailed(true);
    }finally{submitting.current=false;setSaving(false);}
  };
  const keyDown=(e:KeyboardEvent<HTMLFormElement>)=>{
    if(e.nativeEvent.isComposing||e.keyCode===229){if(e.key==="Enter")e.preventDefault();return;}
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();cancel();}
    if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();e.currentTarget.requestSubmit();}
  };
  const manager=draft&&<tr className="tt-editor"><FullWidthCell><form className="tt-cell-editor" aria-label="编辑项目成员名单" onKeyDown={keyDown} onSubmit={e=>{e.preventDefault();if(!busy&&!saving)void save();}} onBlur={e=>{
    const form=e.currentTarget;if(form.contains(e.relatedTarget as Node|null))return;
    window.setTimeout(()=>{if(!workLocatorIsOpen()&&form.isConnected&&!form.contains(document.activeElement)&&!submitting.current&&!cancelled.current&&!busy)form.requestSubmit();},0);
  }}><fieldset disabled={busy||saving}>
    <PersonPicker label="选择项目成员" placeholder="选择项目成员" people={snapshot.data.people} multiple autoOpen disabled={busy||saving}
      lockedPerson={{id:draft.project.ownerId,reason:'项目负责人'}} value={draft.memberIds}
      onChange={memberIds=>setDraft(current=>current?{...current,memberIds}:current)}/>
  </fieldset><TableSaveStatus saving={busy || saving} failed={failed}/></form></FullWidthCell></tr>;
  return <PeopleTable snapshot={snapshot} scopeProjectId={projectId} busy={busy} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} act={act} onEditingChange={setPersonEditing} readOnly={!!draft} beforeRows={manager} toolbarAction={<button className="tm-button primary" type="button" disabled={busy||editing||!project||project.archived||!!project.deletedAt} onClick={()=>{
    if(!project||project.deletedAt)return;cancelled.current=false;setFailed(false);setDraft({project:structuredClone(project),revision:snapshot.revision,memberIds:[...project.memberIds]});
  }}><Users size={14}/>管理项目成员</button>}/>;
}
