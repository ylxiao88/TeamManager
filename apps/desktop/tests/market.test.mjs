import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace} from '../src/workspace/domain.ts';
import {projectWorkspaceForSharing,validateWorkspace} from '../src/workspace/workspace-import.ts';
const fields={customer:'测试客户',importance:4,requirement:'实际需求',ownerIds:[],status:'需求对接',counterpart:'技术部\n联系人',requirementIncomplete:false};
const row=(key,extra={})=>{const {ownerIds,...input}=fields;return {...input,sourceKey:key,ownerNames:[],...extra};};
const apply=(d,a,p)=>mutateWorkspace(d,a,p,'市场验收').data;

test('legacy workspace adds market data without changing existing business or personnel',()=>{
  const original=emptyWorkspace();original.people.push({id:crypto.randomUUID(),name:'原人员',role:'研发',department:'部门',email:'',active:true,accountUserId:'preserve'});
  const before=structuredClone(original),data=apply(original,'save_market',{...fields,ownerIds:[original.people[0].id]});
  assert.equal(data.marketOpportunities.length,1);assert.equal(data.marketOpportunities[0].ownerIds[0],original.people[0].id);
  for(const key of ['people','projects','tasks','procurements'])assert.deepEqual(data[key],before[key]);assert.deepEqual(original,before);
});

test('market fields validate rating, required text and personnel; edits keep IDs and source metadata',()=>{
  for(const importance of [0,6,1.5])assert.throws(()=>apply(emptyWorkspace(),'save_market',{...fields,importance}));
  for(const key of ['customer','requirement'])assert.throws(()=>apply(emptyWorkspace(),'save_market',{...fields,[key]:''}));
  assert.throws(()=>apply(emptyWorkspace(),'save_market',{...fields,ownerIds:[crypto.randomUUID()]}),/负责人不存在/);
  let data=apply(emptyWorkspace(),'import_market',{rows:[row('source:1',{ownerNames:['负责人'],requirementIncomplete:true})]});const before=structuredClone(data.marketOpportunities[0]);
  data=apply(data,'save_market',{...before,status:'已完成需求分析',sourceKey:'forged',createdAt:'forged'});const saved=data.marketOpportunities[0];
  assert.equal(saved.id,before.id);assert.equal(saved.sourceKey,'source:1');assert.equal(saved.createdAt,before.createdAt);assert.equal(saved.requirementIncomplete,true);assert.equal(saved.status,'已完成需求分析');
});

test('row insertion persists order and rejects wrong or deleted anchors',()=>{
  let data=apply(emptyWorkspace(),'save_market',fields),a=data.marketOpportunities[0];data=apply(data,'save_market',{...fields,requirement:'末项'});const b=data.marketOpportunities[1];
  data=apply(data,'save_market',{...fields,requirement:'插入项',afterMarketId:a.id});assert.deepEqual(data.marketOpportunities.map(x=>x.requirement),['实际需求','插入项','末项']);assert(!('afterMarketId' in data.marketOpportunities[1]));
  assert.throws(()=>apply(data,'save_market',{...a,afterMarketId:b.id}),/仅用于新建/);
  assert.throws(()=>apply(data,'save_market',{...fields,afterMarketId:crypto.randomUUID()}),/插入位置/);
  data=apply(data,'delete_market',{id:b.id});assert.throws(()=>apply(data,'save_market',{...fields,afterMarketId:b.id}),/已删除/);
});

test('market pins survive edits, shared projection and recovery without changing the stored row order',()=>{
  let data=apply(emptyWorkspace(),'save_market',fields);
  data=apply(data,'save_market',{...fields,customer:'置顶样本',pinned:true});
  const [first,sample]=data.marketOpportunities;
  assert.equal(sample.pinned,undefined,'ordinary saves cannot set the pin');
  assert.throws(()=>apply(data,'set_market_pin',{id:sample.id,pinned:'true'}),/置顶信息无效/);
  data=apply(data,'set_market_pin',{id:sample.id,pinned:true});
  assert.equal(projectWorkspaceForSharing(data).marketOpportunities[1].pinned,true);
  assert.throws(()=>validateWorkspace({...data,marketOpportunities:[{...sample,pinned:'true'}]}));
  assert.throws(()=>apply(data,'reorder_rows',{kind:'marketOpportunities',id:sample.id,targetId:first.id,placement:'before'}),/同一视图/);
  data=apply(data,'save_market',{...sample,status:'已编辑',pinned:false});
  assert.equal(data.marketOpportunities[1].pinned,true);
  data=apply(data,'delete_market',{id:sample.id});
  assert.throws(()=>apply(data,'set_market_pin',{id:sample.id,pinned:false}),/已删除/);
  data=apply(data,'restore_market',{id:sample.id});
  assert.equal(data.marketOpportunities[1].pinned,true);
  data=apply(data,'set_market_pin',{id:sample.id,pinned:false});
  assert.equal(data.marketOpportunities[1].pinned,undefined);
  assert.equal(data.marketOpportunities[1].status,'已编辑');
  assert.deepEqual(data.marketOpportunities.map(item=>item.id),[first.id,sample.id]);
});

