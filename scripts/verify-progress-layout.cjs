const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,close,until}=require('./desktop-acceptance-harness.cjs');

const project=(name,code)=>({name,code,description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
const task=(projectId,title)=>({projectId,title,description:'',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:25,dependencyIds:[],milestone:false});
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const frame=cdp=>cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');

async function navigate(cdp,label){
  await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(el=>el.textContent===${JSON.stringify(label)}&&!el.closest('button').disabled)`),label+' enabled');
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(el=>el.textContent===${JSON.stringify(label)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(label)}`),label+' opened');
}

const dimensions=(cdp,selector)=>cdp.evaluate(`(()=>{
  const slider=document.querySelector(${JSON.stringify(selector)}),pane=slider.closest('.tt-tablewrap');
  const sliderRect=slider.getBoundingClientRect(),row=slider.closest('tr').getBoundingClientRect();
  const cell=slider.closest('td'),styleMetrics=node=>{
    if(!node)return null;
    const style=getComputedStyle(node);
    return {display:style.display,lineHeight:style.lineHeight,height:node.getBoundingClientRect().height,
      marginTop:style.marginTop,marginBottom:style.marginBottom,paddingTop:style.paddingTop,paddingBottom:style.paddingBottom};
  };
  return {x:sliderRect.left,y:sliderRect.top,width:sliderRect.width,height:sliderRect.height,rowTop:row.top,
    scrollTop:pane.scrollTop,scrollHeight:pane.scrollHeight,windowTop:window.scrollY,
    cell:styleMetrics(cell),label:styleMetrics(cell.querySelector('.tm-secondary')),reset:styleMetrics(cell.querySelector('.tm-reset-progress')),
    gaps:pane.querySelectorAll('.tt-insert-row').length,value:Number(slider.querySelector('[role=slider]').getAttribute('aria-valuenow'))};
})()`);

async function mouse(cdp,type,x,y,buttons){
  await cdp.send('Input.dispatchMouseEvent',{type,x,y,buttons,...(type==='mouseMoved'?{}:{button:'left',clickCount:1})});
}

function stable(before,after,stage){
  for(const key of ['x','y','width','rowTop','scrollTop','scrollHeight','windowTop','gaps']){
    assert(Math.abs(before[key]-after[key])<=1,`${stage}: ${key} moved from ${before[key]} to ${after[key]} (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`);
  }
}

async function verifySlider(cdp,selector,readSaved,label){
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',inline:'nearest'})`);
  await frame(cdp);
  const original=await shared(cdp);
  const before=await dimensions(cdp,selector);
  assert(before.scrollTop>0&&before.gaps>=10,'fixture is scrolled with enough insertion rows');
  const y=before.y+before.height/2;
  const clickX=before.x+before.width*.62;
  await mouse(cdp,'mouseMoved',clickX,y,0);
  await mouse(cdp,'mousePressed',clickX,y,1);
  await until(async()=>(await dimensions(cdp,selector)).value!==before.value,label+' click preview');
  await frame(cdp);
  const pressed=await dimensions(cdp,selector);
  stable(before,pressed,label+' while pressing');
  assert.equal((await shared(cdp)).revision,original.revision);
  await mouse(cdp,'mouseReleased',clickX,y,0);
  const clicked=await until(async()=>{const value=await shared(cdp);return readSaved(value)===pressed.value&&value;},label+' click saved');
  assert.equal(clicked.revision,original.revision+1);
  await frame(cdp);
  const afterSave=await dimensions(cdp,selector);
  stable(before,afterSave,label+' after click');

  const handle=await cdp.evaluate(`(()=>{
    const rect=document.querySelector(${JSON.stringify(selector+' [role=slider]')}).getBoundingClientRect();
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
  })()`);
  await mouse(cdp,'mouseMoved',handle.x,handle.y,0);
  await mouse(cdp,'mousePressed',handle.x,handle.y,1);
  for(const fraction of [.48,.20,.04]){
    await mouse(cdp,'mouseMoved',before.x+before.width*fraction,handle.y,1);
    await frame(cdp);
    stable(before,await dimensions(cdp,selector),label+' while dragging');
  }
  assert.equal((await shared(cdp)).revision,clicked.revision);
  const preview=await dimensions(cdp,selector);
  assert(preview.value<10);
  await mouse(cdp,'mouseReleased',before.x+before.width*.04,handle.y,0);
  const saved=await until(async()=>{const value=await shared(cdp);return readSaved(value)===preview.value&&value;},label+' drag saved');
  assert.equal(saved.revision,clicked.revision+1);
  await frame(cdp);
  stable(before,await dimensions(cdp,selector),label+' after drag');
  assert(await cdp.evaluate(`[...document.querySelectorAll('.tt-insert-button')].some(button=>!button.disabled)`));
  record(label+' stays in place across click, drag and save, with one database write per gesture');
}

(async()=>{
  let app,cdp;
  try{
    app=await start('A',22993);cdp=app.cdp;
    let local=await cdp.invoke('get_workspace');
    const seed=async(action,payload)=>{local=await cdp.invoke('mutate_workspace',{revision:local.revision,action,payload});};
    for(let i=0;i<18;i++)await seed('save_project',project('项目 '+(i+1),'STABLE-'+(i+1)));
    const projectId=local.data.projects[12].id;
    for(let i=0;i<24;i++)await seed('save_task',task(projectId,'任务 '+(i+1)));
    const taskId=local.data.tasks[16].id;
    await cdp.invoke('create_workgroup',{name:'滚动定位验收组',port:50993});
    await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
    for(const width of [1180,880]){
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:780,deviceScaleFactor:1,mobile:false});
      await until(()=>cdp.evaluate(`innerWidth===${width}`),'desktop viewport');
      await navigate(cdp,'任务跟踪');
      await verifySlider(cdp,`[data-sort-row="${taskId}"] .ant-slider`,value=>value.data.tasks.find(row=>row.id===taskId).progress,`task tracking at ${width}px`);
      await navigate(cdp,'项目管理');
      await verifySlider(cdp,`[data-sort-row="${projectId}"] .ant-slider`,value=>value.data.projects.find(row=>row.id===projectId).progress,`project management at ${width}px`);
    }
  }catch(error){
    console.error(error);process.exitCode=1;
    if(cdp)await cdp.screenshot('progress-layout-failure').catch(()=>{});
  }finally{
    if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
    for(const client of clients)client.ws.close();
    for(const proc of children)if(proc.exitCode===null)proc.kill();
    fs.writeFileSync(path.join(runDir,'progress-layout-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,productionDataTouched:false},null,2));
    console.log('Evidence: '+runDir);
  }
})();
