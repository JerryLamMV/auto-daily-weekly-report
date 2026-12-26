import test from 'node:test';
import assert from 'node:assert/strict';
import { createTask } from '../src/main/logic/tasks.js';
import { computeReviewDraft, computeEvidence, buildSuggestion, describeEvidence } from '../src/main/logic/suggestions.js';
import { defaultState } from '../src/main/store.js';

const DATE = '2026-06-11';
const T0 = new Date(2026, 5, 11, 9, 0, 0).getTime();
const MIN = 60000;

function seedTask(state, title, patch = {}) {
  const r = createTask(state, { title, date: DATE, now: T0 });
  Object.assign(r.task, patch);
  return r.task;
}

function addActivity(state, startMin, endMin, app, title) {
  state.activities.push({ date: DATE, start: T0 + startMin * MIN, end: T0 + endMin * MIN, app, exe: '', title, url: null });
}

function addCapture(state, atMin, text, extra = {}) {
  state.captures.push({ id: `c${state.captures.length + 1}`, ts: T0 + atMin * MIN, text, kind: 'note', taskId: null, ...extra });
}

test('只有窗口活动时，最多建议“可能进行中”，绝不建议已完成', () => {
  const state = defaultState();
  const task = seedTask(state, '修复订单导入重复问题');
  addActivity(state, 60, 100, 'Code', 'orderImport.ts - 订单导入重复修复');
  const evidence = computeEvidence(state, DATE, task);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].kind, 'activity');
  const suggestion = buildSuggestion(evidence);
  assert.equal(suggestion.status, 'in_progress');
  assert.notEqual(suggestion.status, 'done');
});

test('没有相关线索时返回“线索不足”，而不是判定未完成', () => {
  const state = defaultState();
  const task = seedTask(state, '核对客户名单');
  addActivity(state, 60, 100, 'Code', 'orderImport.ts');
  const evidence = computeEvidence(state, DATE, task);
  assert.equal(evidence.length, 0);
  const suggestion = buildSuggestion(evidence);
  assert.equal(suggestion.status, null);
  assert.equal(suggestion.label, '线索不足');
  assert.match(suggestion.reason, /不会据此判定未完成/);
});

test('手动记录（完成结果）才会建议“可能已完成”', () => {
  const state = defaultState();
  const task = seedTask(state, '修复订单导入重复问题');
  addCapture(state, 120, '刚修复并提交了订单导入重复的问题', { kind: 'done' });
  const draft = computeReviewDraft(state, DATE);
  const item = draft.items.find((i) => i.taskId === task.id);
  assert.equal(item.suggestion.status, 'done');
  assert.match(item.evidence[0], /标记为完成结果/);
  // 草稿不会改动任务本身
  assert.equal(task.status, 'not_started');
});

test('绑定到任务的进展记录也算线索；无关键词的普通记录不算', () => {
  const state = defaultState();
  const task = seedTask(state, '核对客户名单');
  addCapture(state, 30, '和销售开了个短会', { taskId: task.id });
  addCapture(state, 40, '今天天气不错');
  const evidence = computeEvidence(state, DATE, task);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].kind, 'capture');
  assert.equal(evidence[0].linked, true);
});

test('标题没有关键词时，绑定的完成结果仍建议可能已完成', () => {
  const state = defaultState();
  const task = seedTask(state, '工作');
  addCapture(state, 30, '已经完成', { taskId: task.id, kind: 'done' });
  const item = computeReviewDraft(state, DATE).items.find((entry) => entry.taskId === task.id);
  assert.equal(item.suggestion.status, 'done');
  assert.match(item.evidence[0], /标记为完成结果/);
});

test('完成结果不会被较新的五条绑定进展记录挤掉', () => {
  const state = defaultState();
  const task = seedTask(state, '订单导入模块联调');
  addCapture(state, 10, '已经完成', { taskId: task.id, kind: 'done' });
  for (let minute = 11; minute < 16; minute += 1) addCapture(state, minute, `进展补记 ${minute}`, { taskId: task.id });
  const item = computeReviewDraft(state, DATE).items.find((entry) => entry.taskId === task.id);
  assert.equal(item.suggestion.status, 'done');
  assert.equal(item.evidence.filter((line) => line.includes('标记为完成结果')).length, 1);
});

test('相邻的同应用同标题活动合并成一段证据', () => {
  const state = defaultState();
  const task = seedTask(state, '修复订单导入重复问题');
  addActivity(state, 60, 70, 'Code', '订单导入重复修复 - orderImport.ts');
  addActivity(state, 70, 85, 'Code', '订单导入重复修复 - orderImport.ts');
  addActivity(state, 86, 90, 'Code', '订单导入重复修复 - orderImport.ts');
  const evidence = computeEvidence(state, DATE, task);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].sec, 29 * 60);
  const line = describeEvidence(evidence[0]);
  assert.match(line, /应用活动 10:00–10:30/);
  assert.match(line, /Code/);
  assert.match(line, /29 分钟/);
});

test('用户手动标记已完成的任务，草稿建议直接沿用用户自己的标记', () => {
  const state = defaultState();
  const task = seedTask(state, '写周报', { status: 'done', completedOn: DATE });
  const draft = computeReviewDraft(state, DATE);
  const item = draft.items.find((i) => i.taskId === task.id);
  assert.equal(item.suggestion.source, 'user');
  assert.equal(item.suggestion.status, 'done');
});
