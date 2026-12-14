const {start,close,children,clients,click,input,runDir,until,assert,delay,binarySha256}=require('./desktop-acceptance-harness.cjs');
let app;
(async()=>{
  app=await start('audit',20489);
  const c=app.cdp;
  const wait=(expr,label)=>until(()=>c.evaluate(expr),label,5500);
  const go=async name=>{
    const el="[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==="+JSON.stringify(name)+").closest('button')";
    await wait("!"+el+".disabled",name);await c.evaluate(el+".click()");await delay(350);
  };
  const key=async(k,v)=>{for(const type of ['keyDown','keyUp'])await c.send('Input.dispatchKeyEvent',{type,key:k,code:k,windowsVirtualKeyCode:v});await delay(250)};
  const press=async (sel,n=1)=>{
    const pos=await c.evaluate("(()=>{const e=document.querySelector("+JSON.stringify(sel)+");if(!e)throw Error('Missing '+ "+JSON.stringify(sel)+");e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
    await c.send('Input.dispatchMouseEvent',{...pos,type:'mouseMoved'});
    for(let i=1;i<=n;i++)for(const type of ['mousePressed','mouseReleased'])await c.send('Input.dispatchMouseEvent',{...pos,type,button:'left',clickCount:i});
    await delay(370)
  };
  const db=async()=> (await c.invoke('get_shared_workspace')).snapshot;
  console.log(runDir,binarySha256);
  assert.equal((await c.invoke('get_app_info')).version,'0.2.44-beta5');
  await c.invoke('create_workgroup',{name:'表格检查',port:48689});
  let snapshot=await c.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{snapshot=await c.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});};
  const user={name:'测试员',role:'研发',department:'测试',email:'',active:true};
  await edit('save_person',user);
  const ownerId=snapshot.data.people[0].id;
  await edit('bind_device_person',{deviceId:(await c.invoke('get_local_device')).device_id,personId:ownerId});
  await edit('save_project',{name:'交互测试',code:'QA',ownerId,memberIds:[],description:'',status:'active',priority:'medium',startDate:'',dueDate:'',budget:123.45});
  const projectId=snapshot.data.projects[0].id;
  await edit('save_procurement',{projectId,title:'采购样例',description:'',ownerId,supplier:'',amount:789.25,dueDate:'',status:'active',steps:[{name:'申请',ownerId,status:'pending',dueDate:'',note:''}]});
  await c.send('Emulation.setDeviceMetricsOverride',{width:880,height:720,deviceScaleFactor:1,mobile:false});
  await edit('change_table_column',{table:'projects',change:{operation:'save',config:{title:'备注测试',kind:'text'}}});
  const task=(title,done)=>({title,projectId,ownerId,description:'',startDate:'',dueDate:'',collaboratorIds:[],status:done?'done':'in_progress',priority:'medium',progress:done?100:20,milestone:false,dependencyIds:[]});
  await edit('save_task',task('已完成',true));await edit('save_task',task('进行中',false));
  await go('项目管理');
  await wait("document.body.innerText.includes('交互测试')",'loaded');
  console.log('toolbar',await c.evaluate("(()=>{let h=document.querySelector('.tm-table-tools-row'),b=h.querySelector('.tm-table-tools button'),a=h.querySelector('.tm-button.primary'),s=h.querySelector('.tm-search input');return [b.offsetHeight,a.offsetHeight,getComputedStyle(b).backgroundColor,getComputedStyle(a).backgroundColor,b.getBoundingClientRect().top-s.getBoundingClientRect().top,document.documentElement.scrollWidth,innerWidth]})()"));

  await c.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  const ctrl=async k=>{for(const type of ['keyDown','keyUp'])await c.send('Input.dispatchKeyEvent',{type,modifiers:2,key:k,code:'Key'+k.toUpperCase(),windowsVirtualKeyCode:k.toUpperCase().charCodeAt(0)});await delay(500)};
  const field='.tt-cell-editor input[inputmode=decimal]';
  await wait("!!document.querySelector('[aria-label^=编辑备注测试]')",'custom ready');

  await press('[aria-label^=编辑项目名称]');
  const focus=()=>c.evaluate("document.activeElement.getAttribute('aria-label')");
  await key('ArrowRight',39);console.log('arrow',await focus());assert.match(await focus(),/^编辑项目编号/);
  await key('ArrowLeft',37);assert.match(await focus(),/^编辑项目名称/);
  await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'X',code:'KeyX',text:'X',windowsVirtualKeyCode:88});
  await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'X',code:'KeyX',windowsVirtualKeyCode:88});
  await delay(500);assert.equal(await c.evaluate('document.activeElement.value'),'X');
  await key('Escape',27);
  assert.equal((await db()).data.projects[0].name,'交互测试');
  console.log('PASS arrows, text replacement and Esc');
  await press('[aria-label^=编辑项目编号]',2);await input(c,'input[aria-label=项目编号]','QA2');
  await key('Tab',9);
  await until(async()=> (await db()).data.projects[0].code==='QA2','Tab saved');
  console.log('Tab target',await focus());
  assert.match(await focus(),/^编辑/);
  await press('[aria-label^=编辑项目名称]',2);
  await input(c,'input[aria-label=项目名称]','输入法测试');
  await c.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true,keyCode:229}))");
  await delay(250);
  assert.equal((await db()).data.projects[0].name,'交互测试');
  await key('Escape',27);
  console.log('PASS composition event does not submit');
  await close(app);
})().catch(async e=>{console.error(e);process.exitCode=1;await app?.cdp.screenshot('step').catch(()=>{});}).finally(()=>{for(const c of clients)c.ws.close();for(const p of children)if(p.exitCode===null)p.kill()});
