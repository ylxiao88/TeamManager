const {
  assert,fs,path,start,close,children,clients,input,runDir,until,record,results,binarySha256,delay,
}=require('./desktop-acceptance-harness.cjs');

const groupName='编辑提示隔离验收';
const taskTitle='两人同时编辑任务';
const initialNote='团队已存进展';
const editorSelector='.tt-cell-editor textarea';
const field='executionNote';

async function taskTable(client,recordId){
  const nav="[...document.querySelectorAll('.tm-nav-name')].find(node=>node.textContent==='任务跟踪')?.closest('button')";
  await until(()=>client.evaluate(`!!(${nav})&&!(${nav}).disabled`),'任务跟踪入口');
  await client.evaluate(`(${nav}).click()`);
  await until(()=>client.evaluate(`!!document.querySelector(${JSON.stringify(anchor(recordId))})`),'任务单元格',30000);
}

function anchor(recordId,fieldName=field){
  return `[data-cell-table="tasks"][data-cell-row="${recordId}"][data-cell-field="${fieldName}"]`;
}

function editingIn(client,recordId){
  return client.evaluate(`document.querySelector(${JSON.stringify(anchor(recordId)+' [data-edit-presence]')})?.textContent??''`);
}

async function openEditor(client,recordId,text){
  await client.evaluate(`document.querySelector(${JSON.stringify(anchor(recordId))}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await until(()=>client.evaluate(`!!document.querySelector(${JSON.stringify(editorSelector)})`),'长文本编辑器');
  await input(client,editorSelector,text);
}

async function discardEditor(client){
  await client.evaluate(`document.querySelector(${JSON.stringify(editorSelector)}).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  await until(()=>client.evaluate(`!document.querySelector(${JSON.stringify(editorSelector)})`),'退出单元格编辑');
}

(async()=>{
  const adminApp=await start('A',20581);
  const guestApp=await start('B',20582);
  const a=adminApp.cdp,b=guestApp.cdp;
  console.log(runDir,binarySha256);
  await a.invoke('create_workgroup',{name:groupName,port:48681});
  const {key}=await a.invoke('get_workgroup_invitation');
  await b.invoke('join_workgroup',{key,port:48682});
  const {group_id:group}=await a.invoke('get_workgroup_status');
  const aDevice=(await a.invoke('get_local_device')).device_id;
  const bDevice=(await b.invoke('get_local_device')).device_id;
  let snapshot=await a.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{
    snapshot=await a.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});
  };
  for(const [deviceId,name] of [[aDevice,'测试员甲'],[bDevice,'测试员乙']]){
    await edit('save_person',{name,role:'研发',department:'测试',email:'',active:true});
    const personId=snapshot.data.people.find(person=>person.name===name).id;
    await edit('bind_device_person',{deviceId,personId});
  }
  const ownerId=snapshot.data.people[0].id;
  await edit('save_project',{name:'编辑提示测试',code:'PRS',ownerId,memberIds:[],description:'',status:'active',priority:'medium',startDate:'',dueDate:'',budget:123});
  await edit('save_task',{
    title:taskTitle,projectId:snapshot.data.projects[0].id,ownerId,description:'其他字段',executionNote:initialNote,
    collaboratorIds:[],startDate:'',dueDate:'',status:'in_progress',priority:'medium',progress:20,milestone:false,dependencyIds:[],
  });
  const recordId=snapshot.data.tasks[0].id;
  await until(async()=>{
    const local=await b.invoke('read_workspace_sync');
    return local.snapshot?.data.tasks.some(task=>task.id===recordId);
  },'成员共享基线同步',30000);
  await Promise.all([taskTable(a,recordId),taskTable(b,recordId)]);

  const location={table:'tasks',record:recordId,field};
  const before=Date.now();
  await b.invoke('edit_presence_exchange',{group,cell:location,update:true});
  await until(async()=> (await editingIn(a,recordId)).includes('测试员乙'),'无续约的编辑提示出现',10000);
  await until(async()=> !(await editingIn(a,recordId)),'编辑提示过期',18000);
  assert(Date.now()-before>=12500,'lease disappeared before the permitted timeout');
  record('无心跳的编辑提示约 15 秒失效',{elapsedMs:Date.now()-before});

  const bDraft='乙尚未提交的内容';
  const aDraft='甲尚未提交的内容';
  await openEditor(b,recordId,bDraft);
  await until(async()=> (await editingIn(a,recordId)).includes('测试员乙'),'甲看到乙正在编辑',10000);
  const badge=await a.evaluate(`(() => {
    const caption=document.querySelector(${JSON.stringify(anchor(recordId)+' [data-edit-presence]')});
    return {color:caption.firstElementChild.style.color,field:caption.closest('[data-cell-field]').dataset.cellField,count:document.querySelectorAll('[data-edit-presence]').length};
  })()`);
  assert.match(badge.color,/^rgb\(/);
  assert.equal(badge.field,field);
  assert.equal(badge.count,1);
  assert(!JSON.stringify(await a.invoke('edit_presence_exchange',{group,cell:null,update:false})).includes(bDraft));
  assert.equal((await a.invoke('get_shared_workspace')).snapshot.data.tasks[0].executionNote,initialNote);
  record('同一字段显示编辑者姓名和颜色，未保存文字不进入团队数据',{color:badge.color});

  await openEditor(a,recordId,aDraft);
  await until(async()=> (await editingIn(b,recordId)).includes('测试员甲'),'乙看到甲正在编辑',10000);
  assert((await editingIn(a,recordId)).includes('测试员乙'));
  assert.equal(await a.evaluate(`document.querySelector(${JSON.stringify(editorSelector)}).value`),aDraft);
  assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(editorSelector)}).value`),bDraft);
  record('双方可同时编辑相同单元格');

  await discardEditor(b);
  await until(async()=> !(await editingIn(a,recordId)),'乙离开后释放提示',10000);
  assert.equal(await a.evaluate(`document.querySelector(${JSON.stringify(editorSelector)}).value`),aDraft);
  await discardEditor(a);
  await until(async()=> !(await editingIn(b,recordId)),'甲离开后释放提示',10000);
  await delay(200);
  await Promise.all([close(adminApp),close(guestApp)]);
  record('结束后双方提示释放，另一方草稿保持原样');
})().catch(error=>{
  console.error(error);process.exitCode=1;
}).finally(()=>{
  fs.writeFileSync(path.join(runDir,'edit-presence-results.json'),JSON.stringify({binarySha256,results,passed:!process.exitCode},null,2));
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
