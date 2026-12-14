const {randomUUID}=require('node:crypto');
const {assert,binarySha256,children,clients,click,close,fs,path,record,results,runDir,start,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');

const q=JSON.stringify;
const label=text=>`[aria-label=${q(text)}]`;
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const day=(date=new Date())=>date.toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
const dateText=value=>value.split('-').map(Number).join('/');
const taskTable='.task-tracking-table',projects='.pt-table',purchases='.procurement-table',market='.market-table',people='.people-table';
const dispatch='table[aria-label="团队交办清单"]',devices='.responsive-system-table table';
const row=id=>`[data-sort-row=${q(id)}]`;
const dispatchRow=id=>`[data-dispatch-id=${q(id)}]`;
const has=(cdp,selector)=>cdp.evaluate(`Boolean(document.querySelector(${q(selector)}))`);
async function go(cdp,name){
  await until(()=>cdp.evaluate(`(()=>{
    const button=[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${q(name)})?.closest('button:enabled');
    if(!button)return false;button.click();return true;
  })()`),name);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${q(name)}`),name+' selected');
}
const press=(cdp,selector)=>until(()=>cdp.evaluate(`(()=>{
  const element=document.querySelector(${q(selector)});if(!element||element.disabled)return false;element.click();return true;
})()`),selector);
const tab=async(cdp,group,prefix)=>press(cdp,`${label(group)} button:nth-child(${await cdp.evaluate(
  `[...document.querySelectorAll(${q(label(group)+' button')})].findIndex(item=>item.textContent.trim().startsWith(${q(prefix)}))+1`
)})`);
async function formats(cdp,settings,scope='.tm-content'){
  await click(cdp,'表格设置',scope);
  for(const [name,value] of Object.entries(settings)){
    await cdp.evaluate(`(()=>{
      const selector=document.querySelector(${q(label(name+'显示类型'))});
      if(!selector||![...selector.options].some(option=>option.value===${q(value)}))throw Error('Format unavailable: '+${q(name+' '+value)});
      selector.value=${q(value)};selector.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
  }
  await click(cdp,'应用','.ant-modal');
  await until(async()=>!await has(cdp,'[aria-label="表格设置列表"]'),'settings applied');
}
function cell(cdp,table,rowSelector,column){
  return cdp.evaluate(`(()=>{
    const table=document.querySelector(${q(table)}),row=table?.querySelector(${q(rowSelector)});
    const heading=[...table?.tHead?.rows[0]?.cells||[]].find(th=>th.dataset.columnId===${q(column)}||
      th.dataset.taskColumn===${q(column)}||th.textContent.trim()===${q(column)});
    const node=row?.cells[heading?.cellIndex];if(!node)return null;
    const tag=node.querySelector('.tm-badge,.ant-tag');
    return {text:node.textContent.trim(),format:node.dataset.columnFormat||null,editor:node.querySelector('button.tm-format-number-button')?.ariaLabel,
      tags:[...node.querySelectorAll('.tm-format-relation-tag')].map(tag=>tag.textContent),
      mono:!!node.querySelector('.tm-column-display-mono,.tm-identifier-mono'),
      either:node.querySelector('.tm-format-boolean')?.ariaLabel,
      background:tag&&getComputedStyle(tag).backgroundColor};
  })()`);
}
async function checkCell(cdp,table,r,column,text){
  await until(async()=> (await cell(cdp,table,r,column))?.text===text,table+' '+column+' '+text);
}
async function keyboard(cdp,key,code=key,windowsVirtualKeyCode){
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode});
}
async function clickText(cdp,selector){
  const point=await cdp.evaluate(`(()=>{
    const node=document.querySelector(${q(selector)});
    node.scrollIntoView({block:'center',inline:'nearest'});
    const rect=node.getBoundingClientRect();
    return {x:rect.left+Math.min(8,rect.width/2),y:rect.top+rect.height/2};
  })()`);
  for(const type of ['mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
}
const openSlider=async(cdp,button,slider)=>{
  await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await press(cdp,label(button));
  await until(()=>has(cdp,`[role=slider]${label(slider)}`),'original slider is available');
  await cdp.evaluate(`document.querySelector(${q('[role=slider]'+label(slider))}).focus()`);
};
const unchanged=async(cdp,prior)=>{
  const next=await shared(cdp);
  assert.equal(next.revision,prior.revision);
  assert.deepEqual(next.dailyRevision,prior.dailyRevision);
  assert.deepEqual(next.data,prior.data);
};

(async()=>{
  let admin=await start('A',20988),member=await start('B',20989),A=admin.cdp,B=member.cdp;
  const version=(await A.invoke('get_app_info')).version;
  if(process.env.TM_PREVIEW_EXPECTED_VERSION)assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION);
  const today=day();
  await A.invoke('create_workgroup',{name:'显示格式隔离验收',port:49988});
  const {key}=await A.invoke('get_workgroup_invitation');
  await B.invoke('join_workgroup',{key,port:49989});
  let state=await A.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{
    state=await A.invoke('edit_shared_workspace',{revision:state.revision,action,payload});
    return state;
  };
  await edit('save_person',{name:'测试发起人',email:'',role:'',department:'',active:true,accountEmail:'sample+001@example.test'});
  await edit('save_person',{name:'测试负责人',email:'',role:'',department:'',active:true});
  const [owner,worker]=state.data.people;
  const aDevice=(await A.invoke('get_local_device')).device_id,bDevice=(await B.invoke('get_local_device')).device_id;
  await edit('bind_device_person',{deviceId:aDevice,personId:owner.id});
  await edit('bind_device_person',{deviceId:bDevice,personId:worker.id});
  const code='001-V.02';
  const projectFields={code,description:'一段项目说明',ownerId:owner.id,memberIds:[worker.id],status:'active',
    priority:'medium',startDate:today,dueDate:today,budget:1234.56};
  await edit('save_project',{...projectFields,name:'格式验收项目'});
  await edit('save_project',{...projectFields,code:'',name:'零采购项目'});
  const [project,zero]=state.data.projects;
  const baseTask={projectId:project.id,description:'',ownerId:worker.id,collaboratorIds:[],startDate:today,dueDate:today,status:'in_progress',priority:'medium',progress:75,dependencyIds:[],milestone:false};
  await edit('save_task',{...baseTask,title:'自动进度标题'});
  const root=state.data.tasks.at(-1);
  const executionNote='第一行 @测试负责人 '+('一段较长的执行情况。'.repeat(24))+`\n第二行 [#自动进度标题](task:${root.id})`;
  await edit('save_task',{...baseTask,title:'手动进度子项',parentTaskId:root.id,executionNote});
  const leaf=state.data.tasks.at(-1);
  await edit('save_task',{...baseTask,title:'无截止任务',dueDate:'',progress:0});
  const unscheduled=state.data.tasks.at(-1);
  await edit('save_task',{...baseTask,title:'归档时刻'});
  const historical=state.data.tasks.at(-1);
  await edit('archive',{kind:'task',id:historical.id});
  for(const title of ['采购有值','采购空值'])await edit('save_procurement',{projectId:project.id,title,description:'',ownerId:owner.id,supplier:'',amount:1234.56,dueDate:today,status:'active',steps:[{name:'到货',status:'pending',note:''}]});
  const [checked,empty]=state.data.procurements;
  await edit('change_table_column',{table:'procurements',change:{operation:'save',config:{title:'已核对',kind:'checkbox'}}});
  const checkId=state.data.tableFields.procurements.columns[0].id;
  await edit('set_table_cell',{table:'procurements',id:checked.id,columnId:checkId,value:false});
  await edit('save_market',{customer:'市场条目',importance:4,requirement:'需求一行\n需求二行',ownerIds:[owner.id,worker.id],status:'洽谈中',counterpart:'',requirementIncomplete:false});
  const marketId=state.data.marketOpportunities[0].id;
  const issued=randomUUID(),archived=randomUUID();
  for(const id of [issued,archived])await edit('change_dispatch',{operation:'issue',id,goal:id===issued?'新交办':'已归档交办',ownerId:worker.id,dueDate:today,mentionIds:[]});
  await edit('change_dispatch',{operation:'archive',id:archived});
  const baseline=state;
  await waitForRevision(A,baseline.revision);
  await waitForRevision(B,baseline.revision);

  await go(A,'项目管理');
  await formats(A,{'项目进度':'number','预算':'grouped','采购项':'number','项目编号':'mono','负责人':'tag'});
  await checkCell(A,projects,row(zero.id),'purchases','0');
  await checkCell(A,projects,row(project.id),'budget','1,234.56');
  assert((await cell(A,projects,row(project.id),'name')).mono);
  assert((await cell(A,projects,row(project.id),'name')).text.includes(code));
  assert.deepEqual((await cell(A,projects,row(project.id),'owner')).tags,[owner.name]);
  await unchanged(A,baseline);
  await openSlider(A,'调整项目进度：格式验收项目','项目进度：格式验收项目');
  await keyboard(A,'End','End',35);
  const projectSaved=await until(async()=>{
    const next=await shared(A);
    return next.data.projects.find(p=>p.id===project.id)?.progress===100&&next;
  },'project progress continues to save from its original slider');
  await checkCell(A,projects,row(project.id),'progress','100手动设置恢复自动');
  assert.equal((await cell(A,projects,row(project.id),'progress')).editor,'调整项目进度：格式验收项目');
  await press(A,label('查看项目详情：格式验收项目'));
  await until(()=>has(A,taskTable),'project task detail');
  await formats(A,{'进度':'percent','日期':'date'});
  await checkCell(A,taskTable,row(root.id),'progress','75%');
  await checkCell(A,taskTable,row(leaf.id),'dates',dateText(today));
  await unchanged(A,projectSaved);
  record('项目预算、原始项目编号、零采购数量和关联标签切换，项目进度仍通过原控件保存，详情有独立设置');

  await go(A,'任务跟踪');
  await formats(A,{'进度':'number','距截止':'date','执行情况':'tag','项目编号':'mono'});
  await checkCell(A,taskTable,row(root.id),'progress','75');
  await checkCell(A,taskTable,row(leaf.id),'progress','75');
  assert.equal((await cell(A,taskTable,row(root.id),'progress')).editor,undefined);
  assert.equal((await cell(A,taskTable,row(leaf.id),'progress')).editor,'调整任务进度：手动进度子项');
  await checkCell(A,taskTable,row(leaf.id),'deadline',dateText(today));
  await checkCell(A,taskTable,row(unscheduled.id),'deadline','');
  assert((await cell(A,taskTable,row(root.id),'title')).mono);
  const readNote=`${taskTable} ${row(leaf.id)} [data-column-format=tag] .tm-cell-text`;
  await until(()=>has(A,readNote),'formatted execution note');
  const beforePreview=await A.evaluate(`document.querySelector(${q(row(leaf.id))}).getBoundingClientRect().height`);
  await clickText(A,readNote);
  const preview='.tm-cell-preview:popover-open';
  await until(()=>has(A,preview),'overflow preview opens without an editor');
  assert((await A.evaluate(`document.querySelector('${preview} .tm-cell-preview-text').textContent`)).includes('@测试负责人'));
  assert((await A.evaluate(`document.querySelector('${preview} .tm-cell-preview-text').textContent`)).includes('\n第二行 #自动进度标题'));
  assert.equal(await A.evaluate(`document.querySelector(${q(row(leaf.id))}).getBoundingClientRect().height`),beforePreview);
  await press(A,`${preview} ${label('关闭全文')}`);
  await unchanged(A,projectSaved);
  await openSlider(A,'调整任务进度：手动进度子项','任务进度：手动进度子项');
  await keyboard(A,'ArrowRight','ArrowRight',39);
  const taskSaved=await until(async()=>{
    const next=await shared(A);
    return next.data.tasks.find(task=>task.id===leaf.id)?.progress===76&&next;
  },'task progress editor saves after numeric switch');
  await checkCell(A,taskTable,row(root.id),'progress','76');
  assert.equal(taskSaved.data.tasks.find(task=>task.id===leaf.id).executionNote,executionNote);
  record('手动与自动任务共用原数值格式，末级仍可编辑，上级逐级重算，无截止日期留空');

  await go(A,'采购管理');
  await formats(A,{'金额':'number','已核对':'icon','截止日期':'relative'});
  await checkCell(A,purchases,row(checked.id),'amount','1234.56');
  await checkCell(A,purchases,row(checked.id),'deadline','今天截止');
  assert.equal((await cell(A,purchases,row(checked.id),'custom:'+checkId)).either,'否');
  assert.equal((await cell(A,purchases,row(empty.id),'custom:'+checkId)).text,'');
  await go(A,'市场开发');
  await formats(A,{'重要性':'number','负责人':'tag'});
  await checkCell(A,market,row(marketId),'importance','4');
  assert.deepEqual((await cell(A,market,row(marketId),'owner')).tags,[owner.name,worker.name]);
  await unchanged(A,taskSaved);
  await press(A,label('调整市场条目的重要性'));
  await press(A,`${market} ${row(marketId)} ${label('5星')}`);
  const marketSaved=await until(async()=>{const next=await shared(A);return next.data.marketOpportunities[0].importance===5&&next;},'star editor saves its original score');
  await checkCell(A,market,row(marketId),'importance','5');
  await go(A,'人员管理');
  await formats(A,{'负责工作':'unit','关联设备':'number'});
  await checkCell(A,people,row(owner.id),'devices','1');
  await go(B,'人员管理');
  for(const cdp of [A,B]){
    assert.equal(await cell(cdp,people,row(owner.id),'account'),null);
    assert.equal(await cdp.evaluate("document.querySelector('.people-table').textContent.includes('sample+001@example.test')"),false);
    await click(cdp,'表格设置','.tm-content');
    assert.equal(await has(cdp,label('关联账号显示类型')),false);
    await press(cdp,'.ant-modal-close');
  }
  await unchanged(A,marketSaved);
  record('采购布尔值区分否和空值，市场评分仍按原规则录入，人员统计使用原口径，账号在共享视图中保持隐藏');

  await go(A,'工作总览');
  await formats(A,{'已发布天数':'date','阶段':'text','截止日期':'relative'},'.dispatch-overview');
  await checkCell(A,dispatch,dispatchRow(issued),'age',dateText(today));
  await checkCell(A,dispatch,dispatchRow(issued),'deadline','今天截止');
  const stage=await cell(A,dispatch,dispatchRow(issued),'stage');
  assert.equal(stage.format,'text');
  assert.equal(stage.background,'rgba(0, 0, 0, 0)');
  await formats(A,{'已发布天数':'relative'},'.dispatch-overview');
  await checkCell(A,dispatch,dispatchRow(issued),'age','0 天');
  await go(A,'任务跟踪');
  await formats(A,{'距截止':'relative'});
  await A.evaluate(`(()=>{
    const NativeDate=window.Date;
    window.displayFormatClock=NativeDate.parse(${q(today+'T23:59:58+08:00')});
    window.Date=class extends NativeDate{
      constructor(...args){if(args.length)super(...args);else super(window.displayFormatClock);}
      static now(){return window.displayFormatClock;}
    };
    window.restoreFormatClock=()=>{window.Date=NativeDate;window.dispatchEvent(new Event('focus'));};
    window.dispatchEvent(new Event('focus'));
  })()`);
  await checkCell(A,taskTable,row(leaf.id),'deadline','今天截止');
  await A.evaluate("window.displayFormatClock+=4000;window.dispatchEvent(new Event('focus'))");
  await checkCell(A,taskTable,row(leaf.id),'deadline','逾期 1 天');
  await go(A,'工作总览');
  await checkCell(A,dispatch,dispatchRow(issued),'age','1 天');
  await A.evaluate('window.restoreFormatClock()');
  await go(A,'归档档案');
  await tab(A,'记录类型','任务');
  await formats(A,{'归档时间':'dateTime','进度':'percent'});
  const archiveTable='.archive-task-table',archiveRow=`[data-task-id=${q(historical.id)}]`;
  assert.match((await cell(A,archiveTable,archiveRow,'archivedAt')).text,/^\d+\/\d+\/\d+ \d{2}:\d{2}$/);
  await checkCell(A,archiveTable,archiveRow,'progress','75%');
  await tab(A,'记录类型','交办');
  await formats(A,{'归档时间':'date','阶段':'text'},'.dispatch-overview');
  await checkCell(A,'table[aria-label="交办归档清单"]',dispatchRow(archived),'archivedAt',dateText(today));
  await unchanged(A,marketSaved);
  record('交办发布时间和任务截止按北京时间跨日刷新，归档可切换原事件日期或时间且版本不变');

  await go(A,'工作组与网络');
  const deviceScope='.tm-configured-table:has(table):has(.responsive-system-table)';
  await formats(A,{'软件版本':'mono','数据版本':'mono','连接':'text'},deviceScope);
  const deviceRow=`[data-row-key=${q(bDevice)}]`;
  const expectedVersion=`${marketSaved.dailyRevision.date}.${marketSaved.dailyRevision.sequence}`;
  const seen=await until(async()=>{
    const data=(await A.invoke('get_workgroup_status')).devices.find(device=>device.device_id===bDevice);
    return data?.connected&&data.software_version&&data.data_version===expectedVersion&&data;
  },'known member advertised versions');
  await checkCell(A,devices,deviceRow,'软件版本',seen.software_version);
  await checkCell(A,devices,deviceRow,'数据版本',seen.data_version);
  assert((await cell(A,devices,deviceRow,'软件版本')).mono);
  await B.invoke('stop_workgroup');
  await until(async()=>!(await A.invoke('get_workgroup_status')).devices.find(device=>device.device_id===bDevice)?.connected,'member offline');
  await checkCell(A,devices,deviceRow,'数据版本',seen.data_version);
  await checkCell(A,devices,deviceRow,'软件版本',seen.software_version);
  await unchanged(A,marketSaved);
  record('工作组设备格式保留完整版本字符，成员离线时仍显示已接收值');

  await A.evaluate(`(()=>{
    const key='teammanager:task-columns:v1:'+${q((await A.invoke('get_workgroup_status')).group_id)}+':all';
    const layout=JSON.parse(localStorage.getItem(key));layout.widths.progress=13;layout.alignments.progress='right';
    layout.displays={};localStorage.setItem(key,JSON.stringify(layout));
  })()`);
  await close(member);
  await close(admin);
  admin=await start('A',20988,{},'overview');A=admin.cdp;
  await go(A,'任务跟踪');
  await checkCell(A,taskTable,row(leaf.id),'progress','76');
  assert.equal(await A.evaluate("document.querySelector('[data-task-column=progress]').getAttribute('data-column-align')"),'right');
  await unchanged(A,marketSaved);
  await close(admin);
  record('重启保留格式，旧版重新保存列宽和对齐也不会覆盖格式');
  fs.writeFileSync(path.join(runDir,'table-display-results.json'),JSON.stringify({version,binarySha256,results},null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
