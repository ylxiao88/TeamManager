const {assert,binary,path,runDir,fs,clients,children,start,close,until,waitForRevision,input}=require('./desktop-acceptance-harness.cjs');

const q=JSON.stringify;
const version=process.env.TM_PREVIEW_EXPECTED_VERSION||'0.2.37-beta.28';
const executable=process.env.TM_RESPONSIVENESS_BINARY||binary;
const editor='[aria-label="新任务名称"]';
const insert='button[aria-label="在“响应样本 0”下方添加子任务"]:enabled';
const visible=selector=>`document.querySelector(${q(selector)})?.getClientRects().length`;
const stats=values=>({median:[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)],samples:values});

const measure=(cdp,action,ready)=>cdp.evaluate(`new Promise((resolve,reject)=>{
  const start=performance.now();
  ${action};
  const check=()=>{
    if(${ready})return resolve(Math.round(performance.now()-start));
    if(performance.now()-start>15000)return reject(new Error('UI did not reach expected state'));
    requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
})`);
const click=selector=>`document.querySelector(${q(selector)}).click()`;

(async()=>{
  let app;
  try{
    app=await start('A',20823,{},'workgroup',false,executable);
    const cdp=app.cdp;
    assert.equal((await cdp.invoke('get_app_info')).version,version);
    await cdp.invoke('create_workgroup',{name:'隔离响应测试',port:51571});
    let snapshot=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:false});
    const edit=(action,payload)=>cdp.invoke('edit_shared_workspace',{revision:snapshot.revision,action,payload});
    snapshot=await edit('save_project',{name:'响应测试项目',code:'',description:'',ownerId:'',memberIds:[],status:'active',
      priority:'medium',startDate:'',dueDate:'',budget:0});
    const projectId=snapshot.data.projects[0].id;
    const results=[];
    let count=0;
    for(const size of [60,240]){
      while(count<size){
        const rows=Array.from({length:Math.min(size-count,99)},(_,i)=>({title:`响应样本 ${count+i}`,
          level:(count+i)%3===0?0:1,ownerId:'',startDate:'',dueDate:''}));
        snapshot=await edit('add_tasks',{projectId,rows});
        count+=rows.length;
      }
      await waitForRevision(cdp,snapshot.revision);
      await cdp.evaluate("[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='任务跟踪').closest('button').click()");
      await until(()=>cdp.evaluate(visible(insert)),'inline task insertion is available');
      const opening=[],adding=[],confirming=[],deleting=[],nativeAdd=[],nativeDelete=[];
      for(let i=0;i<6;i++){
        const title=`响应新增 ${size}-${i}`;
        const row=`tr[data-sort-row]:has([aria-label="更多任务操作：${title}"])`;
        const open=await measure(cdp,click(insert),`document.activeElement?.matches(${q(editor)})`);
        await input(cdp,editor,title);
        const add=await measure(cdp,`document.querySelector('[aria-label="新任务自动保存"]').requestSubmit()`,
          `${visible(row)}&&!document.querySelector(${q(editor)})`);
        const menu=`${row} [aria-haspopup="menu"]`;
        await cdp.evaluate(click(menu));
        const remove='.tt-context-menu button.danger';
        await until(()=>cdp.evaluate(visible(remove)),'delete action is visible');
        const accept='.ant-modal-confirm .ant-btn-primary';
        const confirmation=await measure(cdp,click(remove),visible(accept));
        const deleted=await measure(cdp,click(accept),`!document.querySelector(${q(row)})`);
        snapshot=(await cdp.invoke('get_shared_workspace')).snapshot;
        assert(snapshot.data.tasks.find(task=>task.title===title)?.deletedAt);
        if(i){opening.push(open);adding.push(add);confirming.push(confirmation);deleting.push(deleted);}
      }
      for(let i=0;i<3;i++){
        const title=`后端响应 ${size}-${i}`;
        let start=performance.now();
        snapshot=await edit('save_task',{projectId,title,description:'',ownerId:'',collaboratorIds:[],startDate:'',dueDate:'',
          status:'todo',priority:'medium',progress:0,dependencyIds:[],milestone:false});
        nativeAdd.push(Math.round(performance.now()-start));
        const id=snapshot.data.tasks.find(task=>task.title===title).id;
        start=performance.now();
        snapshot=await edit('delete_task',{id});
        nativeDelete.push(Math.round(performance.now()-start));
      }
      const sample={rows:size,open:stats(opening),add:stats(adding),confirm:stats(confirming),delete:stats(deleting),
        nativeAdd:stats(nativeAdd),nativeDelete:stats(nativeDelete)};
      results.push(sample);console.log(JSON.stringify(sample));
    }
    fs.writeFileSync(path.join(runDir,'task-response.json'),JSON.stringify({version,results},null,2));
    await close(app);
  }catch(error){console.error(error);process.exitCode=1;}
  finally{
    console.log('Response evidence: '+runDir);
    for(const client of clients)client.ws.close();
    for(const child of children)if(child.exitCode===null)child.kill();
  }
})();
