// Real IPv6 loopback endpoints and WebView2 UI; no production data or credentials.
const { fs, path, assert, runDir, binary, binarySha256, children, clients, results, record, start, click, input, close, until } = require('./desktop-acceptance-harness.cjs');

const status = app => app.cdp.invoke('get_workgroup_status');
const connected = (s, id) => s.devices.some(d => d.device_id === id && d.connected);
const configure = async (app, port, name) => {
  await click(app.cdp, '高级设置');
  await input(app.cdp, 'input#port', String(port));
  await input(app.cdp, 'input#displayName', name);
};

(async () => {
  try {
    let a = await start('A', 19441);
    await until(async () => (await status(a)).configured === false, 'unconfigured group');
    await a.cdp.screenshot('workgroup-empty');
    const projectId = await a.cdp.invoke('create_project', { name: '原有项目保留验收', description: null });
    const memberId = await a.cdp.invoke('create_member', { displayName: '原有管理员', role: 'owner' });
    const aId = (await a.cdp.invoke('get_local_device')).device_id;
    await a.cdp.invoke('bind_device_member', { deviceId: aId, memberId });
    await input(a.cdp, 'input#name', 'IPv6验收组');
    await configure(a, 47841, '管理员设备A');
    await click(a.cdp, '创建并启动');
    const sa = await until(async () => { const s = await status(a); return s.configured && s.running && s; }, 'UI create and start');
    assert.equal(sa.local_member_id, memberId);
    assert.equal(sa.role, 'admin');
    assert(sa.addresses.every(x => x.startsWith('[::1]:')));
    assert((await a.cdp.invoke('list_projects')).some(p => p.id === projectId));
    record('UI create/start retains existing projects and local member binding');
    await click(a.cdp, '获取邀请');
    const invite = await until(() => a.cdp.evaluate(`document.querySelector('.ant-modal input')?.value`), 'explicit invitation modal');
    assert(invite.startsWith('TMG1.'));
    await click(a.cdp, '完成', '.ant-modal');
    assert(!JSON.stringify(await status(a)).includes(invite));
    record('explicit UI invitation, no bearer secret in polled status');

    let b = await start('B', 19442);
    await assert.rejects(() => b.cdp.invoke('join_workgroup', { name: '另一个组', key: invite, port: 47842 }), /工作组|授权|名称/);
    assert.equal((await status(b)).configured, false);
    await click(b.cdp, '加入工作组');
    assert(!(await b.cdp.evaluate(`Boolean(document.querySelector('input#name'))`)));
    await input(b.cdp, 'input#key', invite);
    await configure(b, 47842, '成员设备B');
    await click(b.cdp, '加入并连接');
    const bId = (await b.cdp.invoke('get_local_device')).device_id;
    await until(async () => connected(await status(a), bId) && connected(await status(b), aId), 'automatic authenticated IPv6 connections', 45000);
    assert.equal((await status(b)).group_id, sa.group_id);
    assert.equal((await status(b)).name, sa.name);
    assert.equal((await status(b)).role, 'member');
    assert.equal((await b.cdp.invoke('list_members')).length, 2);
    assert.equal((await b.cdp.invoke('list_devices')).length, 2);
    record('UI invitation-only join displays the administrator-set group name and connects two processes');
    await click(a.cdp, '刷新状态'); await click(b.cdp, '刷新状态');
    await until(() => a.cdp.evaluate(`document.body.textContent.includes('成员设备B') && document.body.textContent.includes('已连接')`), 'administrator UI displays connected guest');
    await until(() => b.cdp.evaluate(`document.body.textContent.includes('已连接')`), 'member UI displays connected administrator');
    await a.cdp.screenshot('workgroup-admin-connected');
    await b.cdp.screenshot('workgroup-member-connected');
    for (const [command, args] of [
      ['set_device_trust', { deviceId: aId, trustStatus: 'trusted' }],
      ['bind_device_member', { deviceId: aId, memberId }],
      ['register_peer_device', { deviceId: aId, displayName: '旁路' }],
      ['create_member', { displayName: '伪管理员', role: 'owner' }],
      ['start_network', {}],
    ]) await assert.rejects(() => b.cdp.invoke(command, args), /workgroup_managed/);
    await assert.rejects(() => b.cdp.invoke('get_workgroup_invitation'), /授权|管理员/);
    await assert.rejects(() => b.cdp.invoke('revoke_workgroup_device', { deviceId: aId }), /授权|管理员/);
    record('legacy IPC bypass and member administrative operations rejected');

    const fresh = await a.cdp.invoke('rotate_workgroup_key');
    assert.notEqual(fresh.key, invite);
    const c = await start('C', 19443);
    await assert.rejects(() => c.cdp.invoke('join_workgroup', { name: 'IPv6验收组', key: invite, displayName: '成员设备C', port: 47843 }), /授权|拒绝/);
    assert.equal((await status(c)).configured, false);
    await c.cdp.invoke('join_workgroup', { name: 'IPv6验收组', key: fresh.key, displayName: '成员设备C', port: 47843 });
    const cId = (await c.cdp.invoke('get_local_device')).device_id;
    await until(async () => connected(await status(b), cId) && connected(await status(c), bId), 'member mesh connections', 45000);
    record('rotation rejects old invitations, new invitation joins third process');
    await close(a);
    await close(b);
    b = await start('B', 19442);
    await until(async () => connected(await status(b), cId), 'cached authorization reconnect with admin offline', 45000);
    assert.equal((await status(b)).port, 47842);
    record('actual member restart automatically reconnects peers with administrator offline');

    a = await start('A', 19441);
    await until(async () => (await status(a)).running, 'administrator restart auto-start');
    assert.equal((await a.cdp.invoke('get_workgroup_invitation')).key, fresh.key);
    assert((await a.cdp.invoke('list_projects')).some(p => p.id === projectId));
    await until(async () => connected(await status(a), bId) && connected(await status(a), cId), 'administrator reconnects', 45000);
    await assert.rejects(() => a.cdp.invoke('revoke_workgroup_device', { deviceId: aId }), /授权|管理员|本机/);
    const deviceRow = id => `.workgroup-page tr[data-row-key="${id}"]`;
    const hasRow = (app,id) => app.cdp.evaluate(`!!document.querySelector('${deviceRow(id)}')`);
    await until(() => hasRow(a,bId), 'administrator sees member before deletion');
    assert(!await a.cdp.evaluate(`!!document.querySelector('${deviceRow(aId)} button.ant-btn-dangerous')`));
    await until(() => hasRow(b,aId), 'member sees administrator');
    assert(!await b.cdp.evaluate("!!document.querySelector('.workgroup-page tr button.ant-btn-dangerous')"));
    await click(a.cdp, '删除', deviceRow(bId));
    await click(a.cdp, '取消', '.ant-modal-confirm');
    assert((await status(a)).devices.some(d => d.device_id === bId && !d.revoked));
    await until(() => a.cdp.evaluate("!document.querySelector('.ant-modal-confirm')"), 'cancel closes confirmation');
    await click(a.cdp, '删除', deviceRow(bId));
    await click(a.cdp, '确认删除', '.ant-modal-confirm');
    await until(async () => !await hasRow(a,bId) && await hasRow(a,cId), 'only selected member removed');
    await until(async () => { const s = await status(c); return s.devices.some(d => d.device_id === bId && d.revoked && !d.connected); }, 'signed revocation propagation and live session close', 45000);
    await assert.rejects(() => b.cdp.invoke('join_workgroup', { name: 'IPv6验收组', key: fresh.key, port: 47842 }), /workgroup_managed|已加入/);
    record('administrator restart preserves secret; signed revocation closes active peer sessions');
    await click(a.cdp, '刷新状态');
    await until(async () => !await hasRow(c,bId) && await hasRow(c,aId), 'peer hides deleted member');
    assert((await a.cdp.invoke('list_projects')).some(p => p.id === projectId));
    await click(a.cdp, '删除记录（1）');
    await until(() => a.cdp.evaluate(`document.querySelector('.ant-modal-body')?.textContent.includes('${bId}') && document.querySelector('.ant-modal-body').textContent.includes('已撤销')`), 'administrator sees revoked device in history');
    record('administrator-only deletion, cancellation, active roster and revocation history');
    await a.cdp.screenshot('workgroup-revoked');
    await close(c); await close(b); await close(a);
    record('all three real processes exit with backup/checkpoint');
    console.log('Evidence: ' + runDir);
  } catch (error) {
    const snapshots = await Promise.all(clients.map(async cdp => {
      try { return await cdp.invoke('get_workgroup_status'); } catch (e) { return { error: e.message }; }
    }));
    fs.writeFileSync(path.join(runDir, 'failure-status.json'), JSON.stringify(snapshots, null, 2));
    console.error(error); results.push({ name: 'acceptance failure', passed: false, error: error.stack }); process.exitCode = 1;
  } finally {
    for (const client of clients) client.ws.close();
    for (const child of children) if (child.exitCode === null) child.kill();
    fs.writeFileSync(path.join(runDir, 'results.json'), JSON.stringify({ date: new Date().toISOString(), binary, binarySha256, testOnly: true, physicalMachines: 1, ipv6: '::1 only; does not prove internet reachability', results }, null, 2));
  }
})();
