import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {planPreviewSync,syncPreview} from './sync-preview-data.mjs';

const root=fileURLToPath(new URL('../docs/verification/runs/',import.meta.url));
const date='2026-12-03T09:00:00.000Z';
const stamps={createdAt:date,updatedAt:date};
const workspace=(data={})=>({people:[],projects:[],tasks:[],procurements:[],...data});
const person=(data={})=>({id:randomUUID(),name:'一人',role:'',department:'',email:'',active:true,...data});
const project=(data={})=>({id:randomUUID(),name:'一个项目',code:'',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0,archived:false,...stamps,...data});
const task=(projectId,data={})=>({id:randomUUID(),projectId,title:'一项任务',description:'',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false,archived:false,updates:[],...stamps,...data});
const dispatch=(ownerId,data={})=>({id:randomUUID(),goal:'一项交办',criteria:'',dueDate:'',ownerId,issuerId:ownerId,stage:'pending',mentions:[],steps:[],...stamps,...data});
const purchase=(projectId,data={})=>({id:randomUUID(),projectId,title:'一项采购',description:'',ownerId:'',supplier:'',amount:0,dueDate:'',status:'active',steps:[{id:randomUUID(),name:'验收',ownerId:'',status:'pending',dueDate:'',note:''}],archived:false,updates:[],...stamps,...data});

test('sync adds an entire chain with original IDs, archive markings and working relationships',()=>{
  const owner=person({email:'private@example.test',accountEmail:'private@example.test',accountUserId:'formal-account'});
  const parentProject=project({ownerId:owner.id,code:'ARCHIVE'});
  const parent=task(parentProject.id,{ownerId:owner.id,archived:true});
  const child=task(parentProject.id,{ownerId:owner.id,parentTaskId:parent.id,archived:true});
  const issued=dispatch(owner.id,{execution:{kind:'task',taskId:child.id},archivedAt:date});
  const target=workspace({projects:[project()]});
  const source=workspace({people:[owner],projects:[parentProject],tasks:[child,parent],dispatches:[issued]});
  const result=planPreviewSync(source,target);
  assert.deepEqual(result.conflicts,[]);
  assert.equal(result.additions.length,5);
  assert.deepEqual(result.data.tasks,[child,parent]);
  assert.deepEqual(result.data.dispatches,[issued]);
  assert.equal(result.data.people[0].email,'');
  assert(!Object.hasOwn(result.data.people[0],'accountEmail'));
  assert.equal(result.data.projects[1].id,target.projects[0].id);
});

test('conflicting rows and their dependents stay intact while unrelated rows still add',()=>{
  const owner=person();
  const formalProject=project({code:'SAME'});
  const previewProject=project({code:'same'});
  const dependent=task(formalProject.id);
  const child=task(formalProject.id,{parentTaskId:dependent.id});
  const issued=dispatch(owner.id,{execution:{kind:'task',taskId:child.id}});
  const changed=project({description:'正式版说明'});
  const locallyEdited={...changed,description:'测试中的编辑',deletedAt:date};
  const extra=project({name:'可独立同步'});
  const source=workspace({people:[owner],projects:[formalProject,changed,extra],tasks:[child,dependent],dispatches:[issued]});
  const target=workspace({people:[owner],projects:[previewProject,locallyEdited]});
  const result=planPreviewSync(source,target);
  assert.deepEqual(result.additions,[{table:'projects',id:extra.id}]);
  assert.equal(result.data.projects[1].deletedAt,date);
  assert.equal(result.data.projects[1].description,'测试中的编辑');
  assert.deepEqual(new Set(result.conflicts.map(conflict=>conflict.id)),new Set([formalProject.id,changed.id,dependent.id,child.id,issued.id]));
});

test('existing compatible fields copy values only for new rows, incompatible fields are reported',()=>{
  const existing=project(),newRow=project(),conflictRow=project(),column={id:randomUUID(),config:{title:'共享列',kind:'text'}};
  const extraColumn={id:randomUUID(),config:{title:'正式版新列',kind:'text'}};
  const build=(projects,columns,cells)=>workspace({projects,tableFields:{projects:{columns,removed:[],cells}}});
  const source=build([existing,newRow,conflictRow],[column,extraColumn],{
    [existing.id]:{[column.id]:'正式值'},[newRow.id]:{[column.id]:'新增值'},[conflictRow.id]:{[extraColumn.id]:'不可丢失的值'},
  });
  const target=build([existing],[column],{[existing.id]:{[column.id]:'本地值'}});
  const result=planPreviewSync(source,target);
  assert.deepEqual(result.data.tableFields.projects.cells,{[existing.id]:{[column.id]:'本地值'},[newRow.id]:{[column.id]:'新增值'}});
  assert.deepEqual(new Set(result.conflicts.map(conflict=>conflict.id)),new Set([existing.id,conflictRow.id]));
});

