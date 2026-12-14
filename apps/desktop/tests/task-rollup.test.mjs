import test from 'node:test';
import assert from 'node:assert/strict';
import {mutateWorkspace,emptyWorkspace} from '../src/workspace/domain.ts';
import {taskProgressRollups,withTaskProgress} from '../src/workspace/task-progress.ts';
import {projectProgress} from '../src/workspace/model.ts';

const project={name:'进度与归档验收',code:'ROLLUP',description:'',ownerId:'',memberIds:[],status:'active',priority:'medium',startDate:'',dueDate:'',budget:0};
const fields=projectId=>({projectId,title:'节点',description:'保留说明',ownerId:'',collaboratorIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'',progress:0,dependencyIds:[],milestone:false});
const apply=(data,action,payload,at)=>mutateWorkspace(data,action,payload,'验收',at).data;
function fixture(){let data=apply(emptyWorkspace(),'save_project',project);const projectId=data.projects[0].id;return {data,projectId};}
const node=(id,parentTaskId='',progress=0,extra={})=>({...fields('p'),id,parentTaskId,progress,archived:false,updates:[],...extra});

test('project uses the same partial and nested progress as task tracking without counting children twice',()=>{
  const p={...project,id:'p'};
  const tasks=[node('root','',0),node('sub','root',80),node('a','sub',20),node('b','sub',60,{archived:true}),node('c','root',100,{status:'done'})];
  assert.equal(projectProgress(p,[node('single','',60)]),60);
  assert.equal(projectProgress(p,tasks),70);
  tasks.push(node('other','',21),node('cancel','',100,{status:'cancelled'}),node('ignored','cancel',90),
    node('deleted','',20,{deletedAt:'2026-12-14'}),node('archived','',90,{archived:true}),node('foreign','',99,{projectId:'q'}));
  assert.equal(projectProgress(p,tasks,taskProgressRollups(tasks)),46);
  assert.equal(projectProgress({...p,progress:0},tasks),0);
  assert.equal(projectProgress({...p,progress:84},tasks),84);
  assert.equal(projectProgress(p,[]),0);
});

test('every heading averages its immediate children, includes archives and excludes cancelled/deleted children',()=>{
  const tasks=[node('root','',43),node('branch','root',99),node('a','branch',20),node('b','branch',60,{archived:true}),node('c','root',0,{status:'done'}),node('deleted','root',40,{deletedAt:'2026-10-26'}),node('cancelled','root',100,{status:'cancelled'}),node('cancelled-branch','root',100,{status:'cancelled'}),node('ignored-descendant','cancelled-branch',100,{status:'done'}),node('flat','',77),node('deleted-only-root','',73),node('deleted-only-child','deleted-only-root',0,{deletedAt:'2026-10-26'}),node('empty-root'),node('cancelled-only','empty-root',100,{status:'cancelled'})];
  const values=taskProgressRollups(tasks);
  assert.equal(values.get('root'),70,'branch 40 and direct child 100 average to 70');
  assert.equal(values.get('branch'),40,'second-level heading derives from its third-level inputs');
  assert(!values.has('flat'));assert(!values.has('deleted-only-root'),'no live children retains manual progress');
  assert.equal(values.get('empty-root'),0,'no eligible leaves produces zero');
  assert.equal(taskProgressRollups([node('r'),node('x','r',0),node('y','r',0),node('z','r',2)]).get('r'),1,'round to the nearest integer');
});

test('read projection upgrades every legacy heading without mutating leaf fields or history',()=>{
  const data={...emptyWorkspace(),tasks:[node('r','',3),node('x','r',66),node('leaf','x',75)]};const original=structuredClone(data);
  const projected=withTaskProgress(data);
  assert.equal(projected.tasks[0].progress,75);assert.deepEqual(data,original);
  assert.deepEqual({...projected.tasks[0],progress:3},original.tasks[0]);
  assert.equal(projected.tasks[1].progress,75);assert.deepEqual({...projected.tasks[1],progress:66},original.tasks[1]);
  assert.deepEqual(projected.tasks[2],original.tasks[2]);
});

