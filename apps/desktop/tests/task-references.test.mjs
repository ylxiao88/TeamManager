import test from 'node:test';
import assert from 'node:assert/strict';
import {editExecutionLine,executionQuery,insertExecutionTask} from '../src/workspace/dispatch-execution-input.ts';
import {indexTaskReferences,referenceEditLine,referenceLabelText,searchTaskReferences,taskReferenceParts,textFromReferenceLine} from '../src/workspace/task-reference-text.ts';

const first='018f0000-0000-7000-8000-000000000001',second='018f0000-0000-7000-8000-000000000002';

test('task references follow stable IDs through edits, duplicate names and renaming',()=>{
  let line=referenceEditLine('待 #接联',()=>undefined);
  line=insertExecutionTask(line,executionQuery(line,line.value.length),first,'接口联调');
  line=editExecutionLine(line,line.value+'、#同名',line.value.length+4);
  line=insertExecutionTask(line,executionQuery(line,line.value.length),second,'接口联调');
  const stored=textFromReferenceLine(line);
  assert.deepEqual(taskReferenceParts(stored).filter(part=>part.kind==='task').map(part=>part.taskId),[first,second]);
  assert.match(referenceLabelText(stored,id=>id===first?'接口联调二期':undefined),/#接口联调二期.*#关联任务暂不可用/);
  const reopened=referenceEditLine(stored,id=>id===first?'接口联调二期':undefined);
  assert.equal(textFromReferenceLine(reopened),stored);
  const suffix=' / 完成验收';
  assert.equal(textFromReferenceLine(editExecutionLine(reopened,reopened.value+suffix,reopened.value.length+suffix.length)),stored+suffix);
});

test('stored text escapes title punctuation without interpreting other markup',()=>{
  const line=insertExecutionTask({value:'＃',tasks:[]},{start:0,end:1,text:''},first,'检查 ] \\ 与 @张三');
  const stored=textFromReferenceLine(line)+' #普通文字和 [网页](https://example.com)';
  assert.equal(taskReferenceParts(stored)[0].label,'检查 ] \\ 与 @张三');
  assert.equal(referenceLabelText(stored),'#检查 ] \\ 与 @张三  #普通文字和 [网页](https://example.com)');
});

test('task picker ranks exact, substring and ordered partial matches, including project codes',()=>{
  const source=indexTaskReferences([
    {label:'二期项目 · B-202',tasks:[{id:first,label:'接口联调',depth:2}]},
    {label:'一期项目 · A-101',tasks:[{id:second,label:'接口',depth:0}]},
  ]);
  assert.deepEqual(searchTaskReferences(source,'#接口').map(row=>row.id),[second,first]);
  assert.deepEqual(searchTaskReferences(source,'＃接联 Ｂ-２０２').map(row=>row.id),[first]);
  assert.deepEqual(searchTaskReferences(source,'调接'),[]);
});
