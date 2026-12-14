const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {fs,path,assert,root,runDir,binarySha256,children,clients,results,record,start,close,until,click,input,waitForRevision}=require('./desktop-acceptance-harness.cjs');

const q=JSON.stringify,dialog='.dispatch-panel';
const preview=process.env.TM_PREVIEW_EXPECTED_VERSION||'0.2.37-beta.9';
const currentPreview=preview.startsWith('0.2.49-');
const completePreview=currentPreview||preview==='0.2.37-beta.23';
const exactInsertPreview=currentPreview||['0.2.37-beta.26','0.2.37-beta.27','0.2.37-beta.28'].includes(preview);
const menuPreview=exactInsertPreview||preview==='0.2.37-beta.25';
const rowActionsPreview=menuPreview||preview==='0.2.37-beta.24';
const flatDispatch=rowActionsPreview||completePreview||preview==='0.2.37-beta.22';
const elapsedPreview=flatDispatch||preview==='0.2.37-beta.21';
const archivePreview=elapsedPreview||['0.2.37-beta.19','0.2.37-beta.20'].includes(preview);
const inlineWorkflow=!currentPreview&&(archivePreview||preview==='0.2.37-beta.18');
const headingInsertPreview=currentPreview||inlineWorkflow||preview==='0.2.37-beta.17';
const plainDispatchGoal=currentPreview||headingInsertPreview||preview==='0.2.37-beta.16';
const sharedAddRow=currentPreview||plainDispatchGoal||preview==='0.2.37-beta.15';
const inlineCreate=currentPreview||sharedAddRow||['0.2.37-beta.13','0.2.37-beta.14'].includes(preview);
const mixedExecution=currentPreview||inlineCreate||preview==='0.2.37-beta.12';
const executionColumn=currentPreview||mixedExecution||preview==='0.2.37-beta.11';
const inlineList=currentPreview||executionColumn||preview==='0.2.37-beta.10';
const workflowToggle=currentPreview?'.dispatch-stage':elapsedPreview?'.dispatch-expand':'.dispatch-stage';
const text=(cdp,selector,expected)=>until(()=>cdp.evaluate(`document.querySelector(${q(selector)})?.textContent.includes(${q(expected)})`),expected);
const visible=(cdp,selector)=>cdp.evaluate(`!!document.querySelector(${q(selector)})?.getClientRects().length`);
const rowMenu='.ant-dropdown .ant-dropdown-menu';
const rowMenuTrigger=row=>row+' button[aria-haspopup="menu"]';
const toggleRowMenu=(cdp,row)=>cdp.evaluate(`document.querySelector(${q(rowMenuTrigger(row))}).click()`);
const selectRowAction=async(cdp,label,row)=>{
  if(menuPreview){
    await toggleRowMenu(cdp,row);
    await until(()=>visible(cdp,rowMenu),'dispatch action menu opens');
    await click(cdp,label,rowMenu);
  }else await click(cdp,label,row);
};
const confirmRowAction=async(cdp,label)=>{
  await until(()=>visible(cdp,'.ant-modal-confirm'),'table confirmation');
  await click(cdp,label,'.ant-modal-confirm');
  await until(async()=>!await visible(cdp,'.ant-modal-confirm'),'table confirmation closes');
};
const go=async(cdp,name)=>{
  await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(e=>e.textContent===${q(name)}&&!e.closest('button').disabled)`),name+' available');
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${q(name)}).closest('button').click()`);
  await text(cdp,'.tm-nav-link.active',name);
};
const change=(cdp,label,value,type='select')=>cdp.evaluate(`(()=>{const e=document.querySelector(${q(`${type}[aria-label="${label}"]`)});Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e,${q(value)});if(${q(type)}!=='select')e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const edit=(cdp,revision,action,payload,requestId)=>cdp.invoke('edit_shared_workspace',{revision,action,payload,requestId});
const dispatch=(cdp,revision,operation,payload,requestId)=>edit(cdp,revision,'change_dispatch',{operation,...payload},requestId);
const titleOf=id=>`[data-sort-row="${id}"]`;
const month='2030-12-31',goal='月底前交付 Demo',goalTwo='接口方案二次交付';
const project=name=>({name,code:'',description:'',ownerId:'',memberIds:[],startDate:'2030-12-01',dueDate:month,
  status:'active',priority:'medium',budget:0});
const task=(projectId,title,ownerId)=>({projectId,title,ownerId,description:'',collaboratorIds:[],startDate:'2030-12-01',dueDate:'2030-12-20',
  status:'in_progress',priority:'medium',progress:10,dependencyIds:[],milestone:false});
const enter=async cdp=>{for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});};
const submitTextarea=async cdp=>{for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2});};
const createRow='[aria-label="新增交办输入行"]';
async function addRow(cdp){
  const button='.dispatch-team-list tfoot button:enabled';
  await until(()=>cdp.evaluate(`!!document.querySelector(${q(button)})`),'dispatch table footer available');
  assert.equal(await cdp.evaluate("[...document.querySelectorAll('.dispatch-overview button')].filter(e=>e.textContent.trim()==='新建交办').length"),0);
  if(sharedAddRow){
    const move=(x,y)=>cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
    const opacity=value=>until(()=>cdp.evaluate(`getComputedStyle(document.querySelector(${q(button)})).opacity===${q(value)}`),'insert button opacity '+value);
    await move(2,2);
    await opacity('0');
    await cdp.evaluate(`(async()=>{await document.querySelector(${q(button)}).closest('td').scrollIntoView({block:'nearest'});})()`);
    await until(async()=>{
      const point=await cdp.evaluate(`(()=>{const cell=document.querySelector(${q(button)}).closest('td');const bounds=cell.getBoundingClientRect();
        const x=bounds.left+15,y=bounds.top+bounds.height/2;return cell.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
      if(!point)return false;
      await move(point.x,point.y);
      return cdp.evaluate(`getComputedStyle(document.querySelector(${q(button)})).opacity==='1'`);
    },'hover reveals the footer button');
    await move(2,2);
    await opacity('0');
    await cdp.evaluate(`document.querySelector(${q(button)}).focus()`);
    await opacity('1');
    assert.equal(await cdp.evaluate(`document.querySelector(${q(button)}).textContent.trim()`),'添加一行');
    await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:'\r'});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
  }else await click(cdp,'添加交办','.dispatch-team-list tfoot');
  await until(()=>cdp.evaluate(`document.activeElement?.closest(${q(createRow)})?.getAttribute('aria-label')==='新增交办输入行'`),'inline dispatch row focused');
  assert(!await visible(cdp,dialog));
}
async function assignOwners(cdp,...names){
  const trigger='[aria-label="交办负责人"]',panel='.tm-person-picker-panel:popover-open';
  for(const name of names){
    if(!await visible(cdp,panel))await cdp.evaluate(`document.querySelector(${q(createRow+' '+trigger)}).click()`);
    await until(()=>visible(cdp,panel+' [role=option]'),'owner picker options');
    await cdp.evaluate(`(()=>{const option=[...document.querySelectorAll(${q(panel+' [role=option]')})].find(item=>item.querySelector('span')?.firstChild?.textContent===${q(name)});if(!option)throw Error('Missing owner '+${q(name)});option.click()})()`);
  }
  await until(()=>cdp.evaluate(`([...document.querySelectorAll(${q(panel+' [role=option][aria-selected="true"]')})].length===${names.length})||${names.length===1?'document.querySelector('+q(createRow+' '+trigger)+')?.textContent.includes('+q(names[0])+')':'false'}`),'selected owners saved in draft');
}
const closePanel=async cdp=>{
  if(inlineWorkflow&&await visible(cdp,dialog)){
    await until(()=>cdp.evaluate(`!!document.querySelector('${workflowToggle}[aria-expanded=true]:enabled')`),'workflow toggle is available after saving');
    await cdp.evaluate(`document.querySelector('${workflowToggle}[aria-expanded=true]:enabled').click()`);
  }else if(!inlineWorkflow)await cdp.evaluate("document.querySelector('.ant-modal-close:enabled')?.click()");
  await until(async()=>!await visible(cdp,dialog),'dispatch details close');
};
const teamView=async cdp=>{
  if(inlineList&&!await visible(cdp,'[aria-label="团队交办清单"]'))
    await click(cdp,'团队工作','[aria-label="工作总览视图"]');
};
const openRecord=async(cdp,name,personal=false)=>{
  await go(cdp,'工作总览');
  if(inlineList){
    if(!personal)await teamView(cdp);
    const table=personal?'[aria-label="个人交办清单"]':'[aria-label="团队交办清单"]';
    await text(cdp,table,name);
    if(plainDispatchGoal){
      const selector=table+' .dispatch-goal-text';
      await until(()=>cdp.evaluate(`[...document.querySelectorAll(${q(selector)})].find(e=>e.textContent.startsWith(${q(name)}))?.closest('tr').querySelector('${workflowToggle}:enabled')!=null`),'dispatch workflow toggle is available');
      await cdp.evaluate(`(()=>{const toggle=[...document.querySelectorAll(${q(selector)})].find(e=>e.textContent.startsWith(${q(name)})).closest('tr').querySelector('${workflowToggle}');
        if(toggle.getAttribute('aria-expanded')!=='true')toggle.click();})()`);
    }else await cdp.evaluate(`[...document.querySelectorAll('.dispatch-team-list .dispatch-record-link')].find(e=>e.textContent.startsWith(${q(name)})).click()`);
  }else{
    await click(cdp,'查看交办','.dispatch-overview');
    await text(cdp,'[aria-label="交办列表"]',name);
    await cdp.evaluate(`[...document.querySelectorAll('.dispatch-list-row')].find(e=>e.querySelector('strong').textContent.startsWith(${q(name)})).click()`);
  }
  await text(cdp,'[aria-label="交办详情"]',name);
  if(inlineWorkflow)assert.equal(await cdp.evaluate(`document.querySelector('.dispatch-panel').closest('.dispatch-workflow-row').previousElementSibling.querySelector('${workflowToggle}').getAttribute('aria-expanded')==='true'&&!document.querySelector('.dispatch-panel').closest('[role=dialog]')`),true);
};
async function assertStaticStage(cdp,row,label){
  const badge=row+' .dispatch-stage';
  await text(cdp,badge,label);
  assert.equal(await cdp.evaluate(`(()=>{
    const element=document.querySelector(${q(badge)});
    element.click();
    return element.tagName==='SPAN'&&element.tabIndex===-1&&!element.hasAttribute('aria-expanded')&&!document.querySelector(${q(dialog)});
  })()`),true);
}
async function verifyElapsedDays(cdp,first){
  const row=`[data-dispatch-id="${first.id}"]`;
  await assertStaticStage(cdp,row,'待承接');
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(first.createdAt));
  const nextMidnight=Date.parse(day+'T16:00:00Z');
  assert(Number.isFinite(nextMidnight));
  await cdp.evaluate('globalThis.originalDispatchDate=Date');
  try{
    for(const [instant,age] of [[nextMidnight-1,0],[nextMidnight,1]]){
      await cdp.evaluate(`(()=>{
        Date=class extends originalDispatchDate {
          constructor(...args){super(...(args.length?args:[${instant}]));}
        };
        window.dispatchEvent(new Event('focus'));
      })()`);
      await until(()=>cdp.evaluate(`document.querySelector(${q(row+' .dispatch-age')})?.textContent===${q(age+' 天')}`),'elapsed days at the Shanghai date boundary');
    }
  }finally{
    await cdp.evaluate("Date=originalDispatchDate;delete globalThis.originalDispatchDate;window.dispatchEvent(new Event('focus'))");
  }
}
const recordRow=(cdp,id)=>until(()=>cdp.evaluate(`document.activeElement?.dataset.sortRow===${q(id)}`),'original source row focused');
const checkTaskHierarchy=async(cdp,label,tree,prefix='')=>{
  const options=await cdp.evaluate(`(()=>{const select=document.querySelector(${q('select[aria-label="'+label+'"]')});
    return ${q(tree.map(item=>prefix+item.id))}.map(id=>{
      const option=[...select.options].find(item=>item.value===id);
      return {depth:option.dataset.taskDepth,text:option.textContent,group:option.parentElement.label};
    });})()`);
  assert.deepEqual(options,tree.map((item,depth)=>({depth:String(depth),text:(depth?'　'.repeat(depth)+'└ ':'')+item.title,group:'演示项目'})));
};