test('inserting after the pinned rows starts the ordinary market list',()=>{
  let data=emptyWorkspace();
  for(const customer of ['普通一','置顶一','普通二','置顶二'])data=apply(data,'save_market',{...fields,customer});
  const [,firstPin,,lastPin]=data.marketOpportunities;
  for(const pin of [firstPin,lastPin])data=apply(data,'set_market_pin',{id:pin.id,pinned:true});
  data=apply(data,'save_market',{...fields,customer:'新需求',afterMarketId:lastPin.id});
  const displayed=[...data.marketOpportunities].sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned));
  assert.deepEqual(displayed.map(item=>item.customer),['置顶一','置顶二','新需求','普通一','普通二']);
  assert.equal(displayed[2].pinned,undefined);
});

test('atomic import reuses exact personnel, creates missing names once, preserves blanks and is idempotent',()=>{
  const initial=emptyWorkspace(),person={id:crypto.randomUUID(),name:'原人员',role:'岗位',department:'部门',email:'',active:false,accountUserId:'keep'};initial.people.push(person);
  const payload={rows:[row('image:1',{ownerNames:['原人员','新增人员','新增人员'],requirement:'可见文字...',requirementIncomplete:true,status:'',counterpart:''}),row('image:2',{ownerNames:['新增人员']})]};
  let data=apply(initial,'import_market',payload);assert.equal(data.marketOpportunities.length,2);assert.equal(data.people.length,2);assert.deepEqual(data.people[0],person);assert.equal(data.marketOpportunities[0].ownerIds.length,2);assert.equal(data.marketOpportunities[0].status,'');assert.equal(data.marketOpportunities[0].counterpart,'');
  assert.equal(data.marketOpportunities[0].ownerIds[1],data.marketOpportunities[1].ownerIds[0]);
  data=apply(data,'save_market',{...data.marketOpportunities[0],requirement:'用户已补全文字',requirementIncomplete:false});
  const before=structuredClone(data);data=apply(data,'import_market',payload);assert.deepEqual(data,before,'re-import never overwrites user edits or duplicates records');
});

test('failed import is immutable, rejects ambiguous personnel and repeated source keys',()=>{
  const initial=emptyWorkspace(),before=structuredClone(initial);
  assert.throws(()=>apply(initial,'import_market',{rows:[row('a',{ownerNames:['新人员']}),row('b',{importance:8})]}));assert.deepEqual(initial,before);
  assert.throws(()=>apply(initial,'import_market',{rows:[row('a'),row('a')]}),/标识重复/);
  for(let i=0;i<2;i++)initial.people.push({id:crypto.randomUUID(),name:'重名',role:'',department:'',email:'',active:true});
  const duplicate=structuredClone(initial);assert.throws(()=>apply(initial,'import_market',{rows:[row('a',{ownerNames:['前项新增']}),row('b',{ownerNames:['重名']})]}),/重名/);assert.deepEqual(initial,duplicate);
});

test('soft delete and restore retain source and owner IDs, re-import never revives a deleted record',()=>{
  const payload={rows:[row('image:1',{ownerNames:['负责人']})]};let data=apply(emptyWorkspace(),'import_market',payload);const before=structuredClone(data.marketOpportunities[0]);
  data=apply(data,'delete_market',{id:before.id});assert(data.marketOpportunities[0].deletedAt);
  assert.throws(()=>apply(data,'save_market',{...before,requirement:'拒绝'}),/已删除/);
  const deleted=structuredClone(data);data=apply(data,'import_market',payload);assert.deepEqual(data,deleted);
  data=apply(data,'restore_market',{id:before.id});assert(!data.marketOpportunities[0].deletedAt);assert.equal(data.marketOpportunities[0].sourceKey,before.sourceKey);assert.deepEqual(data.marketOpportunities[0].ownerIds,before.ownerIds);
});

test('market capacity rejects writes without mutating the original snapshot',()=>{
  const data=emptyWorkspace();data.marketOpportunities=Array.from({length:2000},()=>({...fields,id:crypto.randomUUID(),createdAt:'',updatedAt:''}));
  assert.throws(()=>apply(data,'save_market',fields),/容量/);assert.equal(data.marketOpportunities.length,2000);
});
