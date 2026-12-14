const {assert,children,click,clients,close,delay,fs,input,path,record,results,runDir,start,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const q=JSON.stringify;
const version=process.env.TM_PREVIEW_EXPECTED_VERSION||'0.2.38-beta.3';
const teamPickers=version.startsWith('0.2.49-');
const label=text=>`[aria-label=${q(text)}]`;
const popup='.tm-person-picker-panel:popover-open';
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const openCell=(cdp,name)=>cdp.evaluate(`(() => {const cell=document.querySelector(${q(label(name))});
  if(cell.hasAttribute('data-click-edit'))cell.click();else cell.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));})()`);
const pick=async(cdp,name)=>{
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(popup)}))`),'floating owner list');
  await cdp.evaluate(`(() => {const options=[...document.querySelectorAll(${q(popup+' [role=option]')})];
    const option=options.find(item=>item.querySelector('span')?.firstChild?.textContent===${q(name)});
    if(!option)throw new Error('Missing person');option.click();})()`);
};
const blur=cdp=>cdp.evaluate("document.querySelector('.tm-nav-link.active').focus()");
async function clickOutside(cdp){
  const point=await cdp.evaluate(`(() => {const rect=document.querySelector('.tm-title').getBoundingClientRect();
    return {x:rect.left+5,y:rect.top+5};})()`);
  for(const type of ['mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
}
const go=async(cdp,page)=>{
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${q(page)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${q(page)}`),page);
};

