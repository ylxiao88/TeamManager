// Owned WebView2 instances, native IPC, isolated SQLite and local view preferences only.
const {fs,path,assert,runDir,binarySha256,children,clients,record,results,start,close,until}=require('./desktop-acceptance-harness.cjs');
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const nav=async(cdp,name)=>{
  await until(()=>cdp.evaluate(`(()=>{
    const name=[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(name)});
    const button=name?.closest('button:enabled');
    if(!button)return false;
    button.click();
    return true;
  })()`),'available navigation: '+name);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(name)}`),'navigation: '+name);
};
const ids=cdp=>cdp.evaluate("[...document.querySelectorAll('tbody tr[data-sort-row]')].map(e=>e.dataset.sortRow).filter(id=>id.length===36)");
async function drag(cdp,from,to,placement='before',screenshot){
  const boxes=await cdp.evaluate(`(()=>{
    const source=document.querySelector('[data-sort-row="${from}"] .tm-row-handle'),target=document.querySelector('[data-sort-row="${to}"]');
    source.scrollIntoView({block:'center',inline:'nearest'});
    const a=source.getBoundingClientRect(),b=target.getBoundingClientRect(),x=Math.max(0,b.left)+16;
    const start={x:a.x+a.width/2,y:a.y+a.height/2};
    const end=[${placement==='before'?'.35,.45,.2':'.65,.55,.8'}].map(ratio=>({x,y:b.y+b.height*ratio})).find(p=>document.elementFromPoint(p.x,p.y)?.closest('[data-sort-row]')===target);
    if(!end)throw Error('Target row is obscured or outside the visible table');
    if(!source.contains(document.elementFromPoint(start.x,start.y)))throw Error('Source handle is obscured or outside the visible table');
    return {start,end};
  })()`);
  await cdp.send('Input.setInterceptDrags',{enabled:true});
  let listener,timer;const intercepted=new Promise((resolve,reject)=>{listener=event=>{const message=JSON.parse(event.data);if(message.method==='Input.dragIntercepted')resolve(message.params.data);};cdp.ws.addEventListener('message',listener);timer=setTimeout(()=>reject(Error('Native drag was not intercepted')),8000);});
  try{
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...boxes.start});
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...boxes.start,button:'left',buttons:1,clickCount:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:boxes.start.x+12,y:boxes.start.y+8,button:'left',buttons:1});
    const data=await intercepted;assert(data.items.some(item=>item.mimeType==='application/x-teammanager-row'));
    await cdp.send('Input.dispatchDragEvent',{type:'dragEnter',...boxes.end,data});
    await cdp.send('Input.dispatchDragEvent',{type:'dragOver',...boxes.end,data});
    if(screenshot){await until(()=>cdp.evaluate(`Boolean(document.querySelector('[data-sort-row="${to}"].row-drop-${placement}'))`),'drop insertion line');await cdp.screenshot(screenshot);}
    await cdp.send('Input.dispatchDragEvent',{type:'drop',...boxes.end,data});
  }finally{clearTimeout(timer);cdp.ws.removeEventListener('message',listener);await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',...boxes.end,button:'left',buttons:0,clickCount:1});await cdp.send('Input.setInterceptDrags',{enabled:false});}
}
async function down(cdp,id){await cdp.evaluate(`document.querySelector('[data-sort-row="${id}"] .tm-row-handle').focus()`);await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40,modifiers:1});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40,modifiers:1});}
(async()=>{let app,member;try{
  app=await start('A',19741,{},'overview');let cdp=app.cdp,s=await cdp.invoke('get_workspace');
  const post=async(action,payload)=>s=await cdp.invoke('mutate_workspace',{revision:s.revision,action,payload});
  for(const name of ['人员甲','人员乙'])await post('save_person',{name,role:'研发',department:'测试',email:'',active:true});const people=s.data.people.map(p=>p.id),owner=people[0];
  for(const name of ['项目甲','项目乙'])await post('save_project',{name,code:'',description:'',ownerId:owner,memberIds:people,status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});const [projectA,projectB]=s.data.projects.map(p=>p.id);
  const task=async(title,parentTaskId='')=>{await post('save_task',{title,projectId:projectA,parentTaskId,description:'保留说明',executionNote:'保留进展',ownerId:owner,collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:35,dependencyIds:[],milestone:false});return s.data.tasks.at(-1).id;};
  const parent=await task('一级甲'),child=await task('二级甲',parent),grandchild=await task('三级甲',child),sibling=await task('二级乙',parent),other=await task('一级乙');
  for(const customer of ['需求甲','需求乙'])await post('save_market',{customer,importance:3,requirement:'合成验收需求',ownerIds:[owner],status:'对接',counterpart:'',requirementIncomplete:false});const markets=s.data.marketOpportunities.map(p=>p.id);
  for(const title of ['采购甲','采购乙'])await post('save_procurement',{title,projectId:projectA,description:'',ownerId:owner,supplier:'',amount:0,dueDate:'',status:'active',steps:[{name:'申请',ownerId:owner,status:'pending',dueDate:'',note:''},{name:'验收',ownerId:owner,status:'pending',dueDate:'',note:''}]});const purchases=s.data.procurements.map(p=>p.id);
  await cdp.invoke('create_workgroup',{name:'行拖动验收',port:48147});
  s=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await cdp.evaluate('location.reload()');await until(()=>cdp.evaluate("Boolean(document.querySelector('.tm-nav-name'))"),'reload');
  await until(()=>cdp.evaluate("Boolean([...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='任务跟踪')?.closest('button:enabled'))"),'shared workspace initialized');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1360,height:1160,deviceScaleFactor:1,mobile:false});
  assert(await cdp.evaluate(`['Files','text/uri-list'].every(type=>{
    const data=new DataTransfer();
    if(type==='Files')data.items.add(new File(['isolated fixture'],'fixture.txt'));else data.setData(type,'https://example.invalid/');
    return !document.querySelector('.tm-content').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
  })`));
  record('file and link drops do not navigate the workspace');
  const before=structuredClone(s.data.tasks);await nav(cdp,'任务跟踪');await drag(cdp,other,parent,'before','row-drag-insertion');await until(async()=>{s=await shared(cdp);return s.data.tasks[0].id===other;},'native branch drag');assert.deepEqual(await ids(cdp),[other,parent,child,grandchild,sibling]);for(const item of before)assert.deepEqual(s.data.tasks.find(t=>t.id===item.id),item);
  await drag(cdp,sibling,child);await until(async()=>{s=await shared(cdp);return s.data.tasks.findIndex(t=>t.id===sibling)<s.data.tasks.findIndex(t=>t.id===child);},'sibling drag');const revision=s.revision;await drag(cdp,child,parent);assert.equal((await shared(cdp)).revision,revision);await drag(cdp,other,parent);assert.equal((await shared(cdp)).revision,revision);record('real HTML5 pointer drag moves entire branches and siblings; cross-level and unchanged-position drops do not write');
  for(const [page,list,key] of [['项目管理',[projectA,projectB],'projects'],['人员管理',people,'people'],['市场开发',markets,'marketOpportunities'],['采购管理',purchases,'procurements']]){
    await nav(cdp,page);await drag(cdp,list[1],list[0]);await until(async()=>{s=await shared(cdp);return s.data[key].findIndex(p=>p.id===list[1])<s.data[key].findIndex(p=>p.id===list[0]);},'drag '+page);
  }record('project, personnel, market and procurement rows share real drag-and-save behavior');
  const [firstPurchase,otherPurchase]=purchases.map(id=>s.data.procurements.find(p=>p.id===id));
  const steps=firstPurchase.steps;
  const nodeKey=(purchase,step)=>`${purchase.id}/${step.id}`;
  await drag(cdp,nodeKey(firstPurchase,steps[1]),nodeKey(firstPurchase,steps[0]),'before','row-drag-steps');
  await until(async()=>{s=await shared(cdp);return s.data.procurements.find(p=>p.id===firstPurchase.id).steps[0].id===steps[1].id;},'step order saved');
  assert.deepEqual(s.data.procurements.find(p=>p.id===firstPurchase.id).steps,[steps[1],steps[0]]);
  await until(()=>cdp.evaluate("!document.querySelector('[title=\"刷新数据\"]').disabled"),'step drag finished');
  const stepRevision=s.revision;
  await drag(cdp,nodeKey(firstPurchase,steps[1]),nodeKey(otherPurchase,otherPurchase.steps[0]));
  await drag(cdp,nodeKey(firstPurchase,steps[1]),firstPurchase.id);
  assert.equal((await shared(cdp)).revision,stepRevision);
  record('purchase-node rows save on drop, retain node IDs and reject cross-parent and cross-level drops');
  await nav(cdp,'项目管理');await cdp.evaluate(`document.querySelector('[aria-label="查看项目详情：项目甲"]').click()`);await until(()=>cdp.evaluate(`Boolean(document.querySelector('[data-sort-row="${other}"]'))`),'project tasks');assert.equal((await ids(cdp))[0],other);
  await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('项目成员')).click()");await until(()=>cdp.evaluate(`Boolean(document.querySelector('[data-sort-row="${people[1]}"]'))`),'project members');assert.deepEqual(await ids(cdp),[people[1],people[0]]);
  await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('采购流程')).click()");await until(()=>cdp.evaluate(`Boolean(document.querySelector('[data-sort-row="${purchases[1]}"]'))`),'project purchases');assert.deepEqual(await ids(cdp),[purchases[1],purchases[0]]);record('project-detail task hierarchy, member order and purchase order stay synchronized');
  await nav(cdp,'人员管理');await down(cdp,people[1]);await until(async()=>{s=await shared(cdp);return s.data.people[0].id===people[0];},'keyboard reorder');await cdp.evaluate("document.querySelector('[aria-label=\"编辑人员姓名：人员甲\"]')?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");await until(()=>cdp.evaluate("Boolean(document.querySelector('.tt-cell-editor'))"),'inline editor');assert(await cdp.evaluate("[...document.querySelectorAll('.people-table .tm-row-handle')].every(e=>e.disabled)"));await cdp.evaluate("document.querySelector('.tt-cell-editor input').focus()");await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await until(()=>cdp.evaluate("!document.querySelector('.tt-cell-editor')&&!document.querySelector('[title=\"刷新数据\"]').disabled"),'draft fully released');record('Alt+arrow ordering works and table editing disables dragging');
  member=await start('B',19743);
  const {key}=await cdp.invoke('get_workgroup_invitation');
  await member.cdp.invoke('join_workgroup',{key,port:48149});
  const memberA=(await cdp.invoke('get_local_device')).device_id,memberB=(await member.cdp.invoke('get_local_device')).device_id;
  const deviceOrder=cdp=>cdp.evaluate("[...document.querySelectorAll('.workgroup-page tbody tr[data-sort-row]')].map(row=>row.dataset.sortRow)");
  const expectedDevices=[memberA,memberB].sort();
  await nav(cdp,'工作组与网络');
  const originalOrder=await until(async()=>{const order=await deviceOrder(cdp);return order.length===2&&order;},'workgroup device rows');
  assert.deepEqual([...originalOrder].sort(),expectedDevices);
  const sortedDevices=[...originalOrder].reverse();
  await drag(cdp,sortedDevices[0],sortedDevices[1]);
  await until(async()=>JSON.stringify(await deviceOrder(cdp))===JSON.stringify(sortedDevices),'system view order');
  assert.deepEqual((await cdp.invoke('get_workgroup_status')).devices.map(device=>device.device_id).sort(),expectedDevices);
  record('system tables persist display order while device membership records remain intact');
  s=await shared(cdp);const expected=structuredClone(s.data);
  await close(app);app=await start('A',19741,{},'overview');cdp=app.cdp;
  assert.deepEqual((await shared(cdp)).data,expected);
  await nav(cdp,'工作组与网络');
  await until(async()=>JSON.stringify(await deviceOrder(cdp))===JSON.stringify(sortedDevices),'system preference after restart');
  record('actual process restart retains both SQLite business order and system-table display preferences');
  s=await shared(cdp);for(const id of [parent,other])s=await cdp.invoke('edit_shared_workspace',{revision:s.revision,action:'archive',payload:{kind:'task',id}});const saved=structuredClone(s.data.tasks);await cdp.evaluate('location.reload()');await until(()=>cdp.evaluate("Boolean(document.querySelector('.tm-nav-name'))"),'archive reload');await nav(cdp,'归档档案');await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('任务')).click()");await until(()=>cdp.evaluate(`Boolean(document.querySelector('[data-sort-row="${parent}"]'))`),'archive rows');await drag(cdp,parent,other);await until(async()=>{s=await shared(cdp);return s.data.tasks.findIndex(t=>t.id===parent)<s.data.tasks.findIndex(t=>t.id===other);},'archive branch order');for(const item of saved)assert.deepEqual(s.data.tasks.find(t=>t.id===item.id),item);await cdp.screenshot('row-drag-archive');record('archive drag retains all frozen hierarchy, state, progress and history fields');
  await close(app);app=null;
  fs.writeFileSync(path.join(runDir,'row-drag-results.json'),JSON.stringify({passed:true,binarySha256,results,runDir,productionDataTouched:false},null,2));
}catch(error){console.error(error);process.exitCode=1;fs.writeFileSync(path.join(runDir,'row-drag-results.json'),JSON.stringify({passed:false,binarySha256,results,runDir,error:String(error),productionDataTouched:false},null,2));}finally{for(const instance of [member,app])if(instance&&instance.proc.exitCode===null)await close(instance).catch(()=>instance.proc.kill());for(const client of clients)client.ws.close();for(const proc of children)if(proc.exitCode===null)proc.kill();console.log('Evidence: '+runDir);}})();
