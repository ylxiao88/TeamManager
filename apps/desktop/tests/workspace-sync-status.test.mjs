import assert from 'node:assert/strict';
import test from 'node:test';
import {memberConnectionNote,workspaceSyncDiagnosticSummary,workspaceSyncStatus} from '../src/workspace/workspace-sync-status.ts';

test('member distinguishes administrator reachability from the last NAS result',()=>{
  const nas={workspace_sync:true,sync_at:Date.now()};
  assert.ok(memberConnectionNote(nas).includes(new Date(nas.sync_at).toLocaleString()));
  assert.match(memberConnectionNote({...nas,sync_error:'timeout'}),/同步失败/);
  assert.match(memberConnectionNote({...nas,settings_error:'invalid'}),/配置异常/);
  assert.match(memberConnectionNote({...nas,nas_paused:true}),/已暂停/);
  assert.match(memberConnectionNote({...nas,sync_at:null}),/等待首次/);
  assert.match(memberConnectionNote({...nas,sync_running:true}),/正在与 NAS 同步/);
  assert.equal(memberConnectionNote({...nas,paused:true}),null);
  assert.doesNotMatch(memberConnectionNote(null),/NAS 同步成功|需要在线/);
});

const status=overrides=>workspaceSyncStatus({
  ready:true,configured:true,sharedEnabled:true,isAdmin:false,adminConnected:true,
  refreshing:false,error:'',nas:null,offline:null,...overrides,
});
const edit=overrides=>({id:'940ae534-e7d9-450e-8a1d-9857c60fcf8d',action:'save_task',own:true,
  payload:{title:'内部任务正文',credentials:'业务秘密'},details:{recordTitle:'记录名称',fields:[]},...overrides});
const queue=(...edits)=>({snapshot:null,peerSync:true,conflict:null,edits});

test('storage alone is distinct from a validated merge',()=>{
  assert.equal(status({offline:queue(edit({nasStored:true}))}).label,'已保存至 NAS');
  assert.equal(status({offline:queue(edit({nasStored:true}),edit())}).label,'本机已保存 · 待补传');
  assert.equal(status({offline:queue(edit({nasStored:true}),edit({peerCopies:1}))}).label,'等待同步');
  assert.equal(status({offline:queue(edit({nasStored:true,own:false}))}).label,'等待同步');
});

test('validated NAS merges do not wait for the administrator and conflicts take priority',()=>{
  const offline={...queue(),nasMerged:1};
  assert.equal(status({adminConnected:false,offline}).label,'已同步');
  assert.equal(status({adminConnected:false,offline:{...offline,conflict:'conflict'}}).label,'修改冲突');
  assert.equal(status({adminConnected:false,offline,nas:{workspace_sync:true,sync_error:'timeout'}}).label,'同步异常');
});

test('sync labels reflect an active refresh, pause, failure, and missing workgroup',()=>{
  assert.equal(status({nas:{workspace_sync:true,sync_running:true},offline:queue(edit())}).label,'同步中');
  assert.equal(status({refreshing:true}).label,'同步中');
  assert.equal(status({nas:{paused:true},refreshing:true}).label,'通信已暂停');
  assert.equal(status({offline:queue(edit({issue:'有冲突'}))}).label,'修改冲突');
  assert.equal(status({configured:false,ready:false}).label,'未加入工作组');
  assert.equal(status({isAdmin:true,ready:false,sharedEnabled:false}).label,'待开启共享');
  assert.equal(status({adminConnected:false}).label,'显示本机数据');
});

test('the diagnostic summary includes allowlisted counts and stages only',()=>{
  const report=workspaceSyncDiagnosticSummary({
    ...queue(edit({nasStored:true}),edit({own:false,issue:'敏感错误详情'})),
    conflict:'冲突中的真实任务名',
    diagnostics:{lastSuccessfulConfirmationAt:'2026-12-13T11:30:00Z',
      lastAttemptAt:'用户输入',stage:'authority_submit',reason:'含有业务字段的未识别错误',
      elapsedMs:420,consecutiveFailures:1},
  });
  assert.equal(report.本机待确认项数,1);
  assert.equal(report.中转项数,1);
  assert.equal(report.已获NAS存储回执项数,1);
  assert.equal(report.最近同步阶段,'提交至管理员');
  assert.equal(report.最近同步说明,'请检查连接和待同步修改');
  assert.equal(report.最近尝试时间,null);
  assert.doesNotMatch(JSON.stringify(report),/940ae534|内部任务正文|业务秘密|记录名称|敏感错误详情|冲突中的真实任务名|含有业务字段|用户输入/);
});

test('NAS-only pause takes precedence over previous NAS status but not pending local changes',()=>{
  const nas={workspace_sync:true,nas_paused:true,sync_at:123,sync_error:'older failure'};
  assert.equal(status({nas,adminConnected:false}).label,'NAS 已暂停');
  assert.equal(status({nas,adminConnected:true}).label,'已同步');
  assert.equal(status({nas,adminConnected:false,offline:queue(edit({}))}).label,'本机已保存 · 待补传');
});
