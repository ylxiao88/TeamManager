// Exercise the actual calendar and shared SQLite writes in an isolated Windows WebView2 profile.
const {fs,path,assert,runDir,binarySha256,clients,children,results,record,start,input,close,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');

const popup='.tm-date-range-panel:popover-open';
const labelled=label=>`[aria-label=${JSON.stringify(label)}]`;

async function clickAt(cdp,selector,count=1){
  const point=await cdp.evaluate(`(()=>{
    const element=document.querySelector(${JSON.stringify(selector)});
    if(!element)throw new Error('Missing control: '+${JSON.stringify(selector)});
    if(!element.closest('.tm-date-range-panel'))element.scrollIntoView({block:'nearest',inline:'nearest'});
    const rect=element.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
    if(!element.contains(document.elementFromPoint(x,y)))throw new Error('Covered control: '+${JSON.stringify(selector)});
    return {x,y};
  })()`);
  for(const type of ['mouseMoved','mousePressed','mouseReleased']){
    await cdp.send('Input.dispatchMouseEvent',{type,...point,...(type==='mouseMoved'?{}:{button:'left',clickCount:count})});
  }
}

async function navigate(cdp,name){
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(name)}).closest('button').click()`);
}

const snapshot=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const day=(cdp,date)=>clickAt(cdp,`${popup} [data-date="${date}"]`);
const currentMonth=cdp=>cdp.evaluate(`document.querySelector('${popup} strong')?.textContent`);
const visible=async cdp=>assert.equal(await cdp.evaluate(`document.querySelectorAll('${popup}').length`),1);
const selectedRange=(cdp,label,range)=>until(()=>cdp.evaluate(
  `document.querySelector(${JSON.stringify(labelled(label))})?.title===${JSON.stringify(range)} && !document.querySelector('${popup}')`
),'selected range '+range);

async function expectSaved(cdp,revision,collection,name,startDate,dueDate){
  const saved=await until(async()=>{
    const current=await snapshot(cdp);
    return current.revision>revision&&current;
  },'calendar edit saved');
  assert.equal(saved.revision,revision+1);
  const row=saved.data[collection].find(entry=>(entry.name||entry.title)===name);
  assert(row,name);
  assert.deepEqual([row.startDate,row.dueDate],[startDate,dueDate]);
  await waitForRevision(cdp,saved.revision);
  return saved.revision;
}

(async()=>{let app,cdp;try{
  app=await start('A',20443);
  cdp=app.cdp;
  let local=await cdp.invoke('get_workspace');
  const post=async(action,payload)=>{local=await cdp.invoke('mutate_workspace',{revision:local.revision,action,payload});};
  const originalDates={startDate:'2026-11-01',dueDate:'2026-11-05'};
  const project='日期区间验收项目',task='日期区间验收任务';
  await post('save_project',{name:project,code:'DATE-01',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',budget:0,...originalDates});
  const projectId=local.data.projects[0].id;
  await post('save_task',{projectId,parentTaskId:'',ownerId:'',title:task,description:'',executionNote:'',collaboratorIds:[],status:'todo',priority:'medium',progress:0,dependencyIds:[],milestone:false,...originalDates});
  await cdp.invoke('create_workgroup',{name:'日期区间验收组',port:48143});
  await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await until(()=>cdp.evaluate(`Boolean([...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='项目管理')?.closest('button:enabled'))`),'workgroup open');
  await navigate(cdp,'项目管理');
  const projectEditor=labelled(`编辑项目周期：${project}`);
  await clickAt(cdp,projectEditor,2);
  await visible(cdp);
  let revision=(await snapshot(cdp)).revision;
  await day(cdp,'2026-11-19');
  assert.equal((await snapshot(cdp)).revision,revision);
  await clickAt(cdp,`${popup} ${labelled('上个月')}`);
  assert.equal(await currentMonth(cdp),'2026年10月');
  await cdp.screenshot('project-date-range-reverse');
  await day(cdp,'2026-10-26');
  assert.equal(await cdp.evaluate(`!!document.querySelector('${popup}')`),false);
  assert.equal((await snapshot(cdp)).revision,revision);
  await clickAt(cdp,'.tm-title');
  revision=await expectSaved(cdp,revision,'projects',project,'2026-10-26','2026-11-19');
  record('project selects the later date first, navigates back a month, and saves one ordered range on blur');

  await clickAt(cdp,projectEditor,2);
  await day(cdp,'2026-10-08');
  await clickAt(cdp,'.tm-title');
  await until(()=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(projectEditor)})`),'incomplete selection closes');
  assert.equal((await snapshot(cdp)).revision,revision);
  record('clicking elsewhere after one day leaves the existing date range intact');

  await navigate(cdp,'任务跟踪');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:880,height:640,deviceScaleFactor:1,mobile:false});
  const taskEditor=labelled(`编辑日期：${task}`);
  await clickAt(cdp,taskEditor,2);
  await visible(cdp);
  await day(cdp,'2026-11-07');
  await clickAt(cdp,`${popup} ${labelled('下个月')}`);
  await day(cdp,'2026-12-03');
  await selectedRange(cdp,'选择任务起止日期','2026/11/7 至 2026/12/3');
  await clickAt(cdp,'.tm-title');
  revision=await expectSaved(cdp,revision,'tasks',task,'2026-11-07','2026-12-03');
  record('task tracking selects the earlier date first and saves both endpoints at the minimum window size');

  await navigate(cdp,'项目管理');
  await clickAt(cdp,labelled(`查看项目详情：${project}`));
  await clickAt(cdp,taskEditor,2);
  await day(cdp,'2026-11-12');
  await day(cdp,'2026-11-12');
  await clickAt(cdp,'.tm-title');
  revision=await expectSaved(cdp,revision,'tasks',task,'2026-11-12','2026-11-12');
  record('project detail uses the same calendar and two clicks on the same date save a one-day task');

  await navigate(cdp,'项目管理');
  await clickAt(cdp,'.tt-toolbar .primary');
  const newProject='新建日历项目';
  await input(cdp,labelled('新项目名称'),newProject);
  await clickAt(cdp,labelled('选择新项目起止日期'));
  const date=await cdp.evaluate(`document.querySelector('${popup} [data-date]').dataset.date`);
  await day(cdp,date);
  await day(cdp,date);
  await clickAt(cdp,'.tm-title');
  revision=await expectSaved(cdp,revision,'projects',newProject,date,date);

  await navigate(cdp,'任务跟踪');
  await clickAt(cdp,`[data-sort-row="${(await snapshot(cdp)).data.tasks[0].id}"] .tt-title`);
  await clickAt(cdp,`[data-sort-row="${(await snapshot(cdp)).data.tasks[0].id}"] .tt-inline-plus`);
  const newTask='新建日历子任务';
  await input(cdp,labelled('新任务名称'),newTask);
  await clickAt(cdp,labelled('选择新任务起止日期'));
  await day(cdp,date);
  await day(cdp,date);
  await clickAt(cdp,'.tm-title');
  revision=await expectSaved(cdp,revision,'tasks',newTask,date,date);
  record('new project and new child task save calendar dates in their inline rows');

  await clickAt(cdp,taskEditor,2);
  await day(cdp,'2026-11-09');
  const endOnly=await cdp.evaluate(`[...document.querySelectorAll('${popup} button')].find(button=>button.textContent==='仅设结束').outerHTML`);
  assert(endOnly);
  await cdp.evaluate(`[...document.querySelectorAll('${popup} button')].find(button=>button.textContent==='仅设结束').click()`);
  await clickAt(cdp,'.tm-title');
  revision=await expectSaved(cdp,revision,'tasks',task,'','2026-11-09');
  await clickAt(cdp,taskEditor,2);
  await cdp.evaluate(`[...document.querySelectorAll('${popup} button')].find(button=>button.textContent==='清除日期').click()`);
  await clickAt(cdp,'.tm-title');
  await expectSaved(cdp,revision,'tasks',task,'','');
  record('the inline calendar supports a single endpoint and clearing the range');

  await close(app);
  app=null;
}catch(error){
  console.error(error);
  process.exitCode=1;
  results.push({passed:false,error:String(error)});
  if(cdp)await cdp.screenshot('date-range-failure').catch(()=>{});
}finally{
  if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'date-range-calendar-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,runDir,productionDataTouched:false},null,2));
  console.log('Evidence: '+runDir);
}})();
