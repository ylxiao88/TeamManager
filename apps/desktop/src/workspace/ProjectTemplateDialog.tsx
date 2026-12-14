import {TaskTextInput} from './TaskReferenceText';
import { useState, type FormEvent } from 'react';
import { Alert, Modal, Popconfirm } from 'antd';
import type { Project } from './model';
import { plannedDate, type ProjectTemplate } from './project-planning';

export default function ProjectTemplateDialog({ source, templates, today, busy, notice, onClose, onSave }: {
  source?:Project; templates:ProjectTemplate[]; today:string; busy:boolean; notice:string;
  onClose:()=>void; onSave:(action:string,payload:Record<string,unknown>)=>Promise<boolean>;
}) {
  const [templateId,setTemplateId] = useState(templates[0]?.id || '');
  const [templateName,setTemplateName] = useState(source?.name.slice(0,120) || '');
  const [projectName,setProjectName] = useState('');
  const [code,setCode] = useState('');
  const [startDate,setStartDate] = useState(today);
  const [submitted,setSubmitted] = useState(false);
  const template = templates.find(item=>item.id===templateId);
  const submit = async (event:FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    const saved = source
      ? await onSave('save_project_template',{name:templateName,sourceProjectId:source.id})
      : await onSave('create_project_from_template',{templateId,name:projectName,code,startDate});
    if (saved) onClose();
  };
  return <Modal title={source?'保存为项目模板':'项目模板'} open footer={null} onCancel={onClose}
    closable={!busy} keyboard={!busy} mask={{closable:!busy}}>
    <form className="tm-planning-form" onSubmit={event=>void submit(event)}>
      {source ? <>
        <p className="tm-secondary">从「{source.name}」复用任务层级、前置关系、计划日期和采购节点。新项目从零开始记录进度。</p>
        <label>模板名称<TaskTextInput className="tm-input" aria-label="模板名称" value={templateName} maxLength={120} required
          disabled={busy} onValueChange={value=>setTemplateName(value)}/></label>
      </> : templates.length ? <>
        <label>选择模板<select className="tm-select" aria-label="选择项目模板" value={templateId} disabled={busy} onChange={event=>setTemplateId(event.target.value)}>
          <option value="">选择模板</option>{templates.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        {template&&<>
          <p className="tm-secondary">{template.tasks.length} 项任务 · {template.purchases.length} 个采购流程</p>
          <label>新项目名称<TaskTextInput className="tm-input" aria-label="新项目名称" value={projectName} maxLength={120} required
            disabled={busy} onValueChange={value=>setProjectName(value)}/></label>
          <label>项目编号<input className="tm-input" aria-label="新项目编号" value={code} maxLength={40}
            disabled={busy} onChange={event=>setCode(event.target.value)}/></label>
          <label>项目启动日<input className="tm-input" aria-label="项目启动日" type="date" value={startDate} required
            disabled={busy} onChange={event=>setStartDate(event.target.value)}/></label>
          {startDate&&template.due!==null&&<p className="tm-secondary">平移后的项目截止日 {plannedDate(startDate,template.due).split('-').map(Number).join('/')}</p>}
        </>}
      </> : <p className="tm-secondary">暂无项目模板。打开一个已有任务或采购流程的项目，选择「保存为模板」。</p>}
      {submitted&&notice&&<Alert type="error" title={notice}/>}
      {(source||template)&&<div className="tm-planning-actions">
        {!source&&template&&<Popconfirm title="移除此共享模板？" description="已经从此模板创建的项目仍会保留。"
          okText="移除" cancelText="返回" onConfirm={async()=>{setSubmitted(true);if(await onSave('delete_project_template',{id:template.id}))setSubmitted(false);}}>
          <button type="button" className="tm-button ghost" disabled={busy}>移除模板</button>
        </Popconfirm>}
        <button className="tm-button primary" type="submit" disabled={busy||(source?!templateName.trim():!projectName.trim()||!startDate)}>
          {source?'保存模板':'从模板新建项目'}
        </button>
      </div>}
    </form>
  </Modal>;
}