test('task mutations recompute root progress and ignore manual overrides while retaining status',()=>{
  let {data,projectId}=fixture();
  const add=(title,parentTaskId='',progress=0,status='in_progress')=>{data=apply(data,'save_task',{...fields(projectId),title,parentTaskId,progress,status});return data.tasks.at(-1).id;};
  const root=add('一级任务'),branch=add('中间分支',root,99),a=add('末级甲',branch,20),b=add('末级乙',branch,60),c=add('末级丙',root,0,'done');
  const get=id=>data.tasks.find(t=>t.id===id);
  assert.equal(get(root).progress,70);assert.equal(get(branch).progress,40);
  data=apply(data,'save_task',{...get(root),progress:1});assert.equal(get(root).progress,70);
  data=apply(data,'save_task',{...get(branch),progress:1});assert.equal(get(branch).progress,40);assert.equal(get(root).progress,70);
  data=apply(data,'save_task',{...get(a),progress:80});assert.equal(get(branch).progress,70);assert.equal(get(root).progress,85);
  data=apply(data,'delete_task',{id:b});assert.equal(get(root).progress,90);
  data=apply(data,'restore_task',{id:b});assert.equal(get(root).progress,85);
  data=apply(data,'save_task',{...get(b),status:'cancelled'});assert.equal(get(root).progress,90);
  data=apply(data,'archive',{kind:'task',id:c});assert.equal(get(root).progress,90,'archiving a leaf does not change the denominator');
  assert.equal(get(root).status,'in_progress','automatic progress never changes task status');
  data=apply(data,'save_task',{...get(a),status:'cancelled'});assert.equal(get(branch).progress,0);assert.equal(get(root).progress,50,'active heading with no eligible children contributes its derived zero');
  data=apply(data,'save_task',{...get(branch),status:'cancelled'});assert.equal(get(root).progress,100);
  data=apply(data,'restore',{kind:'task',id:c});data=apply(data,'save_task',{...get(c),status:'cancelled'});assert.equal(get(root).progress,0);
});

test('uneven three and four-level hierarchies average each visible child heading equally',()=>{
  const three=[node('r'),node('a','r',99),node('b','r',1),node('a1','a',0),node('a2','a',100),node('b1','b',100)];
  const values=taskProgressRollups(three);assert.equal(values.get('a'),50);assert.equal(values.get('b'),100);assert.equal(values.get('r'),75,'50 and 100 average to 75, rather than pooling three leaves');
  const four=[node('root'),node('x','root'),node('y','root'),node('x1','x'),node('x2','x',80),node('a','x1',10),node('b','x1',20),node('c','x1',90),node('end','y',100)];
  const deep=taskProgressRollups(four);assert.equal(deep.get('x1'),40);assert.equal(deep.get('x'),60);assert.equal(deep.get('y'),100);assert.equal(deep.get('root'),80);
});

test('rounding follows each displayed child value, independent of array order',()=>{
  const data=[node('r'),node('branch','r'),node('x','branch',0),node('y','branch',1),node('sibling','r',0)];
  const values=taskProgressRollups(data);assert.equal(values.get('branch'),1);assert.equal(values.get('r'),1);
  assert.deepEqual([...taskProgressRollups([...data].reverse())].sort(),[...values].sort());
});

test('deep hierarchies avoid recursion; invalid cycles and cross-project children do not invent rollups',()=>{
  const chain=Array.from({length:5000},(_,i)=>node(String(i),i?String(i-1):'',i===4999?67:0));
  const values=taskProgressRollups(chain);assert.equal(values.size,4999);assert.equal(values.get('0'),67);assert.equal(values.get('4998'),67);assert(!values.has('4999'));
  const corrupt=[node('a','b',20),node('b','a',30),node('valid'),node('leaf','valid',40),node('foreign','valid',100,{projectId:'other'})];
  const safe=taskProgressRollups(corrupt);assert(!safe.has('a')&&!safe.has('b'));assert.equal(safe.get('valid'),40);
});

test('a heading becomes an editable leaf without losing its displayed value, including old unpersisted rollups',()=>{
  let {data,projectId}=fixture();
  data=apply(data,'save_task',{...fields(projectId),title:'标题',progress:5});const parentId=data.tasks[0].id;
  data=apply(data,'save_task',{...fields(projectId),title:'输入项',parentTaskId:parentId,progress:35});const childId=data.tasks[1].id;
  data.tasks[0].progress=99; // Legacy stored header value differs from the read projection.
  const before=structuredClone(data);assert.equal(withTaskProgress(data).tasks[0].progress,35);
  data=apply(data,'delete_task',{id:childId});assert.equal(data.tasks[0].progress,35);assert(!taskProgressRollups(data.tasks).has(parentId));assert.deepEqual(before.tasks[0].progress,99);
  data=apply(data,'save_task',{...data.tasks[0],progress:72});assert.equal(data.tasks[0].progress,72);
  data=apply(data,'restore_task',{id:childId});assert.equal(data.tasks[0].progress,35);assert.equal(data.tasks[1].progress,35);
});

