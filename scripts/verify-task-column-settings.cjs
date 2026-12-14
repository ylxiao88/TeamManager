// Real WebView2, isolated SQLite and authenticated IPv6 loopback.
const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,click,input,close,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {randomUUID}=require('node:crypto');

const table='.task-tracking-table';
const heading=id=>`${table} thead [data-task-column="${id}"]`;
const label=text=>`[aria-label=${JSON.stringify(text)}]`;
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const taskById=(snapshot,id)=>snapshot.data.tasks.find(task=>task.id===id);
const text=(cdp,selector)=>cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent`);
const exists=(cdp,selector)=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
const colWidth=(cdp,id)=>cdp.evaluate(`document.querySelector(${JSON.stringify(heading(id))}).getBoundingClientRect().width`);
const setViewport=async(cdp,width)=>{
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:860,deviceScaleFactor:1,mobile:false});
  await until(()=>cdp.evaluate(`innerWidth===${width}`),'viewport '+width);
  await cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
};
const onTasks=cdp=>until(()=>exists(cdp,`${table} thead`),'task table ready');

async function navigate(cdp,name) {
  await until(()=>cdp.evaluate(`(() => {
    const node=[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(name)})?.closest('button:enabled');
    if(!node)return false;
    node.click();
    return true;
  })()`),name);
}

async function openProject(cdp,name) {
  await navigate(cdp,'项目管理');
  const selector=label(`查看项目详情：${name}`);
  await until(()=>exists(cdp,selector),'project link');
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await onTasks(cdp);
}

async function center(cdp,selector) {
  return until(()=>cdp.evaluate(`(() => {
    const node=document.querySelector(${JSON.stringify(selector)});
    if(!node)return false;
    node.scrollIntoView({block:'nearest',inline:'nearest'});
    const r=node.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    return node.contains(document.elementFromPoint(x,y))&&{x,y};
  })()`),'visible '+selector);
}

async function pointer(cdp,selector,count=1) {
  const position=await center(cdp,selector);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...position});
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...position,button:'left',buttons:1,clickCount:count});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',...position,button:'left',buttons:0,clickCount:count});
}

async function resize(cdp,id,delta) {
  const handle=heading(id)+' .tt-column-resizer';
  const before=await colWidth(cdp,id);
  const {x,y}=await center(cdp,handle);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+delta,y,button:'left',buttons:1});
  try {
    const during=await colWidth(cdp,id);
    assert(Math.abs(during-before-delta)<2,`width during drag: ${before} → ${during}; requested ${delta}`);
  } finally {
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:x+delta,y,button:'left',buttons:0,clickCount:1});
  }
  const after=await colWidth(cdp,id);
  assert(Math.abs(after-before-delta)<2,`width after drag: ${before} → ${after}; requested ${delta}`);
  return after;
}

async function choose(cdp,selector,value) {
  await cdp.evaluate(`(() => {
    const control=document.querySelector(${JSON.stringify(selector)});
    control.value=${JSON.stringify(value)};
    control.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
}

async function setRisk(cdp,task,id,level,withKeyboard=false) {
  const control=`${table} ${label('编辑风险等级：'+task)}`;
  if(withKeyboard){
    await cdp.evaluate(`document.querySelector(${JSON.stringify(control)}).focus()`);
    for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'F2',code:'F2',windowsVirtualKeyCode:113});
  }else await pointer(cdp,control,2);
  const select=`${table} .tt-cell-editor ${label('风险等级')}`;
  await until(()=>exists(cdp,select),'risk single-select editor');
  await choose(cdp,select,level??'');
  await pointer(cdp,'.tm-title');
  const saved=await until(async()=>{
    const snapshot=await shared(cdp);
    return taskById(snapshot,id).riskLevel===level&&snapshot;
  },'saved risk value');
  await waitForRevision(cdp,saved.revision);
  return saved;
}

