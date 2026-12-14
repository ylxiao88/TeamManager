import assert from 'node:assert/strict';
import test from 'node:test';
import {columnPresentation,formatDateTimeValue,formatDateValue,formatNumberValue} from '../src/workspace/table-display.ts';
import {nextShanghaiDayDelay,elapsedShanghaiDays,taskDeadline,todayInShanghai} from '../src/workspace/task-deadline.ts';
import {readColumnSettings,writeColumnSettings} from '../src/workspace/table-columns.ts';

test('the presentation types limit available options and format without changing the original number',()=>{
  assert.deepEqual(columnPresentation('标识').formats,['text','mono']);
  assert.deepEqual(columnPresentation('是 / 否').formats,['icon','boolean']);
  assert.deepEqual(columnPresentation('进度条','mixed').formats,['number','percent','bar']);
  assert.equal(formatNumberValue(75,'percent'),'75%');
  assert.equal(formatNumberValue(0,'unit',{unit:'台'}),'0 台');
  assert.equal(formatNumberValue(1234.56,'grouped'),'1,234.56');
  assert.equal(formatNumberValue(1234.56,'money'),'¥1,234.56');
});

test('event timestamps, remaining days and release age use the same Shanghai calendar boundary',()=>{
  const before=new Date('2026-10-06T15:59:59.750Z'),after=new Date('2026-10-06T16:00:00Z');
  assert.equal(nextShanghaiDayDelay(before),250);
  assert.equal(todayInShanghai(before),'2026-10-06');
  assert.equal(todayInShanghai(after),'2026-10-07');
  assert.equal(formatDateValue(after.toISOString()),'2026/10/7');
  assert.equal(formatDateTimeValue(after.toISOString()),'2026/10/7 00:00');
  const task={status:'in_progress',dueDate:'2026-10-06'};
  assert.equal(taskDeadline(task,todayInShanghai(before)).label,'今天截止');
  assert.equal(taskDeadline(task,todayInShanghai(after)).label,'逾期 1 天');
  assert.equal(elapsedShanghaiDays(before.toISOString(),todayInShanghai(before)),0);
  assert.equal(elapsedShanghaiDays(before.toISOString(),todayInShanghai(after)),1);
});

test('an older client can update widths and alignment without replacing new formats',()=>{
  const stored=new Map();
  globalThis.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value)};
  const key='display-test';
  try{
    stored.set(key,JSON.stringify({order:['progress'],widths:{progress:12},displays:{title:'tag'}}));
    const current=readColumnSettings(key,()=>true);
    assert.deepEqual(current.displays,{title:'tag'});
    writeColumnSettings(key,{...current,displays:{...current.displays,progress:'percent'}});
    const legacy=JSON.parse(stored.get(key));
    stored.set(key,JSON.stringify({...legacy,widths:{progress:19},alignments:{progress:'center'}}));
    const next=readColumnSettings(key,()=>true);
    assert.deepEqual(next.displays,{title:'tag',progress:'percent'});
    assert.deepEqual(next.widths,{progress:19});
    assert.deepEqual(next.alignments,{progress:'center'});
    writeColumnSettings(key,{...next,displays:{}});
    stored.set(key,JSON.stringify(legacy));
    assert.deepEqual(readColumnSettings(key,()=>true).displays,{});
  }finally{delete globalThis.localStorage;}
});
