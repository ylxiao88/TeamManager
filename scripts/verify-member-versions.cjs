// Actual authenticated IPv6 sessions between the current app and the previous desktop client.
const {fs,path,assert,root,runDir,binarySha256,clients,children,results,record,start,close,until}=require('./desktop-acceptance-harness.cjs');
const version=process.env.TM_PREVIEW_EXPECTED_VERSION||require('../apps/desktop/src-tauri/tauri.conf.json').version;
const legacy=path.join(root,'docs/verification/runs/compact-table-member-versions/previous-acceptance-0.2.24.exe');
const status=app=>app.cdp.invoke('get_workgroup_status');
const row=async(app,id)=>(await status(app)).devices.find(device=>device.device_id===id);
const label=snapshot=>`${snapshot.dailyRevision.date}.${snapshot.dailyRevision.sequence}`;

(async()=>{const apps=[];try{
  let admin=await start('A',20461);apps.push(admin);
  const member=await start('B',20463);apps.push(member);
  const old=await start('C',20465,{},'workgroup',false,legacy);apps.push(old);
  const [adminId,memberId,oldId]=await Promise.all(apps.map(async app=>(await app.cdp.invoke('get_local_device')).device_id));
  assert.equal((await old.cdp.invoke('get_app_info')).version,'0.2.24');
  await admin.cdp.invoke('create_workgroup',{name:'设备版本验收组',displayName:'版本验收管理员',port:48161});
  const initial=await admin.cdp.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const invitation=await admin.cdp.invoke('get_workgroup_invitation');
  await member.cdp.invoke('join_workgroup',{key:invitation.key,displayName:'新版成员',port:48163});
  await old.cdp.invoke('join_workgroup',{key:invitation.key,displayName:'旧版成员',port:48165});
  await member.cdp.invoke('get_shared_workspace');
  assert.equal((await old.cdp.invoke('get_shared_workspace')).snapshot.revision,initial.revision);
  await until(async()=>{
    const a=await row(admin,memberId),b=await row(member,adminId);
    return a?.connected && b?.connected && a.software_version===version && b.software_version===version &&
      a.data_version===label(initial) && b.data_version===label(initial);
  },'confirmed two-way current client versions');
  const before=await row(admin,adminId);
  assert.equal(before.software_version,version);
  assert.equal(before.data_version,label(initial));
  await until(async()=>(await row(admin,oldId))?.connected && (await row(member,oldId))?.connected,'old client remains connected');
  const oldStatus=await row(admin,oldId);
  assert.deepEqual([oldStatus.software_version,oldStatus.data_version],[null,null]);
  assert.equal((await row(member,oldId)).software_version,null);
  record('current clients exchange actual software and data versions, and 0.2.24 connects with blank unreported versions');

  await member.cdp.send('Page.setWebLifecycleState',{state:'frozen'});
  const changed=await admin.cdp.invoke('edit_shared_workspace',{revision:initial.revision,action:'save_project',payload:{
    name:'设备数据尚未同步验收',code:'V01',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0,
  }});
  assert.notEqual(label(initial),label(changed));
  assert.equal((await row(admin,adminId)).data_version,label(changed));
  assert.equal((await row(admin,memberId)).data_version,label(initial));
  await member.cdp.send('Page.setWebLifecycleState',{state:'active'});
  await member.cdp.invoke('get_shared_workspace');
  await until(async()=>(await row(admin,memberId)).data_version===label(changed),'member reports applied revision after syncing');
  await until(()=>admin.cdp.evaluate(`(()=>{
    const button=[...document.querySelectorAll('.tm-nav-name')].find(element=>element.textContent==='工作组与网络')?.closest('button:enabled');
    if(!button)return false;button.click();return true;
  })()`),'open workgroup device list');
  await until(()=>admin.cdp.evaluate(`(()=>{
    const row=document.querySelector('[data-sort-row="${memberId}"]');
    if(!row)return false;
    const names=[...row.closest('table').tHead.rows[0].cells].map(cell=>cell.textContent);
    return row.cells[names.indexOf('软件版本')]?.textContent===${JSON.stringify(version)} &&
      row.cells[names.indexOf('数据版本')]?.textContent===${JSON.stringify(label(changed))};
  })()`),'member version columns rendered');
  record('the status table distinguishes a lagging connected member until that member has applied the newer snapshot');

  await member.cdp.invoke('stop_workgroup');
  const remembered=async(app)=> {
    const device=await row(app,memberId);
    return device && !device.connected && device.software_version===version && device.data_version===label(changed);
  };
  await until(()=>remembered(admin),'offline member retains both reports');
  const newer=await admin.cdp.invoke('edit_shared_workspace',{revision:changed.revision,action:'save_project',payload:{
    name:'离线期间管理员更新',code:'V02',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0,
  }});
  assert.notEqual(label(newer),label(changed));
  assert.equal(await remembered(admin),true);
  await until(async()=>{
    return admin.cdp.evaluate(`(()=>{const row=document.querySelector('[data-sort-row="${memberId}"]');return row?.innerText.includes('等待连接')&&[...row.cells].filter(cell=>cell.title==='离线，显示最后一次收到的版本').length===2;})()`);
  },'offline row labels the cached version');
  record('offline members keep both latest reports while the administrator data version moves ahead');
  await admin.cdp.screenshot('member-versions');
  await close(admin);
  admin=await start('A',20462,{},'workgroup',false,undefined,admin.dir);
  apps[0]=admin;
  assert.equal(await remembered(admin),true,'reports survive observer restart while member remains offline');
  await member.cdp.invoke('start_workgroup');
  await until(async()=>(await row(admin,memberId))?.connected,'member reconnects');
  await member.cdp.invoke('get_shared_workspace');
  await until(async()=>(await row(admin,memberId))?.data_version===label(newer),'new report replaces cached version');
  await admin.cdp.invoke('revoke_workgroup_device',{deviceId:memberId});
  const revoked=await row(admin,memberId);
  assert.deepEqual([revoked.revoked,revoked.software_version,revoked.data_version],[true,null,null]);
  record('reports survive restart, update after reconnection, and are hidden for revoked devices');
  for(const app of [...apps].reverse())await close(app);
}catch(error){
  console.error(error);process.exitCode=1;results.push({passed:false,error:String(error)});
  if(apps[0])await apps[0].cdp.screenshot('member-versions-failure').catch(()=>{});
}finally{
  for(const app of apps)if(app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'member-versions-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,runDir,productionDataTouched:false},null,2));
  console.log('Evidence: '+runDir);
}})();
