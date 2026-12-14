// Real WebView2, Tauri IPC and SQLite. Fixed acceptance-feature binary and isolated directories only.
const {fs,path,assert,root,runDir,binary,binarySha256,children,clients,results,record,start,input,close,until}=require('./desktop-acceptance-harness.cjs');
const {execFileSync}=require('node:child_process');
const {isDeepStrictEqual}=require('node:util');
const {DatabaseSync}=require('node:sqlite');
const childEnv={PATH:path.join(process.env.SystemRoot,'System32')};
const nav=async(cdp,name)=>{await cdp.evaluate(`(()=>{const e=[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(name)});if(!e)throw Error('Missing navigation');e.closest('button').click();})()`);await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(name)}`),'navigation '+name);};
async function point(cdp,selector,double=false){
  const rect=await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...rect});
  await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:double?2:1,...rect});
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:double?2:1,...rect});
}
(async()=>{
  let app;
  try{
    app=await start('A',22989,childEnv,'overview');
    let cdp=app.cdp;
    const layout=await cdp.evaluate(`({url:location.href,background:getComputedStyle(document.body).backgroundColor,sidebar:getComputedStyle(document.querySelector('.tm-sidebar')).backgroundColor,menus:document.querySelectorAll('.tm-nav-name').length})`);
    assert(layout.url.includes('tauri.localhost')||layout.url.startsWith('tauri://'));assert.equal(layout.background,'rgb(245, 247, 251)');assert.equal(layout.sidebar,'rgb(255, 255, 255)');assert.equal(layout.menus,9);
    record('bundled native workspace starts without Node in PATH; desktop blue/white palette and all nine consolidated navigation entries',{layout});
    const member=await cdp.invoke('create_member',{displayName:'旧桌面成员',role:'owner'});
    const project=await cdp.invoke('create_project',{name:'旧桌面项目',description:'保留原桌面资料'});
    const legacyTask=(await cdp.invoke('create_task',{projectId:project,title:'旧桌面任务'})).id;
    // Force the trailing-zero timestamp that previously caused legacy reads to fail.
    // The harness has verified that app.dir is an isolated acceptance directory.
    const fixtureDb=path.join(app.dir,'teammanager.db');
    assert(fs.realpathSync(fixtureDb).startsWith(fs.realpathSync(runDir)+path.sep));
    const fixture=new DatabaseSync(fixtureDb);
    try{
      const changed=fixture.prepare('UPDATE projects SET created_at = ?, updated_at = ? WHERE project_id = ?')
        .run(Date.parse('2026-12-14T14:35:11.600Z'),Date.parse('2026-12-14T14:35:11.610Z'),project);
      assert.equal(changed.changes,1);
    }finally{fixture.close();}
    let snapshot=await cdp.invoke('get_workspace');assert(snapshot.data.people.some(p=>p.id===member));assert(snapshot.data.projects.some(p=>p.id===project));assert(snapshot.data.tasks.some(t=>t.id===legacyTask));
    const readProject=snapshot.data.projects.find(p=>p.id===project);
    assert.equal(Date.parse(readProject.createdAt),Date.parse('2026-12-14T14:35:11.600Z'));
    assert.equal(Date.parse(readProject.updatedAt),Date.parse('2026-12-14T14:35:11.610Z'));
    record('legacy timestamps ending in zeros retain the exact milliseconds on read');
    const post=async(action,payload)=>snapshot=await cdp.invoke('mutate_workspace',{revision:snapshot.revision,action,payload});
    await post('save_person',{name:'新增人员',role:'研发',department:'验收组',email:'',active:true,accountEmail:'pending@example.test'});snapshot=await cdp.invoke('get_workspace');assert.equal((await cdp.invoke('list_members')).length,1,'business personnel do not grant device membership');
    await post('save_project',{...snapshot.data.projects.find(p=>p.id===project),code:'LOCAL-01'});
    await post('save_task',{...snapshot.data.tasks.find(t=>t.id===legacyTask),status:'in_progress'});
    const task=(title,parentTaskId,progress=35)=>({projectId:project,parentTaskId,title,description:'',executionNote:'原始进展',ownerId:member,collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'2026-10-27',dueDate:'2026-11-30',progress,dependencyIds:[],milestone:false});
    await post('save_task',task('二级标题',legacyTask));const middle=snapshot.data.tasks.at(-1).id;
    await post('save_task',task('三级执行项',middle,75));const leaf=snapshot.data.tasks.at(-1).id;
    assert.equal(snapshot.data.tasks.find(t=>t.id===legacyTask).progress,75);assert.equal(snapshot.data.tasks.find(t=>t.id===middle).progress,75);
    await post('save_market',{customer:'验收需求方',importance:5,requirement:'设备状态监测与现场试验',ownerIds:[member],status:'需求对接',counterpart:'运维部门',requirementIncomplete:false});
    await post('save_procurement',{projectId:project,title:'桌面采购流程',description:'隔离测试',ownerId:member,supplier:'验收供应方',amount:100.25,dueDate:'2026-11-30',status:'active',steps:[{name:'采购申请',ownerId:member,status:'pending',dueDate:'',note:''},{name:'到货验收',ownerId:member,status:'pending',dueDate:'',note:''}]});
    const stale=snapshot.revision;await post('add_update',{kind:'task',id:leaf,text:'保留原生动态'});await assert.rejects(()=>cdp.invoke('mutate_workspace',{revision:stale,action:'add_update',payload:{kind:'task',id:leaf,text:'过时动作'}}),/conflict|版本/);
    record('legacy identities and records convert, hierarchical progress and all business records use native SQLite; stale version rejected');
    const expectedLocal=structuredClone(snapshot);
    const shared=async()=> (await cdp.invoke('get_shared_workspace')).snapshot;
    await cdp.invoke('create_workgroup',{name:'原生桌面工作台回归',port:50989});
    snapshot=await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
    assert.equal(snapshot.data.projects.find(p=>p.id===project).name,'旧桌面项目');
    await cdp.evaluate('location.reload()');await until(()=>cdp.evaluate("Boolean(document.querySelector('.tm-shell'))"),'workspace reload');await nav(cdp,'任务跟踪');
    await until(()=>cdp.evaluate("document.body.textContent.includes('三级执行项')&&document.body.textContent.includes('共 3 项任务')"),'copied workspace renders all three tasks');
    await cdp.screenshot('desktop-workspace-tasks');
    await point(cdp,'[aria-label="编辑执行情况：三级执行项"]',true);await until(()=>cdp.evaluate("Boolean(document.querySelector('.tt-cell-editor textarea'))"),'inline note editor');
    await input(cdp,'.tt-cell-editor textarea','真实桌面自动保存\n换行保留');await point(cdp,'.tm-title');
    await until(async()=>{snapshot=await shared();return snapshot.data.tasks.find(t=>t.id===leaf).executionNote==='真实桌面自动保存\n换行保留';},'native blur autosave');
    await until(()=>cdp.evaluate("!document.querySelector('.tt-cell-editor')"),'editor finished');
    await point(cdp,'button[aria-label="添加“三级执行项”的子任务"]');await until(()=>cdp.evaluate("Boolean(document.querySelector('[aria-label=\"新任务名称\"]'))"),'horizontal child row');
    await input(cdp,'[aria-label="新任务名称"]','四级新增任务');await point(cdp,'.tm-title');
    await until(async()=>{snapshot=await shared();return snapshot.data.tasks.some(t=>t.title==='四级新增任务'&&t.parentTaskId===leaf);},'horizontal child autosave');
    await until(()=>cdp.evaluate("document.body.textContent.includes('共 4 项任务')&&!document.querySelector('.tt-draft-row')"),'count changed without refresh');
    record('real double-click and outside-click autosave, multiline notes, horizontal child creation, four-level expansion and live counts');
    await nav(cdp,'项目管理');await point(cdp,'[aria-label="查看项目详情：旧桌面项目"]');await until(()=>cdp.evaluate("document.body.textContent.includes('四级新增任务')"),'shared project hierarchy');
    await cdp.screenshot('desktop-workspace-project-detail');
    await nav(cdp,'采购管理');assert(await cdp.evaluate("document.body.textContent.includes('桌面采购流程')"));
    await point(cdp,'button[aria-label^="采购动态"]');await until(()=>cdp.evaluate("Boolean(document.querySelector('.tm-modal textarea'))"),'tracking editor');await input(cdp,'.tm-modal textarea','尚未保存的跟踪草稿');await cdp.invoke('plugin:window|close',{label:'main'});await until(()=>cdp.evaluate("document.body.textContent.includes('请先保存或关闭当前编辑窗口')"),'unsaved modal close protection');assert.equal(app.proc.exitCode,null);await point(cdp,'.tm-modalhead .tm-iconbtn');
    await until(()=>cdp.evaluate("Boolean(document.querySelector('.ant-modal-confirm'))"),'unsaved activity requires discard confirmation');await point(cdp,'.ant-modal-confirm .ant-btn-primary');
    await nav(cdp,'人员管理');assert(await cdp.evaluate("document.body.textContent.includes('旧桌面成员')"));
    await nav(cdp,'市场开发');assert(await cdp.evaluate("document.body.textContent.includes('设备状态监测与现场试验')"));await cdp.screenshot('desktop-workspace-market');
    record('project detail hierarchy, procurement, personnel and market pages share the native workspace and original desktop skin');
    await nav(cdp,'任务跟踪');await point(cdp,'[aria-label="归档任务：旧桌面任务"]');await until(()=>cdp.evaluate("Boolean(document.querySelector('.ant-modal-confirm'))"),'Ant Design confirmation');await point(cdp,'.ant-modal-confirm .ant-btn-primary');
    await until(async()=>{snapshot=await shared();return snapshot.data.tasks.every(t=>t.archived);},'native branch archive');
    await nav(cdp,'归档档案');await cdp.evaluate("[...document.querySelectorAll('.tm-tab')].find(e=>e.textContent.trim().startsWith('任务')).click()");await until(()=>cdp.evaluate("document.body.textContent.includes('四级新增任务')"),'archive four-level tree');await cdp.screenshot('desktop-workspace-archive');
    assert(snapshot.data.tasks.find(t=>t.id===leaf).archiveContext.ancestors.length===2);
    record('desktop-themed confirmation and native branch archive retain hierarchy, state, progress and history');
    const expected=structuredClone(snapshot);await close(app);app=await start('A',22989,childEnv,'overview');cdp=app.cdp;snapshot=await shared();assert(isDeepStrictEqual(snapshot.data,expected.data));assert(isDeepStrictEqual(snapshot.activities,expected.activities));
    const localAfter=await cdp.invoke('get_workspace');
    assert(isDeepStrictEqual(localAfter.data,expectedLocal.data));
    assert(isDeepStrictEqual(localAfter.activities,expectedLocal.activities));
    await nav(cdp,'工作组与网络');assert.equal((await cdp.invoke('get_workgroup_status')).configured,true);const diagnostics=await cdp.invoke('get_network_diagnostics');assert.equal(diagnostics.endpoint_started,true);await cdp.screenshot('desktop-workspace-network');
    record('real process restart preserves business data/history and original workgroup/network diagnostics remain available');
    await close(app);app=null;
    // Only an explicitly supplied synthetic fixture may be used for optional import checks.
    const sourcePath=process.env.TM_WORKSPACE_REHEARSAL_SOURCE;
    if(sourcePath){
      const source=JSON.parse(fs.readFileSync(sourcePath,'utf8')),db=path.join(runDir,'A','teammanager.db');
      const preview=JSON.parse(execFileSync(binary,['--workspace-import',sourcePath,'--database',db,'--dry-run'],{env:{...process.env,...childEnv},windowsHide:true,encoding:'utf8',timeout:60000}));assert(!preview.report.applied);
      const begin=Date.now();const applied=JSON.parse(execFileSync(binary,['--workspace-import',sourcePath,'--database',db],{env:{...process.env,...childEnv},windowsHide:true,encoding:'utf8',timeout:120000}));assert(applied.report.applied);assert(applied.legacyRecordsPreserved);assert(applied.dataReadbackVerified);
      app=await start('A',22989,childEnv,'overview');snapshot=await app.cdp.invoke('get_workspace');
      for(const key of ['people','projects','tasks','procurements','marketOpportunities'])for(const item of source.data[key]||[])assert(isDeepStrictEqual(snapshot.data[key].find(t=>t.id===item.id),item),'source record mismatch '+key+' '+item.id);
      assert(snapshot.data.projects.some(p=>p.id===project));assert.equal(snapshot.data.tasks.find(t=>t.id===leaf).executionNote,'真实桌面自动保存\n换行保留');
      await close(app);app=null;
      const repeated=JSON.parse(execFileSync(binary,['--workspace-import',sourcePath,'--database',db],{env:{...process.env,...childEnv},windowsHide:true,encoding:'utf8',timeout:120000}));assert(!repeated.report.applied);assert(repeated.dataReadbackVerified);assert.equal(repeated.report.desktopRevisionAfter,applied.report.desktopRevisionAfter);
      record('full current site data rehearsed against existing native data, field-by-field readback after restart and repeat import without overwrite',{sourceRevision:source.revision,counts:applied.report.counts,elapsedMs:Date.now()-begin});
    }
    fs.writeFileSync(path.join(root,'docs/verification',process.env.TM_ACCEPTANCE_REPORT||'desktop-workspace-acceptance.json'),JSON.stringify({passed:true,binarySha256,results,runDir,productionDataTouched:false,nodeInChildPath:false},null,2));
  }catch(error){console.error(error);process.exitCode=1;fs.writeFileSync(path.join(runDir,'failure.txt'),String(error.stack||error));fs.writeFileSync(path.join(root,'docs/verification',process.env.TM_ACCEPTANCE_REPORT||'desktop-workspace-acceptance.json'),JSON.stringify({passed:false,binarySha256,results,runDir,productionDataTouched:false,nodeInChildPath:false,error:String(error)},null,2));}
  finally{if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());for(const c of clients)c.ws.close();for(const p of children)if(p.exitCode===null)p.kill();}
})();
