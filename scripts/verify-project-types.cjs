const {assert,binarySha256,children,click,clients,close,delay,fs,input,path,record,results,runDir,start,until,waitForRevision}=require('./desktop-acceptance-harness.cjs');
const q=JSON.stringify;
const expectedVersion=process.env.TM_PREVIEW_EXPECTED_VERSION;
const label=text=>`[aria-label=${q(text)}]`;
const typeId='07436fca-805b-4b22-8bb2-4509599bcf47';
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const press=(cdp,l)=>cdp.evaluate(`document.querySelector(${q(label(l))}).click()`);
const goto=async(cdp,page)=>{
  await until(()=>cdp.evaluate(`Boolean([...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${q(page)})?.closest('button:enabled'))`),page);
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${q(page)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${q(page)}`),page);
};
const select=(cdp,l,value)=>cdp.evaluate(`(() => {const control=document.querySelector('select'+${q(label(l))});
  if(!control||control.disabled)throw Error('Select unavailable: '+${q(l)});
  control.focus();control.value=${q(value)};control.dispatchEvent(new Event('change',{bubbles:true}));})()`);
const leave=cdp=>cdp.evaluate("document.querySelector('.tm-nav-link.active').focus()");
const settings=cdp=>click(cdp,'表格设置','.tm-table-tools');
const apply=cdp=>click(cdp,'应用','.ant-modal');
const saveColumn=cdp=>click(cdp,'保存列','.ant-modal');
const aligned=(cdp,table,header,attribute,inner)=>cdp.evaluate(`(() => {
  const node=document.querySelector(${q(table)}),heading=node.querySelector(${q(`[${attribute}="${header}"]`)});
  const cell=node.querySelector('tbody tr.tt-task-row').cells[heading.cellIndex];
  const text=${inner?q(inner):'null'};
  return [getComputedStyle(heading).textAlign,getComputedStyle(text?cell.querySelector(text):cell).textAlign];
})()`);

(async()=>{
  const admin=await start('A',20891),member=await start('B',20892),cdp=admin.cdp,B=member.cdp;
  const version=(await cdp.invoke('get_app_info')).version;
  if(expectedVersion)assert.equal(version,expectedVersion);
  await cdp.invoke('create_workgroup',{name:'隔离表格设置验收',port:49691});
  const {key}=await cdp.invoke('get_workgroup_invitation');
  await B.invoke('join_workgroup',{key,port:49692});
  let s=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{s=await cdp.invoke('edit_shared_workspace',{revision:s.revision,action,payload});};
  const project={name:'已有项目',code:'',description:'既有说明',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};
  await edit('save_project',project);
  const id=s.data.projects[0].id;
  await edit('save_task',{projectId:id,title:'已有任务',description:'',ownerId:'',collaboratorIds:[],startDate:'',dueDate:'',status:'todo',priority:'medium',progress:0,dependencyIds:[],milestone:false});
  const taskId=s.data.tasks[0].id;
  await edit('save_task_column',{config:{title:'数量说明',kind:'text'}});
  const taskColumn=s.data.taskCustomColumns[0].id;
  await edit('set_task_field',{id:taskId,columnId:taskColumn,value:'42'});
  await waitForRevision(cdp,s.revision);

  await goto(cdp,'项目管理');
  assert.deepEqual(await cdp.evaluate("[...document.querySelectorAll('.pt-table thead th')].slice(0,2).map(th=>th.textContent.trim())"),['类型','项目名称']);
  await settings(cdp);
  await input(cdp,label('项目说明表头'),'背景');
  await press(cdp,'编辑共享列：类型');
  await input(cdp,label('新列标题'),'项目类型');
  await input(cdp,label('单选列选项'),'研发\n交付');
  await saveColumn(cdp);
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(label('编辑共享列：项目类型'))}))`),'type options saved');
  assert(await cdp.evaluate(`(()=>{const row=document.querySelector(${q(label('编辑共享列：项目类型'))}).closest('tr');
    return row.querySelector('[aria-label="项目类型文字对齐"]')&&row.textContent.includes('研发、交付');
  })()`));
  assert.equal(await cdp.evaluate("document.querySelector('[aria-label=项目说明表头]').value"),'背景');
  await select(cdp,'项目说明显示类型','tag');
  {
    await select(cdp,'项目类型文字对齐','right');
    await select(cdp,'项目名称文字对齐','center');
    await select(cdp,'项目说明文字对齐','left');
  }
  await apply(cdp);
  assert.equal(await cdp.evaluate("document.querySelector('.pt-table th[data-column-id=description]').textContent.trim()"),'背景');
  assert.equal(await cdp.evaluate("document.querySelector('.pt-table .tm-column-display-tag').textContent.trim()"),'既有说明');
  await press(cdp,'编辑项目类型：已有项目');
  await select(cdp,'项目类型','研发');
  await leave(cdp);
  await until(()=>cdp.evaluate("document.querySelector('.pt-table .tm-cell-option-tag')?.textContent==='研发'"),'existing project tag rendered');
  s=await shared(cdp);
  await waitForRevision(B,s.revision);
  assert.equal((await shared(B)).data.tableFields.projects.cells[id][typeId],'研发');
  record('项目类型默认在项目名称前，团队共享可配置标签，系统列可修改标题和兼容显示类型');

  await click(cdp,'新建项目','.tt-toolbar');
  await input(cdp,label('新项目名称'),'新建交付项目');
  await select(cdp,'项目类型','交付');
  await leave(cdp);
  s=await until(async()=>{const latest=await shared(cdp);return latest.data.projects.length===2&&latest;},'save the new project and its label');
  const newId=s.data.projects.find(row=>row.name==='新建交付项目').id;
  assert.equal(s.data.tableFields.projects.cells[newId][typeId],'交付');
  record('新建项目时选择标签，项目和标签随同一次自动保存提交');
  {
    for(const [column,alignment] of [[`custom:${typeId}`,'right'],['name','center'],['description','left']]){
      assert.deepEqual(await aligned(cdp,'.pt-table',column,'data-column-id'),[alignment,alignment]);
    }
    assert.deepEqual(await aligned(cdp,'.pt-table','name','data-column-id','.tt-editable-cell'),['center','center']);
    record('项目表的左对齐、居中和右对齐同时应用到表头和行内文字');
  }

  await waitForRevision(cdp,s.revision);
  await goto(cdp,'任务跟踪');
  await settings(cdp);
  await press(cdp,'编辑共享列：数量说明');
  await input(cdp,label('新列标题'),'数量');
  await select(cdp,'新列内容类型','number');
  await saveColumn(cdp);
  await until(()=>cdp.evaluate(`Boolean(document.querySelector(${q(label('编辑共享列：数量'))}))`),'converted existing task column');
  await select(cdp,'数量文字对齐','center');
  await apply(cdp);
  s=await shared(cdp);
  assert.equal(s.data.taskCustomColumns[0].config.kind,'number');
  assert.equal(s.data.tasks[0].customFields[taskColumn],42);
  await assert.rejects(()=>cdp.invoke('edit_shared_workspace',{revision:s.revision,action:'save_task_column',payload:{id:taskColumn,config:{kind:'date',title:'数量'}}}),/无法转换/);
  assert.equal((await shared(cdp)).revision,s.revision);
  record('已有值的任务自定义列可改名和安全转换类型，无法转换时保留原列和数据');
  await delay(500);
  await close(member);
  await close(admin);
  {
    const restarted=await start('A',20893,{},'overview'),next=restarted.cdp;
    await goto(next,'任务跟踪');
    assert.deepEqual(await aligned(next,'.task-tracking-table',`custom:${taskColumn}`,'data-task-column'),['center','center']);
    await goto(next,'项目管理');
    assert.deepEqual(await aligned(next,'.pt-table',`custom:${typeId}`,'data-column-id'),['right','right']);
    await settings(next);
    await click(next,'恢复默认','.ant-modal');
    await apply(next);
    assert.equal(await next.evaluate("document.querySelector('.pt-table th[data-column-id=name]').hasAttribute('data-column-align')"),false);
    assert.equal((await shared(next)).revision,s.revision);
    record('任务自定义列和项目列的对齐方式重启后保留，恢复默认只影响本机显示');
    await delay(500);
    await close(restarted);
  }
  fs.writeFileSync(path.join(runDir,'project-type-results.json'),JSON.stringify({version,binarySha256,results},null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
