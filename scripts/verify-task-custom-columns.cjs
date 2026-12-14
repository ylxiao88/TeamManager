// Real WebView2 and authenticated loopback collaboration with isolated SQLite.
const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,click,input,close,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const {randomUUID}=require('node:crypto');
const label=text=>`[aria-label=${JSON.stringify(text)}]`;
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const task=(snapshot,id)=>snapshot.data.tasks.find(item=>item.id===id);
const viewport=(cdp,width)=>cdp.send('Emulation.setDeviceMetricsOverride',{width,height:880,deviceScaleFactor:1,mobile:false});
const exists=(cdp,selector)=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
const table='.task-tracking-table';
const datePopup='.tm-date-range-panel:popover-open';

async function navigate(cdp,page){
  await until(()=>cdp.evaluate(`(() => {
    const button=[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(page)})?.closest('button:enabled');
    if(!button)return false; button.click(); return true;
  })()`),page);
}
async function pointer(cdp,selector,count=1){
  const point=await until(()=>cdp.evaluate(`(() => {
    const node=document.querySelector(${JSON.stringify(selector)});
    if(!node)return false;
    node.scrollIntoView({block:'nearest',inline:'nearest'});
    const r=node.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    return node.contains(document.elementFromPoint(x,y))&&{x,y};
  })()`),'visible '+selector);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  for(const type of ['mousePressed','mouseReleased'])await cdp.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:count});
}
async function choose(cdp,selector,value){
  await cdp.evaluate(`(() => {
    const field=document.querySelector(${JSON.stringify(selector)});
    field.value=${JSON.stringify(value)};
    field.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
}
async function openProject(cdp,name){
  await navigate(cdp,'项目管理');
  await pointer(cdp,label('查看项目详情：'+name));
  await until(()=>exists(cdp,table),'project task table');
}
async function layout(cdp,width){
  const result=await cdp.evaluate(`(() => {
    const t=document.querySelector('${table}'),row=t.querySelector('tr[data-sort-row]');
    return {w:innerWidth,doc:document.documentElement.scrollWidth,columns:t.tHead.rows[0].cells.length,cells:row.cells.length,
      inside:t.parentElement.clientWidth,scroll:t.parentElement.scrollWidth};
  })()`);
  assert.equal(result.w,width);
  assert(result.doc<=width+2);
  assert.equal(result.columns,result.cells);
  assert(result.scroll>result.inside);
}

(async()=>{let admin,member,cdp;
  try{
    admin=await start('A',20701,{},'overview');cdp=admin.cdp;
    member=await start('B',20702,{},'overview');
    const B=member.cdp;
    let local=await cdp.invoke('get_workspace');
    const seed=async(action,payload)=>{local=await cdp.invoke('mutate_workspace',{revision:local.revision,action,payload});};
    await seed('save_person',{name:'关联人员',role:'',department:'',email:'',active:true});
    const person=local.data.people[0].id;
    const projectName='自定义任务列验收项目',taskName='九类字段验收任务';
    await seed('save_project',{name:projectName,code:'FIELDS',description:'',ownerId:person,memberIds:[person],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
    const taskInput={projectId:local.data.projects[0].id,title:taskName,description:'',ownerId:person,collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:40,dependencyIds:[],milestone:false};
    await seed('save_task',taskInput);
    const id=local.data.tasks[0].id;
    await cdp.invoke('create_workgroup',{name:'自定义列验收组',port:48301});
    const invite=await cdp.invoke('get_workgroup_invitation');
    await B.invoke('join_workgroup',{name:invite.name,key:invite.key,port:48302});
    await until(async()=>(await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected),'member connected');
    const initial=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
    const enable=await cdp.invoke('edit_shared_workspace',{revision:initial.revision,action:'enable_task_risk',payload:{}});
    const legacy=await cdp.invoke('edit_shared_workspace',{revision:enable.revision,action:'save_task',payload:{id,...taskInput,riskLevel:'high'}});
    await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:legacy.revision,action:'save_task_column',payload:{config:{title:'成员新列',kind:'text'}}}),/仅管理员/);
    await viewport(cdp,880);
    await navigate(cdp,'任务跟踪');
    await waitForRevision(cdp,legacy.revision);
    await click(cdp,'表格设置','.tm-table-tools');
    const fields=[
      ['资料完备度','progress'],['验收备注','text'],['交付质量','stars'],['复核日期','date'],
      ['验收结论','select'],['验收金额','number'],['检查周期','date_range'],['协同人员','relation'],['材料齐备','checkbox'],
    ];
    const titleInput=label('新列标题'),typeInput=label('新列内容类型');
    for(const [title,kind] of fields){
      await click(cdp,'添加列','.ant-modal');
      assert(await cdp.evaluate(`document.querySelector(${JSON.stringify(typeInput)}).disabled`));
      await input(cdp,titleInput,title);
      await choose(cdp,typeInput,title==='验收备注'?'date':kind);
      if(kind==='progress')await cdp.screenshot('task-custom-column-form');
      if(kind==='select')await input(cdp,label('单选列选项'),'通过\n待复核');
      if(kind==='number')await choose(cdp,label('数字显示格式'),'money');
      if(kind==='relation')await choose(cdp,label('关联选择方式'),'multiple');
      await click(cdp,'确认添加','.ant-modal');
      await until(()=>exists(cdp,label(`编辑共享列：${title}`)),'column added '+title);
    }
    await pointer(cdp,label('编辑共享列：验收备注'));
    await choose(cdp,typeInput,'text');
    await click(cdp,'保存列','.ant-modal');
    await until(()=>exists(cdp,label('编辑共享列：验收备注')),'empty column changed type');
    const displayedTypes=await cdp.evaluate(`Object.fromEntries([...document.querySelectorAll('.tm-column-settings-grid tbody tr')].map(row=>[
      row.querySelector('input.tm-input').placeholder,(row.cells[2].querySelector('span,option')||row.cells[2]).textContent.replace(/（默认）$/,'')
    ]))`);
    assert.deepEqual(fields.map(([title])=>displayedTypes[title]),['进度条','文本','星标','日期','标签（单选）','金额','日期范围','关联记录 · 人员（多选）','勾选']);
    assert(displayedTypes['风险等级'].startsWith('单选'));
    await cdp.screenshot('task-column-types-880');
    await click(cdp,'应用','.ant-modal');
    const definitions=(await shared(cdp)).data.taskCustomColumns;
    assert.deepEqual(definitions.map(column=>column.config.kind),fields.map(([,kind])=>kind));
    for(const column of definitions)assert.equal(task(await shared(cdp),id).customFields?.[column.id],undefined);
    await layout(cdp,880);
    record('880px: an administrator chooses the title before type, adds nine types, changes an empty column and retains the existing risk field');

    const expected={};
    for(const column of definitions){
      const {title,kind}=column.config;
      await pointer(cdp,`${table} ${label(`编辑${title}：${taskName}`)}`,2);
      await until(()=>exists(cdp,`${table} .tt-cell-editor`),'editor for '+title);
      const control=`${table} .tt-cell-editor ${label(title)}`;
      switch(kind){
        case 'progress':
          for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'End',code:'End',windowsVirtualKeyCode:35});
          expected[column.id]=100;break;
        case 'text':await input(cdp,control,'团队共享的验收说明');expected[column.id]='团队共享的验收说明';break;
        case 'stars':await pointer(cdp,`${table} .tt-cell-editor ${label('4星')}`);expected[column.id]=4;break;
        case 'date':
          await cdp.evaluate(`(() => {
            const field=document.querySelector(${JSON.stringify(control)});
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'2026-12-15');
            for(const type of ['input','change'])field.dispatchEvent(new Event(type,{bubbles:true}));
          })()`);
          expected[column.id]='2026-12-15';break;
        case 'select':await choose(cdp,control,'待复核');expected[column.id]='待复核';break;
        case 'number':await input(cdp,control,'102.35');expected[column.id]=102.35;break;
        case 'date_range': {
          const days=await until(()=>cdp.evaluate(`[...document.querySelectorAll('${datePopup} [data-date]')].slice(7,9).map(e=>e.dataset.date)`).then(days=>days.length===2&&days),'calendar days');
          for(const date of days)await pointer(cdp,`${datePopup} [data-date="${date}"]`);
          expected[column.id]={startDate:days[0],dueDate:days[1]};break;
        }
        case 'relation':await choose(cdp,control,person);expected[column.id]=[person];break;
        case 'checkbox':await choose(cdp,control,'unchecked');expected[column.id]=false;break;
      }
      if(kind==='text')await cdp.screenshot('task-custom-editor-880');
      await pointer(cdp,'.tm-title');
      const saved=await until(async()=>{const snapshot=await shared(cdp);const value=task(snapshot,id).customFields?.[column.id];try{assert.deepEqual(value,expected[column.id]);return snapshot;}catch{return false;}},'saved '+title);
      await waitForRevision(cdp,saved.revision);
    }
    const persisted=await shared(B);
    assert.deepEqual(task(persisted,id).customFields,expected);
    assert.equal(task(persisted,id).progress,40);
    assert.equal(task(persisted,id).riskLevel,'high');
    const ordinary=await B.invoke('edit_shared_workspace',{revision:persisted.revision,action:'save_task',payload:{...taskInput,id,description:'普通字段编辑'}});
    assert.deepEqual(task(ordinary,id).customFields,expected);
    await assert.rejects(()=>B.invoke('edit_shared_workspace',{revision:ordinary.revision,action:'set_task_field',payload:{id,columnId:definitions[0].id,value:101}}),/内容与表格设置不符/);
    record('nine real editors save typed values, an authenticated member reads them, and ordinary edits retain the fields and built-in progress');

    await waitForRevision(cdp,ordinary.revision);
    await viewport(cdp,1180);
    await openProject(cdp,projectName);
    await layout(cdp,1180);
    const textColumn=definitions[1];
    await click(cdp,'表格设置','.tm-table-tools');
    await pointer(cdp,label('编辑共享列：验收备注'));
    assert(!await cdp.evaluate(`document.querySelector(${JSON.stringify(typeInput)}).disabled`));
    await input(cdp,titleInput,'验收说明');
    await click(cdp,'保存列','.ant-modal');
    await until(()=>exists(cdp,label('编辑共享列：验收说明')),'renamed definition');
    await until(()=>exists(cdp,label('显示验收说明')),'renamed populated column');
    await click(cdp,'应用','.ant-modal');
    const update=await shared(cdp);
    assert.equal(update.data.taskCustomColumns.find(column=>column.id===textColumn.id).config.title,'验收说明');
    assert.equal(task(update,id).customFields[textColumn.id],expected[textColumn.id]);
    await pointer(cdp,`${table} ${label(`编辑验收说明：${taskName}`)}`,2);
    await cdp.screenshot('project-task-custom-editor-1180');
    await input(cdp,`${table} .tt-cell-editor ${label('验收说明')}`,'');
    await pointer(cdp,'.tm-title');
    const cleared=await until(async()=>{const snapshot=await shared(cdp);return task(snapshot,id).customFields[textColumn.id]===undefined&&snapshot;},'field cleared');
    await waitForRevision(cdp,cleared.revision);
    await click(cdp,'新建任务','.tt-toolbar');
    await input(cdp,label('新任务名称'),'带自定义值的新任务');
    await input(cdp,`${table} .tt-draft-row ${label('验收说明')}`,'创建时一并保存');
    await pointer(cdp,'.tm-title');
    const created=await until(async()=>{
      const snapshot=await shared(cdp);
      return snapshot.data.tasks.some(item=>item.title==='带自定义值的新任务'&&item.customFields?.[textColumn.id]==='创建时一并保存')&&snapshot;
    },'new task and custom field saved together');
    await waitForRevision(cdp,created.revision);
    assert.equal(created.revision,cleared.revision+1);
    await navigate(cdp,'任务跟踪');
    assert(await exists(cdp,`${table} ${label(`编辑验收说明：${taskName}`)}`));
    record('1180px: project tasks share the renamed column and clearing saves to the original task');

    await close(admin);
    admin=await start('A',20701,{},'overview');cdp=admin.cdp;
    const resumed=await shared(cdp);
    assert.equal(task(resumed,id).riskLevel,'high');
    assert.equal(task(resumed,id).customFields[definitions[0].id],100);
    assert.equal(task(resumed,id).customFields[definitions[8].id],false);
    assert.equal(task(resumed,id).customFields[textColumn.id],undefined);
    await until(async()=> (await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected),'member reconnected');
    await shared(B);
    await cdp.invoke('stop_workgroup');
    await until(async()=>!(await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected),'admin offline');
    const outbox=await B.invoke('save_offline_edit',{revision:resumed.revision,action:'set_task_field',payload:{id,columnId:definitions[8].id,value:true},requestId:randomUUID()});
    assert.equal(outbox.edits.length,1);
    await cdp.invoke('start_workgroup');
    await until(async()=> (await B.invoke('get_workgroup_status')).devices.some(device=>device.role==='admin'&&device.connected),'member reconnected after offline edit');
    await until(async()=>task(await shared(cdp),id).customFields[definitions[8].id]===true,'offline edit replayed');
    record('restart retains values and an offline custom cell edit uploads after reconnecting');
    await close(member);await close(admin);
  }catch(error){
    if(cdp)await cdp.screenshot('task-custom-column-failure').catch(()=>{});
    console.error(error);process.exitCode=1;
  }finally{
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
    fs.writeFileSync(path.join(runDir,'task-custom-column-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results},null,2));
    console.log('Evidence: '+runDir);
  }
})();