test('moving a branch recomputes both roots; promotion derives from leaves without losing history',()=>{
  let {data,projectId}=fixture();
  const add=(title,parentTaskId='',progress=0)=>{data=apply(data,'save_task',{...fields(projectId),title,parentTaskId,progress});return data.tasks.at(-1).id;};
  const a=add('一级甲'),b=add('一级乙'),branch=add('移动分支',a,99),leaf=add('末级',branch,20);add('甲末级',a,100);add('乙末级',b,80);
  data=apply(data,'add_update',{kind:'task',id:branch,text:'保留历史'});
  const get=id=>data.tasks.find(t=>t.id===id),before=structuredClone(get(leaf)),history=structuredClone(get(branch).updates);
  assert.equal(get(a).progress,60);assert.equal(get(b).progress,80);
  data=apply(data,'save_task',{...get(branch),parentTaskId:b});assert.equal(get(a).progress,100);assert.equal(get(b).progress,50);
  data=apply(data,'save_task',{...get(branch),parentTaskId:''});assert.equal(get(branch).progress,20);assert.equal(get(b).progress,80);
  data=apply(data,'save_task',{...get(branch),parentTaskId:a});assert.equal(get(a).progress,60);
  assert.deepEqual(get(leaf),before);assert.deepEqual(get(branch).updates,history);
});

test('independent child archive freezes ancestor IDs/titles and project context across later edits',()=>{
  let {data,projectId}=fixture();
  const add=(title,parentTaskId='',status='in_progress',progress=0)=>{data=apply(data,'save_task',{...fields(projectId),title,parentTaskId,status,progress});return data.tasks.at(-1).id;};
  const root=add('原一级任务'),middle=add('原中间任务',root),leaf=add('可独立归档子项',middle,'done'),sibling=add('其他工作',root,'in_progress',20),other=add('新的一级任务');
  const get=id=>data.tasks.find(t=>t.id===id);
  data=apply(data,'add_update',{kind:'task',id:leaf,text:'归档前真实跟踪'});const history=structuredClone(get(leaf).updates);
  assert.equal(get(root).progress,60);
  const at='2026-10-26T03:04:05.000Z';data=apply(data,'archive',{kind:'task',id:leaf},at);
  const context=structuredClone(get(leaf).archiveContext);
  assert.deepEqual(context,{archivedAt:at,projectId,projectName:project.name,projectCode:project.code,ancestors:[{id:root,title:'原一级任务'},{id:middle,title:'原中间任务'}]});
  assert.equal(get(root).progress,60);assert(!get(root).archived&&!get(middle).archived&&!get(sibling).archived);
  assert.throws(()=>apply(data,'archive',{kind:'task',id:leaf}),/已归档/);
  assert.throws(()=>apply(data,'save_task',{...get(leaf),title:'禁止改档案'}),/归档/);
  data=apply(data,'save_task',{...get(root),title:'一级后来改名'});
  data=apply(data,'save_task',{...get(middle),title:'中间后来改名',parentTaskId:other});
  data=apply(data,'save_project',{...data.projects[0],name:'项目后来改名',code:'NEW'});
  assert.deepEqual(get(leaf).archiveContext,context);assert.deepEqual(get(leaf).updates,history);assert.equal(get(leaf).parentTaskId,middle);
  data=apply(data,'restore',{kind:'task',id:leaf});assert.deepEqual(get(leaf).archiveContext,context);assert.deepEqual(get(leaf).updates,history);
  data=apply(data,'archive',{kind:'task',id:leaf},'2026-10-26T04:00:00.000Z');
  assert.deepEqual(get(leaf).archiveContext.ancestors,[{id:other,title:'新的一级任务'},{id:middle,title:'中间后来改名'}]);
  assert.equal(get(leaf).archiveContext.projectName,'项目后来改名');assert.deepEqual(get(leaf).updates,history);
});
