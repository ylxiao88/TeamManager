const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,click,input,close,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {randomUUID}=require('node:crypto');

const label=text=>`[aria-label=${JSON.stringify(text)}]`;
const exists=(cdp,selector)=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const tableTypes=[['项目管理','.pt-table'],['任务跟踪','.task-tracking-table'],['采购管理','.procurement-table'],['市场开发','.market-table'],['人员管理','.people-table']];

async function nav(cdp,name){
  const text=JSON.stringify(name);
  await until(()=>cdp.evaluate(`(()=>{
    const button=[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${text})?.closest('button:enabled');
    if(!button)return false;button.click();return true;
  })()`),'navigate '+name);
}
async function viewport(cdp,width){
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  await until(()=>cdp.evaluate(`innerWidth===${width}`),'viewport');
}
async function point(cdp,selector){
  return until(()=>cdp.evaluate(`(()=>{
    const node=document.querySelector(${JSON.stringify(selector)});
    if(!node)return false;
    node.scrollIntoView({block:'nearest',inline:'nearest'});
    const r=node.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    return node.contains(document.elementFromPoint(x,y))&&{x,y};
  })()`),'pointer '+selector);
}
async function pointer(cdp,selector,count=1){
  const p=await point(cdp,selector);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...p});
  for(let clickCount=1;clickCount<=count;clickCount++)for(const type of ['mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,...p,button:'left',buttons:type==='mousePressed'?1:0,clickCount});
}
const activate=(cdp,selector)=>until(()=>cdp.evaluate(`(()=>{
  const element=document.querySelector(${JSON.stringify(selector)});
  if(!element||element.disabled||!element.getClientRects().length)return false;
  element.click();return true;
})()`),'activate '+selector);
async function choose(cdp,selector,value){
  await cdp.evaluate(`(()=>{
    const control=document.querySelector(${JSON.stringify(selector)});
    control.value=${JSON.stringify(value)};
    control.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
}
const settings=async cdp=>{
  await click(cdp,'表格设置','.tm-table-tools');
  assert.equal(await cdp.evaluate("document.querySelectorAll('[aria-label=表格设置列表]').length"),1);
  assert.equal(await exists(cdp,'[aria-label="表格设置范围"]'),false);
};
const apply=cdp=>click(cdp,'应用','.ant-modal');
async function add(cdp,title,kind){
  await click(cdp,'添加列','.ant-modal');
  await input(cdp,label('新列标题'),title);
  await choose(cdp,label('新列内容类型'),kind);
  await click(cdp,'确认添加','.ant-modal');
  await until(()=>exists(cdp,'.tm-column-settings-grid'),'returned to column settings');
  await until(()=>exists(cdp,label(`显示${title}`)),'column appears in settings');
}
async function resize(cdp,container,title,delta){
  const handle=`${container} ${label(`调整${title}列宽`)}`;
  const measure=()=>cdp.evaluate(`document.querySelector(${JSON.stringify(handle)}).closest('th').getBoundingClientRect().width`);
  const before=await measure(),{x,y}=await point(cdp,handle);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+delta,y,button:'left',buttons:1});
  const during=await measure();
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:x+delta,y,button:'left',buttons:0,clickCount:1});
  const after=await measure();
  assert(during>before+4&&after>before+4,`${title}: ${before}, ${during}, ${after}`);
  return after;
}
async function remove(cdp,title){
  await activate(cdp,label(`删除列：${title}`));
  await until(()=>cdp.evaluate("[...document.querySelectorAll('.ant-modal button')].some(button=>button.textContent==='确认删除')"),'delete column confirmation');
  await click(cdp,'确认删除','.ant-modal');
  await until(()=>exists(cdp,'.tm-removed-columns'),'returned to column settings');
  assert.equal(await exists(cdp,label(`显示${title}`)),false);
}
async function restore(cdp,title){
  await activate(cdp,'.tm-removed-columns summary');
  await activate(cdp,label(`恢复列：${title}`));
  await until(async()=>!await exists(cdp,label(`恢复列：${title}`)),'column restored');
  await until(()=>exists(cdp,label(`显示${title}`)),'restored to active columns');
}

(async()=>{let admin,member,A,B;try{
  admin=await start('A',20731,{},'workgroup');A=admin.cdp;
  const version=(await A.invoke('get_app_info')).version;
  if(process.env.TM_PREVIEW_EXPECTED_VERSION)assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION);
  await viewport(A,880);
  await settings(A);
  await add(A,'本机备注','text');await apply(A);
  const systemTable='.responsive-system-table';
  await resize(A,systemTable,'设备名称',14);
  const localLabel=await A.evaluate(`document.querySelector('${systemTable} [aria-label^="编辑本机备注："]').getAttribute('aria-label')`);
  await pointer(A,`${systemTable} ${label(localLabel)}`,2);
  await input(A,`${systemTable} textarea${label('本机备注')}`,'本机系统表持久化');
  await pointer(A,'.tm-brand');
  await until(()=>A.evaluate(`document.querySelector('${systemTable}').innerText.includes('本机系统表持久化')`),'saved local annotation');
  await settings(A);await remove(A,'本机备注');await restore(A,'本机备注');await apply(A);
  assert(await A.evaluate(`document.querySelector('${systemTable}').innerText.includes('本机系统表持久化')`));
  await close(admin);admin=await start('A',20731,{},'workgroup');A=admin.cdp;
  await until(()=>A.evaluate(`document.querySelector('${systemTable}')?.innerText.includes('本机系统表持久化')`),'persisted local cell after restart');
  record('880px system tables use the common editable field, resize, deletion and restore');

  let local=await A.invoke('get_workspace');
  const seed=async(action,payload)=>{local=await A.invoke('mutate_workspace',{revision:local.revision,action,payload});};
  await seed('save_person',{name:'列联动负责人',email:'',role:'工程',department:'测试',active:true});
  const person=local.data.people[0].id;
  const projectName='列联动项目',purchaseName='列联动采购',taskName='列联动任务',marketName='列联动客户';
  await seed('save_market',{customer:marketName,importance:3,requirement:'自定义列验收',ownerIds:[person],status:'',counterpart:'',requirementIncomplete:false});
  const market=local.data.marketOpportunities[0].id;
  await seed('save_project',{name:projectName,code:'SHARED-COLUMNS',description:'',ownerId:person,memberIds:[person],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const project=local.data.projects[0].id;
  await seed('save_task',{projectId:project,title:taskName,description:'',ownerId:person,collaboratorIds:[],status:'todo',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
  const task=local.data.tasks[0].id;
  await seed('save_procurement',{projectId:project,title:purchaseName,description:'',ownerId:person,supplier:'',amount:0,dueDate:'',status:'active',steps:[{name:'收货',status:'pending',note:''}]});
  const purchase=local.data.procurements[0].id;
  await A.invoke('create_workgroup',{name:'通用表格验收组',port:48331});
  const invite=await A.invoke('get_workgroup_invitation');
  member=await start('B',20732,{},'overview');B=member.cdp;
  await B.invoke('join_workgroup',{name:invite.name,key:invite.key,port:48332});
  await until(async()=>(await B.invoke('get_workgroup_status')).devices.some(d=>d.role==='admin'&&d.connected),'authenticated member');
  const initial=await A.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await waitForRevision(A,initial.revision);
  await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:initial.revision,action:'change_table_column',payload:{table:'projects',change:{operation:'save',config:{title:'越权新增',kind:'text'}}}}),/仅管理员/);

  for(const w of [880,1180]){
    await viewport(A,w);
    for(const [page,selector] of tableTypes){
      await nav(A,page);
      await until(()=>exists(A,selector),page+' table');
      assert(await A.evaluate(`(()=>{
        const table=document.querySelector('${selector}'),header=table.closest('.tm-configured-table').querySelector('.tm-table-tools-row');
        const button=header.querySelector('.tm-table-tools button'),search=header.querySelector('.tm-search input');
        const midpoint=e=>{const r=e.getBoundingClientRect();return r.top+r.height/2;};
        const signature=element=>{
          const style=getComputedStyle(element);
          return [element.offsetHeight,style.padding,style.borderRadius,style.fontSize,style.fontWeight,style.lineHeight,style.gap];
        };
        const actions=[...header.querySelectorAll('.tm-table-tools-extra .tm-button')];
        const palette=element=>{
          const style=getComputedStyle(element),icon=element.querySelector('svg');
          return [style.backgroundColor,style.borderTopColor,style.color,icon&&getComputedStyle(icon).stroke];
        };
        const primary=actions.filter(action=>action.classList.contains('primary'));
        const sameStyle=actions.every(action=>
          JSON.stringify(signature(button))===JSON.stringify(signature(action))&&
          (!action.querySelector('svg')||button.querySelector('svg').getBoundingClientRect().width===action.querySelector('svg').getBoundingClientRect().width));
        const planning=!!header.closest('.work-planning-table');
        const samePalette=primary.length>0&&primary.every(action=>planning
          ? palette(button)[0]==='rgb(255, 255, 255)'&&palette(button)[0]!==palette(action)[0]&&palette(button)[2]===palette(button)[3]
          : JSON.stringify(palette(button))===JSON.stringify(palette(action)));
        return sameStyle&&samePalette&&Math.abs(midpoint(search)-midpoint(button))<2&&button.getBoundingClientRect().left>search.getBoundingClientRect().right&&document.documentElement.scrollWidth<=innerWidth+2;
      })()`),page+' toolbar at '+w);
      if(page==='项目管理'&&w===1180){
        const clip=await A.evaluate(`(()=>{
          const [primary,settings]=['.tm-table-tools-extra .tm-button.primary','.tm-table-tools button']
            .map(selector=>document.querySelector(selector).getBoundingClientRect());
          const left=Math.min(primary.left,settings.left)-8,top=Math.min(primary.top,settings.top)-8;
          return {x:left+scrollX,y:top+scrollY,width:Math.max(primary.right,settings.right)-left+8,
            height:Math.max(primary.bottom,settings.bottom)-top+8,scale:1};
        })()`);
        const image=await A.send('Page.captureScreenshot',{format:'png',clip});
        fs.writeFileSync(path.join(runDir,'project-toolbar-1180.png'),Buffer.from(image.data,'base64'));
      }
    }
    record(`${w}px: all five searchable tables align column settings with search with secondary settings in planning tables and matching primary styles elsewhere`);
  }

  for(const [page,table,id,rowName] of [['项目管理','projects',project,projectName],['人员管理','people',person,'列联动负责人'],['市场开发','marketOpportunities',market,marketName]]){
    const title=`${page}补充`;
    await nav(A,page);await settings(A);await add(A,title,'text');await apply(A);
    const column=(await shared(A)).data.tableFields[table].columns[0];
    await pointer(A,label(`编辑${title}：${rowName}`),2);
    await input(A,`textarea${label(title)}`,'通用列原地编辑');
    await pointer(A,'.tm-content .tm-title');
    await until(async()=> (await shared(A)).data.tableFields[table].cells[id]?.[column.id]==='通用列原地编辑',page+' value persisted');
  }
  record('projects, personnel and market use the same custom-column creation and inline save flow');

  await nav(A,'采购管理');await settings(A);await add(A,'已验收','checkbox');await apply(A);
  const def=(await shared(A)).data.tableFields.procurements.columns[0];
  await pointer(A,label(`编辑已验收：${purchaseName}`));
  await choose(A,`select${label('已验收')}`,'unchecked');
  await pointer(A,'.tm-content .tm-title');
  const saved=await until(async()=>{const s=await shared(A);return s.data.tableFields.procurements.cells[purchase]?.[def.id]===false&&s;},'unchecked saved');
  await until(async()=> (await shared(B)).data.tableFields.procurements.cells[purchase]?.[def.id]===false,'shared member sees value');
  await waitForRevision(A,saved.revision);
   await settings(A);await activate(A,label('显示供应商'));
   await until(()=>A.evaluate(`document.querySelector(${JSON.stringify(label('显示供应商'))})?.checked===false`),'supplier hidden in display settings draft');
   await apply(A);
   await until(async()=>!await exists(A,'.procurement-table th[data-column-id="supplier"]'),'supplier hidden after applying display settings');
  const resized=await resize(A,'.procurement-table','采购事项 / 节点',20);
  await nav(A,'项目管理');await pointer(A,label(`查看项目详情：${projectName}`));await click(A,'采购流程 · 1','.tm-tabs');
  await until(()=>exists(A,'.procurement-table th[data-column-id="supplier"]'),'project view has own visibility');
  assert(await A.evaluate("document.querySelector('.procurement-table').innerText.includes('未勾选')"));
  await nav(A,'采购管理');
  const restoredWidth=await A.evaluate("document.querySelector('.procurement-table th[data-column-id=\"name\"]').getBoundingClientRect().width");
  assert(Math.abs(restoredWidth-resized)<2);
  await settings(A);await remove(A,'已验收');
  assert.equal((await shared(A)).data.tableFields.procurements.removed[0].id,def.id);
  await restore(A,'已验收');await apply(A);
  assert.equal((await shared(A)).data.tableFields.procurements.cells[purchase][def.id],false);
  record('shared purchase field values reach other devices and detail views, and view-specific hiding and widths survive navigation');

  await nav(A,'任务跟踪');await settings(A);await add(A,'处理备注','text');await apply(A);
  await pointer(A,label(`编辑处理备注：${taskName}`),2);
  await input(A,`.task-tracking-table textarea${label('处理备注')}`,'原任务字段');
  await pointer(A,'.tm-content .tm-title');
  const taskSaved=await until(async()=>{const s=await shared(A);return s.data.tasks.find(row=>row.id===task).customFields&&s;},'task value saved');
  const taskColumn=taskSaved.data.taskCustomColumns[0];
  await settings(A);await remove(A,'处理备注');
  assert.equal((await shared(A)).data.removedTaskColumns[0].values[task],'原任务字段');
  await restore(A,'处理备注');await apply(A);
  assert.equal((await shared(A)).data.tasks.find(row=>row.id===task).customFields[taskColumn.id],'原任务字段');
  record('task columns use the same delete and restore interaction while retaining existing field values');

  const latest=await shared(A);
  await until(async()=> (await shared(B)).revision===latest.revision,'member has current snapshot');
  const connected=async()=> (await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected);
  await A.invoke('stop_workgroup');
  await until(async()=>!(await connected()),'member offline');
  const pending=await B.invoke('save_offline_edit',{revision:latest.revision,action:'set_table_cell',
    payload:{table:'procurements',id:purchase,columnId:def.id,value:true},requestId:randomUUID()});
  assert.equal(pending.edits.length,1);
  await A.invoke('start_workgroup');
  await until(connected,'member reconnected');
  await until(async()=> (await shared(A)).data.tableFields.procurements.cells[purchase][def.id]===true,'member offline edit uploaded');
  record('new business cell edits replay on reconnect using the group capability');
  {
    let current=await shared(A);
    const devices=await Promise.all([A,B].map(cdp=>cdp.invoke('get_local_device')));
    for(const device of devices)current=await A.invoke('edit_shared_workspace',{revision:current.revision,action:'bind_device_person',payload:{deviceId:device.device_id,personId:person}});
    await waitForRevision(A,current.revision);
    await waitForRevision(B,current.revision);
    const teamVersion=`${current.dailyRevision.date}.${current.dailyRevision.sequence}`;
    const remote=await until(async()=>{
      const rows=(await A.invoke('get_workgroup_status')).devices;
      return rows.find(row=>row.device_id===devices[1].device_id&&row.connected&&row.software_version&&row.data_version===teamVersion&&row.operating_system);
    },'member software and data versions');
    await nav(B,'人员管理');
    await settings(B);
    assert(await exists(B,'[aria-label="表格设置列表"] [aria-label="显示人员管理补充"]:enabled'));
    assert.equal(await exists(B,label('编辑共享列：人员管理补充')),false);
    assert.equal(await B.evaluate("[...document.querySelectorAll('.ant-modal button')].some(button=>button.textContent==='添加列')"),false);
    await activate(B,'.ant-modal-close');

    await nav(A,'人员管理');
    const count=label('查看列联动负责人的关联设备');
    await until(()=>exists(A,count),'linked devices count');
    assert.equal(await A.evaluate(`document.querySelector(${JSON.stringify(count)}).textContent`),'2 台');
    await activate(A,count);
    const detail=label('关联设备详情');
    await until(()=>exists(A,detail),'linked devices detail');
    const displayed=()=>A.evaluate(`[...document.querySelectorAll(${JSON.stringify(detail+' tbody tr')})].map(row=>Array.from(row.cells,cell=>cell.textContent))`);
    assert((await displayed()).some(cells=>cells[1]==='本机'));
    await until(async()=>{
      const rows=await displayed();
      assert(rows.some(cells=>cells[1]==='已连接'&&cells.slice(2).join('|')===[remote.operating_system,remote.software_version,remote.data_version].join('|')),JSON.stringify({rows,expected:[remote.operating_system,remote.software_version,remote.data_version]}));
      return true;
    },'personnel details receive the current connected device status');
    await B.invoke('stop_workgroup');
    await until(async()=>(await displayed()).some(cells=>cells[1]==='离线'&&cells[3]===remote.software_version&&cells[4]===remote.data_version),'offline device keeps cached versions');
    assert.equal(await A.evaluate(`document.querySelector(${JSON.stringify(detail)}).querySelectorAll('button').length`),0);
    await A.screenshot('people-device-details');
    await activate(A,'.ant-modal-close');
    record('members see team definitions read-only, and personnel details use group-linked device data including cached offline versions');
  }
  await close(member);member=null;await close(admin);admin=null;
}catch(error){console.error(error);process.exitCode=1;if(A)await A.screenshot('shared-table-controls-failure').catch(()=>{});}
finally{
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'shared-table-controls-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results},null,2));
  console.log('Evidence:',runDir);
}})();
