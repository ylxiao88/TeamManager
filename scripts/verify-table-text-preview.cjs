// Real WebView2 pointer input against shared tables and their existing editors.
const {fs,path,assert,runDir,binarySha256,clients,children,results,record,start,input,close,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const label=text=>`[aria-label=${JSON.stringify(text)}]`;
const popup='.tm-cell-preview:popover-open';
const snapshot=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const exists=(cdp,selector)=>until(()=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),selector);
const visibleRows='.tm-table tbody tr:is([data-sort-row],.tt-tree-row)';
const heights=cdp=>cdp.evaluate(`[...document.querySelectorAll('${visibleRows}')].map(row=>row.getBoundingClientRect().height)`);
async function navigate(cdp,name) {
  await until(()=>cdp.evaluate(`(()=>{
    const button=[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(name)})?.closest('button:enabled');
    if(!button)return false;button.click();return true;
  })()`),'available page '+name);
}
async function click(cdp,selector,count=1) {
  await exists(cdp,selector);
  const point=await cdp.evaluate(`(()=>{
    const node=document.querySelector(${JSON.stringify(selector)});
    node.scrollIntoView({block:'nearest',inline:'nearest'});
    const r=node.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    if(!node.contains(document.elementFromPoint(x,y)))throw Error('Covered: '+${JSON.stringify(selector)});
    return {x,y};
  })()`);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  for(const type of ['mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:count});
}
async function checkPreview(cdp,selector,text,keyboard=false){
  const before=await heights(cdp);
  assert(before.length>0);
  assert(before.every(height=>Math.abs(height-64)<1),JSON.stringify({selector,before}));
  if(keyboard){
    await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).closest('.tt-editable-cell').focus()`);
    for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
  }else await click(cdp,selector);
  await exists(cdp,popup);
  assert.equal(await cdp.evaluate(`document.querySelector('${popup} .tm-cell-preview-text').textContent`),text);
  assert.deepEqual(await heights(cdp),before);
  assert.equal(await cdp.evaluate("document.querySelectorAll('.tt-cell-editor').length"),0);
  await click(cdp,`${popup} button`);
}
(async()=>{let app,cdp;try{
  app=await start('A',20453);cdp=app.cdp;
  let local=await cdp.invoke('get_workspace');
  const post=async(action,payload)=>{local=await cdp.invoke('mutate_workspace',{action,payload,revision:local.revision});};
  const person='本地项目测试人员';
  const role='长期负责设备流程、资料回收与项目计划更新'.repeat(3);
  await post('save_person',{name:person,role,department:'',email:'',active:true});
  const ownerId=local.data.people[0].id;
  const name='长项目标题用于验证窗口缩小时省略显示和点击查看完整内容'.repeat(3);
  await post('save_project',{name,code:'DEMO-42',description:'',ownerId,memberIds:[ownerId],status:'active',priority:'medium',startDate:'2026-11-01',dueDate:'2026-12-01',budget:1000});
  const projectId=local.data.projects[0].id;
  const note='第一行含有较长的执行情况，用于验证固定行高和全文显示。'.repeat(6)+'\n第二行原样保留。';
  const taskFields={projectId,description:'',ownerId,collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'2026-11-01',dueDate:'2026-12-01',progress:40,dependencyIds:[],milestone:false};
  await post('save_task',{...taskFields,title:'父任务',executionNote:'短内容'});
  await post('save_task',{...taskFields,title:'子任务',parentTaskId:local.data.tasks[0].id,executionNote:note});
  const child=local.data.tasks[1];
  await post('save_task',{...taskFields,title:'原阻塞任务',status:'blocked',progress:25});
  const incomplete=local.data.tasks[2];
  await post('save_market',{customer:'市场验收条目',importance:3,requirement:note,ownerIds:[ownerId],status:'在对接',counterpart:'',requirementIncomplete:false});
  await post('save_procurement',{title:'测试采购',projectId,description:'',ownerId,supplier:'',amount:13,dueDate:'',status:'active',
    steps:[{name:'采购执行节点',ownerId,status:'pending',dueDate:'',note},{name:'第二个节点',ownerId,status:'pending',dueDate:'',note:'短内容'}]});
  await cdp.invoke('create_workgroup',{name:'固定行高验收组',port:48153});
  await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:880,height:900,deviceScaleFactor:1,mobile:false});
  const initial=(await snapshot(cdp)).revision;
  for(const [page,cell,text] of [
    ['项目管理',label(`编辑项目名称：${name}`),name],
    ['人员管理',label(`编辑人员岗位：${person}`),role],
    ['市场开发',label('编辑市场需求：市场验收条目'),note],
    ['采购管理',label('编辑节点执行情况：采购执行节点'),note],
    ['任务跟踪',label('编辑执行情况：子任务'),note],
  ]){
    await navigate(cdp,page);await exists(cdp,`${cell} .tm-cell-text`);
    await checkPreview(cdp,`${cell} .tm-cell-text`,text,page==='项目管理');
  }
  assert.equal((await snapshot(cdp)).revision,initial);
  record('project and other business tables use 64px row geometry and the existing full-text preview remains available');

  const taskCell=label('编辑执行情况：子任务');
  await click(cdp,taskCell,2);
  await exists(cdp,'.tt-cell-editor textarea');
  assert.equal(await cdp.evaluate(`!!document.querySelector('${popup}')`),false);
  const updated=note+'\n双击仍可编辑并保存。';
  await input(cdp,'.tt-cell-editor textarea',updated);
  await click(cdp,'.tm-title');
  const saved=await until(async()=>{const state=await snapshot(cdp);return state.revision>initial&&state;},'inline edit saved');
  assert.equal(saved.data.tasks.find(task=>task.id===child.id).executionNote,updated);
  await waitForRevision(cdp,saved.revision);
  await checkPreview(cdp,`${taskCell} .tm-cell-text:not(:empty)`,updated);
  record('double-click remains inline editing with one blur save, and updated text opens at the same row height');

  const filter=label('任务状态筛选');
  const pickStatus=async value=>cdp.evaluate(`(()=>{
    const select=document.querySelector(${JSON.stringify(filter)});
    select.value=${JSON.stringify(value)};
    select.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  assert.equal(await cdp.evaluate("document.querySelector('.task-tracking-table thead').textContent.includes('状态')"),false);
  assert.deepEqual(await cdp.evaluate(`[...document.querySelector(${JSON.stringify(filter)}).options].map(option=>option.textContent)`),['全部状态','进行中','已完成']);
  await pickStatus('in_progress');
  await exists(cdp,`[data-sort-row="${incomplete.id}"]`);
  const handle=`[data-sort-row="${child.id}"] [role=slider]`;
  await cdp.evaluate(`document.querySelector(${JSON.stringify(handle)}).focus()`);
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'End',code:'End',windowsVirtualKeyCode:35});
  const finished=await until(async()=>{
    const next=await snapshot(cdp);
    return next.data.tasks.find(task=>task.id===child.id)?.progress===100&&next;
  },'100 percent progress saved');
  await waitForRevision(cdp,finished.revision);
  assert.equal(finished.data.tasks.find(task=>task.id===child.id).status,'done');
  await pickStatus('done');
  await exists(cdp,`[data-sort-row="${child.id}"]`);
  await until(()=>cdp.evaluate(`!document.querySelector('[data-sort-row="${incomplete.id}"]')`),'unfinished legacy row hidden from the completed view');
  assert.equal(await cdp.evaluate("document.querySelectorAll('.task-tracking-table tr[data-level]').length"),2);
  record('task status is filtered by displayed progress, including 100 percent rollups and unfinished legacy statuses');

  const archived=await cdp.invoke('edit_shared_workspace',{revision:finished.revision,action:'archive',payload:{kind:'task',id:child.id}});
  await cdp.invoke('get_shared_workspace');
  await cdp.evaluate('location.reload()');
  await navigate(cdp,'归档档案');
  await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('任务')).click()");
  const archivedCell=`[data-sort-row="${child.id}"] .tt-execution-cell .tm-cell-text`;
  await exists(cdp,archivedCell);
  await checkPreview(cdp,archivedCell,updated);
  assert.equal((await snapshot(cdp)).revision,archived.revision);
  record('archived task rows preserve the hierarchy and preview full notes without changing data');

  await navigate(cdp,'项目管理');
  const projectBudget=label(`编辑项目预算：${name}`);
  await click(cdp,projectBudget,2);
  const budgetEditor=`.tt-cell-editor ${label('项目预算')}`;
  await exists(cdp,budgetEditor);
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${budgetEditor}').closest('tr[data-sort-row]'))`),true);
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${popup}'))`),false);
  await input(cdp,budgetEditor,'1250');
  await click(cdp,'.tm-title');
  const listEdit=await until(async()=>{
    const state=await snapshot(cdp);
    return state.data.projects.find(project=>project.id===projectId)?.budget===1250&&state;
  },'project budget saved from its original cell');
  await waitForRevision(cdp,listEdit.revision);
  assert.equal(listEdit.revision,archived.revision+1);
  const editedName='协同交付验收项目';
  await click(cdp,label(`编辑项目名称：${name}`),2);
  const nameEditor=`.tt-cell-editor ${label('项目名称')}`;
  await exists(cdp,nameEditor);
  await input(cdp,nameEditor,editedName);
  await click(cdp,'.tm-title');
  const renamed=await until(async()=>{
    const state=await snapshot(cdp);
    return state.data.projects.find(project=>project.id===projectId)?.name===editedName&&state;
  },'project name saved without leaving the list');
  await waitForRevision(cdp,renamed.revision);
  const rows='.pt-table tr[data-sort-row]';
  const noteCell=label(`编辑项目说明：${editedName}`);
  const noteEditor=`.pt-table .tt-cell-editor ${label('项目说明')}`;
  await click(cdp,noteCell,2);
  await exists(cdp,noteEditor);
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${noteEditor}').closest('${rows}'))`),true);
  const noteText='项目说明保存在项目所在行。';
  await input(cdp,noteEditor,noteText);
  await cdp.screenshot('project-table-880-editor');
  await click(cdp,'.tm-title');
  const noteEdit=await until(async()=>{
    const state=await snapshot(cdp);
    return state.data.projects.find(project=>project.id===projectId)?.description===noteText&&state;
  },'project note saved from the same row');
  await waitForRevision(cdp,noteEdit.revision);
  assert.equal(noteEdit.revision,renamed.revision+1);
  const priorityCell=label(`编辑项目优先级：${editedName}`);
  await click(cdp,priorityCell,2);
  const priorityEditor=`.pt-table .tt-cell-editor ${label('项目优先级')}`;
  await exists(cdp,priorityEditor);
  await cdp.evaluate(`(() => {const select=document.querySelector('${priorityEditor}');select.value='high';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await click(cdp,'.tm-title');
  const priorityEdit=await until(async()=>{
    const state=await snapshot(cdp);
    return state.data.projects.find(project=>project.id===projectId)?.priority==='high'&&state;
  },'priority saved in the project row');
  await waitForRevision(cdp,priorityEdit.revision);
  assert.equal(priorityEdit.revision,noteEdit.revision+1);
  assert.equal(priorityEdit.data.projects.find(project=>project.id===projectId)?.budget,1250);
  for(const width of [880,1180]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    assert.equal(await cdp.evaluate(`innerWidth===${width} && document.documentElement.scrollWidth<=${width}+1`),true);
    assert.equal(await cdp.evaluate(`(() => {
      const table=document.querySelector('.pt-table');
      const row=table.querySelector('tr[data-sort-row]');
      const wrapper=table.closest('.tm-tablewrap');
      return table.tHead.rows[0].cells.length===row.cells.length &&
        row.getBoundingClientRect().height>0 && row.getBoundingClientRect().height<160 && wrapper.scrollWidth<=wrapper.clientWidth+2;
    })()`),true);
  }
  await click(cdp,noteCell,2);
  await input(cdp,noteEditor,'取消的修改');
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate("!document.querySelector('.pt-table .tt-cell-editor')"),'cancel note edit');
  assert.equal((await snapshot(cdp)).revision,priorityEdit.revision);
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(noteCell)}).innerText`),noteText);
  await cdp.screenshot('project-table-1180');
  await click(cdp,'.tt-toolbar button.tm-button.primary');
  await exists(cdp,'.pt-table .tt-draft-row [aria-label="新项目说明"]');
  assert.equal(await cdp.evaluate("Boolean(document.querySelector('.pt-table .tt-draft-row [aria-label=新项目优先级]'))"),true);
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate("!document.querySelector('.pt-table .tt-draft-row')"),'cancel new row');
  await until(()=>cdp.evaluate(`document.querySelector(${JSON.stringify(label(`查看项目详情：${editedName}`))})?.disabled===false`),'details enabled');
  await click(cdp,label(`查看项目详情：${editedName}`));
  await exists(cdp,'.task-tracking-table');
  assert.equal(await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].some(tab=>tab.textContent==='项目资料') || !!document.querySelector('.tm-content .tm-detailmetrics') || document.body.innerText.includes('表格编辑')"),false);
  record('project fields use the original list row for editing at 880 and 1180 pixels, and detail opens directly on tasks');
  await close(app);app=null;
}catch(error){
  console.error(error);process.exitCode=1;results.push({passed:false,error:String(error)});
  if(cdp)await cdp.screenshot('table-text-preview-failure').catch(()=>{});
}finally{
  if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'table-text-preview-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,runDir,productionDataTouched:false},null,2));
  console.log('Evidence: '+runDir);
}})();
