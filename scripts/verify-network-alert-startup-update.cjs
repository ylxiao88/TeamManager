// Real WebView2 and direct IPv6 in isolated desktop profiles.
const {fs,path,assert,root,runDir,binarySha256,children,clients,results,record,delay,start,click,close,until}=require('./desktop-acceptance-harness.cjs');
const {createHash,createPrivateKey,sign}=require('node:crypto');

const {version}=JSON.parse(fs.readFileSync(path.join(root,'apps/desktop/src-tauri/tauri.conf.json'),'utf8'));
const [major,minor,patch]=version.split('-')[0].split('.').map(Number);
const older=`${major}.${minor}.${patch-1}`;
const newer=`${major}.${minor}.${patch+1}`;
const status=cdp=>cdp.invoke('get_workgroup_status');
const connected=async cdp=>(await status(cdp)).devices.some(device=>device.role==='admin'&&device.connected&&!device.revoked);
const errorAlert='.workgroup-page [aria-label="关闭错误提示"]';
const updateAlert='.tm-status-banner:has([aria-label="关闭更新提示"])';
const visible=(cdp,selector)=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`);
const shows=(cdp,selector,text)=>cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText.includes(${JSON.stringify(text)})`);

function publishFixture(directory,updateVersion) {
  const payload=Buffer.from('isolated update acceptance fixture');
  const digest=createHash('sha256').update(payload).digest('hex');
  const platform='windows-x86_64';
  const key=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.alloc(32,81)]),format:'der',type:'pkcs8'});
  const signature=[...sign(null,Buffer.from(['teammanager/nsis-release/1',updateVersion,platform,payload.length,digest].join('\n')),key)];
  const manifest=Buffer.from(JSON.stringify({version:updateVersion,platform,size:payload.length,digest,signature}));
  const length=Buffer.alloc(4);
  length.writeUInt32BE(manifest.length);
  const folder=path.join(directory,'ota-publish');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'release.tmupdate'),Buffer.concat([length,manifest,payload]));
  return digest;
}

(async()=>{
  let admin,member;
  try {
    admin=await start('A',22990);
    member=await start('B',22991);
    const A=admin.cdp;
    let B=member.cdp;
    await A.invoke('create_workgroup',{name:'启动更新验收组',port:50990});
    const invitation=await A.invoke('get_workgroup_invitation');
    await assert.rejects(()=>B.invoke('join_workgroup',{key:'invalid-invitation',port:50991}));
    const firstError=(await status(B)).last_error;
    assert(firstError);
    await until(()=>shows(B,'.workgroup-page .ant-alert-warning','最近一次连接错误'),'first connection error');
    await until(()=>visible(B,errorAlert),'dismiss error control');
    await B.evaluate(`document.querySelector(${JSON.stringify(errorAlert)}).click()`);
    await until(async()=>!await visible(B,errorAlert),'connection error dismissed');
    await click(B,'刷新状态','.workgroup-page');
    await delay(3300);
    assert.equal((await status(B)).last_error,firstError,'close keeps the diagnostic data');
    assert.equal(await visible(B,errorAlert),false,'the same error stays hidden after manual and automatic refreshes');
    await assert.rejects(()=>B.invoke('join_workgroup',{name:'不同的组名',key:invitation.key,port:50991}));
    assert.notEqual((await status(B)).last_error,firstError);
    await until(()=>visible(B,errorAlert),'a different error remains visible');
    record('workgroup errors can be dismissed, unchanged polling does not reopen them, and a different error is shown');

    publishFixture(admin.dir,older);
    await B.invoke('join_workgroup',{key:invitation.key,port:50991});
    await until(()=>connected(B),'member connects while an older signed package is published');
    assert.equal(await B.invoke('check_group_update'),null);
    await until(()=>visible(B,'header [aria-label="软件更新"]'),'member toolbar active');
    assert.equal(await visible(B,updateAlert),false);
    await close(member);
    await A.invoke('stop_workgroup');
    const digest=publishFixture(admin.dir,newer);
    member=await start('B',22992,{},'workgroup',false,undefined,member.dir);
    B=member.cdp;
    assert.equal(await connected(B),false);
    assert.equal(await visible(B,updateAlert),false);
    await A.invoke('start_workgroup');
    await until(()=>connected(B),'automatic reconnection to administrator',30000);
    await until(()=>shows(B,updateAlert,newer),'workgroup page shows the newer version without a manual check',15000);
    assert.equal(await visible(B,'.ant-modal'),false,'automatically checking does not open a dialog');
    assert.equal(fs.existsSync(path.join(member.dir,'ota-cache')),false,'automatic check does not download');
    await B.screenshot('startup-update-banner');
    await click(B,'查看更新',updateAlert);
    await until(()=>shows(B,'.ant-modal',`可更新到 ${newer}`),'update dialog uses the detected offer');
    await assert.rejects(()=>B.invoke('install_group_update',{digest}),/先下载/);
    await click(B,'下载更新','.ant-modal');
    await until(()=>shows(B,'.ant-modal','确认安装'),'download verifies the signed offer and awaits confirmation');
    await B.evaluate("document.querySelector('.ant-modal-close').click()");
    await until(async()=>!await visible(B,'.ant-modal'),'dialog closed');
    await B.evaluate("document.querySelector('[aria-label=关闭更新提示]').click()");
    await until(async()=>!await visible(B,updateAlert),'update banner dismissed');
    await B.evaluate("document.querySelector('header [aria-label=软件更新]').click()");
    await click(B,'检查客户端更新','.ant-modal');
    await until(()=>shows(B,'.ant-modal',`可更新到 ${newer}`),'manual check still works');
    assert.equal(await visible(B,updateAlert),false);
    record('member startup checks after connecting, announces a newer signed version on the workgroup page and waits for explicit download and installation');

    await close(member);
    await close(admin);
    fs.writeFileSync(path.join(runDir,'network-alert-startup-update-results.json'),JSON.stringify({passed:true,binarySha256,productionDataTouched:false,results},null,2));
    console.log('Evidence: '+runDir);
  } catch(error) {
    console.error(error);
    console.error('Evidence: '+runDir);
    process.exitCode=1;
  } finally {
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
  }
})();
