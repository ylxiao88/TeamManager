const {
  fs,path,assert,runDir,binarySha256,children,clients,results,record,start,close,until,click,input,
}=require('./desktop-acceptance-harness.cjs');

async function navigate(cdp,page) {
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(page)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(page)}`),page);
}

async function bounds(cdp,selector) {
  return await cdp.evaluate(`(()=>{
    const element=document.querySelector(${JSON.stringify(selector)});
    element.scrollIntoView({block:'center',inline:'nearest'});
    const {x,y,width,height}=element.getBoundingClientRect();
    return {x,y,width,height};
  })()`);
}

async function mouse(cdp,type,point,buttons=0,clickCount=1) {
  await cdp.send('Input.dispatchMouseEvent',{type,...point,buttons,...(type==='mouseMoved'?{}:{button:'left',clickCount})});
}

async function point(cdp,selector,position=.5,clickCount=1) {
  const rect=await bounds(cdp,selector);
  const coords={x:rect.x+rect.width*position,y:rect.y+rect.height/2};
  await mouse(cdp,'mouseMoved',coords);
  await mouse(cdp,'mousePressed',coords,1,clickCount);
  await mouse(cdp,'mouseReleased',coords,0,clickCount);
}

async function headers(cdp) {
  const styles=await until(()=>cdp.evaluate(`(()=>{
    const cells=[...document.querySelectorAll('thead th')].filter(th=>th.textContent.trim()&&th.getClientRects().length);
    return cells.length&&cells.map(th=>[th.textContent,getComputedStyle(th).fontSize,getComputedStyle(th).fontWeight,getComputedStyle(th).textAlign,th.matches('.task-tracking-table thead th[data-task-column]')&&th.closest('.tm-tablewrap').clientWidth<=690]);
  })()`),'visible table headers');
  for(const [label,size,weight,align,compactTaskColumn] of styles) {
    assert.deepEqual([size,weight,align],[compactTaskColumn?'13px':'14px','700','center'],label);
  }
}

const project=(name,code)=>({name,code,description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
const task=(projectId,title,status)=>({projectId,title,status,description:'',ownerId:'',collaboratorIds:[],priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;

(async()=>{
  let admin,member;
  try {
    admin=await start('A',22994);
    member=await start('B',22995);
    let local=await admin.cdp.invoke('get_workspace');
    const seed=async(action,payload)=>{local=await admin.cdp.invoke('mutate_workspace',{revision:local.revision,action,payload});};
    await seed('save_project',project('项目进度验收','PLAN-2026'));
    await seed('save_project',project('初始无编号',''));
    const [first,second]=local.data.projects;
    await seed('save_task',task(first.id,'已完成节点','done'));
    await seed('save_task',task(first.id,'待完成节点','todo'));
    await seed('save_task',task(first.id,'档案节点','done'));
    await seed('archive',{kind:'task',id:local.data.tasks.at(-1).id});
    await admin.cdp.invoke('create_workgroup',{name:'项目进度验收组',port:50994});
    const {key}=await admin.cdp.invoke('get_workgroup_invitation');
    await member.cdp.invoke('join_workgroup',{key,port:50995});
    await admin.cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
    await until(async()=>!!await shared(member.cdp),'member receives workspace');

    const B=member.cdp;
    for(const cdp of [admin.cdp,B]) {
      await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(el=>el.textContent==='项目管理'&&!el.closest('button').disabled)`),'workspace enabled');
    }
    await navigate(B,'项目管理');
    const row=id=>`[data-sort-row="${id}"]`;
    const progressRow=row(first.id);
    const slider=progressRow+' .ant-slider';
    const handle=slider+' [role=slider]';
    const value=cdp=>cdp.evaluate(`Number(document.querySelector(${JSON.stringify(handle)}).getAttribute('aria-valuenow'))`);
    const saved=async n=>await until(async()=>{
      const snapshot=await shared(admin.cdp);
      return snapshot.data.projects[0].progress===n&&snapshot;
    },'saved progress '+n);
    await until(()=>B.evaluate('Boolean(document.querySelector(".pt-table .pt-progress"))'),'project rows');
    assert.equal(await value(B),50);
    const legacy=await shared(admin.cdp);
    assert.equal(legacy.data.projects[0].progress,undefined);
    await point(B,slider,.72);
    const clickedValue=await value(B);
    assert(Math.abs(clickedValue-72)<=2);
    const clicked=await saved(clickedValue);
    assert.equal(clicked.revision,legacy.revision+1);
    const track=await bounds(B,slider);
    const knob=await bounds(B,handle);
    const startPoint={x:knob.x+knob.width/2,y:knob.y+knob.height/2};
    await mouse(B,'mouseMoved',startPoint);
    await mouse(B,'mousePressed',startPoint,1);
    for(const fraction of [.57,.48,.35])await mouse(B,'mouseMoved',{x:track.x+track.width*fraction,y:startPoint.y},1);
    const draggedValue=await value(B);
    assert(Math.abs(draggedValue-35)<=2);
    assert.equal((await shared(admin.cdp)).revision,clicked.revision,'dragging should not send intermediate edits');
    await mouse(B,'mouseReleased',{x:track.x+track.width*.35,y:startPoint.y});
    const dragged=await saved(draggedValue);
    assert.equal(dragged.revision,clicked.revision+1);
    await navigate(admin.cdp,'工作总览');
    await until(()=>admin.cdp.evaluate(`[...document.querySelectorAll('.tm-listitem')].some(item=>item.textContent.includes('项目进度验收')&&item.textContent.includes('${draggedValue}%'))`),'overview reuses saved project progress');
    record('click and drag save project progress exactly once per gesture, synchronize to the administrator, and update the overview');

    assert.equal(await B.evaluate('document.querySelectorAll(".pt-table thead th").length'),10);
    assert.equal(await B.evaluate(`document.querySelector(${JSON.stringify(progressRow+' .pt-name .pt-code')}).textContent`),'PLAN-2026');
    assert.equal(await B.evaluate(`document.querySelector(${JSON.stringify(row(second.id)+' .pt-name .pt-code')})?.textContent.trim()??''`),'');
    await point(B,progressRow+' .pt-code',.5,2);
    await input(B,'.tt-cell-editor input[aria-label="项目编号"]','PLAN-UPDATED');
    await point(B,'.tm-title');
    await until(async()=>(await shared(admin.cdp)).data.projects[0].code==='PLAN-UPDATED','edit inline number');
    const more=row(second.id)+' [title="更多操作"]:enabled';
    await until(()=>B.evaluate(`Boolean(document.querySelector(${JSON.stringify(more)}))`),'row menu available after save');
    await point(B,more);
    await until(()=>B.evaluate('Boolean(document.querySelector(".tt-context-menu"))'),'project context menu opens');
    await click(B,'编辑项目编号','.tt-context-menu');
    await input(B,'.tt-cell-editor input[aria-label="项目编号"]','NEW-002');
    await point(B,'.tm-title');
    await until(async()=>(await shared(admin.cdp)).data.projects[1].code==='NEW-002','add missing number');
    const create='.tt-toolbar .tm-button.primary:enabled';
    await until(()=>B.evaluate(`Boolean(document.querySelector(${JSON.stringify(create)}))`),'new row available after save');
    await point(B,create);
    await until(()=>B.evaluate('Boolean(document.querySelector(".pt-table .tt-draft-row"))'),'new project row opens');
    assert(await B.evaluate(`(()=>{
      const name=document.querySelector('[aria-label="新项目名称"]'),code=document.querySelector('[aria-label="新项目编号"]');
      return name.closest('td')===code.closest('td');
    })()`));
    await B.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await B.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await until(()=>B.evaluate('!document.querySelector(".tt-draft-row")'),'cancel creation row');
    record('the project identifier is an inline badge, editable in place or through the row menu, and kept in the name column when creating a project');

    for(const width of [880,1180]) {
      await B.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      await until(()=>B.evaluate(`innerWidth===${width}`),'viewport '+width);
      for(const page of ['项目管理','任务跟踪','人员管理','市场开发','采购管理','工作组与网络','归档档案']) {
        await navigate(B,page);
        if(page==='归档档案')await B.evaluate(`[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('任务')).click()`);
        await headers(B);
      }
    }
    await B.send('Emulation.clearDeviceMetricsOverride');
    await navigate(B,'项目管理');
    await B.screenshot('project-progress-table');
    record('business, system and archive headers remain bold and centered at 880 and 1180 pixels, with the 13px task-column typography');

    const revision=(await shared(admin.cdp)).revision;
    await until(async()=>(await B.invoke('offline_workspace',{sync:false})).snapshot?.revision===revision,'member cache filled');
    await close(admin);admin=null;
    await until(async()=>(await B.invoke('get_workgroup_status')).devices.every(device=>device.role!=='admin'||!device.connected),'administrator offline');
    await point(B,slider,.61);
    const offlineValue=await value(B);
    assert(Math.abs(offlineValue-61)<=2);
    const queued=await until(async()=>{
      const local=await B.invoke('offline_workspace',{sync:false});
      return local.edits.length===1&&local;
    },'project progress queued offline');
    assert.equal(queued.edits[0].action,'set_project_progress');
    assert.equal(queued.snapshot.data.projects[0].progress,offlineValue);
    await until(()=>B.evaluate(`!document.querySelector('.tt-cell-editor,.tt-draft-row')`),'offline save editor closed');
    await navigate(B,'工作总览');
    await close(member);member=null;
    member=await start('B',22995,{},'overview');
    const restarted=await member.cdp.invoke('offline_workspace',{sync:false});
    assert.equal(restarted.snapshot.data.projects[0].progress,offlineValue);
    admin=await start('A',22994,{},'overview');
    const replayed=await saved(offlineValue);
    assert.equal(replayed.revision,revision+1);
    await until(async()=>(await member.cdp.invoke('offline_workspace',{sync:false})).edits.length===0,'outbox cleared');
    record('offline project progress survives restart and replays once when the administrator returns');
  }catch(error){
    console.error(error);process.exitCode=1;
    for(const app of [admin,member])if(app)await app.cdp.screenshot('failure-'+path.basename(app.dir)).catch(()=>{});
  }finally{
    for(const app of [member,admin])if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
    for(const client of clients)client.ws.close();
    for(const proc of children)if(proc.exitCode===null)proc.kill();
    fs.writeFileSync(path.join(runDir,'project-progress-tables.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,productionDataTouched:false},null,2));
    console.log('Evidence: '+runDir);
  }
})();
