const {randomUUID}=require('node:crypto');
const {assert,binarySha256,children,clients,close,fs,path,record,results,runDir,start,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');

const quote=JSON.stringify;
const shared=client=>client.invoke('get_shared_workspace').then(reply=>reply.snapshot);
const project=(name,code)=>({name,code,description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
const task=(projectId,title,parentTaskId='')=>({projectId,title,description:'',parentTaskId,ownerId:'',collaboratorIds:[],status:'todo',priority:'medium',
  startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});

async function navigate(client,label){
  await until(()=>client.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(el=>el.textContent===${quote(label)}&&!el.closest('button').disabled)`),`${label} available`);
  await client.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(el=>el.textContent===${quote(label)}).closest('button').click()`);
  await until(()=>client.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${quote(label)}`),`${label} open`);
}

async function clickText(client,selector,label){
  const query=`[...document.querySelectorAll(${quote(selector)})].find(el=>el.textContent.trim().startsWith(${quote(label)})&&!el.disabled)`;
  await until(()=>client.evaluate(`Boolean(${query})`),`${label} available`);
  await client.evaluate(`${query}.click()`);
}

async function textIn(client,selector,label){
  await until(()=>client.evaluate(`document.querySelector(${quote(selector)})?.textContent.includes(${quote(label)})`),`${selector} contains ${label}`);
}

(async()=>{
  let app;
  try{
    app=await start('A',20981);
    const client=app.cdp;
    const {version}=await client.invoke('get_app_info');
    if(process.env.TM_PREVIEW_EXPECTED_VERSION)assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION);
    await client.invoke('create_workgroup',{name:'活动与恢复隔离验收',port:48281});
    let snapshot=await client.invoke('initialize_shared_workspace',{copyLocalProjects:false});
    const act=async(action,payload)=>snapshot=await client.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});
    await act('save_person',{name:'验收发起人',role:'',department:'',email:'',active:true});
    const issuer=snapshot.data.people[0];
    const device=await client.invoke('get_local_device');
    await act('bind_device_person',{deviceId:device.device_id,personId:issuer.id});
    await act('save_project',project('本项目验收','HIST-A'));
    const firstProject=snapshot.data.projects.at(-1).id;
    await act('save_project',project('其他项目验收','HIST-B'));
    const secondProject=snapshot.data.projects.at(-1).id;
    await act('save_task',task(firstProject,'历史原上级'));
    const parent=snapshot.data.tasks.at(-1).id;
    await act('save_task',task(firstProject,'历史原子任务',parent));
    const child=snapshot.data.tasks.at(-1).id;
    await act('archive',{kind:'task',id:parent});
    await act('save_task',task(secondProject,'其他项目的记录'));
    const deletedTask=snapshot.data.tasks.at(-1).id;
    await act('delete_task',{id:deletedTask});
    const dispatchId=randomUUID();
    await act('change_dispatch',{operation:'issue',id:dispatchId,goal:'恢复交办验收',ownerId:issuer.id,mentionIds:[]});
    await act('change_dispatch',{operation:'delete',id:dispatchId});
    await waitForRevision(client,snapshot.revision);

    await navigate(client,'工作总览');
    const recent='[aria-label="最近动态"]';
    await textIn(client,recent,'恢复交办验收');
    assert(await client.evaluate(`document.querySelectorAll(${quote(`${recent} .tm-listitem`)}).length<=5`));
    await clickText(client,`${recent} button`,'查看全部');
    const team='section[aria-label="活动记录"]';
    await textIn(client,team,'本项目验收');
    await textIn(client,team,'其他项目的记录');
    await navigate(client,'项目管理');
    await until(()=>client.evaluate(`Boolean(document.querySelector(${quote('button[aria-label="查看项目详情：本项目验收"]')}))`),'project details action');
    await client.evaluate(`document.querySelector(${quote('button[aria-label="查看项目详情：本项目验收"]')}).click()`);
    await clickText(client,'[aria-label="项目详情"] button','动态记录');
    const scoped='[aria-label="项目动态"]';
    await textIn(client,scoped,'历史原子任务');
    assert(!await client.evaluate(`document.querySelector(${quote(scoped)}).textContent.includes('其他项目的记录')`));
    record('首页最近动态、全团队活动和项目活动读取同一记录，按项目稳定 ID 隔离');

    await navigate(client,'归档档案');
    await clickText(client,'[aria-label="档案类别"] button','已归档');
    await clickText(client,'[aria-label="记录类型"] button','任务');
    const archivedRow=`.archive-task-table [data-task-id="${child}"]`;
    await textIn(client,archivedRow,'历史原子任务');
    assert.equal(await client.evaluate(`document.querySelector(${quote(archivedRow)}).dataset.level`),'2');
    await navigate(client,'任务跟踪');
    await clickText(client,'.tt-toolbar button','已删除');
    const deleted='table[aria-label="已删除任务"]';
    await textIn(client,deleted,'其他项目的记录');
    await clickText(client,`${deleted} button`,'恢复');
    snapshot=await until(async()=>{
      const current=await shared(client);
      return current.data.tasks.some(item=>item.id===deletedTask&&!item.deletedAt)&&current;
    },'任务恢复并保留标识');
    await waitForRevision(client,snapshot.revision);
    await textIn(client,deleted,'暂无已删除任务');
    record('归档页保留父子层级，任务表的已删除入口定位统一档案并恢复原记录');

    await navigate(client,'工作总览');
    await clickText(client,'[aria-label="交办事项"] button','已删除');
    const deletedDispatch='table[aria-label="已删除交办"]';
    await textIn(client,deletedDispatch,'恢复交办验收');
    await clickText(client,`${deletedDispatch} button`,'恢复');
    await until(async()=>(await shared(client)).data.dispatches.some(item=>item.id===dispatchId&&!item.deletedAt),'交办恢复并保留原 ID');
    record('交办从同一档案页恢复并保留业务标识');

    await close(app);app=null;
    fs.writeFileSync(path.join(runDir,'workspace-history-results.json'),JSON.stringify({version,binarySha256,results},null,2));
    console.log('Evidence: '+runDir);
  }finally{
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
