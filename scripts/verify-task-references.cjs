const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,close,until,click,input,waitForRevision}=require('./desktop-acceptance-harness.cjs');

const preview=process.env.TM_PREVIEW_EXPECTED_VERSION||'0.2.37-beta.14';
const sharedAddRow=['0.2.37-beta.15','0.2.37-beta.16','0.2.37-beta.17','0.2.37-beta.18','0.2.37-beta.19','0.2.37-beta.20','0.2.37-beta.21','0.2.37-beta.22','0.2.37-beta.23','0.2.37-beta.24','0.2.37-beta.25','0.2.37-beta.26','0.2.37-beta.27','0.2.37-beta.28'].includes(preview);
const q=JSON.stringify;
const row=id=>`[data-sort-row="${id}"]`;
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const edit=(cdp,revision,action,payload)=>cdp.invoke('edit_shared_workspace',{revision,action,payload});
const text=(cdp,selector,value)=>until(()=>cdp.evaluate(`document.querySelector(${q(selector)})?.textContent.includes(${q(value)})`),value);
const go=async(cdp,name)=>{
  await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(node=>node.textContent===${q(name)}&&!node.closest('button').disabled)`),name+' available');
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(node=>node.textContent===${q(name)}).closest('button').click()`);
  await text(cdp,'.tm-nav-link.active',name);
};
const press=async(cdp,key,windowsVirtualKeyCode)=>{
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode});
};
async function checkAddRow(cdp){
  if(!sharedAddRow)return;
  const labels=await cdp.evaluate("[...document.querySelectorAll('.tt-insert-button:enabled')].map(button=>button.textContent.trim())");
  assert(labels.length>0&&labels.every(label=>label==='添加一行'));
}
const options='[popover]:popover-open[aria-label="任务建议"]';
async function chooseTask(cdp,projectCode){
  await until(()=>cdp.evaluate(`document.querySelector(${q(options)})?.innerText.includes(${q(projectCode)})`),projectCode+' fuzzy suggestion');
  await cdp.evaluate(`[...document.querySelectorAll(${q(options+' [role=option]')})].find(node=>node.innerText.includes(${q(projectCode)})).click()`);
  await until(()=>cdp.evaluate(`!document.querySelector(${q(options)})`),'reference picker closes');
}
async function editCell(cdp,label,editor,value,projectCode){
  await until(()=>cdp.evaluate(`!!document.querySelector(${q('[aria-label="'+label+'"]')})`),label);
  await cdp.evaluate(`(()=>{const cell=document.querySelector(${q('[aria-label="'+label+'"]')});
    if(cell.hasAttribute('data-click-edit'))cell.click();else cell.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}));})()`);
  await until(()=>cdp.evaluate(`!!document.querySelector(${q(editor)})`),label+' editor opens');
  await input(cdp,editor,value);
  await chooseTask(cdp,projectCode);
  assert(!await cdp.evaluate(`document.querySelector(${q(editor)}).value.includes('](task:')`));
  await cdp.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>{document.querySelector(${q(editor)}).blur();resolve();}))`);
  await until(()=>cdp.evaluate(`!document.querySelector(${q(editor)})`),label+' saves on blur');
}

(async()=>{
  let admin,member;
  try{
    admin=await start('A',20791);
    member=await start('B',20792);
    const A=admin.cdp,B=member.cdp;
    assert.equal((await A.invoke('get_app_info')).version,preview);
    assert.equal((await B.invoke('get_app_info')).version,preview);
    await A.invoke('create_workgroup',{name:'任务引用隔离验收',port:50111});
    await B.invoke('join_workgroup',{key:(await A.invoke('get_workgroup_invitation')).key,port:50112});
    let current=await A.invoke('initialize_shared_workspace',{copyLocalProjects:false});
    async function mutate(action,payload){current=await edit(A,current.revision,action,payload);}
    for(const [name,cdp] of [['验收管理员',A],['联调成员',B]]){
      await mutate('save_person',{name,role:'研发',department:'验收',email:'',active:true});
      await mutate('bind_device_person',{deviceId:(await cdp.invoke('get_local_device')).device_id,personId:current.data.people.at(-1).id});
    }
    const ownerId=current.data.people[1].id;
    for(const [name,code] of [['演示项目','REF-A'],['联调项目','REF-B']]){
      await mutate('save_project',{name,code,description:'',ownerId,memberIds:[ownerId],startDate:'',dueDate:'',status:'active',priority:'medium',budget:0});
    }
    const [alpha,beta]=current.data.projects;
    const task=(projectId,title)=>({projectId,title,ownerId,description:'',collaboratorIds:[],startDate:'',dueDate:'',status:'in_progress',priority:'medium',progress:25,dependencyIds:[],milestone:false});
    await mutate('save_task',task(alpha.id,'接口联调'));
    const duplicate=current.data.tasks.at(-1);
    await mutate('save_task',task(beta.id,'接口准备'));
    const parent=current.data.tasks.at(-1);
    await mutate('save_task',{...task(beta.id,'接口联调'),parentTaskId:parent.id});
    const target=current.data.tasks.at(-1);
    await mutate('save_task',task(alpha.id,'交接记录'));
    const notes=current.data.tasks.at(-1);
    await mutate('save_market',{customer:'验收需求方',requirement:'测试需求',importance:2,status:'',ownerIds:[ownerId],counterpart:''});
    await mutate('save_procurement',{projectId:alpha.id,title:'验收采购',description:'',ownerId,supplier:'',amount:0,status:'active',dueDate:'',steps:[{name:'验收节点',ownerId,status:'pending',dueDate:'',note:''}]});
    await Promise.all([A,B].map(cdp=>waitForRevision(cdp,current.revision)));

    if(sharedAddRow){await go(A,'人员管理');await checkAddRow(A);}
    await go(A,'项目管理');await checkAddRow(A);
    await editCell(A,'编辑项目说明：演示项目','[aria-label="项目说明"]','参考 #接联 REF-B','REF-B');
    current=await shared(A);
    const reference=current.data.projects.find(project=>project.id===alpha.id).description;
    assert(reference.includes(target.id)&&!reference.includes(duplicate.id));
    await text(A,row(alpha.id)+' .tm-task-reference','#接口联调');
    await A.screenshot('task-reference-saved');
    record('project edit finds a noncontiguous title plus project code and persists the correct duplicate task ID');

    await go(A,'任务跟踪');await checkAddRow(A);
    await editCell(A,'编辑执行情况：交接记录','[aria-label="执行情况"]','请 @联调成员 确认 ＃接联','REF-A');
    current=await shared(A);
    const execution=current.data.tasks.find(task=>task.id===notes.id);
    assert(execution.executionNote.includes(duplicate.id));
    assert.deepEqual(execution.executionMentions.map(item=>item.personId),[ownerId]);
    await go(A,'市场开发');await checkAddRow(A);
    await editCell(A,'编辑市场当前状态：验收需求方','[aria-label="市场当前状态"]','处理 #接联','REF-B');
    current=await shared(A);
    assert(current.data.marketOpportunities[0].status.includes(target.id));
    await go(A,'采购管理');await checkAddRow(A);
    if(sharedAddRow){
      await click(A,'添加一行','table tfoot');
      await until(()=>A.evaluate("document.activeElement?.closest('tr')===document.querySelector('.procurement-table tbody tr:last-child[aria-label=新采购输入行]')"),'procurement footer opens and focuses the last row');
      await press(A,'Escape',27);
      await until(()=>A.evaluate("!document.querySelector('[aria-label=新采购输入行]')"),'procurement draft closes');
    }
    await editCell(A,'编辑采购说明：验收采购','textarea[aria-label="采购说明"]','验收参考 #接联','REF-B');
    await editCell(A,'编辑采购供应商：验收采购','input[aria-label="采购供应商"]','协作参考 #接联','REF-A');
    current=await shared(A);
    assert(current.data.procurements[0].description.includes(target.id));
    assert(current.data.procurements[0].supplier.includes(duplicate.id));
    record('task execution preserves @ mentions while # references save in single-line and multiline business fields');

    await mutate('save_task',{...target,title:'二期接口联调'});
    await waitForRevision(B,current.revision);
    await go(B,'项目管理');
    await text(B,row(alpha.id)+' .tm-task-reference','#二期接口联调');
    await B.evaluate(`document.querySelector(${q(row(alpha.id)+' .tm-task-reference')}).click()`);
    await until(()=>B.evaluate(`document.activeElement?.dataset.sortRow===${q(target.id)}`),'target focus after rename');
    const search='input[placeholder="搜索任务、进展、项目或负责人"]';
    await input(B,search,'#接联 REF-A');
    await chooseTask(B,'REF-A');
    await until(()=>B.evaluate(`document.activeElement?.dataset.sortRow===${q(duplicate.id)}`),'task lookup navigates from ordinary search input');
    record('a teammate sees the new title and can navigate by ID from the saved reference or a regular search input');

    await B.evaluate("document.querySelector('[aria-label=组内留言]').click()");
    await input(B,'[aria-label="留言内容"]','请看 #二联 REF-B');
    await chooseTask(B,'REF-B');
    await click(B,'发送留言');
    await text(B,'.tm-collaboration-text .tm-task-reference','#二期接口联调');
    await mutate('delete_task',{id:target.id});
    await waitForRevision(B,current.revision);
    await text(B,'.tm-collaboration-text','#关联任务暂不可用');
    assert.equal(await B.evaluate("document.querySelector('.tm-collaboration-text .tm-task-reference')===null"),true);
    await B.evaluate("document.querySelector('.ant-modal-close:enabled').click()");
    await mutate('save_task',{...execution,progress:100,status:'done'});
    await mutate('archive',{kind:'task',id:execution.id});
    await waitForRevision(B,current.revision);
    await go(B,'归档档案');
    await B.evaluate("[...document.querySelectorAll('.tm-tab')].find(node=>node.textContent.startsWith('任务')).click()");
    await until(()=>B.evaluate(`!!document.querySelector(${q('[aria-label="查看归档任务：交接记录"]')})`),'archived source visible');
    await B.evaluate("[...document.querySelectorAll('button[aria-label]')].find(node=>node.getAttribute('aria-label')==='查看归档任务：交接记录').click()");
    await text(B,'.tm-modal .tm-task-reference','#接口联调');
    await B.evaluate("document.querySelector('.tm-modal .tm-task-reference').click()");
    await until(()=>B.evaluate(`document.activeElement?.dataset.sortRow===${q(duplicate.id)}`),'reference navigation from archived record');
    record('group messages hide deleted targets, and a reference in an archived record can still open its live task');

    await close(member);await close(admin);
    fs.writeFileSync(path.join(runDir,'task-reference-results.json'),JSON.stringify({passed:true,version:preview,binarySha256,results,productionDataTouched:false},null,2));
  }catch(error){console.error(error);process.exitCode=1;}
  finally{
    console.log('Task reference evidence: '+runDir);
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
  }
})();
