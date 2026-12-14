const {fs,path,assert,root,runDir,binarySha256,children,clients,results,record,start,close,until,click}=require('./desktop-acceptance-harness.cjs');

const personal='.tm-personal-overview';
const overviewSwitch='[aria-label="工作总览视图"]';
const shared=async cdp=>(await cdp.invoke('get_shared_workspace')).snapshot;
const device=async cdp=>(await cdp.invoke('get_local_device')).device_id;
const project=(name,code,ownerId,memberIds=[])=>({name,code,ownerId,memberIds,description:'',status:'active',priority:'medium',startDate:'',dueDate:'',budget:0});
const task=(projectId,title,ownerId,dueDate,collaboratorIds=[],status='in_progress')=>({projectId,title,ownerId,dueDate,collaboratorIds,status,description:'',priority:'medium',startDate:'',progress:25,milestone:false,dependencyIds:[]});
const market=(customer,ownerIds)=>({customer,ownerIds,importance:3,requirement:'隔离验收',status:'跟进中',counterpart:'',requirementIncomplete:false});
function deadlineDate(days){
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  return new Date(Date.parse(today)+days*86400000).toISOString().slice(0,10);
}

async function go(cdp,name){
  await until(()=>cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].some(e=>e.textContent===${JSON.stringify(name)}&&!e.closest('button').disabled)`),name+' enabled');
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent===${JSON.stringify(name)}).closest('button').click()`);
  await until(()=>cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(name)}`),name+' opened');
}
const expected=(cdp,text)=>until(()=>cdp.evaluate(`document.querySelector(${JSON.stringify(personal)})?.innerText.includes(${JSON.stringify(text)})`),text);
const stats=cdp=>cdp.evaluate(`[...document.querySelectorAll('.tm-personal-stat')].map(el=>[el.querySelector('.tm-personal-stat-label').textContent,Number(el.querySelector('.tm-personal-stat-total').firstChild.textContent)])`);
const assertView=async(cdp,label)=>{
  const isPersonal=label==='个人工作';
  await until(()=>cdp.evaluate(`document.querySelector(${JSON.stringify(overviewSwitch+' button[aria-pressed="true"]')})?.textContent===${JSON.stringify(label)}`),label);
  assert.equal(await cdp.evaluate(`!!document.querySelector('.tm-personal-overview')`),isPersonal);
  assert.equal(await cdp.evaluate(`!!document.querySelector('.tm-overview-links, .market-overview')&&[...document.querySelectorAll('h2')].some(el=>el.textContent==='项目进展')`),!isPersonal);
};
const firstLetters=(cdp,rows)=>cdp.evaluate(`${JSON.stringify(rows)}.map(id=>document.querySelector('[data-sort-row="'+id+'"] .tm-avatar-initial')?.textContent)`);
const footer=(cdp,text)=>until(()=>cdp.evaluate(`document.querySelector('.desktop-workspace-footer')?.innerText.trim().replace(/^测试数据 · /,"")===${JSON.stringify(text)}`),text);
const sharedFooter=(cdp,snapshot,version)=>{
  assert(Number.isFinite(Date.parse(snapshot.revisionAt)));
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(snapshot.revisionAt));
  const date=['year','month','day'].map(part=>parts.find(entry=>entry.type===part).value).join('');
  assert.equal(snapshot.dailyRevision.date,date);
  assert(snapshot.dailyRevision.sequence>=1);
  return footer(cdp,`团队数据 · ${date}.${snapshot.dailyRevision.sequence} · 软件版本 ${version}`);
};

(async()=>{
  let admin,member;
  try{
    admin=await start('A',20691);
    member=await start('B',20692);
    const A=admin.cdp,B=member.cdp;
    const {version}=await A.invoke('get_app_info');
    const config=JSON.parse(fs.readFileSync(path.join(root,'apps/desktop/src-tauri/tauri.conf.json'),'utf8'));
    assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION||config.version);
    await footer(A,`连接工作组后即可使用团队项目 · 软件版本 ${version}`);
    let local=await A.invoke('get_workspace');
    const seed=async(action,payload)=>{local=await A.invoke('mutate_workspace',{revision:local.revision,action,payload});};
    for(const name of ['陈管理员','吴组员'])await seed('save_person',{name,role:'研发',department:'测试',email:'',active:true});
    const [chen,wu]=local.data.people;
    await seed('save_project',project('共享研发项目','MY-WORK-1',chen.id,[wu.id]));
    await seed('save_project',project('吴组员独立项目','MY-WORK-2',wu.id));
    const [one,two]=local.data.projects;
    await seed('save_task',task(one.id,'陈的逾期任务',chen.id,'2000-01-01'));
    await seed('save_task',task(one.id,'吴负责且陈协作',wu.id,'2099-01-01',[chen.id]));
    await seed('save_task',task(two.id,'吴的待办任务',wu.id,''));
    await seed('save_task',task(one.id,'今天截止的协作任务',wu.id,deadlineDate(0),[chen.id]));
    await seed('save_task',task(one.id,'同名验收任务',chen.id,deadlineDate(7)));
    const seventhDayTask=local.data.tasks.at(-1);
    await seed('save_task',task(one.id,'同名验收任务',chen.id,deadlineDate(8)));
    await seed('save_task',task(one.id,'陈的已删除任务',chen.id,'2000-01-02'));
    await seed('delete_task',{id:local.data.tasks.at(-1).id});
    await seed('save_task',task(one.id,'陈的已完成任务',chen.id,'2000-01-02',[],'done'));
    await seed('save_task',task(one.id,'陈的已归档任务',chen.id,'2000-01-02'));
    await seed('archive',{kind:'task',id:local.data.tasks.at(-1).id});
    await seed('save_procurement',{projectId:one.id,title:'共用采购',description:'',ownerId:chen.id,supplier:'',amount:10,dueDate:'',status:'active',
      steps:[{name:'申请',ownerId:wu.id,status:'pending',dueDate:'',note:''}]});
    await seed('save_market',market('共用市场需求',[chen.id,wu.id]));
    await seed('save_market',market('陈负责市场需求',[chen.id]));

    await A.invoke('create_workgroup',{name:'个人工作总览验收组',port:48491});
    const {key}=await A.invoke('get_workgroup_invitation');
    await B.invoke('join_workgroup',{key,port:48492});
    let current=await A.invoke('initialize_shared_workspace',{copyLocalProjects:true});
    await go(A,'工作总览');
    const initialRevision=current.revision;
    assert.equal(current.dailyRevision.sequence,1);
    await sharedFooter(A,current,version);
    await assertView(A,'团队工作');
    await go(B,'工作总览');
    await assertView(B,'团队工作');
    for(const cdp of [A,B]){
      await click(cdp,'个人工作',overviewSwitch);
      await assertView(cdp,'个人工作');
    }
    assert.equal((await shared(A)).revision,initialRevision);
    record('administrator and member start on team work and can switch to an exclusive personal view without writing data');
    await expected(A,'请管理员');
    assert.deepEqual(await stats(A),[]);
    await expected(B,'选择本人姓名');
    assert.deepEqual(await stats(B),[]);
    record('unbound devices see a placement hint and no personal totals while the team overview remains accessible');

    const [adminDevice,memberDevice]=await Promise.all([device(A),device(B)]);
    for(const [deviceId,personId] of [[adminDevice,chen.id],[memberDevice,wu.id]]){
      current=await A.invoke('edit_shared_workspace',{revision:current.revision,action:'bind_device_person',payload:{deviceId,personId}});
    }
    await expected(A,'陈的逾期任务');
    await expected(B,'吴的待办任务');
    assert(current.revision>initialRevision);
    assert(current.dailyRevision.sequence>1);
    await sharedFooter(A,current,version);
    await sharedFooter(B,await shared(B),version);
    record('workspace footer shows the running client version and the dated authoritative data revision on both devices');
    assert.deepEqual(await stats(A),[['参与项目',1],['待办任务',5],['待办采购',1],['负责需求',2]]);
    assert.deepEqual(await stats(B),[['参与项目',2],['待办任务',3],['待办采购',1],['负责需求',1]]);
    assert(await A.evaluate(`(()=>{const text=document.querySelector('.tm-personal-overview').innerText;
      return text.includes('1 项已逾期')&&text.includes('吴负责且陈协作')&&!text.includes('陈的已完成任务')&&!text.includes('陈的已归档任务')&&!text.includes('吴的待办任务');})()`));
    assert(await B.evaluate(`!document.querySelector('.tm-personal-overview').innerText.includes('陈的逾期任务')`));
    await A.screenshot('personal-overview');
    for (const [i,[label,count]] of (await stats(A)).entries()) {
      await A.evaluate(`document.querySelectorAll('.tm-personal-stat')[${i}].click()`);
      await until(()=>A.evaluate(`document.querySelector('.tm-personal-drilldown h3')?.textContent.includes(${JSON.stringify(label)})&&document.querySelectorAll('.tm-personal-drilldown .tm-list > *').length===${count}`),label+' detail');
      await A.evaluate("document.querySelector('.tm-personal-list-head button').click()");
      await until(()=>A.evaluate(`document.activeElement===document.querySelectorAll('.tm-personal-stat')[${i}]`),'restore card focus');
    }
    record('four personal cards match detailed lists and restore focus');
    await B.evaluate(`[...document.querySelectorAll('.tm-personal-task')].find(el=>el.innerText.includes('吴的待办任务')).click()`);
    await until(()=>B.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent==='任务跟踪'&&document.querySelector('[data-reminder-target]')?.dataset.sortRow===${JSON.stringify(current.data.tasks.find(t=>t.title==='吴的待办任务').id)}`),'personal task opens task tracking');
    record('authenticated bound people see their own project, task, purchasing and market counts and open a pending task from the overview');

    const groups=async(cdp,scope)=>cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(scope+' [data-deadline-group]')})].map(group=>[group.dataset.deadlineGroup,[...group.querySelectorAll('button strong')].map(task=>task.textContent)])`);
    const adminAlerts=[['overdue',['陈的逾期任务']],['soon',['今天截止的协作任务','同名验收任务']]];
    const memberAlerts=[['soon',['今天截止的协作任务']]];
    assert.deepEqual(await groups(A,personal),adminAlerts);
    await go(B,'工作总览');
    assert.deepEqual(await groups(B,personal),memberAlerts);
    assert.match(await A.evaluate("document.querySelector('.tm-notification').ariaLabel"),/1 项逾期，2 项临期/);
    await A.evaluate("document.querySelector('.tm-notification').click()");
    await until(()=>A.evaluate("!!document.querySelector('.tm-reminder-modal [data-deadline-group=soon]')"),'deadline reminders shown in bell');
    assert.deepEqual(await groups(A,'.tm-reminder-modal'),adminAlerts);
    await until(()=>A.evaluate("getComputedStyle(document.querySelector('.tm-reminder-modal').closest('.ant-modal')).opacity==='1'"),'reminder panel animation settled');
    await A.screenshot('deadline-reminders');
    await A.evaluate("[...document.querySelectorAll('.tm-reminder-modal [data-deadline-group=soon] button')].find(button=>button.querySelector('strong').textContent==='同名验收任务').click()");
    await until(()=>A.evaluate(`document.querySelector('[data-reminder-target]')?.dataset.sortRow===${JSON.stringify(seventhDayTask.id)}`),'opens exact reminder task among duplicate titles');
    assert.equal((await shared(A)).revision,current.revision);
    record('personal and bell reminders agree, respect the 7-day boundary and task ownership, and open the exact row without writing data');

    for(const width of [880,1180]){
      await A.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      await until(()=>A.evaluate(`innerWidth===${width}`),'viewport width');
      for(const page of ['任务跟踪','项目管理','人员管理','采购管理','市场开发']){
        await go(A,page);
        const geometry=await A.evaluate(`[...document.querySelectorAll('td > .tt-actions')].flatMap(group=>{
          const buttons=[...group.querySelectorAll('button:has(svg)')];
          if(!buttons.length)return [];
          const cell=group.parentElement.getBoundingClientRect();
          const boxes=buttons.map(button=>button.getBoundingClientRect());
          const center=rect=>[(rect.left+rect.right)/2,(rect.top+rect.bottom)/2];
          const iconOffset=buttons.map((button,i)=>center(button.querySelector('svg').getBoundingClientRect()).map((value,axis)=>Math.abs(value-center(boxes[i])[axis]))).flat();
          return [{icon:Math.max(...iconOffset),x:Math.abs((Math.min(...boxes.map(r=>r.left))+Math.max(...boxes.map(r=>r.right)))/2-center(cell)[0]),y:Math.abs((Math.min(...boxes.map(r=>r.top))+Math.max(...boxes.map(r=>r.bottom)))/2-center(cell)[1])}];
        })`);
        assert(geometry.length>0 && geometry.every(({icon,x,y})=>icon<=1&&x<=1&&y<=1),page+' '+width+' '+JSON.stringify(geometry));
        if(page==='任务跟踪'&&width===880)await A.screenshot('centered-actions-880');
      }
    }
    record('table icons and action groups are centered in task, project, people, procurement and market tables at 880px and 1180px');

    await go(B,'工作总览');
    await assertView(B,'个人工作');
    await click(B,'团队工作',overviewSwitch);
    await assertView(B,'团队工作');
    await click(B,'个人工作',overviewSwitch);
    await assertView(B,'个人工作');
    await close(member);
    member=await start('B',20692,{},'overview');
    await go(member.cdp,'工作总览');
    await assertView(member.cdp,'团队工作');
    record('the selected view stays when returning from a task, and the next application start defaults to team work');

    await go(A,'人员管理');
    assert.deepEqual(await firstLetters(A,[chen.id,wu.id]),['陈','吴']);
    await go(A,'工作组与网络');
    await until(async()=>JSON.stringify(await firstLetters(A,[adminDevice,memberDevice]))===JSON.stringify(['陈','吴']),'workgroup rows show name initials');
    for(const [cdp,initial] of [[A,'陈'],[member.cdp,'吴']]){
      const actual=await cdp.evaluate(`document.querySelector('.tm-sidebar .tm-avatar-initial')?.textContent`);
      assert.equal(actual,initial);
    }
    const projected=await shared(A);
    assert.deepEqual(projected.data.deviceAvatars,undefined);
    record('sidebar, people and workgroup use the same first name characters without saving a default image');
  }catch(error){
    console.error(error);process.exitCode=1;
    for(const app of [admin,member])if(app)await app.cdp.screenshot('failure-'+path.basename(app.dir)).catch(()=>{});
  }finally{
    for(const app of [member,admin])if(app&&app.proc.exitCode===null)await close(app).catch(()=>app.proc.kill());
    for(const client of clients)client.ws.close();
    for(const proc of children)if(proc.exitCode===null)proc.kill();
    fs.writeFileSync(path.join(runDir,'personal-overview-results.json'),JSON.stringify({passed:!process.exitCode,binarySha256,results,productionDataTouched:false},null,2));
    console.log('Evidence: '+runDir);
  }
})();
