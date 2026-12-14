const {start,close,children,clients,click,input,runDir,until,assert,binarySha256}=require('./desktop-acceptance-harness.cjs');

const adminPort=20771,memberPort=20772;
const editor='.tt-cell-editor textarea[aria-label="执行情况"]';
const editorExpression=`document.querySelector(${JSON.stringify(editor)})`;
const draftPrefix='teammanager:editor-drafts:v1:';
const firstNote='现场原有执行情况';
const draftNote='现场新记录\n中文输入和重启恢复';
const failureNote='本机落盘失败时可复制的输入';
let member;

const wait=(client,expression,label,timeout=20000)=>until(()=>client.evaluate(expression),label,timeout);
const key=(client,key,code,windowsVirtualKeyCode,modifiers=0)=>client.send('Input.dispatchKeyEvent',{
  type:'keyDown',key,code,windowsVirtualKeyCode,modifiers,
}).then(()=>client.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode,modifiers}));
const read=(client)=>client.evaluate(`(()=>{const input=${editorExpression};return input&&{
  value:input.value,focused:document.activeElement===input,start:input.selectionStart,end:input.selectionEnd,
};})()`);

async function openNote(client,id){
  const selector=`[data-cell-table="tasks"][data-cell-row="${id}"][data-cell-field="executionNote"]`;
  const cell=`document.querySelector(${JSON.stringify(selector)})`;
  await wait(client,`!!${cell}`,'任务执行情况单元格');
  await client.evaluate(`${cell}.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await wait(client,`!!${editorExpression}`,'执行情况编辑器');
}

async function tasksPage(client){
  const button="[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent==='任务跟踪')?.closest('button')";
  await wait(client,`!!(${button})&&!(${button}).disabled`,'任务跟踪已可访问');
  await client.evaluate(`(${button}).click()`);
  await wait(client,"!!document.querySelector('.tt-view-switch')",'任务表视图');
  const ownerButton="[...document.querySelectorAll('.tt-view-switch button')].find(button=>button.textContent==='负责人视图')";
  await client.evaluate(`if((${ownerButton}).getAttribute('aria-pressed')!=='true')(${ownerButton}).click()`);
}

(async()=>{
  console.log({runDir,binarySha256});
  const admin=await start('A',adminPort);
  member=await start('B',memberPort);
  const a=admin.cdp;
  let b=member.cdp;
  await a.invoke('create_workgroup',{name:'隔离草稿验收',port:48771});
  const {key:invitation}=await a.invoke('get_workgroup_invitation');
  await b.invoke('join_workgroup',{key:invitation,port:48772});
  let workspace=await a.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  const edit=async(action,payload)=>{workspace=await a.invoke('edit_shared_workspace',{revision:workspace.revision,action,payload});};
  const db=async()=> (await a.invoke('get_shared_workspace')).snapshot;
  await edit('save_person',{name:'编辑成员',role:'研发',department:'验收',email:'',active:true});
  const ownerId=workspace.data.people.find(person=>person.name==='编辑成员').id;
  await edit('save_person',{name:'另一负责人',role:'协调',department:'验收',email:'',active:true});
  const otherId=workspace.data.people.find(person=>person.name==='另一负责人').id;
  await edit('bind_device_person',{deviceId:(await b.invoke('get_local_device')).device_id,personId:ownerId});
  await edit('save_project',{name:'草稿验收项目',code:'DFT',description:'',ownerId,memberIds:[ownerId,otherId],
    status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
  const projectId=workspace.data.projects[0].id;
  const task={title:'多人草稿验收任务',projectId,ownerId,description:'',executionNote:firstNote,status:'in_progress',priority:'medium',
    startDate:'',dueDate:'',collaboratorIds:[otherId],progress:30,milestone:false,dependencyIds:[]};
  await edit('save_task',task);
  const id=workspace.data.tasks[0].id;

  await tasksPage(b);
  await b.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await openNote(b,id);
  await b.evaluate(`window.draftCompositionEvents=[];
    for(const type of ['compositionstart','compositionend'])${editorExpression}.addEventListener(type,event=>window.draftCompositionEvents.push(event.type));
    ${editorExpression}.select();`);
  await b.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
  await wait(b,"window.draftCompositionEvents.includes('compositionstart')",'WebView 原生输入法组词开始');
  const pressComposingEnter=`${editorExpression}.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,isComposing:true,keyCode:229}));`;
  await b.evaluate(pressComposingEnter);
  assert.equal((await db()).data.tasks[0].executionNote,firstNote);
  assert.ok((await read(b)).focused);
  await b.send('Input.insertText',{text:'中文组词'});
  await wait(b,"window.draftCompositionEvents.includes('compositionend')",'WebView 原生输入法组词结束');
  await input(b,editor,'远程更新时应保留这段文字');
  await b.evaluate(`${editorExpression}.setSelectionRange(2,8,'backward')`);
  await edit('save_task',{...task,id,ownerId:otherId,collaboratorIds:[ownerId],progress:50});
  await wait(b,`document.querySelector('[data-task-owner="${otherId}"] [data-cell-field="progress"]')?.innerText.includes('50%')`,'更新负责人和进度同时可见',35000);
  assert.deepEqual(await read(b),{value:'远程更新时应保留这段文字',focused:true,start:2,end:8});
  await key(b,'Escape','Escape',27);
  await wait(b,`!${editorExpression}`,'Esc 退出当前编辑');
  assert.equal((await db()).data.tasks[0].executionNote,firstNote);
  assert.equal(await b.evaluate(`Object.keys(localStorage).filter(key=>key.startsWith(${JSON.stringify(draftPrefix)})).length`),0);
  console.log('PASS 原生输入法已组词，组词期间 Ctrl+Enter 未保存，远端负责人和进度更新后仍保留输入、焦点与选区，Esc 已取消');

  await edit('save_task',{...task,id,progress:50});
  await wait(b,`!!document.querySelector('[data-task-owner="${ownerId}"] [data-cell-field="executionNote"]')`,'重新分配任务后可编辑',35000);
  await openNote(b,id);
  await input(b,editor,draftNote);
  await wait(b,"document.body.innerText.includes('草稿已保存')",'停顿后草稿已落盘');
  assert.equal((await db()).data.tasks[0].executionNote,firstNote);
  const profile=member.dir;
  await close(member);
  member=await start('B',memberPort,{},'overview',false,undefined,profile);
  b=member.cdp;
  await b.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await wait(b,"document.body.innerText.includes('恢复编辑')",'关闭并重启后提示恢复草稿',35000);
  await click(b,'恢复编辑');
  await wait(b,`(${editorExpression})?.value===${JSON.stringify(draftNote)}`,'恢复任务多行执行原文');
  await key(b,'Enter','Enter',13,2);
  await wait(b,`!${editorExpression}`,'Ctrl+Enter 成功提交恢复草稿');
  await until(async()=> (await db()).data.tasks[0].executionNote===draftNote,'恢复内容同步到管理员',35000);
  assert.equal(await b.evaluate(`Object.keys(localStorage).filter(key=>key.startsWith(${JSON.stringify(draftPrefix)})).length`),0);
  console.log('PASS 草稿自动落盘、关窗退出、同隔离配置重启、恢复多行内容、Ctrl+Enter 落库后清除草稿');

  await openNote(b,id);
  await b.evaluate(`(()=>{const original=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){
    if(key.startsWith(${JSON.stringify(draftPrefix)}))throw new DOMException('isolated draft storage failure','QuotaExceededError');
    return original.call(this,key,value);
  };})()`);
  await input(b,editor,failureNote);
  await b.evaluate(`${editorExpression}.setSelectionRange(1,6)`);
  const requestClose=()=>b.invoke('plugin:window|close',{label:'main'});
  await requestClose();
  await wait(b,"document.body.innerText.includes('放弃草稿并关闭')",'写入失败显示关闭选择');
  assert.equal(await b.evaluate("document.querySelector('textarea[aria-label=未保存的原文]').value"),failureNote);
  assert.equal(await b.evaluate("[...document.querySelectorAll('.ant-modal button')].some(button=>button.textContent==='复制原文')"),true);
  await requestClose();
  await click(b,'返回编辑');
  await wait(b,`document.activeElement===${editorExpression}`,'取消关闭恢复编辑焦点');
  assert.deepEqual(await read(b),{value:failureNote,focused:true,start:1,end:6});
  await requestClose();
  await wait(b,"document.body.innerText.includes('放弃草稿并关闭')",'关闭保护允许再次操作');
  await click(b,'放弃草稿并关闭').catch(error=>{if(member.proc.exitCode===null)throw error;});
  await until(()=>member.proc.exitCode!==null,'明确放弃后正常退出');
  assert.equal(member.proc.exitCode,0);
  assert.equal((await db()).data.tasks[0].executionNote,draftNote);
  await close(admin);
  console.log('PASS 隔离模拟落盘失败，原文可复制，反复关窗和取消可返回，明确放弃后正常退出');
})().catch(async error=>{
  console.error(error);
  process.exitCode=1;
  if(member?.proc.exitCode===null)await member.cdp.screenshot('draft-acceptance-failure').catch(()=>{});
}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
