// Real WebView2, native IPC, and direct IPv6 (::1). Only verified isolated databases.
const {fs,path,assert,root,runDir,binarySha256,children,clients,results,record,start,click,input,close,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {createHash,createPrivateKey,sign}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');

const nav=async(cdp,label)=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(label)}).closest('button').click()`);
const onPage=(cdp,label)=>until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(label)}`),label);
const ready=cdp=>until(()=>cdp.evaluate("Boolean(document.querySelector('.tm-sync-button:enabled'))"),'workspace ready');
const text=(cdp,s)=>until(()=>cdp.evaluate(`document.body.innerText.includes(${JSON.stringify(s)})`),s);
const shared=(cdp)=>cdp.invoke('get_shared_workspace');
const local=(cdp)=>cdp.invoke('get_workspace');
const marketOrder=cdp=>cdp.evaluate("[...document.querySelectorAll('.market-table [data-sort-row]')].map(row=>row.dataset.sortRow)");
const marketPin=cdp=>cdp.evaluate("document.querySelector('.market-table [aria-label=已置顶]')?.closest('tr').dataset.sortRow");

async function point(cdp,selector,double=false){
  await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e.closest('.ant-select-dropdown'))e.scrollIntoView({block:'center',inline:'nearest'})})()`);
  const rect=await until(()=>cdp.evaluate(`(()=>{const control=document.querySelector(${JSON.stringify(selector)});const e=control.closest('.ant-select-item-option')||control;const popup=e.closest('.ant-select-dropdown');if(popup?.getAnimations({subtree:true}).some(a=>a.playState==='running'))return false;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))&&{x,y}})()`),'visible '+selector);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...rect});
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...rect,button:'left',buttons:1,clickCount:double?2:1});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',...rect,button:'left',buttons:0,clickCount:double?2:1});
}

function project(name,code){return {name,code,description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};}
const config=JSON.parse(fs.readFileSync(path.join(root,'apps/desktop/src-tauri/tauri.conf.json'),'utf8'));
const [major,minor,patch]=config.version.split('-')[0].split('.').map(Number);
const updateVersion=`${major}.${minor}.${patch+1}`;
function putPackage(directory,{version=updateVersion,seed=81,changed=false,platform=`${process.platform==='win32'?'windows':process.platform}-${process.arch==='x64'?'x86_64':process.arch}`}={}){
  const installer=Buffer.alloc(2*1024*1024+123,0x41);
  const digest=createHash('sha256').update(installer).digest('hex');
  const key=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.alloc(32,seed)]),format:'der',type:'pkcs8'});
  const signature=[...sign(null,Buffer.from(`teammanager/nsis-release/1\n${version}\n${platform}\n${installer.length}\n${digest}`),key)];
  if(changed)installer[0]=0x42;
  const header=Buffer.from(JSON.stringify({version,platform,size:installer.length,digest,signature}));
  const length=Buffer.alloc(4);length.writeUInt32BE(header.length);
  const folder=path.join(directory,'ota-publish');fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'release.tmupdate'),Buffer.concat([length,header,installer]));
  return digest;
}

(async()=>{let admin,member;try{
  admin=await start('A',22987,{},'overview');member=await start('B',22988,{},'overview');
  let A=admin.cdp,B=member.cdp;
  await onPage(A,'工作组与网络');await onPage(B,'工作组与网络');
  for(const cdp of [A,B])assert(await cdp.evaluate(`document.title===${JSON.stringify(config.app.windows[0].title)}&&document.querySelector('.tm-brand-name').textContent==='TeamManager'`));
  for(const width of [880,1180,1600]){
    await A.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    await until(()=>A.evaluate(`innerWidth===${width}`),'brand viewport '+width);
    assert(await A.evaluate(`(()=>{const label=document.querySelector('.tm-brand-name');return label.clientHeight<=parseFloat(getComputedStyle(label).lineHeight)+1&&label.scrollWidth<=label.clientWidth+1;})()`),'brand should fit at '+width+'px');
  }
  await A.send('Emulation.clearDeviceMetricsOverride');
  assert(await B.evaluate("[...document.querySelectorAll('.tm-nav-link')].find(e=>e.innerText.includes('项目管理')).disabled"));
  let a=await local(A),b=await local(B);
  a=await A.invoke('mutate_workspace',{revision:a.revision,action:'save_project',payload:project('管理员本机项目','ADMIN-LOCAL')});
  a=await A.invoke('mutate_workspace',{revision:a.revision,action:'save_person',payload:{name:'验收人员',role:'工程师',department:'测试',email:'private@example.test',accountEmail:'account@example.test',active:true}});
  const marketInput={customer:'市场同步样本',importance:3,requirement:'复制时纳入共享',ownerIds:[a.data.people[0].id],status:'跟进',counterpart:'工程部门',requirementIncomplete:false};
  a=await A.invoke('mutate_workspace',{revision:a.revision,action:'save_market',payload:marketInput});
  b=await B.invoke('mutate_workspace',{revision:b.revision,action:'save_project',payload:project('成员本机项目','MEMBER-LOCAL')});
  const memberId=(await B.invoke('get_local_device')).device_id;
  await A.invoke('create_workgroup',{name:'共享验收组',port:50987});const invitation=await A.invoke('get_workgroup_invitation');
  await assert.rejects(()=>B.invoke('join_workgroup',{name:'名称不匹配',key:invitation.key,port:50988}));
  await click(B,'加入工作组');
  assert(!(await B.evaluate(`document.querySelector('.workgroup-page form').innerText.includes('工作组名称')`)));
  await click(B,'高级设置');
  await input(B,'.workgroup-page form input[role="spinbutton"]','50988');
  await input(B,'input[placeholder="粘贴管理员发来的邀请"]',invitation.key);
  await click(B,'加入并连接');
  await until(async()=>{const s=await B.invoke('get_workgroup_status');return s.devices.some(d=>d.role==='admin'&&d.connected);},'signed roster connected');
  assert.equal((await B.invoke('get_workgroup_status')).name,invitation.name);
  await click(B,'更新连接入口');
  assert(!(await B.evaluate(`document.querySelector('.ant-modal form').innerText.includes('工作组名称')`)));
  await input(B,'input[placeholder="粘贴原工作组管理员发来的新邀请"]',invitation.key);
  await click(B,'更新','.ant-modal');
  await until(()=>B.evaluate(`!document.querySelector('.ant-modal form')?.getClientRects().length`),'invitation refresh completed');
  assert.equal((await B.invoke('get_workgroup_status')).name,invitation.name);
  record('branded title and sidebar render, and members join and refresh using only the invitation');
  assert.equal((await shared(B)).enabled,false);
  await assert.rejects(()=>B.invoke('initialize_shared_workspace',{copyLocalProjects:true}),/仅管理员/);
  await text(A,'复制本机项目并开启');await click(A,'复制本机项目并开启');await point(A,'.ant-modal-confirm .ant-btn-primary');await onPage(A,'工作总览');await ready(A);
  const copied=(await shared(B)).snapshot;
  assert.equal(copied.revision,1);assert.equal(copied.data.projects[0].name,'管理员本机项目');assert.equal(copied.data.people[0].email,'');
  assert.equal(copied.data.marketOpportunities[0].ownerIds[0],a.data.people[0].id);
  assert.equal(copied.data.marketOpportunities[0].customer,'市场同步样本');
  assert.deepEqual(copied.data.deviceBindings,[]);
  assert.equal(copied.data.people[0].accountEmail,undefined);assert.deepEqual((await local(A)).data,a.data);assert.deepEqual((await local(B)).data,b.data);
  await assert.rejects(()=>A.invoke('initialize_shared_workspace',{copyLocalProjects:false}),/版本/);
  record('administrator initialization shares project and market fields and excludes local account and device metadata');

  await onPage(B,'工作总览');await ready(B);
  assert(await B.evaluate("!document.body.innerText.includes('返回本机工作台')&&!document.body.innerText.includes('打开共享工作台')"));
  assert(!(await B.evaluate('document.body.innerText')).includes('成员本机项目'));
  record('the single workbench starts with setup and automatically opens shared projects after administrator initialization');
  await nav(A,'工作组与网络');await onPage(A,'工作组与网络');
  await click(B,'个人工作','[aria-label="工作总览视图"]');
  await text(B,'选择本人姓名');await click(B,'选择本人姓名','.tm-personal-overview');await onPage(B,'工作组与网络');
  const devicePicker=`[data-sort-row="${memberId}"] .ant-select`;
  const selfPicker='.ant-select:has([aria-label="选择本人姓名"])';
  const personId=copied.data.people[0].id;
  const picked=cdp=>cdp.evaluate(`document.querySelector(${JSON.stringify(devicePicker+' .ant-select-content')})?.textContent`);
  const bindPayload={deviceId:memberId,personId};
  await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:copied.revision,action:'bind_device_person',payload:bindPayload}),/仅管理员/);
  const adminId=(await A.invoke('get_local_device')).device_id;
  await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:copied.revision,action:'claim_device_person',payload:{personId,deviceId:adminId}}),/有效的本人姓名/);
  await until(()=>B.evaluate(`!!document.querySelector(${JSON.stringify(selfPicker)})`),'member self selector');
  await point(B,selfPicker);
  const option=`.ant-select-dropdown:not(.ant-select-dropdown-hidden) small[title="${personId}"]`;
  await until(()=>B.evaluate(`!!document.querySelector(${JSON.stringify(option)})`),'person option');
  for(const [key,code] of [['ArrowDown',40],['Enter',13]]){
    for(const type of ['keyDown','keyUp'])await B.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code});
  }
  await until(async()=>await picked(A)==='验收人员'&&await picked(B)==='验收人员','shared name visible on both clients');
  assert(await B.evaluate(`document.querySelector(${JSON.stringify(devicePicker+' input')}).disabled`));
  const identified=(await shared(B)).snapshot;
  assert.deepEqual(identified.data.deviceBindings,[bindPayload]);
  assert.equal(identified.activities[0].actorDeviceId,memberId);
  assert.equal(identified.activities[0].actorPersonId,null);
  await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:identified.revision,action:'claim_device_person',payload:{personId}}),/已有姓名关联/);
  assert(await A.evaluate(`!document.querySelector(${JSON.stringify(devicePicker+' input')}).disabled`));
  record('a connected member claims their own name from the workgroup selector, and both clients show it');
  await nav(B,'项目管理');await text(B,'管理员本机项目');
  const id=copied.data.projects[0].id;
  const editor=`[data-sort-row="${id}"] [aria-label^="编辑项目名称"]`;
  await point(B,editor,true);await until(()=>B.evaluate("Boolean(document.querySelector('.tt-cell-editor input'))"),'native project editor');
  await input(B,'.tt-cell-editor input','成员提交的项目名称');await point(B,'.tm-title');
  const changed=await until(async()=>{const s=(await shared(A)).snapshot;return s.data.projects[0].name==='成员提交的项目名称'&&s;},'member edit reaches administrator');
  await ready(B);await text(B,'成员提交的项目名称');
  assert.equal(changed.activities[0].actor,'验收人员');
  assert.equal(changed.activities[0].actorDeviceId,memberId);
  assert.equal(changed.activities[0].actorPersonId,personId);
  assert.equal((await B.invoke('get_shared_workspace',{knownRevision:changed.revision})).snapshot,null);
  record('member double-click edits and saves to the administrator, with authenticated device attribution and incremental reads');

  await point(B,editor,true);await input(B,'.tt-cell-editor input','冲突草稿保留');
  await A.invoke('edit_shared_workspace',{revision:changed.revision,action:'save_project',payload:{...changed.data.projects[0],name:'管理员并发修改'}});
  await point(B,'.tm-title');
  await until(async()=> (await B.invoke('read_workspace_sync')).edits.some(edit=>
    edit.own&&edit.issue&&edit.payload.name==='冲突草稿保留'),'conflicting project name retained in the member queue');
  assert.equal((await shared(A)).snapshot.data.projects[0].name,'管理员并发修改');
  await B.evaluate("document.querySelector('.tm-sync-button').click()");
  await until(()=>B.evaluate("document.querySelector('.tm-sync-comparison')?.textContent.includes('冲突草稿保留')"),'member conflict comparison preserves original input');
  await click(B,'撤回我的修改','[data-sync-conflict]');
  await until(()=>B.evaluate("Boolean(document.querySelector('.ant-modal-confirm'))"),'withdrawal confirmation');
  await point(B,'.ant-modal-confirm .ant-btn-primary');
  await until(async()=> !(await B.invoke('read_workspace_sync')).edits.some(edit=>edit.own&&edit.issue),'team value settles the conflicting edit');
  await point(B,'.ant-modal-close');
  await text(B,'管理员并发修改');
  assert.deepEqual((await local(B)).data,b.data);
  record('concurrent revision conflict retains the original member edit and withdrawal preserves the team value');

  const beforeRename=(await shared(A)).snapshot.revision;
  await nav(A,'人员管理');await waitForRevision(A,beforeRename);await text(A,'验收人员');
  await point(A,'[aria-label="编辑人员姓名：验收人员"]',true);
  await input(A,'.tt-cell-editor input','验收工程师');await point(A,'.tm-title');
  await until(async()=>(await shared(B)).snapshot.data.people[0].name==='验收工程师','canonical rename');
  await ready(A);
  await nav(B,'活动记录');await onPage(B,'活动记录');
  await input(B,'input[placeholder="搜索活动内容"]','验收工程师');
  await text(B,'成员提交的项目名称');
  assert(await B.evaluate(`!document.querySelector('.tm-list').innerText.includes(${JSON.stringify(memberId)})`));
  await nav(B,'工作组与网络');await until(async()=>await picked(B)==='验收工程师','renamed member');
  record('inline personnel rename propagates to another client, and activity search uses the person name');

  const latest=(await shared(B)).snapshot;
  const large=await B.invoke('edit_shared_workspace',{revision:latest.revision,action:'save_procurement',payload:{
    projectId:id,title:'长采购流程',description:'',ownerId:'',supplier:'',amount:0,dueDate:'',status:'active',
    steps:Array.from({length:30},(_,i)=>({name:`节点 ${i+1}`,ownerId:'',status:'pending',dueDate:'',note:'备注'.repeat(1000)}))
  }});
  assert.equal(large.data.procurements[0].steps.length,30);
  assert.equal(large.data.procurements[0].steps[29].note.length,2000);
  record('approved members can submit a large valid Chinese procurement workflow across IPv6');

  await nav(A,'市场开发');await text(A,'市场同步样本');
  await nav(B,'市场开发');await text(B,'市场同步样本');
  // The preceding direct IPC mutation updates SQLite but not the client component's draft revision.
  await waitForRevision(B,large.revision);
  assert(!(await B.evaluate('document.body.innerText')).includes('导入本机市场资料'));
  assert(!(await A.evaluate('document.body.innerText')).includes('导入本机市场资料'));
  await assert.rejects(()=>B.invoke('import_local_market',{revision:large.revision}),/仅管理员/);
  await point(B,'[aria-label="市场同步样本的重要性：3星"] button[aria-label="5星"]');
  const rated=await until(async()=>{
    const current=(await shared(A)).snapshot;
    return current.data.marketOpportunities[0].importance===5&&current;
  },'direct market rating reaches administrator');
  assert.equal(rated.revision,large.revision+1);
  assert.equal(rated.data.marketOpportunities[0].requirement,marketInput.requirement);
  await waitForRevision(B,rated.revision);
  await point(B,'[aria-label="市场同步样本的重要性：5星"] button[aria-label="5星"]');
  assert.equal((await shared(A)).snapshot.revision,rated.revision);
  assert(await B.evaluate(`!document.querySelector('.market-cell-editor')`));
  await click(B,'添加市场信息','.tt-toolbar');
  await point(B,'[aria-label="新市场重要性：3星"] button[aria-label="2星"]');
  assert(await B.evaluate(`!!document.querySelector('[aria-label="新市场重要性：2星"] button[aria-pressed=true]')`));
  await B.evaluate(`document.querySelector('[aria-label="新市场需求方"]').focus()`);
  await B.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until(()=>B.evaluate(`!document.querySelector('.tt-draft-row')`),'market draft canceled');
  record('market stars save immediately once, creation uses the same control, and the old import entry is absent');
  await point(B,'[aria-label="编辑市场当前状态：市场同步样本"]',true);
  await until(()=>B.evaluate("Boolean(document.querySelector('.market-cell-editor textarea'))"),'market editor');
  await input(B,'.market-cell-editor textarea','成员已完成对接');await point(B,'.tm-title');
  await text(A,'成员已完成对接');
  const edited=(await shared(A)).snapshot, marketId=edited.data.marketOpportunities[0].id;
  assert.equal(edited.data.marketOpportunities[0].status,'成员已完成对接');
  const oldAdmin=await local(A);
  const ownerLocal=await A.invoke('mutate_workspace',{revision:oldAdmin.revision,action:'save_person',payload:{name:'补录负责人',role:'工程',department:'测试',email:'local-only@example.test',active:true}});
  const localOwner=ownerLocal.data.people.at(-1).id;
  const adminLocal=await A.invoke('mutate_workspace',{revision:ownerLocal.revision,action:'save_market',payload:{...marketInput,customer:'升级前待同步的旧市场记录',ownerIds:[localOwner]}});
  await assert.rejects(()=>A.invoke('import_local_market',{revision:large.revision}),/版本/);
  const imported=await A.invoke('import_local_market',{revision:edited.revision});
  assert.equal(imported.added,1);assert.equal(imported.skipped,1);
  await text(B,'升级前待同步的旧市场记录');
  const afterImport=(await shared(B)).snapshot;
  assert.equal(afterImport.data.marketOpportunities.find(x=>x.id===marketId).status,'成员已完成对接');
  assert.equal(afterImport.data.people.find(x=>x.id===localOwner).email,'');
  assert.equal(afterImport.data.marketOpportunities.at(-1).ownerIds[0],localOwner);
  const repeated=await A.invoke('import_local_market',{revision:afterImport.revision});
  assert.equal(repeated.added,0);assert.equal(repeated.skipped,2);assert.equal(repeated.snapshot.revision,afterImport.revision);
  assert.deepEqual((await local(A)).data,adminLocal.data);assert.deepEqual((await local(B)).data,b.data);
  record('member inline market edits sync across clients and the compatibility command preserves existing records');

  const olderId=afterImport.data.marketOpportunities.at(-1).id;
  const reordered=await B.invoke('edit_shared_workspace',{revision:afterImport.revision,action:'reorder_rows',payload:{kind:'marketOpportunities',id:olderId,targetId:marketId,placement:'before'}});
  assert.equal(reordered.data.marketOpportunities[0].id,olderId);
  const deleted=await B.invoke('edit_shared_workspace',{revision:reordered.revision,action:'delete_market',payload:{id:olderId}});
  assert((await shared(A)).snapshot.data.marketOpportunities[0].deletedAt);
  const restored=await B.invoke('edit_shared_workspace',{revision:deleted.revision,action:'restore_market',payload:{id:olderId}});
  assert.equal(restored.data.marketOpportunities[0].deletedAt,undefined);
  record('shared market ordering, deletion and recovery use the same authoritative revision stream');

  await waitForRevision(B,restored.revision);
  assert.deepEqual(await marketOrder(B),[olderId,marketId]);
  const moreMarket='[aria-label="更多市场操作：市场同步样本"]';
  await point(B,moreMarket);await click(B,'置顶','.tt-context-menu');
  for(const cdp of [B,A]){
    await until(async()=>await marketPin(cdp)===marketId,'pinned row visible on both devices');
    assert.deepEqual(await marketOrder(cdp),[marketId,olderId]);
  }
  const pinned=(await shared(A)).snapshot;
  assert.equal(pinned.revision,restored.revision+1);
  assert.deepEqual(pinned.data.marketOpportunities.map(item=>item.id),[olderId,marketId]);
  await point(B,moreMarket);await click(B,'取消置顶','.tt-context-menu');
  for(const cdp of [B,A]){
    await until(async()=>!await marketPin(cdp),'cleared pin visible on both devices');
    assert.deepEqual(await marketOrder(cdp),[olderId,marketId]);
  }
  // The same ordering handler is used for keyboard and pointer moves.
  await B.evaluate(`document.querySelector('[data-sort-row="${olderId}"] .tm-row-handle').focus()`);
  for(const type of ['keyDown','keyUp'])await B.send('Input.dispatchKeyEvent',{type,key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40,modifiers:1});
  await until(async()=>(await marketOrder(A))[0]===marketId&&(await marketOrder(B))[0]===marketId,'ordinary market order is still editable');
  await ready(B);
  await B.evaluate(`document.querySelector('[data-sort-row="${olderId}"] .tm-row-handle').focus()`);
  for(const type of ['keyDown','keyUp'])await B.send('Input.dispatchKeyEvent',{type,key:'ArrowUp',code:'ArrowUp',windowsVirtualKeyCode:38,modifiers:1});
  await until(async()=>(await marketOrder(A))[0]===olderId&&(await marketOrder(B))[0]===olderId,'ordinary market order restored');
  await ready(B);
  await point(B,moreMarket);await click(B,'置顶','.tt-context-menu');
  await until(async()=>await marketPin(A)===marketId,'pin restored for restart check');
  record('market pin and unpin from the row menu propagate to both clients and preserve ordinary table order');

  await nav(A,'工作组与网络');await onPage(A,'工作组与网络');
  await nav(B,'工作组与网络');await onPage(B,'工作组与网络');
  for(const cdp of [A,B])assert(await cdp.evaluate(`!Array.from(document.querySelectorAll('.workgroup-page .ant-card-head-title')).some(e=>['共享项目工作台','客户端更新'].includes(e.textContent.trim()))&&!document.querySelector('.workgroup-page').innerText.includes('复制本机项目并开启')`));
  let digest=putPackage(admin.dir,{seed:82});
  await assert.rejects(()=>B.invoke('check_group_update'),/签名/);
  putPackage(admin.dir,{version:'0.1.9'});assert.equal(await B.invoke('check_group_update'),null);
  digest=putPackage(admin.dir,{changed:true});
  await assert.rejects(()=>B.invoke('download_group_update',{digest}),/内容校验/);
  const otaCache=path.join(member.dir,'ota-cache');
  assert.equal((fs.existsSync(otaCache)?fs.readdirSync(otaCache):[]).filter(name=>name.endsWith('.exe')).length,0);
  digest=putPackage(admin.dir);
  await point(A,'header [aria-label="软件更新"]');await text(A,'打开发布目录');await point(A,'.ant-modal-close');
  await point(B,'header [aria-label="软件更新"]');await text(B,'检查客户端更新');
  await click(B,'检查客户端更新');await text(B,`可更新到 ${updateVersion}`);
  await assert.rejects(()=>B.invoke('install_group_update',{digest}),/先下载/);
  await click(B,'下载更新');await text(B,'下载完成');
  const [installer]=fs.readdirSync(path.join(member.dir,'ota-cache')).filter(name=>name.endsWith('.exe'));
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(member.dir,'ota-cache',installer))).digest('hex'),digest);
  await point(B,'.ant-modal-close');
  await until(()=>B.evaluate(`!document.querySelector('.ant-modal')?.getClientRects().length`),'update dialog closed');
  await point(B,'header [aria-label="软件更新"]');await text(B,'确认安装');
  assert(!(await B.evaluate(`document.querySelector('.ant-modal').innerText.includes('下载更新')`)));
  await click(B,'确认安装');
  assert(await B.evaluate("['.tm-sidebar','.tm-top','.tm-content'].every(selector=>document.querySelector(selector).inert)"));
  await point(B,'.ant-modal-confirm .ant-btn-default');
  await until(()=>B.evaluate("!document.querySelector('.tm-content').inert"),'cancel restores page interaction');
  await click(B,'确认安装');await point(B,'.ant-modal-confirm .ant-btn-primary');await text(B,'验收模式已验证安装门控');
  assert(await B.evaluate("!document.querySelector('.tm-content').inert"));
  record('signed multi-chunk OTA reaches the member, refuses an unknown signer, rollback and tampering, and requires confirmation');

  const committed=(await shared(A)).snapshot;
  const {group_id:groupId}=await B.invoke('get_workgroup_status');
  await until(async()=>(await B.invoke('offline_workspace',{sync:false})).snapshot?.revision===committed.revision,'member has the last shared revision');
  await close(admin);admin=null;
  await assert.rejects(()=>shared(B),/workgroup_timeout|工作组/);
  assert.deepEqual((await local(B)).data,b.data);
  const memberDatabase=path.join(member.dir,'teammanager.db');
  await close(member);member=null;
  // Recreate an older client cache inside the fixture while the real member process is closed.
  const db=new DatabaseSync(memberDatabase);
  try{
    const key=[groupId,'offline_workspace'];
    const cached=JSON.parse(db.prepare('SELECT data FROM collaboration_local WHERE group_id=? AND kind=?').get(...key).data);
    assert.equal(cached.base.revision,committed.revision);
    delete cached.base.marketPin;
    delete cached.base.revisionAt;
    delete cached.base.dailyRevision;
    assert.equal(db.prepare('UPDATE collaboration_local SET data=? WHERE group_id=? AND kind=?').run(JSON.stringify(cached),...key).changes,1);
  }finally{db.close();}
  member=await start('B',22988,{},'overview');B=member.cdp;
  await onPage(B,'工作总览');
  await until(()=>B.evaluate("document.querySelector('.tm-sync-button')?.dataset.syncTone==='pending'"),'member shows a cached workspace while administrator is offline');
  assert(await B.evaluate("![...document.querySelectorAll('.tm-nav-link')].find(e=>e.innerText.includes('项目管理')).disabled"));
  assert(!(await B.evaluate('document.body.innerText')).includes('成员本机项目'));
  admin=await start('A',22987,{},'overview');A=admin.cdp;
  await onPage(A,'工作总览');await onPage(B,'工作总览');
  assert.deepEqual((await shared(A)).snapshot,committed);
  assert.equal(committed.data.marketOpportunities.find(item=>item.id===marketId).pinned,true);
  await nav(A,'市场开发');
  await until(async()=>await marketPin(A)===marketId,'market pin survives administrator restart');
  assert.deepEqual(await marketOrder(A),[marketId,olderId]);
  await until(async()=>{const s=await B.invoke('get_workgroup_status');return s.devices.some(d=>d.role==='admin'&&d.connected);},'reconnection');
  await until(async()=>{
    const {snapshot}=await B.invoke('offline_workspace',{sync:false});
    return snapshot?.revision===committed.revision&&snapshot.marketPin&&snapshot.revisionAt===committed.revisionAt
      &&snapshot.dailyRevision?.date===committed.dailyRevision.date&&snapshot.dailyRevision?.sequence===committed.dailyRevision.sequence;
  },'same-revision upgraded metadata fills the member cache');
  record('an upgraded member refreshes older cached version metadata without changing the shared data revision');
  await A.invoke('revoke_workgroup_device',{deviceId:memberId});
  await assert.rejects(()=>shared(B));
  await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:committed.revision,action:'save_project',payload:project('撤销后不得写入','DENIED')}));
  await assert.rejects(()=>B.invoke('check_group_update'));
  assert.deepEqual((await shared(A)).snapshot,committed);
  record('offline access fails closed, administrator restart retains shared data, and revoked peers cannot read, edit or fetch updates');
  await close(member);member=null;await close(admin);admin=null;
}catch(e){console.error(e);process.exitCode=1;results.push({name:'acceptance failure',passed:false,error:String(e)});for(const [i,c] of clients.entries())await c.screenshot('failure-'+i).catch(()=>{});}
finally{for(const app of [member,admin])if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());for(const c of clients)c.ws.close();for(const p of children)if(p.exitCode===null)p.kill();fs.writeFileSync(path.join(runDir,'collaboration-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,runDir,productionDataTouched:false,ipv6:'::1',installerExecuted:false},null,2));console.log('Evidence: '+runDir);}})();