test('separately edited parents, projects and assignees are checked before adding active rows',()=>{
  const owner=person(),main=project(),completed=project(),archived=project();
  const deletedParent=task(main.id),archiveParent=task(main.id),completedParent=task(main.id),sourceDependency=task(main.id,{status:'done',progress:100});
  const underDeleted=task(main.id,{parentTaskId:deletedParent.id});
  const underArchive=task(main.id,{parentTaskId:archiveParent.id});
  const underCompleted=task(main.id,{parentTaskId:completedParent.id});
  const dependency=task(main.id,{dependencyIds:[sourceDependency.id]});
  const assigned=task(main.id,{ownerId:owner.id});
  const retained=task(main.id);
  const closedProjectTask=task(completed.id);
  const deletedProjectPurchase=purchase(main.id),archivedProjectPurchase=purchase(archived.id),completedProjectPurchase=purchase(completed.id);
  const source=workspace({people:[owner],projects:[main,completed,archived],
    tasks:[deletedParent,archiveParent,completedParent,sourceDependency,underDeleted,underArchive,underCompleted,dependency,assigned,retained,closedProjectTask],
    procurements:[deletedProjectPurchase,archivedProjectPurchase,completedProjectPurchase]});
  const target=workspace({people:[{...owner,deletedAt:date}],projects:[{...main,deletedAt:date},{...completed,status:'completed'},{...archived,archived:true}],
    tasks:[{...deletedParent,deletedAt:date},{...archiveParent,archived:true},{...completedParent,status:'done',progress:100},{...sourceDependency,status:'todo',progress:0}]});
  const result=planPreviewSync(source,target);
  assert.deepEqual(result.additions,[{table:'tasks',id:retained.id}],'a task may still be added to a deleted project');
  const reasons=new Map(result.conflicts.map(({id,reason})=>[id,reason]));
  for(const item of [underDeleted,underArchive,underCompleted])assert.match(reasons.get(item.id),/上级任务/);
  assert.match(reasons.get(dependency.id),/前置任务未完成/);
  assert.match(reasons.get(assigned.id),/关联人员/);
  assert.match(reasons.get(closedProjectTask.id),/未结束任务/);
  for(const item of [deletedProjectPurchase,archivedProjectPurchase,completedProjectPurchase])assert.match(reasons.get(item.id),/不可接收此采购/);
});

function fixture(t){
  fs.mkdirSync(root,{recursive:true});
  const canonical=fs.realpathSync(root);
  const dir=fs.mkdtempSync(path.join(canonical,'preview-sync-test-'));
  t.after(()=>{
    const real=fs.realpathSync(dir);
    assert.equal(path.dirname(real),canonical);
    fs.rmSync(real,{recursive:true,force:true});
  });
  const formal=path.join(dir,'formal.db'),preview=path.join(dir,'A','teammanager.db');
  fs.mkdirSync(path.dirname(preview));
  return {formal,preview};
}

function buildDatabase(file,{group,local,admin=local,revision=5,data}){
  const db=new DatabaseSync(file);
  try{
    db.exec(`CREATE TABLE workgroup_state(singleton INTEGER PRIMARY KEY, group_id TEXT, public_json TEXT);
      CREATE TABLE workgroup_quarantine(singleton INTEGER PRIMARY KEY);
      CREATE TABLE shared_workspace(group_id TEXT PRIMARY KEY, revision INTEGER, document_json TEXT);
      CREATE TABLE devices(device_id TEXT PRIMARY KEY,is_local INTEGER);
      CREATE TABLE workspace_operation_receipt(group_id TEXT,operation_key TEXT,digest TEXT,revision INTEGER);
      CREATE TABLE collaboration_local(group_id TEXT,kind TEXT,data TEXT);`);
    db.prepare('INSERT INTO workgroup_state VALUES(1,?,?)').run(group,JSON.stringify({roster:{group_id:group,admin}}));
    db.prepare('INSERT INTO devices VALUES(?,1)').run(local);
    db.prepare('INSERT INTO shared_workspace VALUES(?,?,?)').run(group,revision,JSON.stringify({data,activities:[],imports:{tracked:['existing']},revision_at:date,daily_revision:{date:'20261203',sequence:3}}));
    db.prepare('INSERT INTO workspace_operation_receipt VALUES(?,?,?,?)').run(group,'keep-key','keep-digest',revision);
    db.prepare('INSERT INTO collaboration_local VALUES(?,?,?)').run(group,'offline_workspace','saved-local-data');
  }finally{db.close();}
}

