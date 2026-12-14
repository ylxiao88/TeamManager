import assert from 'node:assert/strict';
import test from 'node:test';
import {emptyTaskFilters,taskMatchesFilters,taskUndo,undoTaskPayload} from '../src/workspace/task-views.ts';

const task={id:'node',projectId:'project',ownerId:'owner',collaboratorIds:['peer'],title:'任务',description:'',
  dependencyIds:[],status:'in_progress',priority:'medium',startDate:'',dueDate:'2026-12-06',progress:25,
  milestone:true,riskLevel:'high',updatedAt:'before'};

test('relative week, participant roles and progress use the current view context',()=>{
  const filter={...emptyTaskFilters,projectId:'project',personId:'@me',due:'week',risk:'high',milestone:'yes'};
  assert(taskMatchesFilters(task,filter,'peer','2026-12-01',25));
  assert(!taskMatchesFilters(task,{...filter,involvement:'owner'},'peer','2026-12-01',25));
  assert(!taskMatchesFilters(task,filter,'peer','2026-12-07',25));
  const overdue={...filter,due:'overdue'};
  assert(taskMatchesFilters(task,overdue,'peer','2026-12-07',25));
  assert(!taskMatchesFilters(task,overdue,'peer','2026-12-07',100));
});

test('owner undo restores the associated collaborators and refuses changed tasks',()=>{
  const saved={...task,ownerId:'peer',collaboratorIds:[],updatedAt:'after'};
  const undo=taskUndo(task,saved);
  const restored=undoTaskPayload(saved,undo);
  assert.equal(restored.ownerId,'owner');
  assert.deepEqual(restored.collaboratorIds,['peer']);
  assert.equal(undoTaskPayload({...saved,updatedAt:'later'},undo),null);
  assert.equal(undoTaskPayload({...saved,ownerId:'teammate'},undo),null);
});
