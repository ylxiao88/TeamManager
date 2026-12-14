const {assert,binarySha256,children,clients,click,close,fs,input,path,record,results,runDir,start,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {randomUUID}=require('node:crypto');

const q=JSON.stringify;
const tab='[aria-label="任务显示方式"]';
const db=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
async function go(cdp,name){
  await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(el=>el.textContent===${q(name)}&&!el.closest('button').disabled)`),name);
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(el=>el.textContent===${q(name)}).closest('button').click()`);
}
const date=days=>{
  const today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
  return new Date(Date.parse(today)+days*86400000).toISOString().slice(0,10);
};

(async()=>{
  const admin=await start('A',20971),member=await start('B',20972);
  const A=admin.cdp,B=member.cdp;
  const version=(await A.invoke('get_app_info')).version;
  if(process.env.TM_PREVIEW_EXPECTED_VERSION)assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION);
  await A.invoke('create_workgroup',{name:'工作视图隔离验收',port:49971});
  const {key}=await A.invoke('get_workgroup_invitation');
  await B.invoke('join_workgroup',{key,port:49972});
  let snapshot=await A.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload,cdp=A)=>{
    snapshot=await cdp.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});
    return snapshot;
  };
  for(const name of ['管理员','协作者'])await edit('save_person',{name,role:'',department:'',active:true,email:''});
  const [owner,worker]=snapshot.data.people;
  for(const [cdp,person] of [[A,owner],[B,worker]])await edit('bind_device_person',{personId:person.id,deviceId:(await cdp.invoke('get_local_device')).device_id});
  for(const name of ['统一视图验收项目','其他项目'])await edit('save_project',{name,code:name.startsWith('统一')?'TEST-1':'TEST-2',description:'',ownerId:owner.id,memberIds:[],status:'active',priority:'medium',startDate:date(-2),dueDate:date(8),budget:0});
  const [project,otherProject]=snapshot.data.projects;
  const task=(projectId,title,dueDate,extra={})=>({projectId,title,startDate:'',dueDate,description:'',ownerId:owner.id,collaboratorIds:[],status:'in_progress',priority:'medium',progress:20,dependencyIds:[],milestone:false,...extra});
  await edit('save_task',task(project.id,'父任务',date(8)));
  const parent=snapshot.data.tasks.at(-1);
  await edit('save_task',task(project.id,'临期子任务',date(2),{parentTaskId:parent.id}));
  const child=snapshot.data.tasks.at(-1);
  await edit('save_task',task(otherProject.id,'其他逾期任务',date(-1)));
  const overdue=snapshot.data.tasks.at(-1);
  const acceptId=randomUUID(),reviewId=randomUUID();
  await edit('change_dispatch',{operation:'issue',id:acceptId,goal:'待承接并提及',ownerId:owner.id,mentionIds:[owner.id]},B);
  await edit('change_dispatch',{operation:'issue',id:reviewId,goal:'待确认成果',ownerId:worker.id,mentionIds:[]});
  await edit('change_dispatch',{operation:'plan',id:reviewId,steps:[{id:randomUUID(),title:'成果步骤',ownerId:worker.id,startDate:'',dueDate:date(7),milestone:false}]},B);
  await edit('change_dispatch',{operation:'submit',id:reviewId,text:'已提交成果'},B);
  await waitForRevision(A,snapshot.revision);

  await go(A,'项目管理');
  const detail=`[aria-label="查看项目详情：${project.name}"]`;
  await until(()=>A.evaluate(`Boolean(document.querySelector(${q(detail)}))`),'project detail control');
  await A.evaluate(`document.querySelector(${q(detail)}).click()`);
  await until(()=>A.evaluate(`Boolean(document.querySelector(${q(tab)}))`),'project task view switch');
  assert(await A.evaluate(`![...document.querySelectorAll('.tm-tabs button')].some(button=>button.textContent.trim()==='排期')`));
  const row=id=>`[data-sort-row="${id}"]`;
  const gantt=id=>`[data-schedule-task="${id}"]`;
  const has=selector=>A.evaluate(`Boolean(document.querySelector(${q(selector)}))`);
  await A.evaluate(`document.querySelector(${q(row(parent.id)+' [aria-label="收起子任务"]')}).click()`);
  assert(!await has(row(child.id)));
  await click(A,'甘特图',tab);
  await until(()=>has(gantt(parent.id)),'gantt parent');
  assert(!await has(gantt(child.id))&&!await has(gantt(overdue.id)));
  await A.evaluate(`document.querySelector(${q(gantt(parent.id)+' [aria-label="展开：父任务"]')}).click()`);
  await until(()=>has(gantt(child.id)),'gantt branch expands');
  await A.evaluate(`document.querySelector(${q(gantt(child.id)+' .tm-schedule-bar')}).click()`);
  await until(()=>has(row(child.id)+'[data-reminder-target]'),'gantt opens exact task row');
  await click(A,'返回上一位置');
  await until(()=>has(gantt(child.id)),'return restores gantt and hierarchy');
  await input(A,'input[placeholder^="搜索任务"]','临期子任务');
  await click(A,'看板',tab);
  await until(()=>has('.tm-kanban-board'),'project task kanban');
  assert.equal(await A.evaluate("document.querySelector('input[placeholder^=搜索任务]').value"),'临期子任务');
  assert(await A.evaluate("document.querySelector('.tm-kanban-board').innerText.includes('临期子任务')&&!document.querySelector('.tm-kanban-board').innerText.includes('其他逾期任务')"));
  record('项目任务表格、甘特图、看板共用原范围、搜索、层级和返回位置');

  await go(A,'工作总览');
  await click(A,'个人工作','[aria-label="工作总览视图"]');
  const groups=scope=>A.evaluate(`[...document.querySelectorAll(${q(scope+' [data-reminder-group]')})].map(el=>[el.dataset.reminderGroup,[...el.querySelectorAll('[data-reminder-target-id]')].map(row=>row.dataset.reminderTargetId)])`);
  const expected=[['accept',[acceptId]],['review',[reviewId]],['overdue',[overdue.id]],['soon',[child.id]],['mentions',[acceptId]]];
  await until(()=>has('.tm-personal-overview [data-reminder-group="mentions"]'),'personal mention');
  assert.deepEqual(await groups('.tm-personal-overview'),expected);
  await A.evaluate("document.querySelector('.tm-notification').click()");
  await until(()=>has('.tm-reminder-modal [data-reminder-group="mentions"]'),'bell mention');
  assert.deepEqual(await groups('.tm-reminder-modal'),expected);
  assert(await A.evaluate("document.querySelector('.tm-reminder-modal [data-reminder-group=mentions]').innerText.includes('未读')"));
  assert((await A.evaluate("document.querySelector('.tm-notification').getAttribute('aria-label')")).includes('1 条未读提及'));
  await A.evaluate(`document.querySelector(${q(`.tm-reminder-modal [data-reminder-group="accept"] [data-reminder-target-id="${acceptId}"]`)}).click()`);
  await until(()=>has(`[data-dispatch-id="${acceptId}"][tabindex="-1"]`),'reminder focuses same dispatch ID');
  assert.equal((await db(A)).revision,snapshot.revision);
  await A.evaluate("document.querySelector('.tm-notification').click()");
  await click(A,'提及全部已读');
  await until(()=>A.evaluate("document.querySelector('.tm-notification').getAttribute('aria-label').includes('0 条未读提及')"),'explicit read all mentions');
  await A.evaluate("document.querySelector('.ant-modal-close').click()");
  record('个人工作与铃铛共享提醒，打开面板保留未读，显式操作才标记已读');

  await edit('change_dispatch',{operation:'set_inline_execution',id:acceptId,execution:{kind:'mixed',parts:[{kind:'text',text:'已开始处理'},{kind:'task',taskId:child.id}]}});
  for(let offset=-12;offset<-7;offset++)await edit('save_task',task(otherProject.id,'临期子任务',date(offset)));
  await waitForRevision(A,snapshot.revision);
  await until(()=>A.evaluate(`document.querySelector(${q('[data-dispatch-id="'+acceptId+'"] [data-stage]')})?.dataset.stage==='active'`),'same display stage after execution');
  await A.evaluate("document.querySelector('.tm-notification').click()");
  await until(()=>has('.tm-reminder-modal'),'read updated reminders');
  assert(!(await groups('.tm-reminder-modal')).some(([group])=>group==='accept'));
  await A.evaluate("document.querySelector('.ant-modal-close').click()");
  await click(A,'个人工作','[aria-label="工作总览视图"]');
  const categories='[aria-label="个人交办筛选"]';
  assert(await A.evaluate(`document.querySelector(${q(categories+' button strong')})?.textContent==='0'`));
  await click(A,'团队工作','[aria-label="工作总览视图"]');
  const recent='[aria-label="近期任务"]';
  await until(()=>A.evaluate(`document.querySelector(${q(recent)})?.innerText.includes('6 项已逾期')`),'recent tasks show overdue separately');
  await A.evaluate(`[...document.querySelectorAll(${q(recent+' .tm-primarytext')})].find(item=>item.textContent==='临期子任务').closest('button').click()`);
  await until(()=>has(row(child.id)+'[data-reminder-target]'),'home locates the exact ID among duplicate titles');
  await click(A,'返回上一位置');
  await click(A,'查看项目');
  await until(()=>has(detail),'project navigation opens project list');
  await go(A,'工作总览');
  await click(A,'新建',recent);
  await until(()=>has('tr.tt-draft-row input[aria-label="新任务名称"]'),'home new opens standard task draft');
  for(const type of ['keyDown','keyUp'])await A.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(async()=>!await has('tr.tt-draft-row'),'cancel home draft');
  assert.equal((await db(A)).revision,snapshot.revision);
  record('交办执行状态与待承接数量一致；首页按任务 ID 定位，新建打开标准编辑行，查看项目进入列表');

  await click(A,'返回上一位置');
  for(const width of [1180,880]){
    await A.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    const layout=await A.evaluate(`(()=>{
      const wrap=document.querySelector('.dispatch-overview .tm-tablewrap');
      const button=wrap.querySelector('button[aria-haspopup=menu]');
      const brand=document.querySelector('.tm-brand-name');
      const rect=button.getBoundingClientRect(),bounds=wrap.getBoundingClientRect();
      return {visible:rect.left>=bounds.left&&rect.right<=bounds.right,
        brand:brand.scrollWidth<=brand.clientWidth||getComputedStyle(brand).textOverflow==='ellipsis'&&brand.parentElement.title.includes(brand.textContent),
        singleLine:getComputedStyle(brand).whiteSpace==='nowrap'&&brand.getBoundingClientRect().height<=parseFloat(getComputedStyle(brand).lineHeight)+1,
        page:document.documentElement.scrollWidth<=innerWidth};
    })()`);
    assert.deepEqual(layout,{visible:true,brand:true,singleLine:true,page:true},`width ${width}: ${JSON.stringify(layout)}`);
  }
  await A.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  assert(await A.evaluate("const action=document.querySelector('.dispatch-actions button'); action.focus(); action===document.activeElement"));
  for(const type of ['keyDown','keyUp'])await A.send('Input.dispatchKeyEvent',{type,key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40});
  await until(()=>has('[role="menu"]'),'narrow dispatch menu accessible with keyboard');
  await A.screenshot('narrow-dispatch-actions');
  record('1180 和 880 像素下操作列可见，团队名保持一行，键盘可打开操作菜单');

  await close(member);await close(admin);
  fs.writeFileSync(path.join(runDir,'workspace-view-results.json'),JSON.stringify({version,binarySha256,results},null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