function readDatabase(file){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const state=db.prepare('SELECT * FROM shared_workspace').get();
    return {
      revision:state.revision,document:JSON.parse(state.document_json),groups:db.prepare('SELECT * FROM workgroup_state').all(),
      devices:db.prepare('SELECT * FROM devices').all(),receipts:db.prepare('SELECT * FROM workspace_operation_receipt').all(),
      caches:db.prepare('SELECT * FROM collaboration_local').all(),
    };
  }finally{db.close();}
}

test('SQLite apply is backed up, preserves the local revision sequence and group data, and is idempotent',async t=>{
  const paths=fixture(t),localPerson=person(),incomingProject=project({ownerId:localPerson.id});
  const originalPerson={...localPerson,name:'正式名'};
  const source=workspace({people:[originalPerson],projects:[incomingProject],deviceBindings:[{deviceId:'A'.repeat(52),personId:localPerson.id}]});
  const target=workspace({people:[localPerson],deviceBindings:[{deviceId:'B'.repeat(52),personId:localPerson.id}]});
  buildDatabase(paths.formal,{group:'formal',local:'A'.repeat(52),data:source,revision:12});
  buildDatabase(paths.preview,{group:'preview',local:'B'.repeat(52),data:target});
  const formalBytes=fs.readFileSync(paths.formal);
  const old=readDatabase(paths.preview);
  const marker=path.join(path.dirname(paths.preview),'preview-source.json');
  const dry=await syncPreview(paths);
  assert.equal(dry.applied,false);
  assert(!fs.existsSync(marker));
  assert.deepEqual(readDatabase(paths.preview),old);
  assert.deepEqual(dry.additions,[{table:'projects',id:incomingProject.id}]);
  assert.equal(dry.conflicts[0].id,localPerson.id);
  const result=await syncPreview({...paths,apply:true});
  const latest=readDatabase(paths.preview);
  assert.equal(result.previewRevision,6);
  assert.deepEqual(readDatabase(result.backup),old);
  for(const field of ['groups','devices','receipts','caches'])assert.deepEqual(latest[field],old[field]);
  assert.deepEqual(latest.document.data,{...target,projects:[incomingProject]});
  assert.deepEqual(latest.document.imports,old.document.imports);
  const sameDay=old.document.daily_revision.date===latest.document.daily_revision.date;
  assert.equal(latest.document.daily_revision.sequence,sameDay?4:1);
  const metadata=JSON.parse(fs.readFileSync(marker,'utf8'));
  assert.equal(metadata.source_revision,12);
  assert(Number.isFinite(Date.parse(metadata.copied_at)));
  const duplicate=await syncPreview({...paths,apply:true});
  assert.equal(duplicate.previewRevision,6);
  assert.deepEqual(duplicate.additions,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker,'utf8')),metadata,'a conflict-only pass does not label the data newly copied');
  assert.deepEqual(readDatabase(paths.preview),latest);
  assert.deepEqual(fs.readFileSync(paths.formal),formalBytes);
});

test('explicit paths and a separate administrator profile are required for any apply',async t=>{
  const paths=fixture(t);
  buildDatabase(paths.formal,{group:'team',local:'A'.repeat(52),data:workspace()});
  buildDatabase(paths.preview,{group:'team',local:'B'.repeat(52),data:workspace()});
  await assert.rejects(syncPreview({...paths,preview:paths.formal,apply:true}),/仓库内的测试版/);
  await assert.rejects(syncPreview({...paths,formal:'relative.db',apply:true}),/绝对文件路径/);
  await assert.rejects(syncPreview({...paths,apply:true}),/不同工作组/);
  const db=new DatabaseSync(paths.preview);
  db.prepare('UPDATE devices SET device_id=?').run('C'.repeat(52));
  db.close();
  await assert.rejects(syncPreview({...paths,apply:true}),/不是该测试工作组的管理员/);
});
