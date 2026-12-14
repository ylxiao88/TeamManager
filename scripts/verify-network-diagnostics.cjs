// Real Windows diagnostics, IPv6 QUIC, WebView2 and disk logs; isolated acceptance identities.
const { fs, path, assert, runDir, binary, binarySha256, children, clients, results, record, start, click, input, close, until } = require('./desktop-acceptance-harness.cjs');
const status = app => app.cdp.invoke('get_workgroup_status');
const logText = app => fs.readFileSync(path.join(app.dir, 'logs', 'teammanager.log'), 'utf8');
const events = app => logText(app).trim().split('\n').map(JSON.parse);
const configure = async (app, port) => {
  await click(app.cdp, '高级设置');
  await input(app.cdp, 'input#port', String(port));
};
(async () => {
  const secrets = [];
  try {
    const d = await start('D', 19544, { TM_ACCEPTANCE_NETWORK_PROFILE: 'no-global-ipv6' });
    const diag = await d.cdp.invoke('get_network_diagnostics');
    assert.equal(diag.inspection_error, null, 'Real Windows network inspection must succeed');
    assert.equal(diag.logging_error, null);
    assert.equal(diag.endpoint_started, false);
    assert.equal(diag.reachability, 'unverified');
    assert.equal(fs.realpathSync.native(diag.log_directory).toLowerCase(), fs.realpathSync.native(path.join(d.dir, 'logs')).toLowerCase());
    assert(diag.interfaces.filter(i => ['ula', 'link_local', 'loopback'].includes(i.address_kind)).every(i => !i.eligible));
    for (const row of diag.interfaces.filter(i => i.eligible)) {
      assert(['global', 'ipv4'].includes(row.address_kind) && row.preferred);
      assert(!row.operational_status || row.operational_status.toLowerCase() === 'up');
      if (row.address_kind === 'ipv4') {
        assert.equal(require('node:net').isIP(row.address), 4);
        assert(!/^(0[.]|127[.]|169[.]254[.])/.test(row.address));
      }
    }
    const hasGlobal = diag.interfaces.some(i => i.eligible);
    assert(await d.cdp.evaluate(`![...document.querySelectorAll('.ant-menu-item')].some(e=>e.textContent.includes('设备与网络')) && !document.querySelector('.connect-grid') && !document.body.textContent.includes('日志目录')`), 'one navigation entry; advanced tools initially collapsed');
    await d.cdp.screenshot('network-unified-empty');
    await click(d.cdp, '设置', '.workgroup-page .page-heading');
    await click(d.cdp, '网络诊断与日志');
    await click(d.cdp, '刷新诊断');
    await until(() => d.cdp.evaluate(`document.body.textContent.includes('网卡检查时间')`), 'real interface diagnostics UI');
    await click(d.cdp, '关闭', '.workgroup-settings-dialog');
    await input(d.cdp, 'input#name', '地址诊断验收组');
    await configure(d, 47944);
    await click(d.cdp, '创建并启动');
    await until(async () => events(d).some(e => e.event === (hasGlobal ? 'address_observation_complete' : 'create_failed')), 'address observation result');
    const dStatus = hasGlobal ? await until(async () => { const s=await status(d); return s.configured && s.address_ready && s; }, "real global address ready") : await status(d);
    assert.equal(dStatus.configured, hasGlobal);
    assert.equal(dStatus.address_ready, hasGlobal);
    assert(events(d).some(e => e.event === 'endpoint_started'));
    assert(events(d).some(e => e.event === 'address_observation_complete' && e.address_ready === hasGlobal));
    await d.cdp.screenshot('network-unified-diagnostics');
    record('single merged navigation, collapsed defaults and real host address policy', {hasGlobal, ipv6DefaultRoute:diag.ipv6_default_route});
    await close(d);

    const a = await start('A', 19541);
    await input(a.cdp, 'input#name', '诊断直连验收组');
    await configure(a, 47941);
    await click(a.cdp, '创建并启动');
    await until(async () => (await status(a)).address_ready, 'administrator usable loopback address');
    await click(a.cdp, '获取邀请');
    const invite = await until(() => a.cdp.evaluate(`document.querySelector('.ant-modal input')?.value`), 'invitation');
    secrets.push(invite);
    await click(a.cdp, '完成', '.ant-modal');
    const b = await start('B', 19542);
    await click(b.cdp, '加入工作组');
    assert(!(await b.cdp.evaluate(`Boolean(document.querySelector('input#name'))`)));
    await input(b.cdp, 'input#key', invite);
    await configure(b, 47942);
    await click(b.cdp, '加入并连接');
    await until(async () => (await status(a)).connected_peer_count === 1 && (await status(b)).connected_peer_count === 1, 'authenticated two-process connection', 45000);
    const original = await status(b);
    await until(() => b.cdp.evaluate(`['端点已启动','发现可用地址','对端已连接(1)'].every(x=>document.body.textContent.includes(x))`), 'three current UI stages');
    const connectedDiag = await b.cdp.invoke('get_network_diagnostics');
    assert.equal(connectedDiag.reachability, 'peer_verified');
    assert.equal(connectedDiag.connected_peer_count, 1);
    assert(await b.cdp.evaluate(`!document.body.textContent.includes('工作组 ID') && !document.body.textContent.includes('设备标识') && !document.body.textContent.includes('日志目录')`), 'identifiers/diagnostics hidden on connected default view');
    await b.cdp.screenshot('network-unified-connected');
    await click(b.cdp, '设置', '.workgroup-page .page-heading');
    await click(b.cdp, '连接详情与管理');
    await until(() => b.cdp.evaluate(`document.body.textContent.includes('工作组 ID') && document.body.textContent.includes('候选连接地址')`), 'group connection details expandable');
    await click(b.cdp, '关闭', '.workgroup-settings-dialog');
    await b.cdp.evaluate(`document.querySelector('.ant-table-row-expand-icon').click()`);
    await until(() => b.cdp.evaluate(`document.body.textContent.includes('设备标识') && document.body.textContent.includes('成员标识')`), 'individual device details expandable');
    await b.cdp.screenshot('network-unified-details');
    record('compact connected view retains three live stages; group and device details expandable');

    await assert.rejects(()=>b.cdp.invoke('refresh_workgroup_entry',{name:'错误工作组',key:invite}),/授权|工作组/);
    await click(b.cdp, '更新连接入口');
    assert(!(await b.cdp.evaluate(`Boolean(document.querySelector('.ant-modal input#name'))`)));
    await input(b.cdp, '.ant-modal input#key', '无效邀请');
    await click(b.cdp, '更新', '.ant-modal');
    await until(() => b.cdp.evaluate(`document.querySelector('.ant-modal input#key')?.value==='无效邀请' && !document.querySelector('.ant-modal .ant-btn-primary')?.classList.contains('ant-btn-loading')`), 'failed entry form retained');
    await input(b.cdp, '.ant-modal input#key', invite);
    await click(b.cdp, '更新', '.ant-modal');
    await until(() => b.cdp.evaluate(`!document.querySelector('.ant-modal')?.getClientRects().length`), 'successful refresh closes dialog');
    await until(async () => (await status(b)).connected_peer_count === 1, 'refresh reconnect', 45000);
    const refreshed = await status(b);
    assert.equal(refreshed.local_member_id, original.local_member_id);
    assert.equal(refreshed.group_id, original.group_id);
    assert(!await b.cdp.evaluate(`JSON.stringify(localStorage).includes('TMG1.')`));
    await b.cdp.screenshot('network-diagnostics-member-connected');
    record('UI entry refresh needs only the invitation, retains rejected input and preserves group/member identity');
    await click(b.cdp, '停止工作组直连');
    await until(() => b.cdp.evaluate(`document.body.textContent.includes('端点未启动') && document.body.textContent.includes('尚无对端连接')`), 'stopped current UI status');
    assert.equal((await status(b)).endpoint_started, false);
    assert.equal((await status(b)).connected_peer_count, 0);
    record('stopping endpoint clears current connection stages');
    await close(b); await close(a);
    for (const app of [a, b, d]) {
      const text = logText(app);
      for (const secret of secrets) assert(!text.includes(secret));
      assert(!text.includes('TMG1.'));
      const lines = events(app);
      assert(lines.some(e => e.event === 'app_start'));
      assert(lines.some(e => e.event === 'app_shutdown_complete'));
      assert(lines.every(e => e.timestamp_utc && e.pid && !('message' in e) && !('key' in e) && !('payload' in e)));
    }
    assert(events(b).some(e => e.event === 'entry_refresh_result'));
    assert(events(b).some(e => e.event === 'peer_connected'));
    record('on-disk JSONL lifecycle/network events contain no invitation or arbitrary payload');
    console.log('Evidence: ' + runDir);
  } catch (error) {
    console.error(error); results.push({ name: 'acceptance failure', passed: false, error: error.stack }); process.exitCode = 1;
  } finally {
    for (const client of clients) client.ws.close();
    for (const child of children) if (child.exitCode === null) child.kill();
    fs.writeFileSync(path.join(runDir, 'results.json'), JSON.stringify({ date: new Date().toISOString(), binary, binarySha256, testOnly: true, physicalMachines: 1, ipv6: 'real host interface diagnosis; connection tests ::1 only, no internet reachability proof', results }, null, 2));
  }
})();
