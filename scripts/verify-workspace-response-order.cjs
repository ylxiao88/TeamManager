const {assert, binarySha256, children, click, clients, close, delay, fs, input, path, record, results, runDir, start, until, waitForRevision}=require('./desktop-acceptance-harness.cjs');

const oldTitle='延迟刷新前的标题';
const newTitle='成员已经保存的新标题';

(async()=>{
  const admin=await start('A',20953),member=await start('B',20954);
  const A=admin.cdp,B=member.cdp;
  const version=(await A.invoke('get_app_info')).version;
  if(process.env.TM_PREVIEW_EXPECTED_VERSION)assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION);
  await A.invoke('create_workgroup',{name:'应答顺序隔离验收',port:49853});
  const {key}=await A.invoke('get_workgroup_invitation');
  await B.invoke('join_workgroup',{key,port:49854});
  let snapshot=await A.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{snapshot=await A.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});};
  await edit('save_project',{name:'应答顺序项目',code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  await edit('save_task',{projectId:snapshot.data.projects[0].id,title:oldTitle,description:'',ownerId:'',collaboratorIds:[],startDate:'',dueDate:'',status:'in_progress',priority:'medium',progress:20,dependencyIds:[],milestone:false});
  await waitForRevision(B,snapshot.revision);
  await A.invoke('stop_workgroup');
  await until(async()=>!(await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected),'administrator offline');
  await B.evaluate("[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent==='任务跟踪').closest('button').click()");
  const cell=`[aria-label="编辑任务名称：${oldTitle}"]`;
  await until(()=>B.evaluate(`Boolean(document.querySelector(${JSON.stringify(cell)}))`),'old task displayed');
  await B.evaluate(`(()=>{
    const native=window.fetch;
    const address=window.__TAURI_INTERNALS__.convertFileSrc('read_workspace_sync','ipc');
    const barrier={captured:false,released:false,unblock:null,calls:0};
    window.responseOrderTest=barrier;
    window.fetch=async function(...args){
      const data=await native.apply(this,args);
      if(String(args[0])===address)barrier.calls++;
      if(String(args[0])===address&&!barrier.captured){
        barrier.captured=true;
        await new Promise(resolve=>{barrier.unblock=resolve;});
        barrier.released=true;
      }
      return data;
    };
  })()`);
  await until(()=>B.evaluate('window.responseOrderTest.captured'),'old UI refresh reply captured');
  await B.evaluate(`document.querySelector(${JSON.stringify(cell)}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await input(B,'input[aria-label="任务名称"]',newTitle);
  await B.evaluate("document.querySelector('input[aria-label=任务名称]').blur()");
  const current=`[aria-label="编辑任务名称：${newTitle}"]`;
  await until(()=>B.evaluate(`Boolean(document.querySelector(${JSON.stringify(current)}))`),'new title saved locally');
  const queued=await B.invoke('read_workspace_sync');
  assert.equal(queued.snapshot.data.tasks[0].title,newTitle);
  assert.equal(queued.diagnostics.queuedLocal,1);
  assert.equal(queued.diagnostics.queuedRelay,0);
  assert.equal(queued.diagnostics.awaitingAuthority,true);
  await B.evaluate("document.querySelector('.tm-sync-button').click()");
  await until(()=>B.evaluate("Boolean(document.querySelector('.tm-sync-queue'))"),'queued modification displayed in sync panel');
  const refreshCalls=await B.evaluate('window.responseOrderTest.calls');
  await click(B,'刷新数据');
  await until(()=>B.evaluate(`window.responseOrderTest.calls>${refreshCalls}&&!window.responseOrderTest.released`),'manual refresh supersedes suspended quiet refresh');
  await B.evaluate("document.querySelector('.ant-modal-close').click()");
  await B.evaluate('window.responseOrderTest.unblock()');
  await until(()=>B.evaluate('window.responseOrderTest.released'),'earlier refresh reply released');
  await delay(200);
  assert(await B.evaluate(`Boolean(document.querySelector(${JSON.stringify(current)}))`));
  assert(!(await B.evaluate(`Boolean(document.querySelector(${JSON.stringify(cell)}))`)));
  record('较早的后台刷新未阻塞手动刷新，也未覆盖已保存的新标题和待提交诊断');

  await A.invoke('start_workgroup');
  await until(async()=>{
    const state=await B.invoke('read_workspace_sync');
    return state.diagnostics.queuedLocal===0&&state.diagnostics.lastSuccessfulConfirmationAt&&state.snapshot.data.tasks[0].title===newTitle;
  },'verified receipt clears queue and advances confirmation time',45000);
  record('管理员重连后回执清除积压并更新确认时间');
  await close(member);await close(admin);
  fs.writeFileSync(path.join(runDir,'workspace-response-order-results.json'),JSON.stringify({version,binarySha256,results},null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
