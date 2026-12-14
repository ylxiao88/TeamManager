// Real WebView2 clicks and shared SQLite mutations in an isolated profile.
const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,close,until,input,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const label=text=>`[aria-label=${JSON.stringify(text)}]`;
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const ready=(cdp,selector)=>until(()=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),selector);
const gone=(cdp,selector)=>until(()=>cdp.evaluate(`!document.querySelector(${JSON.stringify(selector)})`),selector+' closed');

async function click(cdp,selector,count=1,button='left'){
  await ready(cdp,selector);
  const point=await cdp.evaluate(`(()=>{
    const element=document.querySelector(${JSON.stringify(selector)});
    element.scrollIntoView({block:'nearest',inline:'nearest'});
    const rect=element.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
    if(!element.contains(document.elementFromPoint(x,y)))throw new Error('Covered control: '+${JSON.stringify(selector)});
    return {x,y};
  })()`);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  for(const type of ['mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,...point,button,clickCount:count});
}
async function navigate(cdp,page){
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(page)}).closest('button').click()`);
}
async function select(cdp,selector,value){
  if(await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.matches('.tm-person-picker-trigger')`)){
    await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await until(()=>cdp.evaluate("Boolean(document.querySelector('.tm-person-picker-panel:popover-open'))"),'owner picker');
    await cdp.evaluate(`[...document.querySelectorAll('.tm-person-picker-panel:popover-open [role=option]')].find(option=>option.value===${JSON.stringify(value)}).click()`);
    return;
  }
  await cdp.evaluate(`(()=>{
    const field=document.querySelector(${JSON.stringify(selector)});
    field.focus();
    field.value=${JSON.stringify(value)};
    field.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
}
async function escape(cdp){
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
}
async function saved(cdp,revision){
  const state=await until(async()=>{const next=await shared(cdp);return next.revision>revision&&next;},'SQLite edit saved');
  assert.equal(state.revision,revision+1);
  await waitForRevision(cdp,state.revision);
  await gone(cdp,'.procurement-table .tt-cell-editor,.procurement-table .tt-draft-row');
  return state;
}

(async()=>{let app,cdp;try{
  app=await start('A',20449);
  cdp=app.cdp;
  let local=await cdp.invoke('get_workspace');
  const post=async(action,payload)=>{local=await cdp.invoke('mutate_workspace',{revision:local.revision,action,payload});};
  await post('save_person',{name:'采购负责人乙',role:'',department:'',email:'',active:true});
  const ownerId=local.data.people[0].id;
  for(const name of ['采购验收项目','其他项目'])await post('save_project',{name,code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const [project,otherProject]=local.data.projects;
  const step=(name,status='pending')=>({name,ownerId:'',status,dueDate:'',note:''});
  const title='设备与材料采购验收';
  const purchaseFields={description:'原始采购说明',ownerId:'',supplier:'原供应商',amount:1200,dueDate:'2026-12-01',status:'active'};
  await post('save_procurement',{...purchaseFields,title,projectId:project.id,steps:[step('采购申请','done'),step('报价比较'),step('到货验收')]});
  await post('save_procurement',{...purchaseFields,title:'其他项目采购',projectId:otherProject.id,steps:[step('其他节点')]});
  const [purchase,otherPurchase]=local.data.procurements;
  const find=state=>state.data.procurements.find(item=>item.id===purchase.id);
  await cdp.invoke('create_workgroup',{name:'采购层级验收组',port:48157});
  await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await until(()=>cdp.evaluate(`Boolean([...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='采购管理')?.closest('button:enabled'))`),'workgroup ready');
  await navigate(cdp,'采购管理');
  const root=`[data-sort-row="${purchase.id}"]`,childrenOf=`[data-procurement-id="${purchase.id}"]`;
  await ready(cdp,childrenOf);
  let state=await shared(cdp);
  for(const width of [880,1180]){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:920,deviceScaleFactor:1,mobile:false});
    await until(()=>cdp.evaluate(`innerWidth===${width}`),'viewport '+width);
    const layout=await cdp.evaluate(`(()=>{
      const table=document.querySelector('.procurement-table'),row=table.querySelector(${JSON.stringify(root)}),child=table.querySelector(${JSON.stringify(childrenOf)});
      const titleLeft=e=>e.querySelector('.tt-title').getBoundingClientRect().left;
      return {indent:titleLeft(child)-titleLeft(row),emphasis:getComputedStyle(row.querySelector('.tt-title')).fontWeight,body:getComputedStyle(child.querySelector('.tt-title')).fontWeight,overflow:table.parentElement.scrollWidth-table.parentElement.clientWidth};
    })()`);
    assert(layout.indent>0 && layout.overflow<=2,JSON.stringify(layout));
    assert.equal(layout.emphasis,'650');
    assert.equal(layout.body,'400');
  }
  const toggleSelector=`${root} .tt-expand`;
  await click(cdp,label(`收起采购节点：${title}`));
  await cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  await gone(cdp,childrenOf);
  await click(cdp,toggleSelector);
  await until(()=>cdp.evaluate(`document.querySelector(${JSON.stringify(toggleSelector)})?.getAttribute('aria-expanded')==='true'`),'purchase node expanded again');
  await ready(cdp,childrenOf);
  assert.equal((await shared(cdp)).revision,state.revision);
  record('purchase nodes start expanded, use the shared indentation and root emphasis, and collapse without writes');

  await click(cdp,label(`编辑采购供应商：${title}`),2);
  await input(cdp,'.procurement-table .tt-cell-editor input','新供应商');
  assert.equal((await shared(cdp)).revision,state.revision);
  await click(cdp,'.tm-title');
  state=await saved(cdp,state.revision);
  assert.equal(find(state).supplier,'新供应商');
  assert.deepEqual(find(state).steps,purchase.steps);
  await click(cdp,label('编辑节点执行情况：报价比较'),2);
  await input(cdp,'.procurement-table .tt-cell-editor textarea','已对接两家供应商\n待确认交付日期');
  await click(cdp,'.tm-title');
  state=await saved(cdp,state.revision);
  assert.equal(find(state).steps[1].note,'已对接两家供应商\n待确认交付日期');
  assert.equal(find(state).steps[1].id,purchase.steps[1].id);
  record('parent and child cells save independently on blur and preserve step identities and other fields');

  await click(cdp,label('编辑节点状态：到货验收'),2);
  await select(cdp,'.procurement-table .tt-cell-editor select','done');
  await click(cdp,'.tm-title');
  await ready(cdp,'.procurement-table .tt-cell-editor .is-error');
  assert.equal((await shared(cdp)).revision,state.revision);
  await cdp.evaluate("document.querySelector('.procurement-table .tt-cell-editor select').focus()");
  await escape(cdp);
  await gone(cdp,'.procurement-table .tt-cell-editor');
  record('workflow validation still rejects out-of-order completion and Escape dismisses the retained edit');

  await click(cdp,label(`收起采购节点：${title}`));
  await click(cdp,`${root} .tt-title`);
  await click(cdp,label(`添加采购节点：${title}`));
  const draft=label('新采购节点输入行');
  await input(cdp,`${draft} ${label('节点名称')}`,'交付复核');
  await select(cdp,`${draft} ${label('节点负责人')}`,ownerId);
  await input(cdp,`${draft} ${label('节点执行情况')}`,'待复核');
  assert.equal((await shared(cdp)).revision,state.revision);
  await click(cdp,'.tm-title');
  state=await saved(cdp,state.revision);
  const added=find(state).steps.at(-1);
  assert.deepEqual([added.name,added.ownerId,added.note],['交付复核',ownerId,'待复核']);
  await click(cdp,`${root} .tt-title`,1,'right');
  await ready(cdp,'[role="menu"] [role="menuitem"]');
  await cdp.evaluate("[...document.querySelectorAll('[role=menuitem]')].find(item=>item.textContent.trim()==='更多行操作').click()");
  await ready(cdp,'.tt-context-menu [role=menuitem]');
  await cdp.evaluate("document.querySelector('.tt-context-menu [role=menuitem]').click()");
  await ready(cdp,draft);
  await escape(cdp);
  await gone(cdp,draft);
  assert.equal((await shared(cdp)).revision,state.revision);
  await click(cdp,label('删除采购节点：交付复核'));
  await ready(cdp,'.ant-modal-confirm');
  await cdp.evaluate("document.querySelector('.ant-modal-confirm .ant-btn-primary').click()");
  await gone(cdp,'.ant-modal-confirm');
  state=await saved(cdp,state.revision);
  assert.deepEqual(find(state).steps.map(item=>item.id),purchase.steps.map(item=>item.id));
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(label('删除采购节点：其他节点'))}).disabled`),true);
  record('hover and context-menu add use horizontal drafts, and deleting a step preserves siblings and the last-step rule');

  await navigate(cdp,'项目管理');
  await click(cdp,label(`查看项目详情：${project.name}`));
  await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.startsWith('采购流程')).click()");
  await ready(cdp,childrenOf);
  assert.equal(await cdp.evaluate(`!!document.querySelector('[data-sort-row="${otherPurchase.id}"]')`),false);
  await click(cdp,label(`编辑采购说明：${title}`),2);
  await input(cdp,'.procurement-table .tt-cell-editor textarea','从项目采购流程保存的采购说明');
  await click(cdp,'.tm-title');
  state=await saved(cdp,state.revision);
  assert.equal(find(state).description,'从项目采购流程保存的采购说明');
  await click(cdp,'.tt-toolbar .primary');
  await input(cdp,`${label('新采购输入行')} ${label('采购事项')}`,'从项目新建采购');
  await input(cdp,`${label('新采购输入行')} ${label('采购供应商')}`,'待确认供应商');
  await click(cdp,'.tm-title');
  state=await saved(cdp,state.revision);
  const created=state.data.procurements.find(item=>item.title==='从项目新建采购');
  assert.equal(created.projectId,project.id);
  assert.equal(created.steps.length,6);
  await navigate(cdp,'采购管理');
  await ready(cdp,`[data-procurement-id="${created.id}"]`);
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(label(`编辑采购说明：${title}`))}).textContent`),'从项目采购流程保存的采购说明');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:880,height:920,deviceScaleFactor:1,mobile:false});
  await cdp.screenshot('procurement-tree-880');
  record('project detail displays the same scoped tree, and its new purchases and cell edits appear in procurement management');
  await close(app);
  app=null;
}catch(error){
  console.error(error);
  process.exitCode=1;
  results.push({passed:false,error:String(error)});
  if(cdp)await cdp.screenshot('procurement-tree-failure').catch(()=>{});
}finally{
  if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'procurement-tree-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,runDir,productionDataTouched:false},null,2));
  console.log('Evidence: '+runDir);
}})();
