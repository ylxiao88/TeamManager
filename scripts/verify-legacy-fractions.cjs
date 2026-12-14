// Real WebView2, Tauri IPC and SQLite. Fixed acceptance-feature binary and isolated directories only.
const {fs,path,assert,root,runDir,binary,binarySha256,children,clients,results,record,start,input,close,until}=require('./desktop-acceptance-harness.cjs');
const childEnv={PATH:path.join(process.env.SystemRoot,'System32')};
(async()=>{
  let app;
  try{
    app=await start('A',19641,childEnv,'overview');
    const cdp=app.cdp;
    const layout=await cdp.evaluate(`({url:location.href,background:getComputedStyle(document.body).backgroundColor,sidebar:getComputedStyle(document.querySelector('.tm-sidebar')).backgroundColor,menus:document.querySelectorAll('.tm-nav-name').length})`);
    assert(layout.url.includes('tauri.localhost')||layout.url.startsWith('tauri://'));assert.equal(layout.background,'rgb(245, 247, 251)');assert.equal(layout.sidebar,'rgb(255, 255, 255)');assert.equal(layout.menus,9);
    record('bundled native workspace starts without Node in PATH; desktop blue/white palette and all nine consolidated navigation entries',{layout});
    const item=await cdp.invoke('create_project',{name:'旧项目时间回归',description:'本机合成'});
    const {DatabaseSync}=require('node:sqlite');const file=path.join(app.dir,'teammanager.db');assert(fs.realpathSync(file).startsWith(fs.realpathSync(runDir)+path.sep));const d=new DatabaseSync(file);
    try{for(const ms of [600,601,610,0,10,1,100,120,123,600]){
       const t=1797258911000+ms;const changed=d.prepare('update projects set created_at=?,updated_at=? where project_id=?').run(t,1797258911999,item);assert.equal(changed.changes,1);
       try{let snap=await cdp.invoke('get_workspace');assert.equal(Date.parse(snap.data.projects[0].createdAt),t);console.log('PASS ms',ms)}
       catch(e){console.log('ms',ms,'failed',String(e).slice(0,220));process.exitCode=1}
    }}finally{d.close()};await close(app);
  }catch(error){console.error(error);process.exitCode=1;fs.writeFileSync(path.join(runDir,'failure.txt'),String(error.stack||error));fs.writeFileSync(path.join(root,'docs/verification',process.env.TM_ACCEPTANCE_REPORT||'legacy-time-acceptance.json'),JSON.stringify({passed:false,binarySha256,results,runDir,productionDataTouched:false,nodeInChildPath:false,error:String(error)},null,2));}
  finally{if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());for(const c of clients)c.ws.close();for(const p of children)if(p.exitCode===null)p.kill();}
})();
