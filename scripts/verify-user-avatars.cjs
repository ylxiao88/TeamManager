// Actual packaged WebView2, local avatar preferences and isolated app directories.
const {fs,path,assert,root,runDir,binarySha256,children,clients,results,record,start,close,until,click,delay}=require('./desktop-acceptance-harness.cjs');
const open=cdp=>cdp.evaluate(`document.querySelector('.tm-sidebar [aria-label="选择头像"]').click()`);
const sidebarAvatar=cdp=>cdp.evaluate(`document.querySelector('.tm-sidebar .tm-user-avatar img')?.alt||document.querySelector('.tm-sidebar .tm-avatar-initial')?.textContent`);
const select=(cdp,id)=>cdp.evaluate(`document.querySelector('.ant-modal input[value=${JSON.stringify(id)}]').click()`);
const noDialog=cdp=>until(()=>cdp.evaluate(`![...document.querySelectorAll('.ant-modal')].some(e=>e.getClientRects().length)`),'avatar dialog closed');

(async()=>{let app,b;try{
  app=await start('A',20911);let c=app.cdp;
  const initial=await c.invoke('get_workspace');
  await until(()=>c.evaluate(`!!document.querySelector('.tm-sidebar [aria-label="选择头像"]:enabled')`),'avatar entry ready');
  assert.equal(await sidebarAvatar(c),'本');
  await open(c);
  await until(()=>c.evaluate(`document.querySelectorAll('.ant-modal input[type="radio"]').length===20`),'twenty avatar choices');
  await until(()=>c.evaluate(`[...document.querySelectorAll('.tm-avatar-choice img')].every(img=>img.complete&&img.naturalWidth===384)`),'twenty bundled images load');
  const ids=await c.evaluate(`[...document.querySelectorAll('.tm-avatar-choice input')].map(e=>e.value)`);
  assert.equal(new Set(ids).size,20);
  assert(ids.includes('one-eyed-dumpling')&&ids.includes('three-eyed-fuzz')&&ids.includes('squishy-slime')&&ids.includes('horned-bean'));
  await delay(400);
  assert(await c.evaluate(`document.querySelector('.tm-avatar-grid').scrollHeight<=document.querySelector('.tm-avatar-grid').clientHeight+1`),'all choices visible at desktop size');
  await c.screenshot('user-avatar-picker');
  record('20 bundled avatars, including 4 monsters, load in the real offline desktop picker');

  await select(c,'three-eyed-fuzz');await click(c,'取消','.ant-modal');await noDialog(c);
  assert.equal(await sidebarAvatar(c),'本');
  await open(c);
  assert(await c.evaluate(`!document.querySelector('.tm-avatar-choice input:checked')&&document.querySelector('.tm-avatar-upload .tm-avatar-initial')?.textContent==='本'&&document.querySelector('.ant-modal .ant-btn-primary').disabled`));
  await select(c,'one-eyed-dumpling');await click(c,'保存头像','.ant-modal');await noDialog(c);
  await until(async()=>await sidebarAvatar(c)==='独眼团子','sidebar avatar updates');
  assert(await c.evaluate(`!document.querySelector('.tm-top .tm-user-avatar')`));
  assert.deepEqual(await c.invoke('get_workspace'),initial,'Avatar preference must not change business snapshot');
  record('cancel discards the draft; save updates the sidebar avatar without mutating local business data');

  await close(app);app=await start('A',20911);c=app.cdp;
  await until(async()=>await sidebarAvatar(c)==='独眼团子','avatar survives real application restart');
  b=await start('B',20912);assert.equal(await sidebarAvatar(b.cdp),'本');await close(b);b=null;
  record('saved choice survives process restart and stays separate from another device profile');

  await open(c);await select(c,'squishy-slime');
  await c.evaluate(`window.__avatarSetItem=Storage.prototype.setItem;Storage.prototype.setItem=function(){throw new DOMException('test quota','QuotaExceededError')}`);
  try {
    await click(c,'保存头像','.ant-modal');
    await until(()=>c.evaluate(`document.querySelector('.ant-modal [role="alert"]')?.textContent.includes('未能保存')`),'storage failure feedback');
    assert.equal(await c.evaluate(`document.querySelector('.tm-avatar-choice input:checked').value`),'squishy-slime');
    assert.equal(await sidebarAvatar(c),'独眼团子');
  } finally {await c.evaluate(`Storage.prototype.setItem=window.__avatarSetItem;delete window.__avatarSetItem`);}
  await click(c,'保存头像','.ant-modal');await noDialog(c);
  assert.equal(await sidebarAvatar(c),'软泥怪');
  record('injected storage failure preserves draft and existing avatar; retry saves successfully');

  await open(c);await c.send('Emulation.setDeviceMetricsOverride',{width:600,height:800,deviceScaleFactor:1,mobile:false});
  await until(()=>c.evaluate(`innerWidth===600`),'narrow viewport');
  assert(await c.evaluate(`document.querySelector('.tm-avatar-grid').scrollWidth<=document.querySelector('.tm-avatar-grid').clientWidth+1`));
  await c.evaluate(`document.querySelector('.tm-avatar-choice input:checked').focus()`);
  for(const type of ['keyDown','keyUp'])await c.send('Input.dispatchKeyEvent',{type,key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await until(()=>c.evaluate(`document.querySelector('.tm-avatar-choice input:checked').value==='horned-bean'`),'native radio keyboard navigation');
  await delay(400);
  await c.screenshot('user-avatar-picker-narrow');
  await click(c,'取消','.ant-modal');await noDialog(c);
  record('600px picker has no horizontal overflow and supports native keyboard radio selection');

  await c.send('Emulation.clearDeviceMetricsOverride');
  assert(!(await c.evaluate(`document.querySelector('.tm-avatar-person').textContent`)).includes('更换头像'));
  const setUpload=async file=>{
    const doc=await c.send('DOM.getDocument');
    const {nodeId}=await c.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'.ant-modal input[type=file]'});
    await c.send('DOM.setFileInputFiles',{nodeId,files:[file]});
  };
  await open(c);
  const invalid=path.join(runDir,'not-image.png');
  fs.writeFileSync(invalid,'not an image');
  await setUpload(invalid);
  await until(()=>c.evaluate(`document.querySelector('.ant-modal [role=alert]')?.textContent.includes('无法读取图片')`),'reject invalid image');
  const largeHeader=Buffer.alloc(45);
  Buffer.from('89504e470d0a1a0a0000000d49484452','hex').copy(largeHeader);
  largeHeader.writeUInt32BE(8192,16);
  largeHeader.writeUInt32BE(8192,20);
  largeHeader.write('IDAT',37,'ascii');
  const pixelBomb=path.join(runDir,'oversize-dimensions.png');
  fs.writeFileSync(pixelBomb,largeHeader);
  await setUpload(pixelBomb);
  await until(()=>c.evaluate(`document.querySelector('.ant-modal [role=alert]')?.textContent.includes('6400')`),'dimension gate before decode');
  for(const format of ['png','jpeg','webp']){
    const file=path.join(runDir,'source-avatar.'+format);
    if(format==='webp')fs.copyFileSync(path.join(root,'apps/desktop/src/assets/user-avatars/sleepy-frog.webp'),file);
    else{
      const sample=await c.evaluate(`(()=>{
        const canvas=document.createElement('canvas');canvas.width=164;canvas.height=108;
        const paint=canvas.getContext('2d');paint.fillStyle=${JSON.stringify(format==='png'?'#8cb7cc':'#f49a43')};paint.fillRect(0,0,164,108);
        return canvas.toDataURL('image/${format}').split(',')[1];
      })()`);
      fs.writeFileSync(file,Buffer.from(sample,'base64'));
    }
    const previousSource=await c.evaluate(`document.querySelector('.tm-avatar-upload img').src`);
    await setUpload(file);
    await until(()=>c.evaluate(`(()=>{
      const preview=document.querySelector('.tm-avatar-upload img');
      return preview.src!==${JSON.stringify(previousSource)}&&preview.src.startsWith('data:image/jpeg;base64,')&&preview.naturalWidth===96&&preview.naturalHeight===96;
    })()`),format+' custom avatar preview');
  }
  await click(c,'保存头像','.ant-modal');await noDialog(c);
  assert.equal(await sidebarAvatar(c),'上传的头像');
  await close(app);app=await start('A',20911);c=app.cdp;
  await until(async()=>await sidebarAvatar(c)==='上传的头像','custom avatar persists through restart');
  record('PNG, JPEG and WebP upload as a small square preview, invalid and oversized images are rejected, and the saved upload survives restart');

  const key=await c.evaluate(`Object.keys(localStorage).find(k=>k.startsWith('teammanager:user-avatar:v1:'))`);
  assert(key);
  await c.evaluate(`localStorage.setItem(${JSON.stringify(key)},'https://invalid.example/avatar.png');localStorage.removeItem(${JSON.stringify(key+':pending')})`);
  await close(app);app=await start('A',20911);c=app.cdp;
  await until(async()=>await sidebarAvatar(c)==='本','unknown saved ID safely falls back to the name initial');
  assert(await c.evaluate(`[...document.querySelectorAll('.tm-user-avatar img')].every(e=>!e.src.includes('invalid.example'))`));
  await c.evaluate(`localStorage.removeItem(${JSON.stringify(key)})`);
  record('unknown saved value falls back to the name initial and cannot supply an external URL');
  await close(app);app=null;
  console.log('Evidence: '+runDir);
}catch(e){console.error(e);results.push({name:'avatar acceptance failure',passed:false,error:e.stack});process.exitCode=1;}
finally{for(const client of clients)client.ws.close();for(const child of children)if(child.exitCode===null)child.kill();fs.writeFileSync(path.join(runDir,'results.json'),JSON.stringify({date:new Date().toISOString(),binarySha256,testOnly:true,results},null,2));}})();
