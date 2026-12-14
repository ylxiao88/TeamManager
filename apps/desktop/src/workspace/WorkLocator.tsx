import {useLayoutEffect,useMemo,useRef,useState} from 'react';
import {Modal} from 'antd';
import {Search} from 'lucide-react';
import type {Person,Project,Task} from './model';
import {TaskReferenceText,useTaskReferences} from './TaskReferenceText';
import {referenceLabelText,searchTaskReferences} from './task-reference-text';

export type WorkResult={kind:'project'|'task'; id:string; title:string; detail:string; searchable:string};

export function workResults(projects:Project[],tasks:Task[],people:Person[]):WorkResult[]{
  const names=new Map(people.map(person=>[person.id,person.name]));
  const projectsById=new Map(projects.map(project=>[project.id,project]));
  return [
    ...projects.filter(project=>!project.archived&&!project.deletedAt).map((project):WorkResult=>{
      const detail=[project.code,names.get(project.ownerId)].filter(Boolean).join(' · ');
      return {kind:'project',id:project.id,title:project.name,detail,searchable:`${project.name} ${detail}`};
    }),
    ...tasks.filter(task=>!task.archived&&!task.deletedAt&&!projectsById.get(task.projectId)?.archived).map((task):WorkResult=>{
      const project=projectsById.get(task.projectId);
      const detail=[project?.code,project?.name,names.get(task.ownerId)].filter(Boolean).join(' · ');
      return {kind:'task',id:task.id,title:task.title,detail,searchable:`${task.title} ${detail}`};
    })
  ];
}

export default function WorkLocator({items,onClose,onSelect,editing}:{items:WorkResult[];onClose:()=>void;onSelect:(result:WorkResult)=>void;editing:boolean}){
  const {source}=useTaskReferences();
  const [query,setQuery]=useState('');
  const [selected,setSelected]=useState(0);
  const input=useRef<HTMLInputElement>(null);
  const results=useMemo(()=>{
    if(/^[#＃]/.test(query.trimStart())){
      const tasks=new Map(items.filter(item=>item.kind==='task').map(item=>[item.id,item]));
      return searchTaskReferences(source,query,20).flatMap(({id})=>tasks.get(id)??[]);
    }
    const terms=query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    if(!terms.length)return [];
    const find=(kind:WorkResult['kind'])=>items.filter(item=>item.kind===kind&&terms.every(term=>referenceLabelText(item.searchable).toLocaleLowerCase().includes(term))).slice(0,20);
    return [...find('project'),...find('task')];
  },[items,query,source]);
  const active=Math.min(selected,Math.max(0,results.length-1));
  useLayoutEffect(()=>{input.current?.focus();},[]);
  useLayoutEffect(()=>{document.getElementById(`work-result-${active}`)?.scrollIntoView({block:'nearest'});},[active]);
  return <Modal open title="全局定位" footer={null} onCancel={onClose} focusable={{focusTriggerAfterClose:false}} centered
    afterOpenChange={open=>{if(open)input.current?.focus();}}>
    <div data-preserve-table-draft className="tm-locator">
      <div className="tm-search"><Search size={15}/><input ref={input} aria-label="全局搜索" role="combobox" aria-controls="work-locator-results"
        aria-expanded={results.length>0} aria-activedescendant={results.length?`work-result-${active}`:undefined}
        placeholder="搜索项目编号、任务或负责人" className="tm-input" value={query}
        onChange={event=>{setQuery(event.target.value);setSelected(0);}}
        onKeyDown={event=>{
          if(event.nativeEvent.isComposing)return;
          if(event.key==='ArrowDown'||event.key==='ArrowUp'){
            event.preventDefault();if(results.length)setSelected((active+(event.key==='ArrowDown'?1:-1)+results.length)%results.length);
          }else if(event.key==='Enter'&&results[active]){
            event.preventDefault();if(!editing)onSelect(results[active]);
          }
        }}/></div>
      {editing&&<p className="tm-secondary" role="status">当前编辑已保留，完成编辑后可打开搜索结果。</p>}
      <div id="work-locator-results" role="listbox" aria-label="搜索结果" className="tm-locator-results">
        {(['project','task'] as const).map(kind=>{
          const entries=results.filter(result=>result.kind===kind);
          return entries.length>0&&<div role="group" aria-label={kind==='project'?'项目':'任务'} key={kind}>
            <strong>{kind==='project'?'项目':'任务'}</strong>
            {entries.map(result=>{
              const index=results.indexOf(result);
              return <button type="button" key={result.id} id={`work-result-${index}`} role="option" tabIndex={-1}
                aria-selected={index===active} aria-disabled={editing||undefined} onMouseMove={()=>setSelected(index)}
                onClick={()=>!editing&&onSelect(result)}><span><TaskReferenceText text={result.title} links={false}/></span>{result.detail&&<small><TaskReferenceText text={result.detail} links={false}/></small>}</button>;
            })}
          </div>;
        })}
      </div>
      {query.trim()&&!results.length&&<p className="tm-secondary" role="status">没有匹配的项目或任务。</p>}
    </div>
  </Modal>;
}
