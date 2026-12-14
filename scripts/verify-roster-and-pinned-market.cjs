const { assert, children, clients, close, fs, input, path, record, results, runDir, start, until, waitForRevision } =
  require('./desktop-acceptance-harness.cjs');
const version = process.env.TM_PREVIEW_EXPECTED_VERSION || '0.2.38-beta.1';
const floatingOwners = version === '0.2.38-beta.3' || version === '0.2.49-beta.4';
const ownerOptions = floatingOwners ? '.tm-person-picker-panel:popover-open [role=option]' : '.dispatch-owner-picker label';
const ownerText = floatingOwners ? "label.querySelector('span').firstChild.textContent" : 'label.textContent.trim()';

const navigate = async (cdp, name) => {
  await cdp.evaluate(`[...document.querySelectorAll('.tm-nav-name')].find(label=>label.textContent===${JSON.stringify(name)}).closest('button').click()`);
  await until(() => cdp.evaluate(`document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent===${JSON.stringify(name)}`), name);
};

async function pressEnter(cdp) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', modifiers: 2, code: 'Enter', windowsVirtualKeyCode: 13 });
  }
}

(async () => {
  const app = await start('A', 20886);
  const { cdp } = app;
  assert.equal((await cdp.invoke('get_app_info')).version, version);
  await cdp.invoke('create_workgroup', { name: '隔离名单和市场验收', port: 49684 });
  let snapshot = await cdp.invoke('initialize_shared_workspace', { copyLocalProjects: false });
  const edit = async (action, payload) => {
    snapshot = await cdp.invoke('edit_shared_workspace', { revision: snapshot.revision, action, payload });
  };
  for (const [name, active] of [['测试发起人', true], ['未绑定设备的执行人', true], ['停用人员', false]]) {
    await edit('save_person', { name, active, role: '', department: '', email: '' });
  }
  const [issuer, unbound] = snapshot.data.people;
  const device = await cdp.invoke('get_local_device');
  await edit('bind_device_person', { deviceId: device.device_id, personId: issuer.id });
  await waitForRevision(cdp, snapshot.revision);

  await navigate(cdp, '工作总览');
  await until(() => cdp.evaluate("document.querySelector('.dispatch-team-list tfoot button')?.disabled===false"), 'dispatch insertion enabled');
  await cdp.evaluate("document.querySelector('.dispatch-team-list tfoot button').click()");
  await input(cdp, '[aria-label="交办目标"]', '按人员名单分配');
  await cdp.evaluate(`document.querySelector(${JSON.stringify(floatingOwners?'button[aria-label="交办负责人"]':'.dispatch-owner-picker summary')}).click()`);
  await until(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(ownerOptions)}))`), 'owner options');
  const options = await cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(ownerOptions)})].map(label=>${ownerText})`);
  assert.deepEqual(options, [issuer.name, unbound.name]);
  await cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(ownerOptions)})].find(label=>${ownerText}===${JSON.stringify(unbound.name)}).click()`);
  await cdp.evaluate("document.querySelector('[aria-label=交办目标]').focus()");
  await pressEnter(cdp);
  await until(() => cdp.evaluate("document.querySelector('.dispatch-team-list tr[data-dispatch-id]')?.textContent.includes('未绑定设备的执行人')"), 'unbound owner saved');
  ({ snapshot } = await cdp.invoke('get_shared_workspace'));
  assert.equal(snapshot.data.dispatches[0].ownerId, unbound.id);
  await edit('save_person', { ...unbound, name: '已更名的执行人' });
  await until(() => cdp.evaluate("document.querySelector('.dispatch-team-list tr[data-dispatch-id]')?.textContent.includes('已更名的执行人')"), 'assigned person renames in place');
  record('交办选择人员管理的有效名单，保存未绑定设备的人员 ID，人员更名后同步显示');

  if (version === '0.2.38-beta.2' || floatingOwners) {
    const member = await start('B', 20887);
    const { key } = await cdp.invoke('get_workgroup_invitation');
    await member.cdp.invoke('join_workgroup', { key, port: 49685 });
    const memberDevice = await member.cdp.invoke('get_local_device');
    await edit('bind_device_person', { deviceId: memberDevice.device_id, personId: unbound.id });
    const dispatchId = snapshot.data.dispatches[0].id;
    await waitForRevision(cdp, snapshot.revision);
    await waitForRevision(member.cdp, snapshot.revision);
    await navigate(member.cdp, '工作总览');
    const row = `.dispatch-team-list tr[data-dispatch-id="${dispatchId}"]`;
    const openEditor = label => cdp.evaluate(`document.querySelector(${JSON.stringify(`${row} [aria-label^="编辑${label}："]`)}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
    const finishEditor = () => cdp.evaluate("document.querySelector('.tm-nav-link.active').focus()");
    const memberCanEdit = await member.cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(`${row} [aria-label^="编辑交办目标："]`)}))`);
    assert.equal(memberCanEdit, false);
    await assert.rejects(member.cdp.invoke('edit_shared_workspace', {
      revision: snapshot.revision, action: 'change_dispatch', payload: { operation: 'set_goal', id: dispatchId, goal: '无权重写' },
    }), /只有发起人/);

    await openEditor('交办目标');
    await input(cdp, 'textarea[aria-label="交办目标"]', '已发布目标更新');
    await finishEditor();
    await until(() => member.cdp.evaluate(`document.querySelector(${JSON.stringify(row)})?.textContent.includes('已发布目标更新')`), 'member receives the edited goal');

    await openEditor('交办负责人');
    await until(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(ownerOptions)}))`), 'edit owner options');
    const pick = name => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(ownerOptions)})].find(label=>${ownerText}===${JSON.stringify(name)}).click()`);
    await pick(issuer.name);
    await pick('已更名的执行人');
    await finishEditor();
    await until(() => member.cdp.evaluate(`document.querySelector(${JSON.stringify(row)})?.cells[2].textContent.trim()===${JSON.stringify(issuer.name)}`), 'member receives reassignment');
    ({ snapshot } = await cdp.invoke('get_shared_workspace'));
    assert.equal(snapshot.data.dispatches[0].ownerId, issuer.id);
    assert.equal(snapshot.data.dispatches[0].goal, '已发布目标更新');
    await close(member);
    record('发起人双击修改目标和负责人，点出单元格保存，成员收到同步且无改派权限');
  }

  for (const customer of ['普通甲', '置顶甲', '普通乙', '置顶乙']) {
    await edit('save_market', { customer, importance: 3, requirement: '隔离测试需求', ownerIds: [], status: '', counterpart: '' });
  }
  for (const item of snapshot.data.marketOpportunities.filter(item => item.customer.startsWith('置顶'))) {
    await edit('set_market_pin', { id: item.id, pinned: true });
  }
  await waitForRevision(cdp, snapshot.revision);
  await navigate(cdp, '市场开发');
  const insert = '.market-table button[aria-label="在第2条市场信息后添加"]';
  const position = await cdp.evaluate(`(() => {
    const button=document.querySelector(${JSON.stringify(insert)});
    button.scrollIntoView({block:'center'});
    const box=button.getBoundingClientRect();
    return {x: box.x+box.width/2, y: box.y+box.height/2};
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...position });
  await until(() => cdp.evaluate(`Number(getComputedStyle(document.querySelector(${JSON.stringify(insert)})).opacity)>0`), 'insertion visible on hover');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...position });
  }
  assert(await cdp.evaluate("document.querySelector('.market-table .tt-draft-row')?.previousElementSibling?.textContent.includes('置顶乙')"));
  await input(cdp, '[aria-label="新市场需求方"]', '置顶下的新行');
  await input(cdp, '[aria-label="新市场需求"]', '验证覆盖顺序');
  await cdp.evaluate("document.querySelector('[aria-label=新市场需求方]').focus()");
  await pressEnter(cdp);
  await until(() => cdp.evaluate("!document.querySelector('.market-table .tt-draft-row')"), 'market draft saved');
  const displayed = await cdp.evaluate("[...document.querySelectorAll('.market-table tbody tr.tt-task-row')].map(row=>row.cells[1].textContent.trim())");
  assert.deepEqual(displayed, ['置顶甲', '置顶乙', '置顶下的新行', '普通甲', '普通乙']);
  ({ snapshot } = await cdp.invoke('get_shared_workspace'));
  assert.equal(snapshot.data.marketOpportunities.find(item => item.customer === '置顶下的新行').pinned, undefined);
  record('置顶组下方悬停插入，输入行与保存后的首条普通行位置一致');
  await close(app);
  fs.writeFileSync(path.join(runDir, 'roster-and-pinned-market.json'), JSON.stringify(results, null, 2));
  console.log('Evidence: ' + runDir);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  for (const { ws } of clients) ws.close();
  for (const process of children) if (process.exitCode === null) process.kill();
});
