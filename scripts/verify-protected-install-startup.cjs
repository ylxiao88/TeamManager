// Runs against the acceptance executable and a temporary, isolated Windows ACL fixture.
const {execFileSync,spawn}=require('node:child_process');
const {once}=require('node:events');
const {fs,path,assert,root,runDir,binary,binarySha256,children,clients,results,record,start,close,until}=require('./desktop-acceptance-harness.cjs');

(async()=>{let app,failing,restricted;const directory=path.join(runDir,'A');const protectedPath=path.join(directory,'install-fixture');
  const marker=path.join(directory,'database-in-install-directory');
  const sid=execFileSync('whoami.exe',['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true}).match(/S-1-[\d-]+/)?.[0];
  try{
    assert.ok(sid&&protectedPath.startsWith(runDir+path.sep));
    app=await start('A',20608);
    assert(!(await app.cdp.invoke('get_app_info')).using_user_data_fallback);
    const original=await app.cdp.invoke('get_workspace');
    const saved=await app.cdp.invoke('mutate_workspace',{revision:original.revision,action:'save_project',payload:{name:'旧库验收项目',code:'protected-028',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0}});
    await close(app);app=null;
    fs.mkdirSync(protectedPath);
    execFileSync('icacls.exe',[protectedPath,'/deny',`*${sid}:(WD,AD)`],{windowsHide:true});
    restricted=protectedPath;
    const options={TM_ACCEPTANCE_STORAGE_PROFILE:'installation'};
    app=await start('A',20608,options);
    assert.equal((await app.cdp.invoke('get_app_info')).using_user_data_fallback,true);
    const current=await app.cdp.invoke('get_workspace');
    assert.deepEqual(current.data,saved.data);
    assert.equal(current.revision,saved.revision);
    await until(()=>app.cdp.evaluate(`document.body.innerText.includes('安装目录不可写，当前使用用户数据目录。')`),'fallback notice');
    assert(!fs.existsSync(marker));
    assert(!fs.existsSync(path.join(protectedPath,'data')));
    await close(app);app=null;
    record('Windows actually denies creation in the install directory, and startup keeps the original database and shows the fallback notice');

    execFileSync('icacls.exe',[protectedPath,'/remove:d',`*${sid}`],{windowsHide:true});
    restricted=undefined;
    const data=path.join(protectedPath,'data');
    fs.mkdirSync(data);
    execFileSync('icacls.exe',[data,'/deny',`*${sid}:(WD)`],{windowsHide:true});
    restricted=data;
    app=await start('A',20608,options);
    assert((await app.cdp.invoke('get_app_info')).using_user_data_fallback);
    assert.deepEqual((await app.cdp.invoke('get_workspace')).data,saved.data);
    assert(!fs.existsSync(marker));
    await close(app);app=null;
    record('an existing data directory that allows subdirectories but denies adding files also keeps the original database');

    fs.writeFileSync(marker,'moving');
    const output=fs.openSync(path.join(runDir,'failed-startup.log'),'a');
    failing=spawn(binary,['--acceptance'],{cwd:root,windowsHide:true,env:{...process.env,...options,TM_ACCEPTANCE_DIR:directory,TM_ACCEPTANCE_SLOT:'A',WEBVIEW2_USER_DATA_FOLDER:path.join(directory,'failed-webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port=20609'},stdio:['ignore',output,output]});
    fs.closeSync(output);
    children.push(failing);
    await until(()=>fs.readFileSync(path.join(runDir,'failed-startup.log'),'utf8').includes('安装目录不可写'),'native startup error');
    const deadline=Date.now()+1800;
    while(Date.now()<deadline){
      assert.equal(await fetch('http://127.0.0.1:20609/json/list',{signal:AbortSignal.timeout(800)}).then(r=>r.json()).then(targets=>targets.some(t=>t.type==='page'),()=>false),false);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(fs.readFileSync(marker,'utf8'),'moving');
    record('started relocation refuses the legacy copy and reports the native error without creating a WebView');

    const exited=once(failing,'exit');
    failing.kill();
    await exited;
    failing=null;
    fs.unlinkSync(marker);
    execFileSync('icacls.exe',[data,'/remove:d',`*${sid}`],{windowsHide:true});
    execFileSync('icacls.exe',[protectedPath,'/deny',`*${sid}:(WD,AD)`],{windowsHide:true});
    restricted=protectedPath;
    const legacy=path.join(directory,'teammanager.db');
    const legacyBytes=fs.readFileSync(legacy);
    app=await start('A',20608,options,'workgroup',true);
    const info=await app.cdp.invoke('get_app_info');
    assert.equal(info.using_user_data_fallback,false);
    assert.equal(fs.readFileSync(marker,'utf8'),'active');
    const imported=await app.cdp.invoke('get_workspace');
    assert.deepEqual(imported.data,saved.data);
    const changed=await app.cdp.invoke('mutate_workspace',{revision:imported.revision,action:'save_project',payload:{...imported.data.projects[0],name:'迁移后编辑'}});
    await close(app);app=null;
    app=await start('A',20608,options,'workgroup',true);
    assert.deepEqual((await app.cdp.invoke('get_workspace')).data,changed.data);
    assert(fs.readFileSync(legacy).equals(legacyBytes));
    await close(app);app=null;
    record('a separately writable data folder under a protected install root receives the database and remains writable after restart while the source database is retained');
  }catch(error){console.error(error);process.exitCode=1;}
  finally{
    if(failing&&failing.exitCode===null)failing.kill();
    if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
    for(const client of clients)client.ws.close();
    for(const proc of children)if(proc.exitCode===null)proc.kill();
    if(restricted)execFileSync('icacls.exe',[restricted,'/remove:d',`*${sid}`],{windowsHide:true});
    fs.writeFileSync(path.join(runDir,'protected-install-startup.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,productionDataTouched:false},null,2));
    console.log('Evidence: '+runDir);
  }
})();
