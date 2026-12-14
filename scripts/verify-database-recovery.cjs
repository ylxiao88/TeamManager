const {DatabaseSync}=require('node:sqlite');
const {assert,binary,binarySha256,children,clients,close,fs,path,record,results,runDir,start}=require('./desktop-acceptance-harness.cjs');

const environment={TM_ACCEPTANCE_STORAGE_PROFILE:'installation'};
function document(file){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    return db.prepare('SELECT group_id, revision, document_json FROM shared_workspace').all();
  }finally{db.close();}
}

(async()=>{
  let app=await start('A',20983,environment,'overview',true);
  const version=(await app.cdp.invoke('get_app_info')).version;
  if(process.env.TM_PREVIEW_EXPECTED_VERSION)assert.equal(version,process.env.TM_PREVIEW_EXPECTED_VERSION);
  await app.cdp.invoke('create_workgroup',{name:'隔离数据库恢复验收',port:49983});
  const initial=await app.cdp.invoke('initialize_shared_workspace',{copyLocalProjects:false});
  await app.cdp.invoke('edit_shared_workspace',{revision:initial.revision,action:'save_project',payload:{
    name:'可恢复的项目',code:'RECOVERY-SAMPLE',description:'隔离测试数据',ownerId:'',memberIds:[],status:'active',
    priority:'medium',startDate:'',dueDate:'',budget:0,
  }});
  const profile=app.dir;
  await close(app);

  const file=path.join(profile,'install-fixture','data','teammanager.db');
  const databaseDir=path.dirname(file);
  const expected=document(file);
  assert.equal(expected.length,1);
  assert(JSON.parse(expected[0].document_json).data.projects.some(project=>project.code==='RECOVERY-SAMPLE'));
  const historical=new DatabaseSync(file);
  try{
    historical.exec(`BEGIN;
      DROP INDEX workspace_operation_receipt_by_revision;
      ALTER TABLE workspace_operation_receipt DROP COLUMN revision;
      INSERT INTO workspace_operation_receipt(group_id,operation_key,digest)
        SELECT group_id,'historical-operation','historical-digest' FROM shared_workspace;
      PRAGMA user_version=6;
      COMMIT;`);
  }finally{historical.close();}

  app=await start('A',20986,environment,'overview',true,binary,profile);
  assert.deepEqual(document(file),expected);
  const migrated=new DatabaseSync(file,{readOnly:true});
  try{
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version,7);
    const receipt=migrated.prepare('SELECT digest, revision FROM workspace_operation_receipt WHERE operation_key=?').get('historical-operation');
    assert.equal(receipt.digest,'historical-digest');
    assert.equal(receipt.revision,expected[0].revision);
  }finally{migrated.close();}
  await close(app);
  record('历史 schema 6 补齐回执列并迁移到 schema 7，保留已有回执和团队数据');

  fs.renameSync(file,path.join(databaseDir,'main-simulated-missing.db'));
  const invalid=path.join(databaseDir,'backups','zz-invalid.db');
  fs.writeFileSync(invalid,Buffer.alloc(2048,0xff),{flag:'wx'});

  for(const port of [20984,20985]){
    app=await start('A',port,environment,'overview',true,binary,profile);
    assert.deepEqual(document(file),expected);
    assert.match((await app.cdp.invoke('get_workgroup_status')).last_error,/备份恢复后的工作组已隔离/);
    assert(!fs.existsSync(path.join(databaseDir,'teammanager.db.recovery')));
    await close(app);
  }
  record('安装目录主库缺失时跳过损坏备份，从有效备份恢复业务数据，且重启后工作组仍保持隔离');
  fs.writeFileSync(path.join(runDir,'database-recovery-results.json'),JSON.stringify({version,binarySha256,results},null,2));
  console.log('Evidence: '+runDir);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  for(const client of clients)client.ws.close();
  for(const child of children)if(child.exitCode===null)child.kill();
});
