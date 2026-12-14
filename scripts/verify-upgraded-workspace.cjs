const {DatabaseSync}=require('node:sqlite');
const {createHash}=require('node:crypto');
const {fs,path,assert,runDir,binary,binarySha256,children,clients,results,record,start,click,input,close,until}=require('./desktop-acceptance-harness.cjs');

const label=text=>`[aria-label=${JSON.stringify(text)}]`;
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const json=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;

function readDatabase(file){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const local=db.prepare('select revision,document_json from workspace_state where id=1').get();
    const team=db.prepare('select group_id,revision,document_json from shared_workspace').all();
    assert.equal(team.length,1);
    assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok');
    return {local:{revision:local.revision,data:JSON.parse(local.document_json).data},
      team:{groupId:team[0].group_id,revision:team[0].revision,data:JSON.parse(team[0].document_json).data}};
  }finally{db.close();}
}

async function viewport(cdp,width){
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  await until(()=>cdp.evaluate(`innerWidth===${width}`),'viewport');
}
async function nav(cdp,name,selector){
  await until(()=>cdp.evaluate(`(()=>{
    const button=[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${JSON.stringify(name)})?.closest('button:enabled');
    if(!button)return false;button.click();return true;
  })()`),'navigate to '+name);
  await until(()=>cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),name+' table');
}
async function activate(cdp,selector){
  await until(()=>cdp.evaluate(`(()=>{
    const element=document.querySelector(${JSON.stringify(selector)});
    if(!element||element.disabled)return false;element.click();return true;
  })()`),selector);
}
async function sameRow(cdp,table){
  return cdp.evaluate(`(()=>{
    const tools=document.querySelector('${table}').closest('.tm-configured-table').querySelector('.tm-table-tools-row');
    const search=tools.querySelector('.tm-search input').getBoundingClientRect(),button=tools.querySelector('.tm-table-tools button').getBoundingClientRect();
    return Math.abs(search.top+search.height/2-button.top-button.height/2)<2&&button.left>=search.right;
  })()`);
}
async function verifyPreferences(cdp,previous){
  await viewport(cdp,880);await nav(cdp,'任务跟踪','.task-tracking-table');
  const key=`teammanager:task-columns:v1:${previous.team.groupId}:all`;
  const saved=await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`);
  assert.equal(saved.labels.riskLevel,'风险评级');
  assert(saved.hidden.includes('ownerId'));
  assert(saved.widths.title>0&&Math.abs(saved.widths.title-35)>1);
  const shown=await cdp.evaluate(`(()=>{
    const table=document.querySelector('.task-tracking-table');
    return {header:[...table.tHead.rows[0].cells].map(th=>[th.dataset.taskColumn,th.textContent.trim()]),
      width:table.querySelector('col').style.width};
  })()`);
  assert.equal(Object.fromEntries(shown.header).riskLevel,'风险评级');
  assert(!Object.hasOwn(Object.fromEntries(shown.header),'ownerId'));
  const order=shown.header.map(([id])=>id);
  assert(order.indexOf('riskLevel')<order.indexOf('executionNote'));
  const defaults={title:35,ownerId:11,deadline:10,progress:12,dates:13,executionNote:12,riskLevel:12,actions:7};
  const total=order.reduce((sum,id)=>sum+(saved.widths[id]??defaults[id]),0);
  assert(Math.abs(parseFloat(shown.width)-saved.widths.title/total*100)<0.02);
  assert(await sameRow(cdp,'.task-tracking-table'));
  await click(cdp,'表格设置','.tm-table-tools');
  assert(await cdp.evaluate(`!document.querySelector('[aria-label="显示负责人"]').checked`));
  assert.equal(await cdp.evaluate(`document.querySelector('[aria-label="风险等级表头"]').value`),'风险评级');
  await cdp.screenshot('preserved-column-settings-880');
  await activate(cdp,'.ant-modal-close');
  await viewport(cdp,1180);await nav(cdp,'项目管理','.pt-table');
  await activate(cdp,label(`查看项目详情：${previous.team.data.projects[0].name}`));
  await until(()=>cdp.evaluate("!!document.querySelector('.task-tracking-table th[data-task-column=\"ownerId\"]')"),'project view shows its own owner column');
  assert.equal(await cdp.evaluate("document.querySelector('.task-tracking-table th[data-task-column=\"riskLevel\"]').textContent.trim()"),'风险等级');
  record('0.2.30 table titles, hidden columns, column order and dragged width apply in 0.2.31; the project view keeps its own settings');
}

(async()=>{let app,cdp;const installations=[];try{
  assert.equal(process.argv.slice(2).length,2,'provide both installation reports');
  for(const [index,reportPath] of process.argv.slice(2).entries()){
    const installation=json(reportPath);
    const {profile,database,version,scenario,installedPayloadSha256,databaseSha256BeforeLaunch}=installation;
    const expectedPath=path.join(profile,'install-fixture','data','teammanager.db');
    assert.equal(path.resolve(database),path.resolve(expectedPath));
    assert.equal(installation.previousVersion,'0.2.30');
    assert(installation.passed);
    assert.equal(hash(database),databaseSha256BeforeLaunch.toLowerCase());
    assert.equal(hash(path.join(profile,'install-fixture','tm-desktop.exe')),installedPayloadSha256.toLowerCase());
    const previous=readDatabase(database),port=20851+index;
    const launch=()=>start('A',port,{TM_ACCEPTANCE_STORAGE_PROFILE:'installation'},'overview',true,binary,profile);
    app=await launch();cdp=app.cdp;
    const info=await cdp.invoke('get_app_info');
    assert.equal(info.version,version);
    assert.equal(info.using_user_data_fallback,false);
    assert.equal(info.recovered_from,null);
    const local=await cdp.invoke('get_workspace'),team=await shared(cdp);
    assert.equal(local.revision,previous.local.revision);assert.deepEqual(local.data,previous.local.data);
    assert.equal(team.revision,previous.team.revision);assert.deepEqual(team.data,previous.team.data);
    record(`${scenario}: local and team SQLite records match the 0.2.30 data field for field after launch`);

    if(scenario==='preferences')await verifyPreferences(cdp,previous);
    else{
      const data=previous.team.data;
      assert.equal(data.taskCustomColumns.length,9);
      assert(data.tasks.some(row=>Object.values(row.customFields||{}).includes(false)||Object.values(row.customFields||{}).includes(true)));
      await viewport(cdp,1180);await nav(cdp,'任务跟踪','.task-tracking-table');
      await click(cdp,'表格设置','.tm-table-tools');
      const shown=await cdp.evaluate(`Object.fromEntries([...document.querySelectorAll('.tm-column-settings-grid tbody tr')].map(row=>[row.querySelector('.tm-input').placeholder,row.cells[2].textContent]))`);
      assert.equal(shown['验收金额'],'金额');
      assert.equal(shown['协同人员'],'关联记录 · 人员（多选）');
      for(const definition of data.taskCustomColumns)assert(shown[definition.config.title],definition.config.title);
      await cdp.screenshot('preserved-typed-columns-1180');
      await activate(cdp,'.ant-modal-close');
      record('all nine previous custom column definitions, values and related-record IDs are retained and visible');

      await nav(cdp,'项目管理','.pt-table');
      assert(await sameRow(cdp,'.pt-table'));
      await click(cdp,'表格设置','.tm-table-tools');await click(cdp,'添加列','.ant-modal');
      await input(cdp,label('新列标题'),'升级后备注');
      await cdp.evaluate(`(()=>{const select=document.querySelector('[aria-label="新列内容类型"]');select.value='text';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await click(cdp,'确认添加','.ant-modal');
      await until(()=>cdp.evaluate("!!document.querySelector('[aria-label=\"显示升级后备注\"]')"),'new column saved');
      await click(cdp,'应用','.ant-modal');
      const project=data.projects[0],editorLabel=label(`编辑升级后备注：${project.name}`);
      await activate(cdp,editorLabel);
      const field='textarea'+label('升级后备注');
      await input(cdp,field,'覆盖升级后原地保存');
      await cdp.evaluate(`document.querySelector(${JSON.stringify(field)}).blur()`);
      const updated=await until(async()=>{
        const s=await shared(cdp),fields=s.data.tableFields?.projects;
        return fields?.cells[project.id]?.[fields.columns[0].id]==='覆盖升级后原地保存'&&s;
      },'new value on the upgraded database');
      const {tableFields,...unchanged}=updated.data;
      assert.deepEqual(unchanged,data);
      await close(app);app=await launch();cdp=app.cdp;
      assert.deepEqual((await shared(cdp)).data,updated.data);
      record('new project column and inline value persist after restart while every previous business record is unchanged');
    }
    await close(app);app=null;
    readDatabase(database);
    installations.push({scenario,version,installationReport:path.resolve(reportPath)});
  }
}catch(error){console.error(error);process.exitCode=1;if(cdp)await cdp.screenshot('upgraded-workspace-failure').catch(()=>{});}
finally{
  if(app?.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'upgraded-workspace-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,installations,results,productionInstallationTouched:false},null,2));
  console.log('Evidence:',runDir);
}})();
