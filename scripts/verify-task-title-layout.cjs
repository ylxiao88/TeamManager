// Real WebView2 layout, backed by a shared workgroup and an isolated SQLite database.
const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,close,until}=require('./desktop-acceptance-harness.cjs');

async function viewport(cdp,width){
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:950,deviceScaleFactor:1,mobile:false});
  await until(()=>cdp.evaluate(`innerWidth===${width}`),'viewport '+width);
}

async function click(cdp,selector,count=1){
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',inline:'nearest'})`);
  await cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const point=await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  for(const type of ['mouseMoved','mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,...point,...(type==='mouseMoved'?{}:{button:'left',clickCount:count})});
}

async function checkRows(cdp,width,selector='.task-tracking-table .tt-tree-row'){
  const rows=await cdp.evaluate(`(()=>{
    return [...document.querySelectorAll(${JSON.stringify(selector)})].map(row=>{
      const title=row.querySelector('.tt-title'),tBox=title.getBoundingClientRect();
      const cell=row.cells[0].getBoundingClientRect();
      return {level:Number(row.dataset.level),numberVisible:!!row.querySelector('.tt-number'),indent:tBox.left-cell.left,titleRight:tBox.right,titleWidth:tBox.width,font:getComputedStyle(title).fontSize,bodyFont:getComputedStyle(row.cells[0]).fontSize,weight:getComputedStyle(title).fontWeight,background:getComputedStyle(row.cells[0]).backgroundColor,cellRight:cell.right};
    });
  })()`);
  assert.equal(rows.length,8);
  for(const [index,row] of rows.entries()){
    const label=`${width}px ${JSON.stringify(row)}`;
    assert.equal(row.level,index+1,label);
    assert.equal(row.numberVisible,false,label);
    assert(row.titleWidth>=20&&row.titleRight<=row.cellRight+1,'Colliding or clipped title: '+label);
    if(index>0)assert(row.indent>rows[index-1].indent,'Child must indent farther than parent: '+label);
    assert.equal(row.font,row.bodyFont,label);
    assert.equal(row.weight,index===0?'650':'400',label);
  }
  assert.equal(rows[0].background,'rgb(244, 247, 252)');
  return rows;
}

(async()=>{let app,cdp;try{
  app=await start('A',20431);cdp=app.cdp;
  let state=await cdp.invoke('get_workspace');
  const post=async(action,payload)=>{state=await cdp.invoke('mutate_workspace',{revision:state.revision,action,payload});};
  await post('save_person',{name:'验收负责人',role:'',department:'',email:'',active:true});
  const ownerId=state.data.people[0].id;
  await post('save_project',{name:'标题排版验收',code:'LAYOUT-01',description:'',ownerId,memberIds:[ownerId],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const projectId=state.data.projects[0].id;
  let parentTaskId='';
  for(let depth=1;depth<=8;depth++){
    await post('save_task',{projectId,parentTaskId,ownerId,title:`第${depth}级长标题用于验证任务编号与名称在窄窗口中的排版`,description:'',executionNote:'',collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:depth===8});
    parentTaskId=state.data.tasks.at(-1).id;
  }
  await cdp.invoke('create_workgroup',{name:'标题排版验收组',port:48131});
  await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await until(()=>cdp.evaluate(`Boolean([...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='任务跟踪')?.closest('button:enabled'))`),'workgroup open');
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='任务跟踪').closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelectorAll('.tt-task-row').length>=8`),'tasks shown');
  for(const width of [1180,880,1600,1920,600]){
    await viewport(cdp,width);
    record('task indentation and first-level emphasis fit at '+width+'px',{rows:await checkRows(cdp,width)});
  }
  await viewport(cdp,880);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('.task-tracking-table thead th').length`),7);
  assert.equal(await cdp.evaluate(`document.querySelector('.tt-task-row .tt-title .tt-project-code')?.textContent`),'LAYOUT-01');
  assert.equal(await cdp.evaluate(`document.querySelectorAll('.tt-task-row .tt-project-code').length`),1);
  assert.equal(await cdp.evaluate(`document.querySelectorAll('.tt-task-row [role="slider"]').length`),1);
  const slider=`[data-sort-row="${parentTaskId}"] .ant-slider`;
  const initial=(await cdp.invoke('get_shared_workspace')).snapshot;
  await cdp.evaluate(`document.querySelector(${JSON.stringify(slider)}).addEventListener('mousedown',event=>{
    const bounds=event.currentTarget.getBoundingClientRect();
    window.__sliderClickPercent=Math.round(100*(event.clientX-bounds.left)/bounds.width);
  },{once:true})`);
  await click(cdp,slider);
  const changed=await until(async()=>{
    const current=(await cdp.invoke('get_shared_workspace')).snapshot;
    return current.revision>initial.revision&&current;
  },'slider click saves');
  const previous=changed.data.tasks.at(-1).progress;
  const delivered=await cdp.evaluate('window.__sliderClickPercent');
  assert(delivered>0&&delivered<100);
  assert.equal(previous,delivered,'slider click saves the position delivered by the WebView');
  assert(changed.data.tasks.every(task=>task.progress===previous),'every single-child parent rolls up the new leaf progress');
  assert.equal(changed.revision,initial.revision+1);
  const track=await cdp.evaluate(`(()=>{
    const slider=document.querySelector(${JSON.stringify(slider)});
    const track=slider.getBoundingClientRect(),handle=slider.querySelector('[role=slider]').getBoundingClientRect();
    return {x:handle.x+handle.width/2,y:handle.y+handle.height/2,left:track.x,width:track.width};
  })()`);
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:track.x,y:track.y,button:'left',buttons:1,clickCount:1});
  for(const part of [.55,.64,.78])await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:track.left+track.width*part,y:track.y,buttons:1});
  assert.equal((await cdp.invoke('get_shared_workspace')).snapshot.revision,changed.revision);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:track.left+track.width*.78,y:track.y,button:'left',clickCount:1});
  const completed=await until(async()=>{
    const current=(await cdp.invoke('get_shared_workspace')).snapshot;
    return current.revision>changed.revision&&current;
  },'slider drag saves on release');
  const newest=completed.data.tasks.at(-1).progress;
  assert(newest>70&&newest<85);
  assert.equal(completed.revision,changed.revision+1);
  assert(completed.data.tasks.every(task=>task.progress===newest));
  await until(async()=>cdp.evaluate(`!document.querySelector('.tt-cell-editor,.tt-draft-row')`),'slider edit UI settles');
  record('only the terminal task has a slider, click and drag save once per release, parent progress rolls up and the root keeps the project number inline');
  for(const field of ['title','parent']){
    if(field==='title')await click(cdp,'.tt-title-cell > .tt-editable-cell',2);
    else{
      await click(cdp,'.tt-menu-button');
      await until(()=>cdp.evaluate(`Boolean(document.querySelector('.tt-context-menu'))`),'task row menu');
      await cdp.evaluate(`[...document.querySelectorAll('.tt-context-menu button')].find(e=>e.textContent==='修改任务层级').click()`);
    }
    await until(()=>cdp.evaluate(`Boolean(document.querySelector('.tt-title-cell .tt-cell-editor'))`),'edit field');
    assert(await cdp.evaluate(`(()=>{const editor=document.querySelector('.tt-title-cell .tt-cell-editor'),parent=editor.closest('.tt-title-cell');return editor.offsetWidth>=parent.offsetWidth*.85&&editor.getBoundingClientRect().right<=parent.getBoundingClientRect().right;})()`));
    for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await until(()=>cdp.evaluate(`!document.querySelector('.tt-title-cell .tt-cell-editor')`),'editor closed');
  }
  record('title editing and changing the parent from the row menu both stay full width at 880px');
  await click(cdp,'.tt-task-row .tt-title');
  await until(()=>cdp.evaluate(`getComputedStyle(document.querySelector('.tt-task-row .tt-inline-plus')).opacity==='1'`),'task hover actions');
  await click(cdp,'.tt-task-row .tt-inline-plus');
  await until(()=>cdp.evaluate(`Boolean(document.querySelector('[aria-label="新任务名称"]'))`),'child draft');
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate(`!document.querySelector('.tt-draft-row')`),'child draft closed');
  record('task actions reveal on hover and add a child from the compact title cell');
  await cdp.evaluate(`[...document.querySelectorAll('.tt-view-switch button')].find(e=>e.textContent==='负责人视图').click()`);
  await until(()=>cdp.evaluate(`Boolean(document.querySelector('.tt-owner-path'))`),'owner view');
  assert(await cdp.evaluate(`Array.from(document.querySelectorAll('.tt-owner-path')).every(path=>path.clientHeight<=Math.ceil(parseFloat(getComputedStyle(path).lineHeight))&&path.title===path.textContent)`));
  record('owner grouping preserves tree indentation and first-level emphasis',{rows:await checkRows(cdp,880)});
  await cdp.screenshot('task-title-layout-880');
  const snapshot=(await cdp.invoke('get_shared_workspace')).snapshot;
  await cdp.invoke('edit_shared_workspace',{revision:snapshot.revision,action:'archive',payload:{kind:'task',id:snapshot.data.tasks[0].id}});
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='归档档案').closest('button').click()`);
  await cdp.evaluate(`[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('任务')).click()`);
  await until(()=>cdp.evaluate(`document.querySelectorAll('.archive-task-table .tt-tree-row').length===8`),'archived hierarchy ready');
  record('archive uses the same tree styling and leaves every saved hierarchy level visible',{rows:await checkRows(cdp,880,'.archive-task-table .tt-tree-row')});
  await close(app);app=null;
}catch(error){
  console.error(error);process.exitCode=1;results.push({passed:false,error:String(error)});
  if(cdp)await cdp.screenshot('task-title-layout-failure').catch(()=>{});
}finally{
  if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'task-title-layout-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,runDir,productionDataTouched:false},null,2));
  console.log('Evidence: '+runDir);
}})();