(async()=>{
  const app=await start('A',20889),{cdp}=app;
  assert.equal((await cdp.invoke('get_app_info')).version,version);
  await cdp.invoke('create_workgroup',{name:'隔离负责人验收',port:49687});
  let s=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{s=await cdp.invoke('edit_shared_workspace',{revision:s.revision,action,payload});};
  for(const name of ['李甲','赵乙','已移除人员','陈丙'])await edit('save_person',{name,active:true,role:'',department:name==='赵乙'?'工程部':'',email:''});
  const [a,b,removed,c]=s.data.people;
  await edit('delete_person',{id:removed.id});
  await edit('save_project',{name:'负责人验收项目',code:'P1',description:'',ownerId:a.id,memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const projectId=s.data.projects[0].id;
  await edit('save_task',{title:'负责人验收任务',projectId,description:'',ownerId:a.id,collaboratorIds:[b.id],startDate:'',dueDate:'',status:'todo',priority:'medium',progress:0,dependencyIds:[],milestone:false});
  await edit('save_procurement',{title:'负责人验收采购',projectId,description:'',ownerId:a.id,supplier:'',amount:0,dueDate:'',status:'active',steps:[{name:'验收节点',ownerId:a.id,status:'pending',dueDate:'',note:''}]});
  await edit('save_market',{customer:'负责人验收市场',importance:3,requirement:'验收需求',ownerIds:[a.id],status:'',counterpart:''});
  await waitForRevision(cdp,s.revision);

  const update=async(cell,name,check)=>{
    const earlier=s.revision;
    await openCell(cdp,cell);
    await pick(cdp,name);
    await blur(cdp);
    s=await until(async()=>{const next=await shared(cdp);return next.revision>earlier&&next;},'save after leaving cell');
    assert(check(s.data));
    await waitForRevision(cdp,s.revision);
  };
  const saved=async(check,message)=>{
    s=await until(async()=>{const next=await shared(cdp);return check(next.data)&&next;},message);
    await waitForRevision(cdp,s.revision);
  };
  const pickBySearch=async person=>{await input(cdp,popup+' input',person.name);await pick(cdp,person.name);};
  const chooseDraftTeam=async(type,title,dialogLabel)=>{
    await click(cdp,`新建${type}`);
    await input(cdp,label(`新${type}名称`),title);
    await click(cdp,'更多字段',label(`新${type}自动保存`));
    await cdp.evaluate(`document.querySelector(${q(label(dialogLabel))}).click()`);
    await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(popup)}))`),'new row people picker');
    await pickBySearch(a);
    await pickBySearch(c);
    await clickOutside(cdp);
  };
  const tab=name=>cdp.evaluate(`[...document.querySelector(${q(label('项目详情'))}).querySelectorAll('button')].find(button=>button.textContent.startsWith(${q(name)})).click()`);

  await go(cdp,'项目管理');
  await openCell(cdp,'编辑项目负责人：负责人验收项目');
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(popup)}))`),'project owner picker');
  assert.equal(await cdp.evaluate(`document.querySelector(${q(popup)}).textContent.includes('已移除人员')`),false);
  await input(cdp,popup+' input','工程');
  assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll(${q(popup+' [role=option]')})].map(item=>item.value)`),[b.id]);
  await pick(cdp,b.name);
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${q(popup)}))`),false);
  await blur(cdp);
  s=await until(async()=>{const next=await shared(cdp);return next.data.projects[0].ownerId===b.id&&next;},'project owner saved');
  await waitForRevision(cdp,s.revision);
  if(teamPickers){
    await chooseDraftTeam('项目','新建项目成员验收','新项目成员');
    await saved(data=>data.projects.find(item=>item.name==='新建项目成员验收')?.memberIds.length===2,'new project saves both members');
  }
  await cdp.evaluate(`document.querySelector(${q(label('查看项目详情：负责人验收项目'))}).click()`);
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(label('项目详情'))}))`),'project detail');
  if(teamPickers){
    await tab('项目成员');
    await click(cdp,'管理项目成员');
    await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(popup)}))`),'project members open');
    const locked=await cdp.evaluate(`document.querySelector(${q(`${popup} [value="${b.id}"]`)}).disabled`);
    assert.equal(locked,true);
    await pickBySearch(a);
    await pickBySearch(a);
    await pickBySearch(c);
    await clickOutside(cdp);
    await saved(data=>data.projects.find(item=>item.id===projectId)?.memberIds.includes(c.id),'project members saved');
    assert.deepEqual([...s.data.projects.find(item=>item.id===projectId).memberIds].sort(),[a.id,b.id,c.id].sort());
    record('现有项目和新建项目可搜索多选成员，点击外部保存，项目负责人仍在成员名单中');
  }
  await tab('任务节点');
  await update('编辑负责人：负责人验收任务',b.name,data=>data.tasks[0].ownerId===b.id&&!data.tasks[0].collaboratorIds.includes(b.id));
  record('项目负责人可按部门搜索，项目详情的任务也使用同一单选窗口');

  if(teamPickers){
    await cdp.evaluate(`document.querySelector(${q(label('更多任务操作：负责人验收任务'))}).click()`);
    await click(cdp,'编辑协作者','.tt-context-menu');
    await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(popup)}))`),'task collaborators open');
    assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${q(`${popup} [value="${b.id}"]`)}))`),false);
    await pickBySearch(a);
    await pickBySearch(c);
    await clickOutside(cdp);
    await saved(data=>data.tasks[0].collaboratorIds.length===2,'existing task saves both collaborators');
    assert.deepEqual(s.data.tasks[0].collaboratorIds,[a.id,c.id]);
    await chooseDraftTeam('任务','新建任务协作者验收','新任务协作者');
    await saved(data=>data.tasks.find(item=>item.title==='新建任务协作者验收')?.collaboratorIds.length===2,'new task saves both collaborators');
    record('现有任务和新建任务可搜索多选协作者，点击外部保存，任务负责人不会出现在协作者选项中');
  }

  await go(cdp,'任务跟踪');
  await update('编辑负责人：负责人验收任务','不指定负责人',data=>data.tasks[0].ownerId==='');
  await go(cdp,'采购管理');
  await update('编辑采购负责人：负责人验收采购',b.name,data=>data.procurements[0].ownerId===b.id);
  await update('编辑节点负责人：验收节点',b.name,data=>data.procurements[0].steps[0].ownerId===b.id);
  record('任务可清空负责人，采购事项和节点用同一浮动单选并自动保存');

  await go(cdp,'市场开发');
  await openCell(cdp,'编辑市场负责人：负责人验收市场');
  await pick(cdp,b.name);
  assert.equal(await cdp.evaluate(`document.querySelectorAll(${q(popup+' [aria-selected=true]')}).length`),2);
  await clickOutside(cdp);
  s=await until(async()=>{const next=await shared(cdp);return next.data.marketOpportunities[0].ownerIds.length===2&&next;},'both market owners saved');
  await waitForRevision(cdp,s.revision);
  await openCell(cdp,'编辑市场负责人：负责人验收市场');
  await pick(cdp,a.name);
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate("!document.querySelector('.market-table .tt-cell-editor')"),'Escape cancels editing');
  assert.equal((await shared(cdp)).revision,s.revision);
  record('市场负责人可连续点选，点出保存，Esc 取消未保存修改');

  await cdp.evaluate("document.querySelector('.market-table').closest('.tt-wrap').querySelector('.tt-toolbar-actions .tm-button.primary').click()");
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(label('新市场负责人'))}))`),'new market row');
  await cdp.evaluate(`document.querySelector(${q(label('新市场负责人'))}).click()`);
  await pick(cdp,a.name);
  assert.equal(await cdp.evaluate(`document.querySelector(${q(popup+' [aria-selected=true]')}).value`),a.id);
  record('新增行也使用浮动名单，多选留在当前输入行');
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate("!document.querySelector('.tm-person-picker-panel:popover-open')&&!!document.querySelector('.market-table .tt-draft-row')"),'picker closed but new row preserved');
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate("!document.querySelector('.market-table .tt-draft-row')"),'exit market draft');
  await until(()=>cdp.evaluate(`!document.querySelector(${q('.tm-nav-link.active')}).disabled`),'navigation ready after cancelling');
  await delay(300);
  await close(app);
  fs.writeFileSync(path.join(runDir,'person-picker-results.json'),JSON.stringify(results,null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
