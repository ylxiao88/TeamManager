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
    admin=await start('A',21871);first=await start('B',21872);second=await start('C',21873);
    let A=admin.cdp,B=first.cdp,C=second.cdp;
    for(const c of [A,B,C]){const info=await c.invoke('get_app_info');assert.equal(info.version,'0.2.49-beta.4');assert(info.test_data);}
    console.log(binarySha256);
    const [aid,bid,cid]=await Promise.all([A,B,C].map(client=>client.invoke('get_local_device').then(info=>info.device_id)));
    await A.invoke('create_workgroup',{name:'成员业务互传验收',port:49871});
    const {key}=await A.invoke('get_workgroup_invitation');
    await B.invoke('join_workgroup',{key,port:49872});await C.invoke('join_workgroup',{key,port:49873});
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
    base=await edit(A,base,'save_task',task(projectId,'子项',{parentTaskId:baseline.id,progress:20}));
    for(const title of ['采购一','采购二'])base=await edit(A,base,'save_procurement',{projectId,title,description:'',ownerId:'',supplier:'',amount:10,dueDate:'',status:'active',steps:[{name:'申请',ownerId:'',status:'pending',dueDate:'',note:''}]});
    await until(async()=>[await pending(B),await pending(C)].every(x=>x.snapshot?.revision===base.revision&&x.peerSync),'base ready',45000);
    await C.invoke('stop_workgroup');await B.invoke('stop_workgroup');
    await until(async()=>!connected(await status(A),bid),'disconnected');
    const parent=base.data.tasks.find(x=>x.id===baseline.id);
    const [one,two]=base.data.procurements;
    const append=p=>({...p,steps:[...p.steps,{id:randomUUID(),name:'验收',ownerId:'',status:'pending',dueDate:'',note:''}]});
    const note=p=>({...p,steps:[{...p.steps[0],note:'核对合同'}]});
    console.log('baseline',parent.status,one.title,two.title);
    await stage(B,'save_procurement',append(one));
    await stage(B,'save_procurement',note(two));
    let s=await stage(B,'save_task',{...parent,title:'父任务新名',status:'blocked'});console.log('staged parent',s.snapshot.data.tasks.find(x=>x.id===parent.id).status);assert.equal(s.snapshot.data.tasks.find(x=>x.id===parent.id).status,'blocked');
    const leaf=base.data.tasks.find(t=>t.title==='连续编辑样本');
    const before=await stage(B,'save_task',{...leaf,executionNote:'离线补充'});
    console.log('early',before.snapshot.data.tasks.find(t=>t.id===leaf.id).updatedAt);
    base=await edit(A,base,'save_task',{...leaf,progress:72});
    const latest=base.data.tasks.find(t=>t.id===leaf.id).updatedAt;console.log('latest',latest);
    base=await edit(A,base,'save_procurement',note(one));base=await edit(A,base,'save_procurement',append(two));
    await B.invoke('start_workgroup');await until(async()=>connected(await status(A),bid),'reconnect',45000);
    await until(async()=>{const v=await pending(B);return v.edits.some(e=>e.issue)||v.edits.length===0},'resolution',90000);
    assert.equal((await pending(B)).edits.length,0);
    for(const [label,d] of [['admin',(await shared(A)).data],['member',(await pending(B)).snapshot.data]]){
      const head=d.tasks.find(t=>t.id===parent.id), item=d.tasks.find(t=>t.id===leaf.id);
      assert.equal(head.status,'blocked');assert.equal(head.title,'父任务新名');
      assert.equal(item.updatedAt,latest);assert.equal(item.progress,72);assert.equal(item.executionNote,'离线补充');
      assert.equal(d.procurements.length,2);
      for(const order of d.procurements){
        assert.equal(order.steps.length,2);assert.equal(order.steps[0].note,'核对合同');assert.equal(order.steps[1].name,'验收');
      }
      record(label+' retained parent status, both step orders and monotonic timestamp');
      console.log(label,JSON.stringify({parent:d.tasks.filter(t=>t.id===parent.id).map(t=>[t.title,t.status]),leaf:d.tasks.filter(t=>t.id===leaf.id).map(t=>[t.updatedAt,t.progress,t.executionNote]),orders:d.procurements.map(x=>[x.title,x.steps.length,x.steps[0].note])}));
    }
    console.log('pending',JSON.stringify((await pending(B)).edits.map(x=>[x.action,x.issue,x.own])));
  }catch(error){console.error(error);process.exitCode=1;}
  finally{
    for(const app of [admin,first,second])if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
    for(const client of clients)client.ws.close();
    for(const proc of children)if(proc.exitCode===null)proc.kill();
    fs.writeFileSync(path.join(runDir,'beta049-sync-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,productionDataTouched:false},null,2));
    console.log('Evidence: '+runDir);
  }
})();
