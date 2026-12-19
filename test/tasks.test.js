import test from 'node:test';
import assert from 'node:assert/strict';
import { createTask, updateTask, deleteTask, cleanText } from '../src/main/logic/tasks.js';
import { defaultState } from '../src/main/store.js';
import { Store } from '../src/main/store.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const T0 = new Date(2026, 5, 11, 9, 0, 0).getTime();
const DATE = '2026-06-11';

test('创建任务：空标题被拒绝，默认状态为未开始', () => {
  const state = defaultState();
  assert.equal(createTask(state, { title: '   ', date: DATE, now: T0 }).ok, false);
  const { ok, task } = createTask(state, { title: '  核对  客户名单 ', date: DATE, now: T0 });
  assert.equal(ok, true);
  assert.equal(task.title, '核对 客户名单');
  assert.equal(task.status, 'not_started');
  assert.equal(task.plannedDate, DATE);
  assert.equal(state.tasks.length, 1);
});

test('手动标记完成 / 取消 / 恢复进行中', () => {
  const state = defaultState();
  const { task } = createTask(state, { title: '写周报', date: DATE, now: T0 });
  updateTask(state, task.id, { status: 'done' }, T0 + 1000);
  assert.equal(task.status, 'done');
  assert.equal(task.completedOn, DATE);
  updateTask(state, task.id, { status: 'in_progress' }, T0 + 2000);
  assert.equal(task.status, 'in_progress');
  assert.equal(task.completedOn, null);
  updateTask(state, task.id, { status: 'blocked', reason: '等接口', nextStep: '催后端' }, T0 + 3000);
  assert.equal(task.reason, '等接口');
  assert.equal(task.nextStep, '催后端');
  updateTask(state, task.id, { status: 'cancelled' }, T0 + 4000);
  assert.equal(task.status, 'cancelled');
  assert.equal(task.plannedDate, null);
  assert.equal(task.cancelledOn, DATE);
  // 取消后恢复为进行中 → 回到今天
  updateTask(state, task.id, { status: 'in_progress' }, T0 + 5000);
  assert.equal(task.plannedDate, DATE);
  assert.equal(task.cancelledOn, null);
});

test('手动顺延到未来日期会带上来源日期；编辑不存在的任务报错', () => {
  const state = defaultState();
  const { task } = createTask(state, { title: '核对客户名单', date: DATE, now: T0 });
  updateTask(state, task.id, { plannedDate: '2026-06-13' }, T0 + 1000);
  assert.equal(task.plannedDate, '2026-06-13');
  assert.equal(task.carriedFrom, DATE);
  assert.equal(task.origin, 'carryover');
  assert.equal(updateTask(state, 'nope', { title: 'x' }, T0).ok, false);
  assert.equal(updateTask(state, task.id, { title: '  ' }, T0).ok, false);
});

test('cleanText 压缩空白并截断', () => {
  assert.equal(cleanText('  a \n b  ', 10), 'a b');
  assert.equal(cleanText('x'.repeat(20), 5).length, 5);
});

test('Store 读写与字段规范化（损坏文件回退为空状态）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adw-store-'));
  const file = path.join(dir, 'data.json');
  const store = new Store(file);
  const state = store.load();
  assert.deepEqual(state.tasks, []);
  createTask(state, { title: '测试任务', date: DATE, now: T0 });
  state.settings.idleThresholdSec = 0; // 越界，会被规范化
  store.save();

  const store2 = new Store(file);
  const loaded = store2.load();
  assert.equal(loaded.tasks.length, 1);
  assert.equal(loaded.tasks[0].title, '测试任务');
  assert.equal(loaded.settings.idleThresholdSec, 30);
  assert.ok(Array.isArray(loaded.settings.excludedApps));

  fs.writeFileSync(file, '{broken json', 'utf8');
  const store3 = new Store(file);
  assert.deepEqual(store3.load().tasks, []);
  fs.rmSync(dir, { recursive: true, force: true });
});