(async()=>{
  let admin,owner,observer;
  try{
    admin=await start('A',20781);
    owner=await start('B',20782);
    observer=await start('C',20783);
    let A=admin.cdp;
    const B=owner.cdp,C=observer.cdp;
    for(const cdp of [A,B,C])assert.equal((await cdp.invoke('get_app_info')).version,preview);
    await A.invoke('create_workgroup',{name:'隔离交办验收',port:49571});
    await assert.rejects(()=>C.invoke('get_shared_workspace'));
    const localForeign=await C.invoke('get_workspace');
    const foreignProject=await C.invoke('mutate_workspace',{action:'save_project',revision:localForeign.revision,payload:project('组外项目')});
    const outside=await C.invoke('mutate_workspace',{action:'save_task',revision:foreignProject.revision,payload:task(foreignProject.data.projects[0].id,'组外任务','')});
    const foreignTask=outside.data.tasks[0];
    const {key}=await A.invoke('get_workgroup_invitation');
    await B.invoke('join_workgroup',{key,port:49572});
    await C.invoke('join_workgroup',{key,port:49573});
    let s=await A.invoke('initialize_shared_workspace',{copyLocalProjects:false});
    for(const [cdp,name] of [[A,'交办发起人'],[B,'交办负责人'],[C,'旁看成员']]){
      s=await edit(A,s.revision,'save_person',{name,role:'研发',department:'测试组',email:'',active:true});
      const deviceId=(await cdp.invoke('get_local_device')).device_id;
      s=await edit(A,s.revision,'bind_device_person',{deviceId,personId:s.data.people.at(-1).id});
    }
    const [issuer,assignee,mentioned]=s.data.people;
    for(const name of ['联调项目','演示项目'])s=await edit(A,s.revision,'save_project',project(name));
    const [alpha,beta]=s.data.projects;
    s=await edit(A,s.revision,'save_task',task(alpha.id,'接口联调',assignee.id));let source=s.data.tasks[0];
    const taskTree=[];
    if(executionColumn)for(const title of ['演示准备','演示素材','校验演示']){
      s=await edit(A,s.revision,'save_task',{...task(beta.id,title,assignee.id),parentTaskId:taskTree.at(-1)?.id||''});
      taskTree.push(s.data.tasks.at(-1));
    }
    s=await edit(A,s.revision,'save_procurement',{projectId:beta.id,title:'采购到货',description:'',ownerId:assignee.id,supplier:'',amount:0,
      status:'active',dueDate:'2030-12-22',steps:[{name:'到货登记',ownerId:assignee.id,status:'pending',dueDate:'2030-12-22',note:''}]});
    const purchase=s.data.procurements[0];
    await Promise.all([A,B,C].map(cdp=>waitForRevision(cdp,s.revision)));
    await go(A,'工作总览');
    if(inlineCreate){
      await text(A,'.dispatch-team-list tbody','暂无交办');
      if(plainDispatchGoal){
        const columns=flatDispatch?7:archivePreview?6:5;
        assert.deepEqual(await A.evaluate("[...document.querySelectorAll('.dispatch-team-list :is(tbody,tfoot) td')].map(td=>td.colSpan)"),[columns,columns]);
      }
      await addRow(A);
      await input(A,'[aria-label="交办目标"]','撤销的隔离草稿');
      await A.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await A.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await until(async()=>!await visible(A,createRow),'Escape discards dispatch draft');
      assert.equal((await shared(A)).data.dispatches?.length??0,0);
      await addRow(A);
    }
    else if(inlineList)await click(A,'新建交办','.dispatch-overview');
    else{await click(A,'查看交办','.dispatch-overview');await click(A,'新建交办',dialog);}
    await input(A,'[aria-label="交办目标"]',goal+' @旁看');
    await until(()=>visible(A,'.tt-mention-suggestions [role="option"]'),'inline mention suggestion');
    await A.evaluate("document.querySelector('.tt-mention-suggestions [role=option]').click()");
    if(archivePreview){
      assert.equal(await A.evaluate("document.querySelector('[aria-label=新增交办输入行]').cells.length"),flatDispatch?7:6);
      assert(!await visible(A,'[aria-label="交办验收标准"]'));
    }else await input(A,'[aria-label="交办验收标准"]','Demo 启动并完成一次演示');
    await change(A,'交办截止日期',month,'input');
    if(inlineCreate){
      await submitTextarea(A);
      await text(A,createRow+' [role="alert"]','请选择有效的负责人');
      await assignOwners(A,assignee.name);
      await A.evaluate("document.querySelector('[aria-label=交办目标]').focus()");
      await submitTextarea(A);
      await text(A,'.dispatch-team-list tr[data-dispatch-id]',goal);
      await until(async()=>!await visible(A,createRow),'Enter saves and closes the draft');
    }else{
      await change(A,'交办总负责人',assignee.id);
      assert.deepEqual(await A.evaluate("(()=>{const form=document.querySelector('.dispatch-panel form');return {valid:form.checkValidity(),inputs:[...form.elements].filter(e=>e.required).map(e=>[e.getAttribute('aria-label'),e.value]),submitDisabled:form.querySelector('button').disabled};})()"),
        {valid:true,inputs:inlineList?[['交办总负责人',assignee.id]]:[['交办截止日期',month],['交办总负责人',assignee.id],['交办验收标准','Demo 启动并完成一次演示']],submitDisabled:false});
      await click(A,'发起交办',dialog);
      await text(A,'[aria-label="交办详情"]','待承接');
    }
    s=await shared(A);
    const first=s.data.dispatches[0];
    assert.equal(first.issuerId,issuer.id);
    assert.equal(first.ownerId,assignee.id);
    assert.equal(first.dueDate,month);
    assert.equal(first.criteria,archivePreview?'':'Demo 启动并完成一次演示');
    if(elapsedPreview)await verifyElapsedDays(A,first);
    else if(archivePreview){
      const started=await A.evaluate("(()=>{const e=document.querySelector('[data-dispatch-id] time');return [e.dateTime,e.textContent];})()");
      assert.equal(started[0],first.createdAt);
      assert.match(started[1],/^\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}$/);
    }
    assert.deepEqual(first.mentions.map(entry=>entry.personId),[mentioned.id]);
    let issueTwo={id:randomUUID(),goal:goalTwo,ownerId:assignee.id,criteria:'接口复测通过',dueDate:month,mentionIds:[]};
    await assert.rejects(()=>dispatch(C,s.revision,'issue',issueTwo,randomUUID()),/在线提交/);
    if(inlineList){
      if(inlineCreate){
        await addRow(A);
        await input(A,'[aria-label="交办目标"]',goalTwo);
        await assignOwners(A,assignee.name,mentioned.name);
        await A.screenshot('dispatch-inline-add-row');
        const outside=await A.evaluate(`(()=>{document.querySelector('[aria-label=交办目标]').focus();
          const heading=document.querySelector('.dispatch-overview h2');heading.scrollIntoView({block:'nearest'});
          const {left,top,height}=heading.getBoundingClientRect();return {x:left+8,y:top+height/2};})()`);
        for(const type of ['mousePressed','mouseReleased'])await A.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...outside});
        await until(async()=>!await visible(A,createRow),'clicking outside saves a new multi-owner dispatch');
      }else{
        await closePanel(A);
        await click(A,'新建交办','.dispatch-overview');
        await input(A,'[aria-label="交办目标"]',goalTwo);
        await change(A,'交办总负责人',assignee.id);
        await click(A,'发起交办',dialog);
        await text(A,'[aria-label="交办详情"]',goalTwo);
        assert.equal(await A.evaluate("document.querySelector('[aria-label=交办详情]').textContent.includes('验收标准')"),false);
      }
      s=await shared(A);
      issueTwo=s.data.dispatches.find(item=>item.goal===goalTwo);
      assert.equal(issueTwo.dueDate,'');assert.equal(issueTwo.criteria,'');
      if(inlineCreate){
        assert.deepEqual(issueTwo.ownerIds,[assignee.id,mentioned.id]);
        await text(A,`[data-dispatch-id="${issueTwo.id}"] td:nth-child(3)`,`${assignee.name}、${mentioned.name}`);
      }
      await go(C,'工作总览');
      await waitForRevision(C,s.revision);
      const inlineRows=await C.evaluate(archivePreview?
        "[...document.querySelectorAll('.dispatch-team-list>tbody>tr[data-dispatch-id]')].map(e=>[e.dataset.dispatchId,e.cells[4].textContent,e.cells[0].textContent,e.cells[5].textContent])":plainDispatchGoal?
        "[...document.querySelectorAll('.dispatch-team-list>tbody>tr[data-dispatch-id]')].map(e=>[e.dataset.dispatchId,e.cells[3].textContent,e.cells[0].textContent,e.cells[4].textContent])":mixedExecution?
        "[...document.querySelectorAll('.dispatch-team-list tbody tr')].map(e=>[e.dataset.dispatchId,e.cells[4].textContent,e.cells[0].textContent,e.cells[5].textContent])":
        "[...document.querySelectorAll('.dispatch-team-list tbody tr')].map(e=>[e.dataset.dispatchId,e.cells[3].textContent,e.cells[4].textContent,e.cells[5]?.textContent||''])");
      assert.deepEqual(inlineRows,[[first.id,'2030/12/31','待承接',''],[issueTwo.id,'','待承接','']]);
      assert(!await visible(C,'.dispatch-summary'));
      if(plainDispatchGoal){
        const selector=`[data-dispatch-id="${first.id}"] .dispatch-goal-text`;
        await C.evaluate(`new Promise(resolve=>{
          const cell=document.querySelector(${q(selector)}); cell.style.maxWidth='24px';
          if(cell.scrollWidth<=cell.clientWidth)throw new Error('goal must overflow to exercise text preview');
          cell.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));
          setTimeout(()=>{cell.style.maxWidth='';resolve();},300);
        })`);
        assert(!await visible(C,dialog));
        assert(await visible(C,'.tm-cell-preview:popover-open'));
        assert(await C.evaluate(`document.querySelector('.tm-cell-preview-text')?.textContent.includes(${q(goal)})`));
        await C.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await C.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        assert.equal(await C.evaluate(`document.querySelector(${q(selector)}).closest('button,a')===null`),true);
      }
      await C.screenshot('team-dispatch-list');
    }else s=await dispatch(C,s.revision,'issue',issueTwo);
    await waitForRevision(C,s.revision);
    await until(()=>C.evaluate("document.querySelector('.tm-notification')?.disabled===false"),'reminder control available');
    await C.evaluate("document.querySelector('.tm-notification').click()");
    await text(C,'[data-reminder-group="mentions"]',goal);
    assert(await C.evaluate(`document.querySelector('[data-reminder-group="mentions"] button[data-reminder-target-id="${first.id}"]')?.textContent.includes(${q(goal)})`));
    await C.evaluate(`document.querySelector('[data-reminder-group="mentions"] button[data-reminder-target-id="${first.id}"]').click()`);
    if(flatDispatch){
      await until(()=>C.evaluate(`document.activeElement?.dataset.dispatchId===${q(first.id)}`),'mention focuses the dispatch row');
      assert.equal(await C.evaluate(`Boolean(document.querySelector('[data-dispatch-id="${first.id}"] + .dispatch-workflow-row'))`),false);
    }else{
      await text(C,'[aria-label="交办详情"]',goal);
      if(inlineWorkflow)assert(await visible(C,`[data-dispatch-id="${first.id}"] + .dispatch-workflow-row`));
      assert(!await C.evaluate("document.querySelector('.dispatch-panel').textContent.includes('填写承接计划')"));
    }
    await assert.rejects(()=>dispatch(C,s.revision,'plan',{id:first.id,steps:[{id:randomUUID(),title:'越权',ownerId:mentioned.id,startDate:'',dueDate:month,milestone:false}]}),/负责人/);
    await closePanel(C);await closePanel(A);
    if(inlineCreate&&!flatDispatch){
      await click(C,'个人工作','[aria-label="工作总览视图"]');
      await text(C,'.dispatch-summary > div:first-child button','待我承接1');
      if(inlineWorkflow)await click(C,'待我承接1','.dispatch-summary');
      await openRecord(C,goalTwo,inlineWorkflow);
      await text(C,'[aria-label="交办详情"]',`${assignee.name}、${mentioned.name}`);
      await click(C,'填写承接计划',dialog);
      assert(await visible(C,'[aria-label="交办计划步骤"]'));
      if(inlineWorkflow)assert(await C.evaluate(`document.querySelector('${workflowToggle}[aria-expanded=true]').disabled&&document.querySelector('[aria-label=工作总览视图] button').disabled`));
      await click(C,'返回交办',dialog);
      await closePanel(C);
    }
    if(executionColumn){
      const row=`[data-dispatch-id="${first.id}"]`;
      assert.deepEqual(await A.evaluate("[...document.querySelectorAll('.dispatch-team-list th')].map(e=>e.textContent)"),
        archivePreview?['阶段','交办目标','负责人',elapsedPreview?'已发布天数':'发起时间','截止日期','状态',...(flatDispatch?['操作']:[])]:plainDispatchGoal?['阶段','交办目标','负责人','截止日期','状态']:
          mixedExecution?['阶段','交办目标',inlineCreate?'负责人':'总负责人','发起人','截止日期','状态']:['交办目标','总负责人','发起人','截止日期','状态']);
      const editCell=async cdp=>cdp.evaluate(`document.querySelector(${q(row+' .dispatch-execution-value')}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
      await editCell(A);
      await input(A,'[aria-label="交办执行情况"]','已完成方案梳理');
      await A.evaluate("document.querySelector('[aria-label=交办执行情况]').blur()");
      await text(A,row+' .dispatch-execution-value','已完成方案梳理');
      s=await shared(A);
      assert.deepEqual(s.data.dispatches[0].execution,{kind:'note',text:'已完成方案梳理'});
      assert.equal(s.data.dispatches[0].stage,'pending');
      await editCell(A);
      if(mixedExecution){
        assert.equal(await A.evaluate("document.querySelector('.dispatch-execution-editor').querySelectorAll('input,textarea,select').length"),1);
        await A.evaluate("document.querySelector('[aria-label=交办执行情况]').blur()");
        await text(A,row+' td:first-child','执行中');
        if(elapsedPreview)await assertStaticStage(A,row,'执行中');
      }else{
        await change(A,'执行情况类型','task');
        await A.evaluate("document.querySelector('[aria-label=选择任务跟踪记录]').blur()");
      }
      await text(A,row+' .dispatch-execution-value','已完成方案梳理');
      assert.equal((await shared(A)).revision,s.revision,'switching modes without input preserves the note');
      assert.equal(await C.evaluate(`!!document.querySelector(${q(row+' [aria-label^="编辑状态"]')})`),false);
      const operation=mixedExecution?'set_inline_execution':'set_execution';
      await assert.rejects(()=>dispatch(C,s.revision,operation,{id:first.id,execution:{kind:'note',text:'旁观成员修改'}}),/发起人和(总)?负责人/);
      await assert.rejects(()=>dispatch(B,s.revision,operation,{id:first.id,execution:{kind:'task',taskId:foreignTask.id}}),/仍可使用/);
      await waitForRevision(B,s.revision);
      await go(B,'工作总览');await teamView(B);await editCell(B);
      if(mixedExecution){
        await input(B,'[aria-label="交办执行情况"]','已完成方案梳理，#接口');
        await text(B,'[aria-label="任务建议"]:popover-open','接口联调');
        await enter(B);
        await until(()=>B.evaluate("(()=>{const e=document.querySelector('[aria-label=交办执行情况]');return e.value.endsWith('#接口联调 ')&&e.selectionStart===e.value.length;})()"),'first task entered inline');
        await B.send('Input.insertText',{text:'等待 #校验'});
        await text(B,'[aria-label="任务建议"]:popover-open','校验演示');
        assert.equal(await B.evaluate("document.querySelector('[aria-label=任务建议] li[aria-selected=true]').dataset.taskDepth"),'2');
        await enter(B);
        await until(()=>B.evaluate("document.querySelector('[aria-label=交办执行情况]').value.endsWith('#校验演示 ')"),'second task entered inline');
      }else{
        await change(B,'执行情况类型','task');
        await checkTaskHierarchy(B,'选择任务跟踪记录',taskTree);
        await B.evaluate("document.querySelector('[aria-label=选择任务跟踪记录]').focus()");
        await change(B,'选择任务跟踪记录',source.id);
        assert.equal(await B.evaluate("document.querySelector('[aria-label=选择任务跟踪记录]').value"),source.id);
      }
      await B.evaluate("document.querySelector('.tm-nav-link.active').focus()");
      await text(B,row+' .dispatch-linked-status','10%');
      await until(async()=>{s=await shared(A);return s.data.dispatches[0].execution?.kind===(mixedExecution?'mixed':'task');},'administrator receives authoritative execution');
      assert.deepEqual(s.data.dispatches[0].execution,mixedExecution?
        {kind:'mixed',parts:[{kind:'text',text:'已完成方案梳理，'},{kind:'task',taskId:source.id},{kind:'text',text:' 等待 '},{kind:'task',taskId:taskTree.at(-1).id}]}:
        {kind:'task',taskId:source.id});
      if(mixedExecution){
        await text(B,row+' .dispatch-execution-value','已完成方案梳理');
        await assert.rejects(()=>dispatch(A,s.revision,'set_execution',{id:first.id,execution:null}),/升级客户端/);
      }
      assert.deepEqual(s.data.tasks[0],source);
      s=await edit(A,s.revision,'save_task',{...source,progress:45});source=s.data.tasks[0];
      await text(B,row+' .dispatch-linked-status','45%');
      await B.screenshot('dispatch-linked-execution');
      await click(B,mixedExecution?'#接口联调':'接口联调',row+' .dispatch-linked-status');
      await recordRow(B,source.id);
      record('team execution cell saves notes and linked task IDs on blur, follows native task progress and enforces issuer/owner permissions');
    }
    const deviceB=(await B.invoke('get_local_device')).device_id,deviceC=(await C.invoke('get_local_device')).device_id;
    s=await edit(A,s.revision,'bind_device_person',{deviceId:deviceB,personId:''});
    s=await edit(A,s.revision,'bind_device_person',{deviceId:deviceC,personId:''});
    await assert.rejects(()=>edit(C,s.revision,'claim_device_person',{personId:assignee.id}),archivePreview?/关联了交办/:/未结束的交办/);
    s=await edit(A,s.revision,'bind_device_person',{deviceId:deviceB,personId:assignee.id});
    s=await edit(A,s.revision,'bind_device_person',{deviceId:deviceC,personId:mentioned.id});
    await waitForRevision(B,s.revision);
    await go(B,'工作总览');await click(B,'个人工作','[aria-label="工作总览视图"]');
    await text(B,'.dispatch-summary','待我承接');
    if(inlineList){
      assert(!await visible(B,'[aria-label="团队交办清单"]'));
      if(inlineWorkflow)assert(await visible(B,'[aria-label="个人交办清单"]'));
      await text(B,'.dispatch-summary button','待我承接1');
      await B.screenshot('personal-dispatch-inbox');
    }
    let script;
    if(flatDispatch){
      await click(B,'待我承接1','.dispatch-summary');
      await text(B,'.dispatch-team-list',goalTwo);
      assert.deepEqual(await B.evaluate("[...document.querySelectorAll('.dispatch-team-list tbody tr[data-dispatch-id]')].map(row=>row.dataset.dispatchId)"),[issueTwo.id]);
      assert(!await visible(B,dialog));
      const step={id:randomUUID(),title:'旧版交付计划',ownerId:assignee.id,startDate:'',dueDate:month,milestone:false,
        reference:{kind:'task',id:source.id,role:'delivery'}};
      // Seed a legacy review record alongside the newly issued case.
      const reviews=completePreview||rowActionsPreview?[first]:[first,issueTwo];
      for(const item of reviews){
        s=await dispatch(B,s.revision,'plan',{id:item.id,steps:[{...step,id:randomUUID()}]});
        s=await dispatch(B,s.revision,'submit',{id:item.id,text:'旧版已提交成果'});
      }
      await waitForRevision(A,s.revision);
      await go(A,'工作总览');await click(A,'个人工作','[aria-label="工作总览视图"]');
      const reviewLabel=`待我确认${reviews.length}`;
      await text(A,'.dispatch-summary > div:nth-child(2) button',reviewLabel);
      await click(A,reviewLabel,'.dispatch-summary');
      assert.equal(await A.evaluate(`Boolean(document.querySelector('[data-dispatch-id="${reviews[0].id}"] + .dispatch-workflow-row'))`),false);
      assert.deepEqual(await A.evaluate("[...document.querySelectorAll('.dispatch-stage')].map(tag=>tag.textContent)"),reviews.map(()=> '待确认'));
      if(rowActionsPreview){
        const row=`[data-dispatch-id="${issueTwo.id}"]`;
        const original=s.data.dispatches.find(item=>item.id===issueTwo.id);
        assert.equal(s.dispatchRowActions,true);
        await assert.rejects(()=>dispatch(B,s.revision,'delete',{id:issueTwo.id}),/只有发起人/);
        await teamView(A);
        await go(B,'工作总览');await teamView(B);
        assert.deepEqual(await A.evaluate(`[...document.querySelectorAll(${q(row+' td:last-child button')})].map(e=>e.title)`),menuPreview?['更多操作']:['删除','归档']);
        assert(!await visible(B,row+' td:last-child button'));
        if(menuPreview){
          assert(!await visible(A,rowMenu));
          await toggleRowMenu(A,row);
          await until(()=>visible(A,rowMenu),'more opens only this dispatch menu');
          assert.deepEqual(await A.evaluate(`[...document.querySelectorAll(${q(rowMenu+' [role=menuitem]')})].map(e=>e.textContent.trim())`),['删除','归档']);
          assert.equal(await A.evaluate(`document.querySelector(${q(rowMenuTrigger(row))}).getAttribute('aria-expanded')`),'true');
          await toggleRowMenu(A,row);
          await until(async()=>!await visible(A,rowMenu),'trigger dismisses the menu');
        }
        await selectRowAction(A,'删除',row);await confirmRowAction(A,'取消');
        assert.equal((await shared(A)).revision,s.revision);
        await selectRowAction(A,'删除',row);await confirmRowAction(A,'确认');
        await until(async()=>!await visible(A,row),'deleted dispatch leaves the team table');
        s=await shared(A);
        await waitForRevision(B,s.revision);
        assert(!await visible(B,row));
        assert(!s.data.dispatches.some(item=>item.id===issueTwo.id));
        const deleted=s.deletedDispatches.find(item=>item.id===issueTwo.id);
        assert(deleted.deletedAt);
        assert.deepEqual(deleted,{...original,deletedAt:deleted.deletedAt,updatedAt:deleted.updatedAt});
        await assert.rejects(()=>dispatch(B,s.revision,'restore_deleted',{id:issueTwo.id}),/只有发起人/);
        await click(A,'已删除 1','.dispatch-overview');
        const deletedTable='table[aria-label="已删除交办"]';
        await text(A,deletedTable,goalTwo);
        await text(A,deletedTable,'已删除');
        await click(A,'恢复',deletedTable);
        await text(A,deletedTable+' tbody','暂无已删除交办');
        await go(A,'工作总览');await teamView(A);
        await assertStaticStage(A,row,'待承接');
        s=await shared(A);
        assert.deepEqual(s.deletedDispatches,[]);
        s=await dispatch(A,s.revision,'confirm',{id:first.id});
        record('dispatch actions match table icons; deletion confirms, syncs, hides the live row and restores it at the same stage');
      }else if(completePreview){
        const rowOf=item=>`[data-dispatch-id="${item.id}"]`;
        const before=s.data.dispatches;
        assert.equal(s.dispatchMarkComplete,true);
        await assert.rejects(()=>dispatch(B,s.revision,'mark_complete',{id:issueTwo.id}),/只有发起人/);
        await assert.rejects(()=>dispatch(C,s.revision,'mark_complete',{id:first.id}),/只有发起人/);
        await go(B,'工作总览');await teamView(B);
        assert(!await visible(B,rowOf(issueTwo)+' button.dispatch-row-action'));
        await teamView(A);
        for(const item of [issueTwo,first]){
          const row=rowOf(item);
          await click(A,'标记完成',row);
          await text(A,row+' .dispatch-stage','已关闭');
          await text(A,row+' .dispatch-row-action','归档');
        }
        s=await shared(A);
        await waitForRevision(B,s.revision);
        await text(B,rowOf(issueTwo)+' .dispatch-stage','已关闭');
        for(const item of s.data.dispatches){
          const original=before.find(record=>record.id===item.id);
          assert(item.confirmedAt);
          assert.deepEqual(item,{...original,stage:'closed',confirmedAt:item.confirmedAt,updatedAt:item.updatedAt});
        }
        assert(!s.data.dispatches.find(item=>item.id===issueTwo.id).submission);
        await assert.rejects(()=>dispatch(A,s.revision,'mark_complete',{id:issueTwo.id}),/交办已完成/);
        assert.equal(await A.evaluate(`Boolean(document.querySelector('[data-dispatch-id="${issueTwo.id}"] + .dispatch-workflow-row'))`),false);
        record('issuer marks new and legacy-reviewed dispatches complete in the table; peers receive the result and only the issuer sees archive');
      }else{
        for(const item of [first,issueTwo])s=await dispatch(A,s.revision,'confirm',{id:item.id});
        record('team and personal dispatch lists retain stage filters, flat rows and mention focus with the legacy workflow data');
      }
      script=taskTree.at(-1);
    }else{
      if(inlineWorkflow)await click(B,'待我承接2','.dispatch-summary');
      await openRecord(B,goal,inlineWorkflow);await click(B,'填写承接计划',dialog);
      for(const [index,title] of [[1,'接口执行'],[2,'脚本准备'],[3,'前置到货']]){
        await click(B,sharedAddRow?'添加一行':'添加步骤',dialog);await input(B,`[aria-label="步骤 ${index} 名称"]`,title);
      }
      if(executionColumn){
        await checkTaskHierarchy(B,'步骤 1 关联记录',taskTree,'task:');
        await change(B,'步骤 1 关联记录','task:'+taskTree.at(-1).id);
        assert.equal(await B.evaluate("document.querySelector('[aria-label=\"步骤 1 关联记录\"]').selectedOptions[0].dataset.taskDepth"),'2');
      }
      await change(B,'步骤 1 关联记录','task:'+source.id);
      await change(B,'步骤 3 关联记录','procurement:'+purchase.id);
      await B.evaluate("document.querySelector('[aria-label=\"步骤 2 里程碑\"]').click()");
      await click(B,'提交计划并承接',dialog);
      await text(B,'[aria-label="承接计划"]','前置依赖');
      s=await shared(A);
      const {steps}=s.data.dispatches.find(item=>item.id===first.id);
      assert.deepEqual(steps.map(step=>step.reference?.role),['delivery',undefined,'prerequisite']);
      assert.equal(steps[1].milestone,true);
      assert.deepEqual(s.data.tasks[0],source);
      const foreignStep={id:randomUUID(),title:'外组引用',ownerId:assignee.id,startDate:'',dueDate:month,milestone:false,reference:{kind:'task',id:foreignTask.id,role:'delivery'}};
      await assert.rejects(()=>dispatch(B,s.revision,'plan',{id:issueTwo.id,steps:[foreignStep]}),/暂不可用/);
      const secondStep={...foreignStep,title:'独立交付',reference:{kind:'task',id:source.id,role:'delivery'}};
      s=await dispatch(inlineCreate?C:B,s.revision,'plan',{id:issueTwo.id,steps:[secondStep]});
      await waitForRevision(B,s.revision);
      await click(B,'新建关联任务',dialog);
      await change(B,'关联新任务的项目',beta.id);
      await input(B,'[aria-label="新任务名称"]','演示脚本');
      const staleRevision=s.revision;
      s=await edit(A,s.revision,'save_task',{...source,dueDate:'2031-01-01'});
      await waitForRevision(B,s.revision);
      await text(B,'.dispatch-panel .tm-warning','任务输入已保留');
      await click(B,'核对并使用当前版本',dialog);
      assert.equal(await B.evaluate("document.querySelector('[aria-label=新任务名称]').value"),'演示脚本');
      await enter(B);
      await text(B,'[aria-label="承接计划"]','演示脚本');
      s=await shared(A);
      script=s.data.tasks.find(row=>row.title==='演示脚本');
      assert.equal(script.projectId,beta.id);
      assert.equal(s.data.dispatches[0].steps[1].reference.id,script.id);
      await assert.rejects(()=>dispatch(B,staleRevision,'create_task',{id:first.id,stepId:steps[1].id,taskAction:'save_task',task:task(beta.id,'重复任务',assignee.id)}),/conflict|版本/);
      await text(B,'.dispatch-risks','晚于交办截止日期');
      await assert.rejects(()=>dispatch(B,s.revision,'submit',{id:first.id,text:'前置未满足'}),/前置未满足/);
      await click(B,'采购到货','[aria-label="承接计划"]');await recordRow(B,purchase.id);
      await openRecord(B,goal);await click(B,'接口联调','[aria-label="承接计划"]');await recordRow(B,source.id);
      await text(B,titleOf(source.id),'接口联调');
      await openRecord(B,goal);
      await B.screenshot('dispatch-plan-risk');
      record('home issues and notifies, authenticated owner accepts a cross-project plan and creates exactly one linked task with conflict recovery');

      s=await edit(A,s.revision,'save_procurement',{...purchase,status:'completed',steps:purchase.steps.map(step=>({...step,status:'done'}))});
      s=await edit(A,s.revision,'save_task',{...s.data.tasks.find(row=>row.id===source.id),status:'done',progress:100});
      await waitForRevision(B,s.revision);
      assert.equal(s.data.dispatches[0].stage,'active');
      await until(()=>B.evaluate("!document.querySelector('.dispatch-risks')?.textContent.includes('前置未满足')"),'procurement completion clears only the blocker');
      s=await edit(A,s.revision,'archive',{kind:'task',id:source.id});
      await waitForRevision(B,s.revision);await text(B,'.dispatch-risks','关联记录已归档');
      await click(B,'提交成果',dialog);await input(B,'[aria-label="交付成果"]','演示已完成，验收记录见 Demo。');await click(B,'提交交付成果',dialog);
      await text(B,'[aria-label="交办详情"]','待确认');await closePanel(B);
      s=await shared(A);
      s=await dispatch(B,s.revision,'submit',{id:issueTwo.id,text:'第二项交付成果'});
      await assert.rejects(()=>dispatch(B,s.revision,'confirm',{id:first.id}),/发起人/);
      if(inlineList)await assert.rejects(()=>dispatch(C,s.revision,'confirm',{id:issueTwo.id}),/发起人/);
      else await assert.rejects(()=>dispatch(A,s.revision,'confirm',{id:issueTwo.id}),/发起人/);
      await waitForRevision(A,s.revision);
      if(inlineList){
        await go(A,'工作总览');await click(A,'个人工作','[aria-label="工作总览视图"]');
        await text(A,'.dispatch-summary > div:nth-child(2) button','待我确认2');
      }
      if(inlineWorkflow)await click(A,'待我确认2','.dispatch-summary');
      await openRecord(A,goal,inlineWorkflow);await click(A,'确认并关闭',dialog);await text(A,'[aria-label="交办详情"]','已关闭');
      const firstClosed=await shared(A);
      assert.deepEqual(firstClosed.data.tasks,s.data.tasks);
      assert.deepEqual(firstClosed.data.dispatches[1],s.data.dispatches[1]);
      s=await dispatch(inlineList?A:C,firstClosed.revision,'confirm',{id:issueTwo.id});
      assert.deepEqual(s.data.dispatches.map(item=>item.stage),['closed','closed']);
      await closePanel(A);
    }
    const finalStages=rowActionsPreview?['closed','pending']:['closed','closed'];
    assert.deepEqual(s.data.dispatches.map(item=>item.stage),finalStages);
    const beforeArchiveTasks=s.data.tasks;
    if(executionColumn&&!flatDispatch){
      if(inlineWorkflow)await teamView(A);
      await text(A,`[data-dispatch-id="${first.id}"] .dispatch-linked-status`,'已归档 · 100%');
      if(mixedExecution)await text(A,`[data-dispatch-id="${first.id}"] td:first-child`,'已关闭');
      await assert.rejects(()=>dispatch(A,s.revision,mixedExecution?'set_inline_execution':'set_execution',{id:first.id,execution:null}),/未关闭/);
    }
    if(archivePreview){
      const archiveTable='[aria-label="交办归档清单"]';
      const row=`[data-dispatch-id="${issueTwo.id}"]`;
      const closed=s.data.dispatches.find(item=>item.id===issueTwo.id);
      await assert.rejects(()=>dispatch(B,s.revision,'archive',{id:issueTwo.id}),/只有发起人/);
      await waitForRevision(A,s.revision);
      const archiveScope=flatDispatch?row:dialog;
      const archiveLabel=flatDispatch?'归档':'归档交办';
      const restoreLabel=flatDispatch?'恢复':'恢复到交办清单';
      const showArchiveAction=async()=>{
        if(flatDispatch){await go(A,'工作总览');await teamView(A);}
        else await openRecord(A,goalTwo);
        if(menuPreview)await until(()=>visible(A,rowMenuTrigger(row)),'archive menu trigger');
        else await text(A,archiveScope,archiveLabel);
      };
      await showArchiveAction();
      await selectRowAction(A,archiveLabel,archiveScope);
      if(rowActionsPreview)await confirmRowAction(A,'确认');
      await until(async()=>!await visible(A,row),'archived dispatch leaves the team table');
      s=await shared(A);
      await waitForRevision(B,s.revision);
      await go(B,'工作总览');
      await teamView(B);
      assert(!await visible(B,row));
      const archived=s.data.dispatches.find(item=>item.id===issueTwo.id);
      assert(archived.archivedAt);
      assert.deepEqual(archived,{...closed,archivedAt:archived.archivedAt,updatedAt:archived.updatedAt});
      assert.deepEqual(s.data.tasks,beforeArchiveTasks);
      await assert.rejects(()=>dispatch(B,s.revision,'restore_archive',{id:issueTwo.id}),/只有发起人/);
      for(const cdp of [A,B]){
        await go(cdp,'归档档案');
        await click(cdp,'已归档','[aria-label="档案类别"]');
        await click(cdp,'交办　1','.tm-tabs');
        await text(cdp,archiveTable+' '+row,goalTwo);
        if(flatDispatch){
          await assertStaticStage(cdp,archiveTable+' '+row,rowActionsPreview?'待承接':'已关闭');
        }else{
          await cdp.evaluate(`document.querySelector(${q(archiveTable+' '+row+' '+workflowToggle)}).click()`);
          await text(cdp,dialog,'第二项交付成果');
        }
      }
      if(flatDispatch)assert(!await visible(B,archiveTable+' '+row+' td:last-child button'));
      else assert(!await B.evaluate("Array.from(document.querySelectorAll('.dispatch-panel button')).some(e=>e.textContent.includes('恢复到交办清单'))"));
      await A.screenshot('dispatch-archive');
      await click(A,restoreLabel,flatDispatch?archiveTable+' '+row:dialog);
      await text(A,archiveTable+' tbody','暂无已归档交办');
      s=await shared(A);
      assert.equal(s.data.dispatches.find(item=>item.id===issueTwo.id).archivedAt,undefined);
      await showArchiveAction();
      await selectRowAction(A,archiveLabel,archiveScope);
      if(rowActionsPreview)await confirmRowAction(A,'确认');
      await until(async()=>!await visible(A,row),'dispatch can be archived again');
      s=await shared(A);
      await go(B,'工作总览');
      await teamView(B);
    }
    record(flatDispatch?'issuer archives and restores directly from the table without altering the source task or historical workflow data'
      :'procurement completion releases the blocker, archives remain visible, and two issuers confirm independently without changing either source record');

    const prior=archivePreview?'0.2.37-beta.18':inlineWorkflow?'0.2.37-beta.17':headingInsertPreview?'0.2.37-beta.16':plainDispatchGoal?'0.2.37-beta.15':sharedAddRow?'0.2.37-beta.14':preview==='0.2.37-beta.14'?'0.2.37-beta.13':inlineCreate?'0.2.37-beta.12':mixedExecution?'0.2.37-beta.11':executionColumn?'0.2.37-beta.10':inlineList?'0.2.37-beta.9':'0.2.37-beta.8';
    const legacy=await start('D',20785,{},'workgroup',false,path.join(root,'target','preview',`TeamManager-${prior}`,'TeamManagerPreview.exe'));
    assert.equal((await legacy.cdp.invoke('get_app_info')).version,prior);
    assert.notEqual((await legacy.cdp.invoke('get_local_device')).device_id,(await A.invoke('get_local_device')).device_id);
    const freshInvite=await A.invoke('get_workgroup_invitation');
    await legacy.cdp.invoke('join_workgroup',{key:freshInvite.key,port:49574});
    if(archivePreview){
      const deviceA=(await A.invoke('get_local_device')).device_id;
      s=await edit(A,s.revision,'bind_device_person',{deviceId:deviceA,personId:''});
      await assert.rejects(()=>edit(legacy.cdp,s.revision,'claim_device_person',{personId:issuer.id}),/关联了交办/);
      s=await edit(A,s.revision,'bind_device_person',{deviceId:deviceA,personId:issuer.id});
    }
    const oldSnapshot=await shared(legacy.cdp);
    const oldTask=oldSnapshot.data.tasks.find(row=>row.id===script.id);
    await edit(legacy.cdp,oldSnapshot.revision,'save_task',{...oldTask,executionNote:'旧客户端修改继续保留'});
    const afterLegacy=await shared(A);
    assert.deepEqual(afterLegacy.data.dispatches,s.data.dispatches);
    assert.equal(afterLegacy.data.tasks.find(row=>row.id===script.id).executionNote,'旧客户端修改继续保留');
    await close(legacy);s=afterLegacy;
    if(flatDispatch){await go(B,'工作总览');await teamView(B);}
    else await openRecord(B,goal);
    await waitForRevision(B,s.revision);
    const beforeOffline=s.revision,adminProfile=admin.dir;
    await close(admin);admin=null;
    const backups=path.join(adminProfile,'backups');
    const latestBackup=fs.readdirSync(backups).filter(name=>name.endsWith('.db'))
      .map(name=>path.join(backups,name)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0];
    const backup=new DatabaseSync(latestBackup,{readOnly:true});
    try{
      const stored=backup.prepare('SELECT revision, document_json FROM shared_workspace').get();
      assert.equal(stored.revision,beforeOffline);
      assert.deepEqual(JSON.parse(stored.document_json).data.dispatches,s.data.dispatches);
    }finally{backup.close();}
    if(flatDispatch)await assertStaticStage(B,`[data-dispatch-id="${first.id}"]`,'已关闭');
    else{
      await text(B,dialog,'当前为只读');
      await text(B,'[aria-label="交办详情"]','已关闭');
    }
    const cached=await B.invoke('offline_workspace',{sync:false});
    assert.equal(cached.snapshot.revision,beforeOffline);
    await assert.rejects(()=>B.invoke('save_offline_edit',{revision:beforeOffline,action:'change_dispatch',payload:{operation:'confirm',id:first.id}}),/只有发起人可以确认已提交的交付成果/);
    const afterOffline=await B.invoke('offline_workspace',{sync:false});
    assert.equal(afterOffline.edits.length,0);
    admin=await start('A',20784,{},'overview',false,undefined,adminProfile);A=admin.cdp;
    assert.deepEqual((await shared(A)).data.dispatches.map(item=>item.stage),finalStages);
    s=await shared(A);
    await until(async()=>{const status=await A.invoke('get_workgroup_status');return status.devices.some(device=>device.device_id===deviceC&&device.connected);},'A and C are authenticated before device revocation');
    const roster=await A.invoke('revoke_workgroup_device',{deviceId:deviceC});
    assert.equal(roster.devices.find(device=>device.device_id===deviceC)?.revoked,true);
    await until(async()=>{const status=await B.invoke('get_workgroup_status');return status.devices.some(device=>device.device_id===deviceC&&device.revoked);},'B receives the new roster and marks C revoked');
    await until(async()=>{const status=await B.invoke('get_workgroup_status');return !status.devices.some(device=>device.device_id===deviceC&&device.connected);},'B disconnects the revoked C device');
    const cStatus=await C.invoke('get_workgroup_status');
    if(cStatus.devices.some(device=>device.device_id===deviceC&&device.revoked)){
      await assert.rejects(()=>C.invoke('get_shared_workspace'));
      await assert.rejects(()=>dispatch(C,s.revision,'confirm',{id:first.id}),/撤销|授权|工作组|设备|成员|对端|连接/);
      await until(()=>C.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='工作总览')?.closest('button').disabled===true`),'revoked device navigation disabled');
      await until(async()=>!await visible(C,'.dispatch-overview'),'revoked authorization hides dispatch UI');
      assert(!await C.evaluate(`document.body.innerText.includes(${q(goal)})`),'revoked device UI hides dispatch details');
    }else{
      await assert.rejects(()=>C.invoke('get_shared_workspace'));
      const cCache=await C.invoke('offline_workspace',{sync:false});
      assert(cCache.snapshot&&cCache.snapshot.data.dispatches.some(item=>item.id===first.id),'unrefreshed revoked client retains only its already cached snapshot');
      await assert.rejects(()=>C.invoke('edit_shared_workspace',{revision:cCache.snapshot.revision,action:'change_dispatch',payload:{operation:'confirm',id:first.id}}));
      console.log('REVOKED C CACHE remains locally readable until C receives the signed roster');
    }
    await closePanel(B);
    record('offline and restarted clients retain dispatches, legacy edits preserve them, revoked requests fail and local cache visibility is checked separately');
    if(exactInsertPreview){
      await go(A,'工作总览');await teamView(A);
      const other={id:randomUUID(),goal:'保留后一行',ownerId:assignee.id,mentionIds:[],afterDispatchId:'',dueDate:'2029-01-01'};
      s=await dispatch(A,s.revision,'issue',other);
      await waitForRevision(A,s.revision);
      const firstRow=`[data-dispatch-id="${first.id}"]`;
      const lastRow=`[data-dispatch-id="${other.id}"]`;
      await until(()=>visible(A,firstRow+' + .tt-insert-row button:enabled'),'first dispatch has an insertion gap');
      await A.evaluate(`document.querySelector(${q(firstRow+' + .tt-insert-row button')}).click()`);
      await until(()=>visible(A,firstRow+' + '+createRow+' + '+lastRow),'dispatch draft replaces the clicked gap');
      const title='交办行间插入验收';
      await input(A,createRow+' [aria-label="交办目标"]',title);
      await assignOwners(A,assignee.name);
      await A.evaluate(`document.querySelector(${q(createRow+' [aria-label="交办目标"]')}).focus()`);
      await submitTextarea(A);
      await until(async()=>!await visible(A,createRow),'middle dispatch is saved');
      s=await shared(A);
      assert.equal(s.data.dispatchManualOrder,true);
      const inserted=s.data.dispatches.find(item=>item.goal===title);
      assert(inserted);
      for(const client of [A,B]){
        await waitForRevision(client,s.revision);
        await until(()=>client.evaluate(`JSON.stringify([...document.querySelectorAll('.dispatch-team-list tr[data-dispatch-id]')].map(row=>row.dataset.dispatchId))===${q(JSON.stringify([first.id,inserted.id,other.id]))}`),'clicked dispatch order reaches the client');
      }
      record('dispatch draft and saved row occupy the same gap even when dates differ, including on a peer');
    }
    await close(observer);await close(owner);await close(admin);
    fs.writeFileSync(path.join(runDir,'dispatch-results.json'),JSON.stringify({passed:true,version:preview,binarySha256,results,productionDataTouched:false},null,2));
  }catch(error){
    console.error(error);
    for(const [slot,app] of [['A',admin],['B',owner],['C',observer]])if(app){
      try{
        const state=await app.cdp.evaluate("document.querySelector('.dispatch-panel,.dispatch-execution-editor,.dispatch-overview')?.innerText||document.querySelector('.tm-content')?.innerText.slice(0,280)||document.body.innerText.slice(0,280)");
        if(state)console.error(slot+' dispatch panel: '+state);
      }catch{}
    }
    process.exitCode=1;
  }
  finally{
    console.log('Dispatch evidence: '+runDir);
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
  }
})();
