const {fs,path,assert,runDir,binarySha256,clients,children,results,record,start,close,until,click,input,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {createHash,randomUUID}=require('node:crypto');

const q=JSON.stringify;
const preview=process.env.TM_PREVIEW_EXPECTED_VERSION||'0.2.37-beta.1';
const responsivenessPreview=preview==='0.2.37-beta.28';
const childInsertPreview=responsivenessPreview||preview==='0.2.37-beta.27';
const exactInsertPreview=childInsertPreview||preview==='0.2.37-beta.26';
const dispatchMenuPreview=exactInsertPreview||preview==='0.2.37-beta.25';
const rowActionsPreview=dispatchMenuPreview||preview==='0.2.37-beta.24';
const completeDispatchPreview=rowActionsPreview||preview==='0.2.37-beta.23';
const flatDispatchPreview=completeDispatchPreview||preview==='0.2.37-beta.22';
const dispatchElapsedPreview=flatDispatchPreview||preview==='0.2.37-beta.21';
const overviewLinksPreview=dispatchElapsedPreview||preview==='0.2.37-beta.20';
const dispatchArchivePreview=overviewLinksPreview||preview==='0.2.37-beta.19';
const inlineDispatchWorkflow=dispatchArchivePreview||preview==='0.2.37-beta.18';
const taskHeadingInsert=inlineDispatchWorkflow||preview==='0.2.37-beta.17';
const plainDispatchGoal=taskHeadingInsert||preview==='0.2.37-beta.16';
const sharedAddRow=plainDispatchGoal||preview==='0.2.37-beta.15';
const referencesPreview=sharedAddRow||preview==='0.2.37-beta.14';
const dispatchCreatePreview=referencesPreview||preview==='0.2.37-beta.13';
const dispatchInlinePreview=dispatchCreatePreview||preview==='0.2.37-beta.12';
const dispatchExecutionPreview=dispatchInlinePreview||preview==='0.2.37-beta.11';
const inlineDispatchPreview=dispatchExecutionPreview||preview==='0.2.37-beta.10';
const dispatchPreview=inlineDispatchPreview||preview==='0.2.37-beta.9';
const ganttTree=dispatchPreview||preview==='0.2.37-beta.8';
const groupedKanban=ganttTree||preview==='0.2.37-beta.7';
const planningViews=groupedKanban||preview==='0.2.37-beta.6';
const noTaskShortcuts=planningViews||preview==='0.2.37-beta.5';
const simpleTaskView=noTaskShortcuts||preview==='0.2.37-beta.4';
const planning=simpleTaskView||['0.2.37-beta.2','0.2.37-beta.3'].includes(preview);
const go=async(cdp,name)=>{
  await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(e=>e.textContent===${q(name)}&&!e.closest('button').disabled)`),name+' available');
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${q(name)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${q(name)}`),name+' opened');
};
const checkText=(cdp,selector,text)=>until(()=>cdp.evaluate(`document.querySelector(${q(selector)})?.textContent.includes(${q(text)})`),text);
const choose=async(cdp,selector,value)=>cdp.evaluate(`(()=>{const e=document.querySelector(${q(selector)});e.value=${q(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
const labeled=(cdp,label,value)=>cdp.evaluate(`(()=>{const e=[...document.querySelectorAll('.tm-task-filters label')].find(e=>e.firstChild.textContent===${q(label)}).querySelector('select');e.value=${q(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const key=async(cdp,name,code,modifier=0)=> {
  const params={key:name,code:name==='k'?'KeyK':name,windowsVirtualKeyCode:code,modifiers:modifier};
  await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',...params});
  await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',...params});
};
const doubleClick=(cdp,label)=>cdp.evaluate(`document.querySelector(${q('[aria-label="'+label+'"]')}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}))`);
const noShortcutButtons=cdp=>cdp.evaluate(`![...document.querySelectorAll('button')].some(button=>['快捷录入任务','快速录入任务','保存为视图'].includes(button.textContent.trim()))`);

function fixtureDevice(n){
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits=[...createHash('sha256').update('workbench-device-'+n).digest()].map(value=>value.toString(2).padStart(8,'0')).join('').padEnd(260,'0');
  return bits.match(/.{5}/g).map(value=>alphabet[parseInt(value,2)]).join('');
}

async function fixtures(A,B,port,withTemplate=false){
  let local=await A.invoke('get_workspace');
  const seed=async(action,payload)=>local=await A.invoke('mutate_workspace',{revision:local.revision,action,payload});
  for(const name of ['周管理员','李成员','王协作者'])await seed('save_person',{name,role:'研发',department:'项目组',email:'',active:true});
  const [owner,member,reviewer]=local.data.people;
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const relative=days=>new Date(Date.parse(today)+days*86_400_000).toISOString().slice(0,10);
  const project=(name,code)=>({name,code,description:'测试版示例项目',ownerId:owner.id,memberIds:[member.id,reviewer.id],status:'active',priority:'medium',startDate:today,dueDate:today,budget:0});
  await seed('save_project',project('平台验收','DEMO-101'));
  await seed('save_project',{...project('服务验证','DEMO-202'),dueDate:withTemplate||planningViews?relative(14):today});
  const alpha=local.data.projects.find(item=>item.code==='DEMO-101'),beta=local.data.projects.find(item=>item.code==='DEMO-202');
  const task=(projectId,title,extra={})=>({projectId,title,description:'测试版示例',executionNote:'等待现场确认',ownerId:owner.id,collaboratorIds:[member.id],status:'in_progress',priority:'medium',startDate:'',dueDate:today,progress:25,dependencyIds:[],milestone:false,...extra});
  await seed('save_task',task(alpha.id,'本周验收里程碑',{milestone:true}));
  const weekly=local.data.tasks.at(-1);
  await seed('save_task',task(beta.id,'跨项目父任务',{ownerId:reviewer.id,collaboratorIds:[],...(withTemplate?{startDate:today,dueDate:relative(8)}:{})}));
  const parent=local.data.tasks.at(-1);
  await seed('save_task',task(beta.id,'前置资料核对',{ownerId:reviewer.id,collaboratorIds:[],...(withTemplate?{startDate:relative(-4),dueDate:relative(-1)}:{})}));
  const prerequisite=local.data.tasks.at(-1);
  await seed('save_task',task(beta.id,'跨项目定位验收',{ownerId:member.id,collaboratorIds:[],parentTaskId:parent.id,dependencyIds:[prerequisite.id],status:'todo',progress:0,
    ...(withTemplate?{startDate:relative(1),dueDate:relative(8)}:{})}));
  const nested=local.data.tasks.at(-1);
  await seed('save_task',task(beta.id,'后续归档核对',{ownerId:member.id,collaboratorIds:[],dependencyIds:[nested.id],status:'todo',progress:0,
    ...(withTemplate?{milestone:true,dueDate:relative(12)}:{})}));
  const next=local.data.tasks.at(-1);
  await seed('save_task',task(alpha.id,'团队逾期待办',{dueDate:'2020-02-06'}));
  for(let n=1;n<=16;n++)await seed('save_task',task(alpha.id,`示例巡检安排 ${String(n).padStart(2,'0')}`,{milestone:n<4}));
  if(planning)await seed('save_procurement',{projectId:beta.id,title:'示例设备采购',description:'',ownerId:owner.id,supplier:'',amount:0,dueDate:today,status:'active',
    steps:[{name:'需求审批',ownerId:'',status:'pending',dueDate:today,note:''},{name:'验收入库',ownerId:'',status:'pending',dueDate:today,note:''}]});
  await A.invoke('create_workgroup',{name:'TeamManager 测试工作组',port});
  const {key}=await A.invoke('get_workgroup_invitation');
  await B.invoke('join_workgroup',{key,port:port+1});
  const getId=async cdp=>(await cdp.invoke('get_local_device')).device_id;
  const [adminId,memberId]=await Promise.all([getId(A),getId(B)]);
  await until(async()=>(await A.invoke('get_workgroup_status')).devices.some(device=>device.device_id===memberId&&device.connected),'initial member connection');
  let snapshot=await A.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  for(const [deviceId,person] of [[adminId,owner],[memberId,member]])snapshot=await A.invoke('edit_shared_workspace',{
    revision:snapshot.revision,action:'bind_device_person',payload:{deviceId,personId:person.id}
  });
  if(withTemplate)snapshot=await A.invoke('edit_shared_workspace',{revision:snapshot.revision,action:'save_project_template',
    payload:{sourceProjectId:beta.id,name:'标准交付流程'}});
  return {owner,member,reviewer,alpha,beta,weekly,parent,nested,next,snapshot};
}

const openProject=async(cdp,name)=>{
  await go(cdp,'项目管理');
  const selector=`[aria-label="查看项目详情：${name}"]`;
  await until(()=>cdp.evaluate(`!!document.querySelector(${q(selector)})`),'project details entry');
  await cdp.evaluate(`document.querySelector(${q(selector)}).click()`);
  await checkText(cdp,'.tm-title',name);
};

async function verifyPlanning(A,B,{alpha,beta,parent,nested,next,memberPerson}){
  assert.equal(await A.evaluate(`document.querySelector('[aria-label="团队办公室"]')===null`),true);
  await openProject(A,beta.name);
  await click(A,'排期','.tm-tabs');
  const row=`[data-schedule-task="${nested.id}"]`;
  await checkText(A,row,'阻塞');
  assert(await A.evaluate(ganttTree
    ? `parseInt(getComputedStyle(document.querySelector(${q(row+' .tm-schedule-name')})).paddingInlineStart)>parseInt(getComputedStyle(document.querySelector('[data-schedule-task="${parent.id}"] .tm-schedule-name')).paddingInlineStart)`
    : `parseInt(document.querySelector(${q(row+' button')}).style.paddingInlineStart)>parseInt(document.querySelector('[data-schedule-task="${parent.id}"] button').style.paddingInlineStart)`));
  const plot=row+' .tm-schedule-bar';
  await A.evaluate(`document.querySelector(${q(plot)}).click()`);
  await until(()=>A.evaluate(`document.querySelector('[data-reminder-target]')?.dataset.sortRow===${q(nested.id)}`),'schedule bar opens real task');
  await click(A,'返回上一位置');
  await checkText(A,row,nested.title);
  const beforeDate=await shared(A);
  const oldTask=beforeDate.data.tasks.find(task=>task.id===nested.id);
  const changedDate='2028-01-13';
  const changed=await B.invoke('edit_shared_workspace',{revision:beforeDate.revision,action:'save_task',payload:{...oldTask,dueDate:changedDate}});
  await waitForRevision(A,changed.revision);
  await until(()=>A.evaluate(`document.querySelector(${q(plot)})?.title.includes('2028/1/13')`),'member date edit updates schedule');
  await A.screenshot('preview-project-schedule');
  const prerequisite=changed.data.tasks.find(task=>task.id===nested.dependencyIds[0]);
  const completed=await B.invoke('edit_shared_workspace',{revision:changed.revision,action:'save_task',payload:{...prerequisite,progress:100,status:'done'}});
  await waitForRevision(A,completed.revision);
  await until(()=>A.evaluate(`!document.querySelector(${q(row+' .tm-schedule-badge')})`),'blocker clears after predecessor completes');
  record('project schedule shows hierarchy and blockers, opens a task and follows authoritative dates and progress');

  await click(A,'保存为模板');
  await input(A,'[aria-label="模板名称"]','交付流程验收模板');
  await click(A,'保存模板','.ant-modal');
  const saved=await until(async()=>{const snapshot=await shared(A);return snapshot.data.projectTemplates?.length&&snapshot;},'template saved by administrator');
  await waitForRevision(B,saved.revision);
  await go(B,'项目管理');
  await click(B,'项目模板');
  await input(B,'[aria-label="新项目名称"]','模板登记示例');
  await input(B,'[aria-label="新项目编号"]','DEMO-T01');
  const launchDate='2030-01-10';
  await B.evaluate(`(()=>{const e=document.querySelector('[aria-label="项目启动日"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${q(launchDate)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await click(B,'从模板新建项目','.ant-modal');
  const clone=await until(async()=>{const result=await shared(A);return result.data.projects.some(project=>project.code==='DEMO-T01')&&result;},'member creates the templated project');
  const created=clone.data.projects.find(project=>project.code==='DEMO-T01');
  const copiedTasks=clone.data.tasks.filter(task=>task.projectId===created.id);
  const copiedNested=copiedTasks.find(task=>task.title===nested.title);
  assert.equal(created.startDate,launchDate);
  assert.equal(copiedNested.parentTaskId,copiedTasks.find(task=>task.title===parent.title).id);
  assert.deepEqual(copiedTasks.find(task=>task.title===next.title).dependencyIds,[copiedNested.id]);
  assert.deepEqual(copiedNested.updates,[]);
  const sourceOffset=Date.parse(changedDate)-Date.parse(beta.startDate);
  assert.equal(copiedNested.dueDate,new Date(Date.parse(launchDate)+sourceOffset).toISOString().slice(0,10));
  assert.equal(clone.data.procurements.filter(purchase=>purchase.projectId===created.id)[0].steps[0].name,'需求审批');
  record('shared template moves dates and creates independent task dependencies and purchase steps for a member');

  await waitForRevision(A,clone.revision);
  await openProject(A,beta.name);
  if(noTaskShortcuts){
    assert(await noShortcutButtons(A),'project detail has no quick entry or save view action');
    await click(A,'新建任务');
    await input(A,'[aria-label="新任务名称"]','表格内新增验收');
    await key(A,'Enter',13);
    await until(async()=>(await shared(A)).data.tasks.some(task=>task.projectId===beta.id&&task.title==='表格内新增验收'),'table creates and saves a real task');
    await until(()=>A.evaluate(`!document.querySelector('.tt-draft-row')`),'table edit closes');
    await go(A,'任务跟踪');
    assert(await noShortcutButtons(A),'task tracking keeps the normal task table only');
    const savedViewId=await A.evaluate(`[...document.querySelector('[aria-label="已保存的任务视图"]').options].find(option=>option.textContent.includes('我的本周测试')).value`);
    await choose(A,'[aria-label="已保存的任务视图"]',savedViewId);
    await click(A,'取消默认入口');
    await go(A,'工作总览');
    assert(await noShortcutButtons(A),'overview has no quick entry action');
    record('quick entry and save-view actions are absent across workspace pages while normal table task creation still saves');
    return;
  }
  await click(A,'快捷录入任务');
  assert.equal(await A.evaluate(`document.querySelector('[aria-label="快捷录入项目"]').value`),beta.id);
  await input(A,'[aria-label="快捷录入内容"]','周五前提交试用材料 @李成员\n  核对配件 @待确认人员\n汇总结果');
  await click(A,'预览任务','.ant-modal');
  assert.equal((await shared(A)).revision,clone.revision,'preview is read-only');
  assert.equal(await A.evaluate(`document.querySelector('[aria-label="第 1 行任务"]').value`),'提交试用材料');
  assert.equal(await A.evaluate(`document.querySelector('[aria-label="第 1 行负责人"]').value`),memberPerson.id);
  assert.equal(await A.evaluate(`document.querySelector('[aria-label="第 2 行层级"]').value`),'1');
  await checkText(A,'.ant-modal','请选择“待确认人员”对应的人员');
  await choose(A,'[aria-label="第 2 行负责人"]',memberPerson.id);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const weekday=(new Date(today).getUTCDay()+6)%7;
  const friday=new Date(Date.parse(today)+((4-weekday+7)%7)*86400000).toISOString().slice(0,10);
  await A.screenshot('preview-quick-entry');
  await click(A,'添加 3 项任务','.ant-modal');
  const added=await until(async()=>{const result=await shared(A);return result.data.tasks.some(task=>task.title==='核对配件')&&result;},'quick entry committed');
  const root=added.data.tasks.find(task=>task.title==='提交试用材料'),child=added.data.tasks.find(task=>task.title==='核对配件');
  assert.equal(added.revision,clone.revision+1,'one transaction for the whole paste');
  assert.equal(root.dueDate,friday);
  assert.equal(child.parentTaskId,root.id);
  assert.equal(child.ownerId,memberPerson.id);
  await openProject(A,alpha.name);
  await click(A,'快捷录入任务');
  await until(()=>A.evaluate(`document.querySelector('[aria-label="快捷录入项目"]')?.value===${q(alpha.id)}`),'project default changes on reopen');
  await key(A,'Escape',27);
  await until(()=>A.evaluate(`!document.querySelector('[aria-label="快捷录入内容"]')`),'quick entry closes');
  await go(A,'任务跟踪');
  const savedViewId=await A.evaluate(`[...document.querySelector('[aria-label="已保存的任务视图"]').options].find(option=>option.textContent.includes('我的本周测试')).value`);
  await choose(A,'[aria-label="已保存的任务视图"]',savedViewId);
  await click(A,'取消默认入口');
  await go(A,'工作总览');
  await click(A,'快捷录入任务');
  await until(()=>A.evaluate(`document.querySelector('[aria-label="快捷录入项目"]')?.value===''&&document.querySelector('[aria-label="快捷录入项目"]').options.length>=3`),'overview can choose a project');
  await key(A,'Escape',27);
  await until(()=>A.evaluate(`!document.querySelector('[aria-label="快捷录入内容"]')`),'overview entry closes');
  record('quick entry previews dates, people and nested rows, then writes the whole paste in a single revision');
}

async function verifyPlanningViews(A,{beta,parent,nested}){
  const mode=(name,section)=>click(A,name,`[aria-label="${section}显示方式"]`);
  const focusRow=id=>until(()=>A.evaluate(`document.activeElement?.dataset.sortRow===${q(id)}`),'focus corresponding table row');
  const clickRow=(id,selector)=>A.evaluate(`document.querySelector(${q(`[data-schedule-row="${id}"] ${selector}`)}).click()`);
  const clickCard=id=>A.evaluate(`document.querySelector(${q(`[data-kanban-card="${id}"]`)}).click()`);
  await go(A,'任务跟踪');
  await choose(A,'[aria-label="任务状态筛选"]','all');
  await A.evaluate(`document.querySelector('[data-sort-row="${parent.id}"] button[aria-expanded="true"]')?.click()`);
  await until(()=>A.evaluate(`!document.querySelector('[data-sort-row="${nested.id}"]')`),'task branch collapsed before switching');
  await mode('甘特图','任务');
  await checkText(A,`[data-schedule-row="${nested.id}"]`,nested.title);
  await clickRow(nested.id,'.tm-schedule-bar');
  await focusRow(nested.id);
  await A.evaluate(`document.querySelector('[data-sort-row="${parent.id}"] button[aria-expanded="true"]').click()`);
  await until(()=>A.evaluate(`!document.querySelector('[data-sort-row="${nested.id}"]')`),'the revealed branch can still be collapsed');
  await mode('甘特图','任务');
  const unfilteredChartCount=await A.evaluate("document.querySelectorAll('[data-schedule-row]').length");
  await input(A,'input[placeholder="搜索任务、进展、项目或负责人"]',nested.title);
  const filteredChart=`document.querySelectorAll('[data-schedule-row]').length<${unfilteredChartCount}&&!!document.querySelector('[data-schedule-row="${parent.id}"]')&&!!document.querySelector('[data-schedule-row="${nested.id}"]')`;
  await until(()=>A.evaluate(filteredChart),'timeline uses the same task search and preserves the parent');
  await key(A,'k',75,2);
  await until(()=>A.evaluate("document.activeElement?.getAttribute('aria-label')==='全局搜索'"),'locator over task timeline');
  await input(A,'[aria-label="全局搜索"]',nested.title);
  await checkText(A,'.tm-locator-results',nested.title);
  await A.evaluate(`[...document.querySelectorAll('.tm-locator-results button')].find(el=>el.textContent.includes(${q(beta.code)})).click()`);
  await focusRow(nested.id);
  await click(A,'返回上一位置');
  await until(()=>A.evaluate(`document.querySelector('[aria-label="任务显示方式"] button[aria-pressed="true"]')?.textContent==='甘特图'&&(${filteredChart})`),'restores task timeline and search after a temporary jump');
  await A.evaluate(`(()=>{const e=document.querySelector('input[placeholder="搜索任务、进展、项目或负责人"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await mode('看板','任务');
  const tasks=(await shared(A)).data.tasks;
  const pre=tasks.find(task=>task.id===nested.dependencyIds[0]);
  const undated=tasks.find(task=>task.title==='表格内新增验收');
  await until(()=>A.evaluate(`document.querySelector('[data-kanban-card="${nested.id}"]')?.closest('[data-kanban-column]')?.dataset.kanbanColumn==='in_progress'&&document.querySelector('[data-kanban-card="${pre.id}"]')?.closest('[data-kanban-column]')?.dataset.kanbanColumn==='done'`),'task board follows derived completion');
  assert.equal(await A.evaluate(`document.querySelector('[data-kanban-card="${undated.id}"] .tm-kanban-meta')?.textContent.trim()`),'0%','a missing deadline remains blank');
  await A.screenshot('task-kanban');
  await clickCard(nested.id);
  await focusRow(nested.id);

  await go(A,'项目管理');
  await mode('甘特图','项目');
  await until(()=>A.evaluate(`document.querySelector('[data-schedule-row="${beta.id}"] .tm-schedule-bar:not(.is-single-date)')?.style.width.endsWith('%')`),'a project with two dates renders a duration bar');
  await clickRow(beta.id,'.tm-schedule-bar');
  await focusRow(beta.id);
  await mode('看板','项目');
  await until(()=>A.evaluate(`document.querySelector('[data-kanban-card="${beta.id}"]')?.closest('[data-kanban-column]')?.dataset.kanbanColumn==='active'`),'project card uses the project status');
  await clickCard(beta.id);
  await focusRow(beta.id);

  const purchases=(await shared(A)).data.procurements;
  const purchase=purchases.find(item=>item.projectId===beta.id),step=purchase.steps[0];
  const stepId=`${purchase.id}/${step.id}`;
  await go(A,'采购管理');
  await A.evaluate(`document.querySelector('[data-sort-row="${purchase.id}"] button[aria-expanded="true"]')?.click()`);
  await mode('甘特图','采购');
  await until(()=>A.evaluate(`document.querySelectorAll('[aria-label="采购甘特图"] .tm-schedule-bar').length>=3&&!!document.querySelector(${q(`[data-schedule-row="${stepId}"] .tm-schedule-bar.is-single-date`)})`),'a purchase and nodes render their true single deadlines');
  await clickRow(stepId,'.tm-schedule-bar');
  await focusRow(stepId);
  await doubleClick(A,`编辑节点截止日期：${step.name}`);
  const dateEditor='.tt-cell-editor input[type="date"]';
  await until(()=>A.evaluate(`!!document.querySelector(${q(dateEditor)})`),'node date editor');
  await A.evaluate(`(()=>{const e=document.querySelector(${q(dateEditor)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'2029-03-17');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await key(A,'Enter',13);
  await until(async()=>(await shared(A)).data.procurements.find(item=>item.id===purchase.id)?.steps[0].dueDate==='2029-03-17','purchase table persists the edited deadline');
  await until(()=>A.evaluate(`!document.querySelector(${q(dateEditor)})`),'date save closes');
  await mode('甘特图','采购');
  await until(()=>A.evaluate(`document.querySelector(${q(`[data-schedule-row="${stepId}"] .tm-schedule-bar`)})?.title.includes('2029/3/17')`),'purchase timeline reflects the updated date');
  await A.screenshot('purchase-gantt');
  await mode('看板','采购');
  await until(()=>A.evaluate(`document.querySelector('[data-kanban-card="${purchase.id}"]')?.closest('[data-kanban-column]')?.dataset.kanbanColumn==='active'`),'purchase board uses the workflow status');
  await clickCard(purchase.id);
  await focusRow(purchase.id);

  await openProject(A,beta.name);
  await mode('看板','任务');
  await checkText(A,'[aria-label="任务看板"]',nested.title);
  await click(A,'采购流程 · 1','.tm-tabs');
  await mode('甘特图','采购');
  await until(()=>A.evaluate(`document.querySelectorAll('[aria-label="采购甘特图"] [data-schedule-row]').length===3`),'project procurement chart stays in project');
  await mode('看板','采购');
  await until(()=>A.evaluate(`document.querySelectorAll('[aria-label="采购看板"] [data-kanban-card]').length===1`),'project purchase board stays in project');
  record('Gantt and Kanban reuse task, project and procurement filters, locate records and reflect original table edits');
}

async function verifyKanbanGroups(A,{beta,nested}){
  const before=await shared(A);
  const undated=before.data.tasks.find(task=>task.title==='表格内新增验收');
  const purchase=before.data.procurements.find(item=>item.projectId===beta.id);
  const select='[aria-label="看板分组"]';
  const card=id=>`[data-kanban-card="${id}"]`;
  const mode=section=>click(A,'看板',`[aria-label="${section}显示方式"]`);
  const setGroup=key=>choose(A,select,key);
  const expectGroup=(id,key)=>until(()=>A.evaluate(`document.querySelector(${q(card(id))})?.closest('[data-kanban-column]')?.dataset.kanbanColumn===${q(key)}`),`${id} grouped under ${key}`);
  const options=()=>A.evaluate(`[...document.querySelectorAll(${q(select+' option')})].map(e=>e.value)`);

  await go(A,'任务跟踪');
  await mode('任务');
  assert.deepEqual(await options(),['status','owner','project']);
  await setGroup('owner');
  await expectGroup(nested.id,nested.ownerId);
  await expectGroup(undated.id,'');
  await checkText(A,card(nested.id)+' .tm-kanban-meta','进行中');
  await checkText(A,'[data-kanban-column=""]','未分配负责人');
  await setGroup('project');
  await expectGroup(nested.id,beta.id);
  await checkText(A,`[data-kanban-column="${beta.id}"] h3`,beta.code);
  const search='input[placeholder="搜索任务、进展、项目或负责人"]';
  await input(A,search,nested.title);
  await until(()=>A.evaluate(`!!document.querySelector(${q(card(nested.id))})&&!document.querySelector(${q(card(undated.id))})`),'grouped board respects search');
  await A.evaluate(`document.querySelector(${q(card(nested.id))}).click()`);
  await until(()=>A.evaluate(`document.activeElement?.dataset.sortRow===${q(nested.id)}`),'grouped card focuses the original task');
  await mode('任务');
  await expectGroup(nested.id,beta.id);
  assert.equal(await A.evaluate(`document.querySelector(${q(select)}).value`),'project','group preference persists when returning from the table');

  await go(A,'项目管理');
  await mode('项目');
  assert.deepEqual(await options(),['status','owner']);
  await setGroup('owner');
  await expectGroup(beta.id,beta.ownerId);
  await A.evaluate(`document.querySelector(${q(card(beta.id))}).click()`);
  await until(()=>A.evaluate(`document.activeElement?.dataset.sortRow===${q(beta.id)}`),'grouped card focuses the original project');

  await go(A,'采购管理');
  await mode('采购');
  await setGroup('owner');
  await expectGroup(purchase.id,purchase.ownerId);
  await setGroup('project');
  await expectGroup(purchase.id,beta.id);

  await openProject(A,beta.name);
  await mode('任务');
  assert.deepEqual(await options(),['status','owner']);
  await setGroup('owner');
  await expectGroup(nested.id,nested.ownerId);
  await click(A,'采购流程 · 1','.tm-tabs');
  await mode('采购');
  assert.deepEqual(await options(),['status','owner']);
  assert.equal(await A.evaluate(`document.querySelector(${q(select)}).value`),'status','project-detail grouping has its own default');
  await setGroup('owner');
  await expectGroup(purchase.id,purchase.ownerId);
  assert.equal((await shared(A)).revision,before.revision,'grouping is a local view preference');
  record('Kanban switches grouping by status, owner and project, preserves search and card navigation, and remembers local choices');
}

async function verifyGanttTree(A,{alpha,beta,parent,nested}){
  const title='三级甘特层级验收';
  const before=await shared(A);
  const updated=await A.invoke('edit_shared_workspace',{revision:before.revision,action:'save_task',payload:{
    projectId:beta.id,parentTaskId:nested.id,title,description:'',ownerId:nested.ownerId,collaboratorIds:[],status:'in_progress',
    priority:'medium',startDate:'',dueDate:'2028-01-15',progress:20,dependencyIds:[],milestone:false,
  }});
  const leaf=updated.data.tasks.find(task=>task.title===title);
  assert(leaf,'third-level test task saved');
  await waitForRevision(A,updated.revision);
  const project=id=>`[data-schedule-project="${id}"]`;
  const row=id=>`[data-schedule-row="${id}"]`;
  const chart='[aria-label="任务甘特图"]';
  const search='input[placeholder="搜索任务、进展、项目或负责人"]';
  const exists=selector=>A.evaluate(`!!document.querySelector(${q(selector)})`);
  const press=selector=>A.evaluate(`document.querySelector(${q(selector)}).click()`);
  await go(A,'任务跟踪');
  await choose(A,'[aria-label="任务状态筛选"]','all');
  await A.evaluate(`(()=>{const e=document.querySelector(${q(search)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await click(A,'看板','[aria-label="任务显示方式"]');
  await click(A,'甘特图','[aria-label="任务显示方式"]');
  await checkText(A,project(alpha.id)+' .tm-schedule-project',alpha.name);
  await checkText(A,project(beta.id)+' .tm-schedule-project',beta.name);
  await checkText(A,project(beta.id)+' .pt-code',beta.code);
  const names=[parent,nested,leaf].map(task=>row(task.id)+' .tm-schedule-name');
  const geometry=await A.evaluate(`${q(names)}.map(selector=>{const e=document.querySelector(selector),s=getComputedStyle(e);return {indent:parseInt(s.paddingInlineStart),weight:Number(s.fontWeight),level:e.parentElement.dataset.level,project:e.closest('[data-schedule-project]').dataset.scheduleProject}})`);
  assert.deepEqual(geometry.map(item=>item.level),['1','2','3']);
  assert(geometry.every(item=>item.project===beta.id));
  assert(geometry[0].indent<geometry[1].indent&&geometry[1].indent<geometry[2].indent,'each nested level is visually indented');
  assert(geometry[0].weight>geometry[1].weight,'level one stands out like the task table');
  const nestedToggle=row(nested.id)+' .tm-schedule-disclosure';
  await press(nestedToggle);
  await until(async()=>!(await exists(row(leaf.id)))&&await exists(row(parent.id)),'collapse hides only the branch descendants');
  await press(nestedToggle);
  await until(()=>exists(row(leaf.id)),'nested branch expands again');
  const projectToggle=project(beta.id)+' > .tm-schedule-project button';
  await press(projectToggle);
  await until(async()=>!(await exists(row(parent.id)))&&await exists(project(alpha.id)),'project collapse keeps other project groups visible');
  await press(projectToggle);
  await until(()=>exists(row(leaf.id)),'project expands again');
  await A.evaluate(`(()=>{const heading=document.querySelector(${q(project(beta.id)+' > .tm-schedule-project')});const scroller=heading.closest('.tm-schedule-scroll');scroller.scrollTop+=heading.getBoundingClientRect().top-scroller.getBoundingClientRect().top-36;})()`);
  assert(['rgb(228, 237, 251)','rgb(212, 228, 252)'].includes(await A.evaluate(`getComputedStyle(document.querySelector(${q(projectToggle)})).backgroundColor`)),
    'project disclosure shares the table branch accent');
  await A.screenshot('task-gantt-project-tree');
  await A.send('Emulation.setDeviceMetricsOverride',{width:720,height:760,deviceScaleFactor:1,mobile:false});
  try{
    const sticky=await A.evaluate(`(()=>{const scroller=document.querySelector(${q(chart+' .tm-schedule-scroll')});const name=document.querySelector(${q(names[0])});const start=name.getBoundingClientRect().left;scroller.scrollLeft=100;return scroller.scrollLeft>0&&Math.abs(start-name.getBoundingClientRect().left)<2;})()`);
    assert(sticky,'project and task labels stay visible when the timeline scrolls horizontally');
  }finally{await A.send('Emulation.clearDeviceMetricsOverride');}
  await press(projectToggle);
  await until(async()=>!(await exists(row(leaf.id))),'target project is collapsed before searching');
  await input(A,search,title);
  await until(async()=>await exists(row(parent.id))&&await exists(row(nested.id))&&await exists(row(leaf.id))&&!(await exists(project(alpha.id))),'matching a grandchild retains its ancestors and project only');
  await press(row(leaf.id)+' .tm-schedule-task');
  await until(()=>A.evaluate(`document.activeElement?.dataset.sortRow===${q(leaf.id)}`),'task label focuses the original third-level table row');
  record('Gantt matches the task tree visual hierarchy and groups by project, preserving filters, collapse and table navigation');
  if(taskHeadingInsert)await verifyTaskHeadingInsertion(A,[parent,nested,leaf]);
}

async function verifyTaskHeadingInsertion(A,branch){
  const row=id=>`[data-sort-row="${id}"]`;
  const lane=task=>exactInsertPreview?`tr.tt-insert-row:has(button[aria-label="在“${task.title}”后添加同级任务"])`:row(task.id)+' + tr.tt-insert-row';
  const inputSelector='[aria-label="新任务名称"]';
  const move=(point)=>A.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  const exists=selector=>A.evaluate(`!!document.querySelector(${q(selector)})`);
  await click(A,'层级视图','[aria-label="任务视图"]');
  await A.evaluate(`(()=>{const search=document.querySelector('input[placeholder="搜索任务、进展、项目或负责人"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'');search.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await until(()=>A.evaluate(`${q(branch.map(lane))}.every(selector=>document.querySelector(selector))`),'each heading renders its own insert row');
  const geometry=await A.evaluate(`${q(branch.map(lane))}.map(selector=>{
    const button=document.querySelector(selector+' button');return [button.textContent.trim(),parseFloat(getComputedStyle(button).insetInlineStart)];})`);
  assert(geometry.every(([label])=>label==='添加一行'));
  assert(geometry[0][1]<geometry[1][1]&&geometry[1][1]<geometry[2][1]);

  async function openUnder(anchor,target=lane(anchor)){
    const position=await A.evaluate(`(()=>{
      const node=document.querySelector(${q(target)});
      return [...node.parentElement.children].slice(0,[...node.parentElement.children].indexOf(node)).filter(row=>row.hasAttribute('data-sort-row')).length;
    })()`);
    await A.evaluate(`(async()=>{await document.querySelector(${q(target)}).scrollIntoView({block:'center'});})()`);
    await move({x:2,y:2});
    await until(()=>A.evaluate(`getComputedStyle(document.querySelector(${q(target+' button')})).opacity==='0'`),'insert action hides away from its lane');
    await until(async()=>{
      const point=await A.evaluate(`(()=>{const cell=document.querySelector(${q(target+' td')});const rect=cell.getBoundingClientRect();
        const x=rect.left+20,y=rect.top+rect.height/2;return cell.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
      if(!point)return false;
      await move(point);
      return A.evaluate(`getComputedStyle(document.querySelector(${q(target+' button')})).opacity==='1'`);
    },'hover reveals the insert action at this level');
    const point=await A.evaluate(`(()=>{const rect=document.querySelector(${q(target+' button')}).getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};})()`);
    await move(point);
    for(const type of ['mousePressed','mouseReleased'])await A.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
    await until(()=>A.evaluate(`document.activeElement?.matches(${q(inputSelector)})`),'floating button focuses the inline draft');
    if(exactInsertPreview){
      assert.equal(await A.evaluate(`(()=>{
        const node=document.querySelector(${q(inputSelector)}).closest('tr');
        return [...node.parentElement.children].slice(0,[...node.parentElement.children].indexOf(node)).filter(row=>row.hasAttribute('data-sort-row')).length;
      })()`),position,`draft position for ${anchor.title}`);
    }
    return position;
  }

  if(childInsertPreview){
    for(const [index,parent] of branch.slice(0,2).entries()){
      const childLane=row(parent.id)+` + tr.tt-insert-row:has(button[aria-label="在“${parent.title}”下方添加子任务"])`;
      const existing=branch[index+1];
      assert(await exists(childLane+' + '+row(existing.id)),'expanded heading has a lane before the existing child');
      const position=await openUnder(parent,childLane);
      const title=`第${index+1}级标题下方插入验收`;
      await input(A,inputSelector,title);
      await key(A,'Enter',13);
      const snapshot=await until(async()=>{const value=await shared(A);return value.data.tasks.some(task=>task.title===title)&&value;},'child task saved');
      const saved=snapshot.data.tasks.find(task=>task.title===title);
      const children=snapshot.data.tasks.filter(task=>task.parentTaskId===parent.id);
      assert.deepEqual(children.slice(0,2).map(task=>task.id),[saved.id,existing.id]);
      await waitForRevision(A,snapshot.revision);
      await until(()=>exists(childLane+' + '+row(saved.id)),'saved child remains immediately below its parent');
      assert.equal(await A.evaluate(`[...document.querySelectorAll('.task-tracking-table tr[data-sort-row]')].findIndex(row=>row.dataset.sortRow===${q(saved.id)})`),position);
    }
  }

  for(const [index,anchor] of branch.entries()){
    const position=await openUnder(anchor);
    const title=`第${index+1}级插入行验收`;
    await input(A,inputSelector,title);
    await key(A,'Enter',13);
    const snapshot=await until(async()=>{const snapshot=await shared(A);return snapshot.data.tasks.some(task=>task.title===title)&&snapshot;},'same-level task saved');
    const siblings=snapshot.data.tasks.filter(task=>task.projectId===anchor.projectId&&(task.parentTaskId||'')===(anchor.parentTaskId||''));
    const saved=snapshot.data.tasks.find(task=>task.title===title);
    assert.equal(siblings[siblings.findIndex(task=>task.id===anchor.id)+1]?.id,saved.id,'saved task follows its sibling anchor');
    await waitForRevision(A,snapshot.revision);
    await until(()=>A.evaluate(`document.querySelector(${q(row(saved.id))})?.dataset.level===${q(String(index+1))}&&!document.querySelector(${q(inputSelector)})`),'saved row renders at the source level');
    if(exactInsertPreview)assert.equal(await A.evaluate(`[...document.querySelectorAll('.task-tracking-table tr[data-sort-row]')].findIndex(row=>row.dataset.sortRow===${q(saved.id)})`),position);
  }

  const [root,child]=branch;
  await A.evaluate(`document.querySelector(${q(row(root.id)+' .tt-expand')}).click()`);
  await until(async()=>!await exists(row(child.id)),'root is collapsed');
  await openUnder(root);
  assert(!await exists(row(child.id)),'inserting a sibling keeps the existing branch collapsed');
  await key(A,'Escape',27);
  await until(async()=>!await exists(inputSelector),'cancel closes the sibling editor');
  await click(A,'负责人视图','[aria-label="任务视图"]');
  await until(()=>A.evaluate(`${q(branch.map(lane))}.every(selector=>document.querySelector(selector))`),'owner view retains the adjacent per-level controls');
  record(childInsertPreview?'expanded levels one and two expose child lanes and keep the draft and saved row in place, with sibling lanes after each branch'
    :'task-heading lanes reveal on hover, save a sibling at levels one through three, and preserve collapsed branches and owner view');
}

async function verifyOverviewLinks(A,memberPerson){
  let snapshot=await shared(A);
  snapshot=await A.invoke('edit_shared_workspace',{revision:snapshot.revision,action:'save_market',payload:{
    customer:'总览验证需求',importance:5,requirement:'测试快捷入口',ownerIds:[memberPerson.id],status:'跟进中',counterpart:'',
  }});
  snapshot=await A.invoke('edit_shared_workspace',{revision:snapshot.revision,action:'change_dispatch',payload:{
    operation:'issue',id:randomUUID(),goal:'核对总览快捷入口',ownerId:memberPerson.id,mentionIds:[],
  }});
  await waitForRevision(A,snapshot.revision);
  await go(A,'工作总览');
  const dispatch='.dispatch-overview-primary';
  const links='.tm-overview-links';
  const destinations=['项目管理','市场开发','任务跟踪','采购管理','人员管理'];
  await checkText(A,dispatch,'核对总览快捷入口');
  await checkText(A,dispatch+' .dispatch-overview-count','1 项');
  await checkText(A,links,'1 条五星重点需求');
  for(const width of [880,1180]){
    await A.send('Emulation.setDeviceMetricsOverride',{width,height:820,deviceScaleFactor:1,mobile:false});
    await until(()=>A.evaluate(`innerWidth===${width}`),'overview viewport');
    const layout=await A.evaluate(`(()=>{
      const nav=document.querySelector('${links}'),primary=document.querySelector('${dispatch}');
      const cards=[...nav.querySelectorAll('button')];
      return {
        pages:cards.map(card=>card.querySelector('.tm-overview-link-label').textContent),
        oneRow:cards.every(card=>card.offsetTop===cards[0].offsetTop),
        contained:cards.every(card=>card.getBoundingClientRect().right<=nav.getBoundingClientRect().right+1),
        dispatchFirst:primary.getBoundingClientRect().bottom<=nav.getBoundingClientRect().top,
        accented:parseFloat(getComputedStyle(primary).borderInlineStartWidth)>1,
      };
    })()`);
    assert.deepEqual(layout,{pages:destinations,oneRow:true,contained:true,dispatchFirst:true,accented:true});
    await A.screenshot('team-overview-'+width);
  }
  await A.send('Emulation.clearDeviceMetricsOverride');
  for(const [index,destination] of destinations.entries()){
    await go(A,'工作总览');
    const selector=`${links} button:nth-child(${index+1})`;
    const point=await A.evaluate(`(()=>{
      const card=document.querySelector(${q(selector)});card.scrollIntoView({block:'center'});
      const {right,bottom}=card.getBoundingClientRect();return {x:right-8,y:bottom-8};
    })()`);
    for(const type of ['mousePressed','mouseReleased'])
      await A.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
    await checkText(A,'.tm-title',destination);
  }
  await go(A,'工作总览');
  await click(A,'个人工作','[aria-label="工作总览视图"]');
  assert.equal(await A.evaluate(`!!document.querySelector('${links}')`),false);
  await checkText(A,dispatch,'待我承接');
  record('team shortcuts fit a single row at both desktop widths, open all five sections, and give dispatch visual priority');
}

async function verifyProcurementInsertion(A,B){
  let snapshot=await shared(A);
  const anchor=snapshot.data.procurements[0];
  if(snapshot.data.procurements.length===1){
    const {id,createdAt,updatedAt,archived,updates,...fields}=anchor;
    snapshot=await A.invoke('edit_shared_workspace',{revision:snapshot.revision,action:'save_procurement',
      payload:{...fields,title:'用于核对后继位置的采购'}});
  }
  await waitForRevision(A,snapshot.revision);
  await go(A,'采购管理');
  await click(A,'表格','[aria-label="采购显示方式"]');
  await choose(A,'[aria-label="采购状态筛选"]','all');
  await A.evaluate(`(()=>{
    const search=document.querySelector('[placeholder="搜索采购、节点、供应商或项目"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'');
    search.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  const add=async(label,draftLabel,control,value)=>{
    const button=`.procurement-table button[aria-label="${label}"]`;
    const index=await A.evaluate(`(()=>{
      const row=document.querySelector(${q(button)}).closest('tr'),rows=[...row.parentElement.children];
      return rows.slice(0,rows.indexOf(row)).filter(item=>item.hasAttribute('data-sort-row')).length;
    })()`);
    const draft=`[aria-label="${draftLabel}"]`;
    await A.evaluate(`document.querySelector(${q(button)}).click()`);
    await until(()=>A.evaluate(`document.activeElement?.closest('tr')?.matches(${q(draft)})`),'procurement draft has focus');
    assert.equal(await A.evaluate(`(()=>{
      const row=document.querySelector(${q(draft)}),rows=[...row.parentElement.children];
      return rows.slice(0,rows.indexOf(row)).filter(item=>item.hasAttribute('data-sort-row')).length;
    })()`),index);
    await input(A,`${draft} [aria-label="${control}"]`,value);
    await key(A,'Enter',13);
    await until(()=>A.evaluate(`!document.querySelector(${q(draft)})`),'procurement draft is saved');
    return index;
  };
  const nodeTitle='插入中间采购节点';
  const stepIndex=await add(`在“${anchor.steps[0].name}”后添加采购节点`,'新采购节点输入行','节点名称',nodeTitle);
  snapshot=await shared(A);
  const savedPurchase=snapshot.data.procurements.find(item=>item.id===anchor.id);
  assert.equal(savedPurchase.steps[1]?.name,nodeTitle);
  const stepRow=`[data-step-id="${savedPurchase.steps[1].id}"]`;
  assert.equal(await A.evaluate(`[...document.querySelectorAll('.procurement-table tr[data-sort-row]')].findIndex(row=>row.matches(${q(stepRow)}))`),stepIndex);
  const title='插入中间采购事项';
  const purchaseIndex=await add(`在“${anchor.title}”后添加采购事项`,'新采购输入行','采购事项',title);
  snapshot=await shared(A);
  const next=snapshot.data.procurements[snapshot.data.procurements.findIndex(item=>item.id===anchor.id)+1];
  assert.equal(next?.title,title);
  assert.equal(await A.evaluate(`[...document.querySelectorAll('.procurement-table tr[data-sort-row]')].findIndex(row=>row.dataset.sortRow===${q(next.id)})`),purchaseIndex);
  await waitForRevision(B,snapshot.revision);
  assert.deepEqual((await shared(B)).data.procurements,snapshot.data.procurements);
  record('procurement rows and nodes stay at the clicked table gaps and sync in that order');
}

(async()=>{
  let admin,member;
  try{
    const seedOnly=process.argv.includes('--seed-only');
    const debugPort=seedOnly?20761:20751;
    admin=await start('A',debugPort,{COMPUTERNAME:'测试管理员设备'});
    member=await start('B',debugPort+1,{COMPUTERNAME:'测试成员设备'});
    let A=admin.cdp;
    const B=member.cdp;
    assert.equal((await A.invoke('get_app_info')).version,preview);
    if(!seedOnly){
      for(let n=1;n<=11;n++)await A.invoke('register_peer_device',{deviceId:fixtureDevice(n),displayName:`离线验收设备 ${n}`});
      for(const width of [880,1180]){
        await A.send('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});
        await until(()=>A.evaluate(`(()=>{const t=document.querySelector('.workgroup-page .ant-table');return innerWidth===${width}&&t?.querySelectorAll('tr[data-sort-row]').length>=12&&t.textContent.includes('Windows')&&!document.querySelector('.workgroup-page .ant-pagination')})()`),'all devices on one page at '+width);
      }
      await A.send('Emulation.clearDeviceMetricsOverride');
      record('local system label and twelve device rows render without pagination at both window widths');
    }
    const seedPort=responsivenessPreview?51661:childInsertPreview?51461:exactInsertPreview?51361:dispatchMenuPreview?51261:rowActionsPreview?51161:completeDispatchPreview?51061:flatDispatchPreview?50961:dispatchElapsedPreview?50861:overviewLinksPreview?50761:dispatchArchivePreview?50661:inlineDispatchWorkflow?50561:taskHeadingInsert?50461:plainDispatchGoal?50361:sharedAddRow?50261:referencesPreview?50061:dispatchCreatePreview?49961:dispatchInlinePreview?49861:dispatchExecutionPreview?49761:inlineDispatchPreview?49661:dispatchPreview?49561:ganttTree?49461:groupedKanban?49361:planningViews?49261:noTaskShortcuts?49161:simpleTaskView?49061:preview==='0.2.37-beta.3'?48861:planning?48761:48661;
    const {owner,member:memberPerson,reviewer,alpha,beta,weekly,parent,nested,next,snapshot}=await fixtures(A,B,seedOnly?seedPort:planningViews?48681:48651,seedOnly&&planning);
    await waitForRevision(A,snapshot.revision);
    if(seedOnly){
      await waitForRevision(B,snapshot.revision);
      if(simpleTaskView||preview==='0.2.37-beta.3'){
        const {date,sequence}=snapshot.dailyRevision;
        await until(async()=>{
          const {devices}=await A.invoke('get_workgroup_status');
          return devices.some(device=>device.connected&&device.role==='member'&&device.software_version===preview&&device.data_version===`${date}.${sequence}`);
        },'sample captures the member versions before closing');
      }
      await close(member);await close(admin);
      console.log('Fixture: '+runDir);
      return;
    }
    await go(A,'工作组与网络');
    await until(async()=>{
      const s=await A.invoke('get_workgroup_status');
      return s.devices.length===2&&s.devices.every(device=>device.operating_system==='Windows')&&s.devices.some(device=>device.connected);
    },'authenticated reports');
    await checkText(A,'.workgroup-page .ant-table','操作系统');
    await A.screenshot('preview-devices');
    record('authenticated Windows peer and local platform appear in the shared device table');
    if(simpleTaskView){
      await openProject(A,beta.name);
      await checkText(A,'.tm-task-views summary','组合筛选');
    }
    await go(A,'任务跟踪');
    if(simpleTaskView){
      assert.equal(await A.evaluate("!!document.querySelector('.tm-task-views summary,.tm-task-filters')"),false);
      await choose(A,'[aria-label="任务状态筛选"]','done');
      await until(()=>A.evaluate(`!document.querySelector('[data-sort-row="${weekly.id}"]')`),'completed status filter still applies');
      await choose(A,'[aria-label="任务状态筛选"]','in_progress');
      await input(A,'input[placeholder="搜索任务、进展、项目或负责人"]','本周验收里程碑');
    }else{
      await A.evaluate("document.querySelector('.tm-task-views summary').click()");
      await labeled(A,'任务人员','@me');
      await labeled(A,'截止日期','week');
      await labeled(A,'里程碑','yes');
    }
    await until(()=>A.evaluate(`Boolean(document.querySelector('[data-sort-row="${weekly.id}"]'))&&!document.querySelector('[data-sort-row="${nested.id}"]')`),'saved view filter criteria');
    if(noTaskShortcuts){
      assert(await noShortcutButtons(A),'fresh task tracking has neither entry');
      assert.equal(await A.evaluate(`!!document.querySelector('[aria-label="已保存的任务视图"]')`),false,'empty saved view toolbar is hidden');
      const {group_id}=await A.invoke('get_workgroup_status');
      const {viewer}=await A.invoke('get_workspace');
      const storageKey=`teammanager:saved-task-views:v1:${group_id}:${viewer.userId||'local'}`;
      const previousView={id:'legacy-view',name:'我的本周测试',search:weekly.title,status:'in_progress',view:'hierarchy',
        favorite:true,criteria:{projectId:beta.id,personId:memberPerson.id}};
      await A.evaluate(`localStorage.setItem(${q(storageKey)},${q(JSON.stringify({views:[previousView],homeId:previousView.id}))})`);
    }else{
      await click(A,'保存为视图');await input(A,'[aria-label="视图名称"]','我的本周测试');
      await click(A,'保存视图');await click(A,'收藏视图');await click(A,'设为工作总览入口');
      await go(A,'项目管理');
      await A.evaluate("[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='工作总览').closest('button').click()");
      assert(await A.evaluate("document.querySelector('[aria-label=\"已保存的任务视图\"]').selectedOptions[0].textContent.includes('我的本周测试')"));
    }
    const before=await shared(A);
    if(simpleTaskView&&!noTaskShortcuts)await A.evaluate(`(()=>{
      const key=Object.keys(localStorage).find(name=>name.startsWith('teammanager:saved-task-views:v1:'));
      const saved=JSON.parse(localStorage.getItem(key));
      saved.views[0].criteria.projectId=${q(beta.id)};
      saved.views[0].criteria.personId=${q(memberPerson.id)};
      localStorage.setItem(key,JSON.stringify(saved));
    })()`);
    await close(admin);
    admin=await start('A',20753,{},'overview',false,undefined,admin.dir);
    A=admin.cdp;
    await until(()=>A.evaluate("document.querySelector('[aria-label=\"已保存的任务视图\"]')?.selectedOptions[0].textContent.includes('我的本周测试')"),'saved default after restart');
    assert.equal((await shared(A)).revision,before.revision);
    if(simpleTaskView){
      await until(()=>A.evaluate(`!!document.querySelector('[data-sort-row="${weekly.id}"]')&&!document.querySelector('[data-sort-row="${nested.id}"]')`),'old hidden criteria do not filter the saved search');
      assert.equal(await A.evaluate("document.querySelector('[aria-label=\"任务状态筛选\"]').value"),'in_progress');
      await A.screenshot('task-tracking-without-combined-filters');
    }
    record(simpleTaskView?'task tracking omits combined filters and restores saved search and status while ignoring legacy hidden criteria'
      :'combined filters, favorites and default overview entry persist across restart without shared edits');
    const editor='.tt-cell-editor input';
    await doubleClick(A,'编辑任务名称：本周验收里程碑');
    await until(()=>A.evaluate(`Boolean(document.querySelector(${q(editor)}))`),'task draft');
    await input(A,editor,'在途编辑保留');
    await key(A,'k',75,2);
    await until(()=>A.evaluate("document.activeElement?.getAttribute('aria-label')==='全局搜索'"),'search focus');
    await input(A,'[aria-label="全局搜索"]','跨项目定位验收');
    await key(A,'Escape',27);
    await until(()=>A.evaluate(`document.activeElement===document.querySelector(${q(editor)})&&document.activeElement.value==='在途编辑保留'`),'draft retained');
    assert.equal((await shared(A)).data.tasks.find(task=>task.id===weekly.id).title,weekly.title);
    await key(A,'Escape',27);
    await key(A,'k',75,2);
    await until(()=>A.evaluate("document.activeElement?.getAttribute('aria-label')==='全局搜索'"),'second search focus');
    await input(A,'[aria-label="全局搜索"]','跨项目定位验收');
    await checkText(A,'.tm-locator-results','跨项目定位验收');
    await key(A,'ArrowDown',40);
    await key(A,'Enter',13);
    await until(()=>A.evaluate(`document.querySelector('[data-reminder-target]')?.dataset.sortRow===${q(nested.id)}`),'nested row focused');
    assert(await A.evaluate(`Boolean(document.querySelector('[data-sort-row="${parent.id}"]'))`));
    await click(A,'返回上一位置');
    await until(()=>A.evaluate(`!document.querySelector('[data-sort-row="${nested.id}"]')&&document.querySelector('[aria-label="已保存的任务视图"]')?.selectedOptions[0].textContent.includes('我的本周测试')`),'original filter restored');
    record('Ctrl+K preserves an unsaved draft, locates an excluded nested task, and returns to the original filtered view');
    await choose(A,'[aria-label="已保存的任务视图"]','');
    await A.evaluate(`document.querySelector(${q('[aria-label="更多任务操作：'+nested.title+'"]')}).click()`);
    await click(A,'查看任务详情','.tt-context-menu');
    await checkText(A,'.ant-drawer-body','有 1 项前置任务待完成');
    await checkText(A,'.ant-drawer-body',next.title);
    assert.equal(await A.evaluate("!!document.querySelector('.ant-drawer-body input,.ant-drawer-body textarea')"),false);
    await A.evaluate("document.querySelector('.ant-drawer-close').click()");
    await until(()=>A.evaluate(`document.activeElement?.getAttribute('aria-label')===${q('更多任务操作：'+nested.title)}`),'drawer trigger focus restored');
    record('task side panel is read-only, shows both directions and restores focus');
    const changeOwner=async (name,id)=>{
      await doubleClick(A,`编辑负责人：${name}`);
      await until(()=>A.evaluate("Boolean(document.querySelector('.tt-cell-editor select'))"),'owner editor');
      await choose(A,'.tt-cell-editor select',id);
      await A.evaluate("document.querySelector('.tt-cell-editor select').blur()");
      await until(()=>A.evaluate("document.querySelector('.tm-toast button:enabled')?.textContent==='撤销'"),'undo becomes available after the cell closes');
    };
    await changeOwner(weekly.title,memberPerson.id);
    await click(A,'撤销','.tm-toast');
    await checkText(A,'.tm-toast','已撤销任务修改');
    const restored=(await shared(A)).data.tasks.find(task=>task.id===weekly.id);
    assert.equal(restored.ownerId,owner.id);
    assert.deepEqual(restored.collaboratorIds,[memberPerson.id]);
    await changeOwner(weekly.title,reviewer.id);
    const current=await shared(A);
    const {id,projectId,parentTaskId='',title,description,executionNote='',collaboratorIds,status,priority,startDate,dueDate,progress,dependencyIds,milestone}=current.data.tasks.find(task=>task.id===weekly.id);
    await B.invoke('edit_shared_workspace',{revision:current.revision,action:'save_task',payload:{id,projectId,parentTaskId,title,description,executionNote,ownerId:memberPerson.id,collaboratorIds:collaboratorIds.filter(person=>person!==memberPerson.id),status,priority,startDate,dueDate,progress,dependencyIds,milestone}});
    await click(A,'撤销','.tm-toast');
    await checkText(A,'.tm-toast','已保留最新值');
    assert.equal((await shared(A)).data.tasks.find(task=>task.id===weekly.id).ownerId,memberPerson.id);
    record('undo restores an authoritative edit and keeps a teammate’s newer assignment');
    if(planning)await verifyPlanning(A,B,{alpha,beta,parent,nested,next,memberPerson});
    if(planningViews)await verifyPlanningViews(A,{beta,parent,nested});
    if(groupedKanban)await verifyKanbanGroups(A,{beta,nested});
    if(ganttTree)await verifyGanttTree(A,{alpha,beta,parent,nested});
    if(overviewLinksPreview)await verifyOverviewLinks(A,memberPerson);
    if(exactInsertPreview)await verifyProcurementInsertion(A,B);
    await close(member);await close(admin);
    fs.writeFileSync(path.join(runDir,'workbench-preview-results.json'),JSON.stringify({passed:true,version:preview,binarySha256,results,productionDataTouched:false},null,2));
  }catch(error){console.error(error);process.exitCode=1;}
  finally{
    console.log('Evidence: '+runDir);
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
  }
})();
