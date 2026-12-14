const {randomUUID}=require('node:crypto');
const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,click,close,until,delay}=require('./desktop-acceptance-harness.cjs');

const status=client=>client.invoke('get_workgroup_status');
const connected=(state,id)=>state.devices.some(device=>device.device_id===id&&device.connected&&!device.revoked);
const shared=client=>client.invoke('get_shared_workspace').then(reply=>reply.snapshot);
const edit=(client,snapshot,action,payload)=>client.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});
const pending=client=>client.invoke('read_workspace_sync');
const stage=async(client,action,payload)=>client.invoke('save_workspace_action',{revision:(await pending(client)).snapshot.revision,action,payload});
const project={name:'离线互传验收',code:'PEER-01',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};
const person=name=>({name,role:'',department:'',email:'',active:true});
const task=(projectId,title,extra={})=>({projectId,title,description:'',parentTaskId:'',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:10,dependencyIds:[],milestone:false,...extra});
const visit=(client,label)=>client.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(label)}).closest('button').click()`);

(async()=>{
  let admin,first,second;
  try{
    admin=await start('A',22981);first=await start('B',22982);second=await start('C',22983);
    let A=admin.cdp,B=first.cdp,C=second.cdp;
    const [aid,bid,cid]=await Promise.all([A,B,C].map(client=>client.invoke('get_local_device').then(info=>info.device_id)));
    await A.invoke('create_workgroup',{name:'成员业务互传验收',port:50981});
    const {key}=await A.invoke('get_workgroup_invitation');
    await B.invoke('join_workgroup',{key,port:50982});await C.invoke('join_workgroup',{key,port:50983});
    await until(async()=>connected(await status(B),cid),'成员直连');
    assert((await Promise.all([A,B,C].map(status))).every(roster=>roster.authorization_does_not_expire));
    await click(A, '刷新状态', '.workgroup-page .page-heading');
    await until(()=>A.evaluate("document.body.innerText.includes('获取邀请')"),'管理员界面刷新完成');
    await click(A, '设置', '.workgroup-page .page-heading');
    await click(A,'连接详情与管理');
    await until(()=>A.evaluate("document.body.innerText.includes('长期有效')"),'工作组页面标明授权长期有效');
    await click(A, '关闭', '.workgroup-settings-dialog');
    let base=await A.invoke('initialize_shared_workspace',{copyLocalProjects:false});
    base=await edit(A,base,'save_person',person('验收成员乙'));
    base=await edit(A,base,'save_person',person('验收成员丙'));
    const [pb,pc]=base.data.people;
    base=await edit(A,base,'bind_device_person',{deviceId:bid,personId:pb.id});
    base=await edit(A,base,'bind_device_person',{deviceId:cid,personId:pc.id});
    base=await edit(A,base,'save_project',project);
    const projectId=base.data.projects[0].id;
    base=await edit(A,base,'save_task',task(projectId,'并发编辑样本'));
    const baseline=base.data.tasks[0];
    base=await edit(A,base,'save_task',task(projectId,'连续编辑样本'));
    const rapidTask=base.data.tasks.find(item=>item.title==='连续编辑样本');
    await until(async()=>[await pending(B),await pending(C)].every(outbox=>outbox.snapshot?.revision===base.revision&&outbox.peerSync),'成员已缓存业务和协议');

    const firstEdit=await stage(B,'save_task',{...rapidTask,progress:25});
    assert.equal(firstEdit.edits.length,1);
    assert(firstEdit.snapshot.revision>base.revision);
    await until(async()=>!(await pending(B)).edits.length,'Rust worker commits without calling offline poll');
    const rapidSecond=await B.invoke('save_workspace_action',{revision:firstEdit.snapshot.revision,action:'save_task',payload:{...firstEdit.snapshot.data.tasks.find(item=>item.id===rapidTask.id),executionNote:'确认切换后继续编辑'}});
    assert.equal(rapidSecond.snapshot.data.tasks.find(item=>item.id===rapidTask.id).progress,25);
    base=await until(async()=>{const snapshot=await shared(A);return snapshot.data.tasks.find(item=>item.id===rapidTask.id).executionNote==='确认切换后继续编辑'&&snapshot;},'second edit commits from equivalent optimistic view');
    await until(async()=>[await pending(B),await pending(C)].every(outbox=>outbox.snapshot?.revision===base.revision),'成员取得连续编辑确认版本');
    record('原生后台无需页面拉取即可确认，切换正式版本时保留等价编辑视图');
    await C.invoke('stop_workgroup');
    await until(async()=>!connected(await status(B),cid),'隔离落后成员');
    base=await edit(A,base,'save_task',task(projectId,'管理员已确认的任务'));
    const certifiedTask=base.data.tasks.find(item=>item.title==='管理员已确认的任务');
    await until(async()=>(await pending(B)).snapshot?.revision===base.revision,'成员乙已获得带签名的更新版本');
    await close(admin);admin=null;
    await until(async()=>!connected(await status(B),aid),'管理员退出');

    let q=await stage(B,'save_task',{...baseline,progress:65});
    q=await stage(B,'save_task',task(projectId,'离线新建上级'));
    const parent=q.snapshot.data.tasks.find(item=>item.title==='离线新建上级');
    q=await stage(B,'save_task',task(projectId,'离线新建子项',{parentTaskId:parent.id,progress:46}));
    const child=q.snapshot.data.tasks.find(item=>item.parentTaskId===parent.id);
    await stage(B,'reorder_rows',{kind:'tasks',id:parent.id,targetId:baseline.id,placement:'before'});
    const dispatchId=randomUUID();
    await stage(B,'change_dispatch',{operation:'issue',id:dispatchId,goal:'离线交办验收',ownerId:pc.id,mentionIds:[pc.id]});
    await stage(B,'save_market',{customer:'离线市场',importance:3,requirement:'验证稳定标识',ownerIds:[pb.id],status:'',counterpart:''});
    await stage(B,'save_task',{...certifiedTask,executionNote:'基于已确认但成员丙尚未收到的任务'});
    await stage(C,'save_task',{...baseline,executionNote:'成员丙的独立修改',executionMentionIds:[pb.id]});
    await stage(C,'save_procurement',{projectId,title:'离线采购',description:'',ownerId:'',supplier:'',amount:10,dueDate:'',status:'active',steps:[{name:'到货',ownerId:'',status:'pending',dueDate:'',note:''}]});

    await C.invoke('start_workgroup');
    await until(async()=>connected(await status(C),bid),'成员恢复直连，管理员仍退出');
    q=await until(async()=>{
      const received=await pending(C);
      return received.snapshot?.data.tasks.find(item=>item.id===child.id)?.parentTaskId===parent.id&&received;
    },'接收父子任务及固定 ID',45000);
    await until(async()=>{
      const {snapshot}=await pending(B);
      const row=snapshot.data.tasks.find(item=>item.id===baseline.id);
      return row.progress===65&&row.executionNote==='成员丙的独立修改'&&snapshot.data.procurements.some(item=>item.title==='离线采购');
    },'独立字段合并及采购双向同步',45000);
    assert.deepEqual(q.snapshot.dailyRevision,base.dailyRevision);
    assert.equal(q.snapshot.data.tasks.find(item=>item.id===parent.id).progress,46);
    assert(q.snapshot.data.tasks.findIndex(item=>item.id===parent.id)<q.snapshot.data.tasks.findIndex(item=>item.id===baseline.id));
    assert.equal(q.snapshot.data.tasks.find(item=>item.id===certifiedTask.id).executionNote,'基于已确认但成员丙尚未收到的任务');
    await visit(C,'任务跟踪');
    await until(()=>C.evaluate(`document.body.innerText.includes('离线新建子项')&&document.querySelector('[aria-label="数据同步"]')?.dataset.syncTone==='pending'`),'真实任务表显示待同步子任务');
    await C.evaluate('window.authorizationTestNow=Date.now;Date.now=()=>window.authorizationTestNow()+8*86400000;true');
    await visit(C,'工作总览');
    await until(()=>C.evaluate("document.body.innerText.includes('离线交办验收')"),'旧有效期过后仍可查看离线同步的交办');
    await C.evaluate('Date.now=window.authorizationTestNow;delete window.authorizationTestNow;true');
    record('工作组显示长期有效，管理员离线时成员可在超过旧授权期限的界面时间下查看互传数据');
    await until(async()=> (await pending(B)).edits.some(edit=>edit.own&&edit.peerCopies>0),'成员确认保存对端修改');
    record('管理员离线时，成员互传任务、父子层级、独立字段、市场和采购，保留正式数据版本');

    await close(first);first=null;
    second=await (async()=>{await close(second);return start('C',22983,{},'overview');})();C=second.cdp;
    q=await pending(C);
    assert.equal(q.snapshot.data.tasks.find(item=>item.id===child.id).parentTaskId,parent.id);
    assert(q.snapshot.data.dispatches.some(item=>item.id===dispatchId));
    const market=q.snapshot.data.marketOpportunities.find(item=>item.customer==='离线市场');
    await stage(C,'set_market_pin',{id:market.id,pinned:true});
    await stage(C,'archive',{kind:'task',id:parent.id});
    q=await pending(C);
    assert(q.snapshot.data.tasks.filter(item=>[parent.id,child.id].includes(item.id)).every(item=>item.archived));
    await stage(C,'restore',{kind:'task',id:parent.id});
    await stage(C,'restore',{kind:'task',id:child.id});
    await stage(C,'delete_task',{id:child.id});
    await stage(C,'restore_task',{id:child.id});
    await assert.rejects(()=>stage(C,'save_team_profile',{name:'越权用例',icon:''}),/管理员/);
    await assert.rejects(()=>stage(C,'change_dispatch',{operation:'delete',id:dispatchId}),/发起人/);
    record('中转成员重启后保留记录，归档保留层级，删除和恢复继续执行已有权限规则');

    admin=await start('A',22981,{},'overview');A=admin.cdp;
    // The relay drains multiple signed batches. Keep the original 75s no-progress limit.
    let lastRevision=-1,advancedAt=Date.now();
    const final=await until(async()=>{
      await delay(350);
      const received=await shared(A);
      if(received.revision>lastRevision){lastRevision=received.revision;advancedAt=Date.now();}
      if(Date.now()-advancedAt>75000)return {stalled:true};
      return received.data.marketOpportunities?.find(item=>item.id===market.id)?.pinned&&received.data.tasks.find(item=>item.id===child.id&&!item.archived&&!item.deletedAt)&&received.data.dispatches?.some(item=>item.id===dispatchId)&&received;
    },'原发起端离线时管理员经中转成员确认各类操作',180000);
    assert(!final.stalled,'中转提交连续75秒未推进');
    await until(async()=>!(await pending(C)).edits.length,'中转队列收齐回执',75000);
    first=await start('B',22982,{},'overview');B=first.cdp;
    await until(async()=>!(await pending(B)).edits.length,'发起端去重并收齐回执',45000);
    const settled=await shared(A);
    assert.equal(settled.data.tasks.filter(item=>item.id===child.id).length,1);
    assert.equal(settled.data.tasks.find(item=>item.id===baseline.id).executionNote,'成员丙的独立修改');
    assert.equal(settled.data.tasks.find(item=>item.id===baseline.id).progress,65);
    assert(settled.revision>=final.revision);
    const audit=settled.activities.find(activity=>activity.action==='保存任务'&&activity.target==='离线新建子项');
    assert.equal(audit?.actorDeviceId,bid);
    record('原发起人离线时中转送达，正式记录去重，活动归属原发起人');

    await until(async()=>[await pending(B),await pending(C)].every(outbox=>outbox.snapshot.revision===settled.revision),'成员已读取确认版本');
    await close(admin);admin=null;
    await until(async()=>!connected(await status(B),aid),'管理员再次离线');
    await B.invoke('stop_workgroup');
    await until(async()=>!connected(await status(C),bid),'隔离同一字段的并发修改');
    const latestTask=settled.data.tasks.find(item=>item.id===baseline.id);
    await stage(B,'save_task',{...latestTask,progress:70});
    await stage(C,'save_task',{...latestTask,progress:85});
    await B.invoke('start_workgroup');
    // Each author retains its own signed edit. A peer may omit a redundant relay copy.
    await until(async()=>{
      const views=await Promise.all([pending(B),pending(C)]);
      return views.every(outbox=>outbox.edits.some(edit=>edit.own&&edit.action==='save_task'))&&views.some(outbox=>outbox.conflict);
    },'两位作者保留各自修改并发现同字段冲突',45000);
    admin=await start('A',22981,{},'overview');A=admin.cdp;
    const resolvedBase=await until(async()=>{
      const snapshot=await shared(A);
      return snapshot.revision===settled.revision+1&&snapshot;
    },'只有一个进度进入正式版本',45000);
    assert([70,85].includes(resolvedBase.data.tasks.find(item=>item.id===baseline.id).progress));
    const conflict=await until(async()=>{
      for(const client of [B,C]){const outbox=await pending(client);const own=outbox.edits.find(item=>item.own&&item.issue);if(own)return {client,own};}
    },'另一项冲突保留给原发起人',45000);
    const confirmedProgress=resolvedBase.data.tasks.find(item=>item.id===baseline.id).progress;
    const originalProgress=confirmedProgress===70?85:70;
    const comparison=await until(async()=>{
      const own=(await pending(conflict.client)).edits.find(item=>item.id===conflict.own.id);
      const field=own?.details?.fields.find(entry=>entry.recordId===baseline.id&&entry.path.join('.')==='progress');
      return field?.team===confirmedProgress&&field;
    },'confirmed team value appears in conflict comparison');
    assert.equal(comparison.local,originalProgress);
    assert.equal(comparison.teamAvailable,true);
    const conflictUI=conflict.client;
    await until(()=>conflictUI.evaluate("Boolean(document.querySelector('.tm-sync-button:not(:disabled)'))"),'sync button ready');
    await conflictUI.evaluate("document.querySelector('.tm-sync-button').click()");
    await until(()=>conflictUI.evaluate(`[...document.querySelectorAll('[data-sync-conflict] .tm-sync-comparison tr')].some(row=>
      JSON.stringify([...row.children].map(cell=>cell.textContent))===JSON.stringify(['进度','${latestTask.progress}%','${originalProgress}%','${confirmedProgress}%']))`),'readable conflict comparison');
    assert(await conflictUI.evaluate("Boolean(document.querySelector('.tm-sync-raw:not([open])'))"));
    await conflictUI.evaluate("document.querySelector('.tm-sync-raw summary').click()");
    const safe=await conflictUI.evaluate("JSON.parse(document.querySelector('[aria-label=\"脱敏同步诊断\"]').value)");
    assert(typeof safe.本机待确认项数==='number'&&typeof safe.中转项数==='number');
    assert(!JSON.stringify(safe).includes(baseline.id));
    assert(!JSON.stringify(safe).includes('payload'));
    assert(await conflictUI.evaluate("!document.querySelector('[aria-label=\"我的修改原文\"]')"));
    await conflictUI.evaluate("[...document.querySelectorAll('[data-sync-conflict] button')].find(button=>button.textContent==='查看我的修改原文').click()");
    assert.equal((await conflictUI.evaluate("JSON.parse(document.querySelector('[aria-label=\"我的修改原文\"]').value)")).payload.progress,originalProgress);
    const openLink="[...document.querySelectorAll('[data-sync-conflict] button')].find(button=>button.textContent==='前往重新编辑')?.click()";
    await conflictUI.evaluate(openLink);
    await until(()=>conflictUI.evaluate(`Boolean(document.querySelector('[data-sort-row="${baseline.id}"][data-reminder-target]'))`),'conflict opens exact task');
    record('冲突面板对照修改值，默认折叠并脱敏诊断，显式查看本人原文，定位原任务');
    const peer=conflict.client===B?C:B;
    const peerId=peer===B?bid:cid;
    await peer.invoke('stop_workgroup');
    await until(async()=>!connected(await status(conflict.client),peerId),'隔离尚未收到撤回的成员');
    await conflict.client.invoke('withdraw_workspace_edit',{id:conflict.own.id});
    assert.equal((await shared(A)).revision,resolvedBase.revision);
    await close(admin);admin=null;
    await until(async()=>!connected(await status(conflict.client),aid),'管理员撤回后离线');
    await peer.invoke('start_workgroup');
    await until(async()=>[await pending(B),await pending(C)].every(outbox=>!outbox.edits.length),'管理员离线时同一业务版本的撤回回执经成员传达',45000);
    record('同一字段冲突保留原修改，撤回结果在同一业务版本下经成员传达');

    admin=await start('A',22981,{},'overview');A=admin.cdp;
    await until(async()=>connected(await status(B),aid),'成员重新连接管理员');
    await A.invoke('revoke_workgroup_device',{deviceId:cid});
    await until(async()=>{
      const roster=await status(B);
      return roster.devices.some(device=>device.device_id===cid&&device.revoked&&!device.connected);
    },'收到撤销名单的成员断开已撤销设备');
    await assert.rejects(()=>C.invoke('get_shared_workspace'));
    record('长期授权的设备被手动撤销后，收到新名单的成员断开该设备，管理员拒绝读取');
  }catch(error){console.error(error);process.exitCode=1;}
  finally{
    for(const app of [admin,first,second])if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
    for(const client of clients)client.ws.close();
    for(const proc of children)if(proc.exitCode===null)proc.kill();
    fs.writeFileSync(path.join(runDir,'workspace-peer-sync-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,productionDataTouched:false},null,2));
    console.log('Evidence: '+runDir);
  }
})();
