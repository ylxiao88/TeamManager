const {assert,children,click,clients,close,delay,fs,path,record,results,runDir,start,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {randomUUID}=require('node:crypto');
const q=JSON.stringify;
const table='.dispatch-team-list';
const handle=`${table} th[data-column-id=goal] [role=separator]`;
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const layout=cdp=>cdp.evaluate(`(() => {
  const table=document.querySelector(${q(table)}),heading=table.querySelector('th[data-column-id=goal]');
  const cols=table.querySelector('colgroup').children,index=heading.cellIndex;
  return {goal:heading.getBoundingClientRect().width,next:heading.nextElementSibling.getBoundingClientRect().width,
    goalShare:cols[index].style.width,columns:cols.length};
})()`);
async function go(cdp,name){
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${q(name)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${q(name)}`),name);
}
async function drag(cdp,dx){
  const point=await cdp.evaluate(`(() => {const handle=document.querySelector(${q(handle)});
    handle.scrollIntoView({block:'nearest',inline:'center'});const rect=handle.getBoundingClientRect();
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};})()`);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+dx,y:point.y,button:'left',buttons:1});
  await cdp.evaluate('new Promise(resolve=>requestAnimationFrame(resolve))');
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x+dx,y:point.y,button:'left',clickCount:1});
}

(async()=>{
  let app=await start('A',20895),cdp=app.cdp;
  assert.equal((await cdp.invoke('get_app_info')).version,process.env.TM_PREVIEW_EXPECTED_VERSION||'0.2.49-beta.4');
  await cdp.invoke('create_workgroup',{name:'隔离交办列宽验收',port:49695});
  let snapshot=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{snapshot=await cdp.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});};
  await edit('save_person',{name:'列宽负责人',role:'',department:'',email:'',active:true});
  const ownerId=snapshot.data.people[0].id;
  await edit('bind_device_person',{deviceId:(await cdp.invoke('get_local_device')).device_id,personId:ownerId});
  for(const goal of ['交办列宽验收','已归档交办'])await edit('change_dispatch',{id:randomUUID(),operation:'issue',goal,ownerId,mentionIds:[]});
  await edit('change_dispatch',{id:snapshot.data.dispatches.find(row=>row.goal==='已归档交办').id,operation:'archive'});
  await waitForRevision(cdp,snapshot.revision);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:880,height:900,deviceScaleFactor:1,mobile:false});
  await go(cdp,'工作总览');
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(handle)}))`),'team resize separator');
  await cdp.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const before=await layout(cdp);
  await drag(cdp,32);
  const team=await until(async()=>{const current=await layout(cdp);return current.goalShare!==before.goalShare&&current;},'resize the team table');
  assert(team.goal>before.goal+12,JSON.stringify({before,team}));
  assert(Math.abs(team.goal+team.next-before.goal-before.next)<2);
  assert.equal(team.columns,7);
  record('880 像素窗口中拖动交办表头，相邻两列调节且总宽度保持稳定');

  await cdp.evaluate(`document.querySelector('${table} tfoot button').click()`);
  assert.equal(await cdp.evaluate(`document.querySelector(${q(handle)}).getAttribute('aria-disabled')`),'true');
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>cdp.evaluate(`document.querySelector(${q(handle)}).getAttribute('aria-disabled')==='false'`),'draft cancelled');
  await click(cdp,'个人工作','[aria-label="工作总览视图"]');
  const personal=await layout(cdp);
  assert.equal(personal.columns,6);
  await cdp.evaluate(`document.querySelector(${q(handle)}).focus()`);
  for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
  assert.notEqual((await layout(cdp)).goalShare,personal.goalShare);
  await click(cdp,'团队工作','[aria-label="工作总览视图"]');
  assert.equal((await layout(cdp)).goalShare,team.goalShare);

  await go(cdp,'归档档案');
  await cdp.evaluate("[...document.querySelectorAll('.tm-tabs button')].find(button=>button.textContent.trim().startsWith('交办')).click()");
  assert.equal((await layout(cdp)).columns,8);
  const archive=await layout(cdp);
  await drag(cdp,24);
  assert.notEqual((await layout(cdp)).goalShare,archive.goalShare);
  assert.equal((await shared(cdp)).revision,snapshot.revision);
  record('个人和归档交办可独立设置列宽，编辑草稿期间保护列宽控件');

  await delay(450);
  await close(app);
  app=await start('A',20896,{},'overview');cdp=app.cdp;
  await go(cdp,'工作总览');
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(handle)}))`),'team table after restart');
  assert.equal((await layout(cdp)).goalShare,team.goalShare);
  record('重启后团队交办列宽仍然有效，本机设置不写入团队数据');
  await delay(450);
  await close(app);
  fs.writeFileSync(path.join(runDir,'dispatch-width-results.json'),JSON.stringify(results,null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
