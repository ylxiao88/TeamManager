const {fs,path,assert,runDir,binarySha256,children,clients,results,record,start,click,input,close,until}=require('./desktop-acceptance-harness.cjs');

const typeGrid='.tm-column-settings-grid';

async function nav(cdp,name){
  const label=JSON.stringify(name);
  await until(()=>cdp.evaluate(`(()=>{
    const button=[...document.querySelectorAll('.tm-nav-name')].find(item=>item.textContent===${label})?.closest('button:enabled');
    if(!button)return false;
    button.click();return true;
  })()`),'enabled navigation '+name);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${label}`),'navigation '+name);
}

async function viewport(cdp,width){
  await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  await until(()=>cdp.evaluate(`innerWidth===${width}`),'viewport');
}

async function tab(cdp,label){
  await cdp.evaluate(`[...document.querySelectorAll('.tm-tab')].find(button=>button.textContent.trim().startsWith(${JSON.stringify(label)})).click()`);
}

async function entries(cdp,count){
  const list=await until(()=>cdp.evaluate(`(()=>{
    const buttons=[...document.querySelectorAll('button')].filter(button=>button.textContent.trim()==='表格设置'&&button.offsetWidth);
    if(buttons.length!==${count})return false;
    return buttons.map(button=>{
      const frame=button.closest('.tm-configured-table');
      const box=frame?.getBoundingClientRect(),control=button.getBoundingClientRect(),scroll=frame?.querySelector('.tm-tablewrap,.ant-table-wrapper');
      const table=scroll?.querySelector('table');
      return {right:box?box.right-control.right:null,above:!!scroll&&control.bottom<=scroll.getBoundingClientRect().top+1,
        header:table?.tHead?.innerText.trim(),enabled:!button.disabled,own:!!frame&&frame.querySelectorAll('.tm-table-tools>button').length===1};
    });
  })()`),`${count} table settings entries`);
  for(const entry of list){
    assert(entry.own&&entry.enabled&&entry.header,JSON.stringify(entry));
    assert(entry.right>=-1&&entry.right<=13&&entry.above,JSON.stringify(entry));
  }
  assert(await cdp.evaluate('document.documentElement.scrollWidth<=innerWidth+2'));
  return list;
}

async function open(cdp,index){
  await cdp.evaluate(`([...document.querySelectorAll('.tm-table-tools>button')].filter(button=>button.offsetWidth)[${index}]).click()`);
  await until(()=>cdp.evaluate(`!!document.querySelector('${typeGrid}')`),'column settings dialog');
  return cdp.evaluate(`(()=>{
    const table=document.querySelector('${typeGrid}'),headers=[...table.tHead.rows[0].cells].map(cell=>cell.textContent);
    const index=headers.indexOf('类型与格式');
    if(index<0)throw Error('No data type heading');
    return Object.fromEntries([...table.tBodies[0].rows].map(row=>{
      const type=row.cells[index];
      return [row.querySelector('input.tm-input').placeholder,type.querySelector('select')?.selectedOptions[0]?.textContent.replace(/（默认）$/, '')??type.querySelector('span')?.textContent];
    }));
  })()`);
}

async function dismiss(cdp){
  await cdp.evaluate('document.querySelector(".tm-column-settings-grid").closest(".ant-modal").querySelector(".ant-modal-close").click()');
  await until(()=>cdp.evaluate(`!document.querySelector('${typeGrid}')`),'column settings close');
}

async function check(cdp,count,expected){
  const list=await entries(cdp,count);
  for(const [header,title,type] of expected){
    const index=list.findIndex(entry=>entry.header.includes(header));
    assert(index>=0,JSON.stringify(list));
    const types=await open(cdp,index);
    assert.equal(types[title],type,title);
    await dismiss(cdp);
  }
}

(async()=>{let app,cdp;try{
  app=await start('A',20709,{},'overview');cdp=app.cdp;
  const snapshot=await cdp.invoke('get_workspace');
  const project='列设置入口验收';
  await cdp.invoke('mutate_workspace',{revision:snapshot.revision,action:'save_project',payload:{name:project,code:'COL-UI',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0}});
  await cdp.evaluate('location.reload()');
  await until(()=>cdp.evaluate("!!document.querySelector('.tm-nav')"),'workspace reload');

  await nav(cdp,'工作组与网络');
  await click(cdp,'手动连接（兼容旧设备）','.workgroup-page');
  for(const width of [880,1180]){
    await viewport(cdp,width);
    await check(cdp,3,[['软件版本','软件版本','版本号'],['成员 UUID','成员 UUID','文本'],['绑定成员','绑定成员','关联成员']]);
    await click(cdp, '设置', '.workgroup-page .page-heading');
    await click(cdp, '网络诊断与日志', '.workgroup-settings-dialog');
    await check(cdp,4,[['网卡','地址','IP 地址']]);
    await click(cdp, '关闭', '.workgroup-settings-dialog');
    await until(()=>cdp.evaluate("!document.querySelector('.workgroup-settings-dialog')"),'settings closed');
    record(`${width}px: device, diagnostic and legacy system tables each have one upper-right entry and their own types`);
  }
  if(process.env.TM_PREVIEW_EXPECTED_VERSION==='0.2.38-beta.6'){
    const list=await entries(cdp,3);
    await open(cdp,list.findIndex(entry=>entry.header.includes('软件版本')));
    await cdp.evaluate(`(() => {const select=document.querySelector('[aria-label="软件版本文字对齐"]');
      select.value='right';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await click(cdp,'应用','.ant-modal');
    const style=await cdp.evaluate(`(() => {
      const header=[...document.querySelectorAll('.ant-table-thead th')].find(cell=>cell.textContent.trim()==='软件版本');
      const row=header.closest('table').querySelector('tbody tr.ant-table-row');
      return [getComputedStyle(header).textAlign,getComputedStyle(row.cells[header.cellIndex]).textAlign];
    })()`);
    assert.deepEqual(style,['right','right']);
    record('设备表格的文字对齐方式应用于表头及数据行');
  }

  await cdp.invoke('create_workgroup',{name:'列设置入口验收组',port:48309});
  await cdp.invoke('initialize_shared_workspace',{copyLocalProjects:true});
  await cdp.evaluate('location.reload()');
  await until(()=>cdp.evaluate("!!document.querySelector('.tm-nav')"),'shared workspace reload');

  for(const width of [880,1180]){
    await viewport(cdp,width);
    for(const [page,title,type] of [['项目管理','预算','金额'],['任务跟踪','进度','进度条'],['采购管理','截止日期','日期'],['市场开发','重要性','星标'],['人员管理','姓名','文本']]){
      await nav(cdp,page);await check(cdp,1,[[title,title,type]]);
    }
    await nav(cdp,'项目管理');
    await cdp.evaluate(`document.querySelector('[aria-label="查看项目详情：${project}"]').click()`);
    for(const [name,title,type] of [['任务节点','日期','日期范围'],['采购流程','金额','金额'],['项目成员','姓名','文本']]){
      await tab(cdp,name);await check(cdp,1,[[title,title,type]]);
    }
    await nav(cdp,'归档档案');
    for(const [name,title,type] of [['项目','档案名称','文本'],['任务','进度','进度条'],['采购','档案名称','文本']]){
      await tab(cdp,name);await check(cdp,1,[[title,title,type]]);
    }
    record(`${width}px: each workspace, project-detail and archive table has one upper-right entry and its own type list`);
  }

  await nav(cdp,'采购管理');await entries(cdp,1);await open(cdp,0);
  await input(cdp,'[aria-label="截止日期表头"]','交付日期');await click(cdp,'应用','.ant-modal');
  assert((await entries(cdp,1))[0].header.includes('交付日期'));
  await nav(cdp,'项目管理');
  await cdp.evaluate(`document.querySelector('[aria-label="查看项目详情：${project}"]').click()`);
  await tab(cdp,'采购流程');assert((await entries(cdp,1))[0].header.includes('截止日期'));

  await close(app);app=await start('A',20709,{},'overview');cdp=app.cdp;
  await nav(cdp,'采购管理');assert((await entries(cdp,1))[0].header.includes('交付日期'));
  assert.equal((await open(cdp,0))['截止日期'],'日期');
  await click(cdp,'恢复默认','.ant-modal');await click(cdp,'应用','.ant-modal');
  assert((await entries(cdp,1))[0].header.includes('截止日期'));
  record('view-specific column titles survive restart, keep their data types and can be reset');
  await close(app);app=null;
}catch(error){console.error(error);process.exitCode=1;if(cdp)await cdp.screenshot('column-settings-failure').catch(()=>{});}
finally{
  if(app?.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
  for(const client of clients)client.ws.close();
  for(const proc of children)if(proc.exitCode===null)proc.kill();
  fs.writeFileSync(path.join(runDir,'column-settings-entrypoints-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results},null,2));
  console.log('Evidence:',runDir);
}})();
