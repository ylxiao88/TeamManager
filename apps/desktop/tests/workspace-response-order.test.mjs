import assert from 'node:assert/strict';
import test from 'node:test';
import {WorkspaceResponseOrder} from '../src/workspace/workspace-response-order.ts';

test('a refresh from before or during a write cannot publish after it',()=>{
  const requests=new WorkspaceResponseOrder();
  const old=requests.beginRead();
  const command=requests.beginWrite();
  assert.notEqual(command,null);
  const during=requests.beginRead();
  assert.equal(requests.canPublishRead(old),false);
  assert.equal(requests.canPublishRead(during),false);
  assert.equal(requests.beginWrite(),null);
  requests.endWrite(command);
  assert.equal(requests.canPublishRead(old),false);
  assert.equal(requests.canPublishRead(during),false);
  const confirmed=requests.beginRead();
  assert.equal(requests.canPublishRead(confirmed),true);
});

test('only the latest read can publish and a direct open invalidates outstanding reads',()=>{
  const requests=new WorkspaceResponseOrder();
  const delayed=requests.beginRead();
  const latest=requests.beginRead();
  assert.equal(requests.canPublishRead(delayed),false);
  assert.equal(requests.canPublishRead(latest),true);
  requests.invalidateReads();
  assert.equal(requests.canPublishRead(latest),false);
});
