// Exercise the built WebView with an isolated database and test device.
const { start, close, children, clients, click, until, assert, runDir } = require('./desktop-acceptance-harness.cjs');

(async () => {
  try {
    const app = await start('settings', 19635);
    const { cdp } = app;
    const toggle = () => click(cdp, '设置', '.workgroup-page .page-heading');
    const checkShortcut = async () => {
      const dialogs = () => cdp.evaluate("[...document.querySelectorAll('[role=dialog]')].filter(el=>el.getClientRects().length).length");
      const count = await dialogs();
      assert(count > 0);
      for (const type of ['keyDown','keyUp']) await cdp.send('Input.dispatchKeyEvent',{type,modifiers:2,key:'k',code:'KeyK',windowsVirtualKeyCode:75});
      await new Promise(resolve=>setTimeout(resolve,300));
      assert.equal(await dialogs(), count);
      assert(!await cdp.evaluate("document.body.innerText.includes('全局定位')"));
    };
    const dismiss = async () => {
      await click(cdp, '关闭', '.workgroup-settings-dialog');
      await until(() => cdp.evaluate("!document.querySelector('.workgroup-settings-dialog')"), 'settings closed');
    };
    const visible = text => cdp.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
    const sections = () => cdp.evaluate(`[...document.querySelectorAll('.workgroup-settings-dialog .ant-collapse-title')].filter(el => el.getClientRects().length).map(el => el.innerText.trim())`);
    await until(() => visible('创建或加入工作组'), 'empty profile');
    assert.deepEqual(await sections(), []);
    assert(await visible('手动连接（兼容旧设备）'));
    await toggle();
    assert.deepEqual(await sections(), ['网络诊断与日志']);
    await dismiss();
    await cdp.invoke('create_workgroup', { name: '工作组设置验收', port: 48635 });
    await click(cdp, '刷新状态', '.workgroup-page .page-heading');
    await until(() => visible('获取邀请'), 'configured workgroup');
    assert.deepEqual(await sections(), []);
    assert(await visible('成员与设备'));
    await toggle();
    assert.deepEqual(await sections(), ['NAS 协作、备份与更新', '连接详情与管理', '网络诊断与日志']);
    assert(await cdp.evaluate("!document.querySelector('.workgroup-page .workgroup-settings-dialog') && !!document.querySelector('.workgroup-settings-dialog[role=dialog], [role=dialog] .workgroup-settings-dialog')"));
    await checkShortcut();
    await cdp.screenshot('settings');
    await click(cdp, '暂停全部通信', '.workgroup-settings-dialog');
    await until(async () => (await cdp.invoke('get_nas_status')).paused && !(await cdp.invoke('get_workgroup_status')).running, 'all paused');
    await assert.rejects(() => cdp.invoke('start_workgroup'), /暂停/);
    await assert.rejects(() => cdp.invoke('rotate_workgroup_key'), /暂停/);
    await assert.rejects(() => cdp.invoke('get_workgroup_invitation'), /暂停/);
    await click(cdp, '恢复工作组通信', '.workgroup-settings-dialog');
    await until(async () => !(await cdp.invoke('get_nas_status')).paused && (await cdp.invoke('get_workgroup_status')).running, 'communication resumed');
    await cdp.send('Emulation.setDeviceMetricsOverride', {width:880, height:640, deviceScaleFactor:1, mobile:false});
    await until(() => cdp.evaluate('innerWidth === 880'), 'narrow viewport');
    for (const [label, field] of [['NAS 协作、备份与更新', 'NAS 服务'], ['连接详情与管理', '工作组 ID'], ['网络诊断与日志', '刷新诊断']]) {
      assert(!await visible(field));
      await click(cdp, label, '.workgroup-settings-dialog');
      await until(() => visible(field), label);
      if (field === 'NAS 服务') {
        await click(cdp, '配置 NAS', '.workgroup-settings-dialog');
        await until(() => visible('配置 NAS 服务'), 'nested NAS form');
        await checkShortcut();
        await click(cdp, '取消', '.ant-modal:not(.workgroup-settings-dialog)');
        await until(async () => !await visible('配置 NAS 服务'), 'nested NAS form closed');
        assert(await visible('NAS 服务'));
      }
      assert(await cdp.evaluate(`(() => {
        const dialog = document.querySelector('.workgroup-settings-dialog');
        const rect = dialog.getBoundingClientRect();
        const footer = dialog.querySelector('.ant-modal-footer').getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && footer.bottom <= innerHeight;
      })()`), 'dialog fits viewport: ' + label);
      await click(cdp, label, '.workgroup-settings-dialog');
      await until(async () => !await visible(field), 'collapse ' + label);
    }
    await dismiss();
    assert.deepEqual(await sections(), []);
    assert(await visible('成员与设备'));
    await close(app);
    console.log('PASS', runDir);
  } finally {
    for (const c of clients) c.ws.close();
    for (const child of children) if (child.exitCode === null) child.kill();
  }
})();
