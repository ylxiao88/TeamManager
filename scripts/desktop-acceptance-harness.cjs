// Real Windows WebView2/IPC acceptance, using only an acceptance-feature binary.
// No mocked invoke responses, production database, credential-manager access, or public relay.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const runRoot = path.join(root, 'docs', 'verification', 'runs');
fs.mkdirSync(runRoot, { recursive: true });
const runDir = fs.mkdtempSync(path.join(runRoot, new Date().toISOString().replace(/[:.]/g, '-') + '-'));
const binary = path.join(root, 'target', 'debug', 'tm-desktop.exe');
const binarySha256 = createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
const children = [];
const clients = [];
const results = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const record = (name, extra = {}) => { results.push({ name, passed: true, ...extra }); console.log('PASS ' + name); };

class CDP {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.pending = new Map();
    ws.addEventListener('message', e => {
      const msg = JSON.parse(e.data); if (!msg.id) return;
      const waiter = this.pending.get(msg.id); if (!waiter) return;
      this.pending.delete(msg.id); clearTimeout(waiter.timer);
      msg.error ? waiter.reject(new Error(JSON.stringify(msg.error))) : waiter.resolve(msg.result);
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timed out: ' + method)); }, 30000);
      this.pending.set(id, { resolve, reject, timer }); this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  async invoke(command, args = {}) {
    const result = await this.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)}).then(value=>({value}),error=>({error}))`);
    if (result.error) throw new Error(JSON.stringify(result.error));
    return result.value;
  }
  async screenshot(name) {
    const metrics = await this.send('Page.getLayoutMetrics');
    const image = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height, scale: 1 } });
    fs.writeFileSync(path.join(runDir, name + '.png'), Buffer.from(image.data, 'base64'));
  }
}

async function until(fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout; let last;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (e) { last = e; }
    await delay(100);
  }
  throw new Error('Timed out: ' + label + (last ? '\n' + last.message : ''));
}

const waitForRevision = (cdp, revision) => until(() => cdp.evaluate(`document.querySelector('.desktop-workspace-footer')?.dataset.workspaceRevision===${JSON.stringify(String(revision))}`), `workspace revision ${revision}`);

async function start(slot, port, extraEnv = {}, initialPage = "workgroup", expectInstalledData = false, binaryPath = binary, existingProfile) {
  const dir = existingProfile ? fs.realpathSync(existingProfile) : path.join(runDir, slot);
  if (existingProfile) {
    const relative = path.relative(fs.realpathSync(runRoot), dir);
    assert(relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..'), 'Refuse a profile outside the acceptance output directory');
  }
  fs.mkdirSync(dir, { recursive: true });
  const log = fs.openSync(path.join(runDir, slot + '-process.log'), 'a');
  const proc = spawn(binaryPath, ['--acceptance'], { cwd: root, windowsHide: true,
    env: { ...process.env, ...extraEnv, TM_ACCEPTANCE_DIR: dir, TM_ACCEPTANCE_SLOT: slot,
      WEBVIEW2_USER_DATA_FOLDER: path.join(dir, 'webview'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, stdio: ['ignore', log, log] });
  children.push(proc);
  const target = await until(async () => {
    if (proc.exitCode !== null) throw new Error('Application exited: ' + proc.exitCode);
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    return (await response.json()).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
  }, 'WebView target ' + slot);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  const cdp = new CDP(ws); clients.push(cdp);
  await until(() => cdp.evaluate(`Boolean(window.__TAURI_INTERNALS__ && document.querySelector('.app-shell'))`), 'React/IPC ready');
  const info = await cdp.invoke('get_app_info');
  const realPath = p => fs.realpathSync.native(p).replace(/^\\\\\?\\/, '').toLowerCase();
  const expectedDirectory = expectInstalledData ? path.join(dir, 'install-fixture', 'data') : dir;
  assert.equal(realPath(info.database_path), realPath(path.join(expectedDirectory, 'teammanager.db')), 'Refuse all mutations unless isolated test directory is verified');
  if(initialPage === 'workgroup' && await cdp.evaluate("Boolean(document.querySelector('.tm-shell'))")) {
    await cdp.evaluate("[...document.querySelectorAll('.tm-nav-name')].find(e=>e.textContent==='工作组与网络').closest('button').click()");
    await until(()=>cdp.evaluate("document.querySelector('.tm-nav-link.active .tm-nav-name')?.textContent==='工作组与网络'"),'native workgroup navigation');
  }
  return { proc, cdp, dir };
}

async function click(cdp, text, scope = 'body') {
  await cdp.evaluate(`(() => {
    const all = [...document.querySelector(${JSON.stringify(scope)}).querySelectorAll('button,[role=menuitem],[role=button]')]
      .filter(e => e.getClientRects().length);
    const element = all.find(e => (e.querySelector('.ant-menu-title-content,.ant-collapse-header-text,.ant-collapse-title') || e).textContent.replace(/\\s/g, '') === ${JSON.stringify(text.replace(/\s/g, ''))});
    if (!element) throw new Error('Missing visible control ' + ${JSON.stringify(text)} + ': ' + all.map(e=>e.textContent.trim()).join('|'));
    element.click();
  })()`);
  await delay(180);
}

async function input(cdp, selector, value) {
  await cdp.evaluate(`(() => {const e=document.querySelector(${JSON.stringify(selector)}); if(!e)throw new Error('Missing input');e.focus();e.select();})()`);
  await cdp.send('Input.insertText', { text: value });
}

async function close(app) {
  // Invoke the built-in window close, so production backup/checkpoint lifecycle runs.
  await app.cdp.invoke('plugin:window|close', { label: 'main' }).catch(() => {});
  await until(() => app.proc.exitCode !== null, 'graceful application exit');
  assert.equal(app.proc.exitCode, 0);
}

module.exports = { fs, path, assert, root, runDir, binary, binarySha256, children, clients, results, record, delay, start, click, input, close, until, waitForRevision };