async function checkLayout(cdp,width,id) {
  const stats=await cdp.evaluate(`(() => {
    const t=document.querySelector(${JSON.stringify(table)});
    const heads=[...t.tHead.rows[0].cells];
    const row=t.querySelector(${JSON.stringify('[data-sort-row="'+id+'"]')});
    return {viewport:innerWidth,doc:document.documentElement.scrollWidth,scroller:t.parentElement.clientWidth,
      table:t.getBoundingClientRect().width,headers:heads.length,cells:row.cells.length,
      aligned:heads.every((head,i)=>Math.abs(head.getBoundingClientRect().width-row.cells[i].getBoundingClientRect().width)<1)};
  })()`);
  assert.equal(stats.viewport,width);
  assert(stats.doc<=width+1&&stats.table<=stats.scroller+1,JSON.stringify(stats));
  assert.equal(stats.headers,stats.cells);
  assert(stats.aligned);
}

(async()=>{let admin,member,cdp;
  try{
    admin=await start('A',20641,{},'overview');cdp=admin.cdp;
    member=await start('B',20642,{},'overview');
    const B=member.cdp;
    let local=await cdp.invoke('get_workspace');
    const localEdit=async(action,payload)=>{local=await cdp.invoke('mutate_workspace',{revision:local.revision,action,payload});};
    const project='列设置验收项目';
    await localEdit('save_project',{name:project,code:'COLUMNS-1',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
    const taskFields={projectId:local.data.projects[0].id,description:'',executionNote:'已有执行记录',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'2026-11-01',dueDate:'2026-12-18',progress:40,dependencyIds:[],milestone:false};
    const title='验收父任务';
    await localEdit('save_task',{...taskFields,title});
    const id=local.data.tasks[0].id;
    await localEdit('save_task',{...taskFields,title:'验收子任务',parentTaskId:id});
    await cdp.invoke('create_workgroup',{name:'任务列验收组',port:48241});
    const invitation=await cdp.invoke('get_workgroup_invitation');
    await B.invoke('join_workgroup',{name:invitation.name,key:invitation.key,port:48242});
    await until(async()=>(await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected),'authenticated member');
    const initial=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
    assert.equal(initial.data.taskRiskColumn,undefined);
    await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:initial.revision,action:'enable_task_risk',payload:{}}),/仅管理员/);

    await setViewport(cdp,880);
    await navigate(cdp,'任务跟踪');
    await onTasks(cdp);
    await checkLayout(cdp,880,id);
    assert.equal(await exists(cdp,heading('riskLevel')),false);
    const enabled=await cdp.invoke('edit_shared_workspace',{revision:initial.revision,action:'enable_task_risk',payload:{}});
    await waitForRevision(cdp,enabled.revision);
    await click(cdp,'表格设置', '.tm-table-tools');
    await until(()=>exists(cdp,label('显示风险等级')),'risk settings item');
    await cdp.evaluate(`document.querySelector(${JSON.stringify(label('显示负责人'))}).click()`);
    await input(cdp,label('风险等级表头'),'风险评级');
    await cdp.evaluate(`document.querySelector(${JSON.stringify(label('上移风险等级列'))}).click()`);
    await click(cdp,'应用','.ant-modal');
    assert.equal(await exists(cdp,heading('ownerId')),false);
    assert.equal(await text(cdp,heading('riskLevel')),'风险评级');
    const order=await cdp.evaluate(`[...document.querySelectorAll('${table} thead th')].map(th=>th.dataset.taskColumn)`);
    assert(order.indexOf('riskLevel')<order.indexOf('executionNote'));
    const globalWidth=await resize(cdp,'title',-28);
    await checkLayout(cdp,880,id);
    assert.equal((await shared(cdp)).revision,enabled.revision,'display preferences are local');
    record('880px: an existing risk column can be renamed and reordered, and dragging a header writes only to local preferences');

    const high=await setRisk(cdp,title,id,'high');
    await cdp.screenshot('task-columns-880');
    assert.equal(taskById(await shared(B),id).riskLevel,'high');
    await setViewport(cdp,1180);
    await openProject(cdp,project);
    assert.equal(await exists(cdp,heading('ownerId')),true);
    assert.equal(await text(cdp,heading('riskLevel')),'风险等级');
    assert.equal(await text(cdp,`${table} ${label('编辑风险等级：'+title)}`),'高');
    const detailWidth=await resize(cdp,'title',25);
    await checkLayout(cdp,1180,id);
    await cdp.screenshot('project-task-columns-1180');
    await setViewport(cdp,880);
    await checkLayout(cdp,880,id);
    await setViewport(cdp,1180);
    const low=await setRisk(cdp,title,id,'low',true);
    assert.equal(low.revision,high.revision+1);
    await navigate(cdp,'任务跟踪');
    await onTasks(cdp);
    await checkLayout(cdp,1180,id);
    await setViewport(cdp,880);
    assert.equal(await text(cdp,heading('riskLevel')),'风险评级');
    assert.equal(await text(cdp,`${table} ${label('编辑风险等级：'+title)}`),'低');
    assert(Math.abs(await colWidth(cdp,'title')-globalWidth)<1);
    record('1180px: project task table keeps its own width and labels, shares the selected value and saves changes through the same task');

    await click(cdp,'新建任务','.tt-toolbar');
    await until(()=>exists(cdp,`${table} .tt-draft-row ${label('新任务风险等级')}`),'new task editor');
    const draft=await cdp.evaluate(`(() => {
      const node=document.querySelector('${table}');
      const row=node.querySelector('.tt-draft-row');
      return {header:node.tHead.rows[0].cells.length,draft:row.cells.length,owner:!!row.querySelector('[aria-label="新任务负责人"]')};
    })()`);
    assert.equal(draft.header,draft.draft);
    assert.equal(draft.owner,false);
    await click(cdp,'更多字段','.tt-draft-row');
    assert(await exists(cdp,`.tt-draft-details ${label('新任务负责人')}`));
    for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await until(async()=>!(await exists(cdp,'.tt-draft-row')),'cancel new row');
    assert.equal((await shared(cdp)).revision,low.revision);

    const savedTask=taskById(low,id);
    const memberSave=await B.invoke('edit_shared_workspace',{revision:low.revision,action:'save_task',payload:{
      ...taskFields,id,title,parentTaskId:'',executionNote:'成员修改现有列',
    }});
    assert.equal(taskById(memberSave,id).riskLevel,savedTask.riskLevel);
    await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:memberSave.revision,action:'save_task',payload:{...taskFields,id,title,riskLevel:'unknown'}}),/格式|Invalid enum/);
    const clearRisk={revision:memberSave.revision,action:'save_task',payload:{...taskFields,id,title,riskLevel:null},requestId:randomUUID()};
    const cleared=await B.invoke('edit_shared_workspace',clearRisk);
    const retried=await B.invoke('edit_shared_workspace',clearRisk);
    assert.equal(cleared.revision,retried.revision);
    assert.equal(taskById(await shared(cdp),id).riskLevel,null);
    record('existing task edits preserve omitted risk values, members can clear values and a hidden draft field stays reachable');

    await close(admin);
    admin=await start('A',20641,{},'overview');cdp=admin.cdp;
    await setViewport(cdp,880);
    await navigate(cdp,'任务跟踪');
    await onTasks(cdp);
    assert.equal(await text(cdp,heading('riskLevel')),'风险评级');
    assert.equal(await exists(cdp,heading('ownerId')),false);
    assert(Math.abs(await colWidth(cdp,'title')-globalWidth)<1);
    await setViewport(cdp,1180);
    await openProject(cdp,project);
    assert.equal(await text(cdp,heading('riskLevel')),'风险等级');
    assert(Math.abs(await colWidth(cdp,'title')-detailWidth)<1);
    assert.equal(taskById(await shared(cdp),id).riskLevel,null);
    await click(cdp,'表格设置','.tm-table-tools');
    await click(cdp,'恢复默认','.ant-modal');
    await click(cdp,'应用','.ant-modal');
    assert(Math.abs(await colWidth(cdp,'title')-detailWidth)>15);
    assert.equal((await shared(cdp)).data.taskRiskColumn,true);
    record('restart preserves both display profiles and shared values; resetting one profile preserves the team field');
    await close(member);
    await close(admin);
  }catch(error){
    if(cdp)await cdp.screenshot('task-column-failure').catch(()=>{});
    console.error(error);process.exitCode=1;
  }finally{
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
    fs.writeFileSync(path.join(runDir,'task-column-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results},null,2));
    console.log('Evidence: '+runDir);
  }
})();
