import test from 'node:test';
import assert from 'node:assert/strict';
import { createTask, deleteTask, updateTask } from '../src/main/logic/tasks.js';
import { applyReview } from '../src/main/logic/review.js';
import { buildDayView, getReviewCandidates } from '../src/main/logic/view.js';
import { computeReviewDraft } from '../src/main/logic/suggestions.js';
import { buildReportMarkdown } from '../src/main/logic/report.js';
import { defaultState } from '../src/main/store.js';

const DATE = '2026-06-11';
const NEXT = '2026-06-12';
const T0 = new Date(2026, 5, 11, 9, 0, 0).getTime();
const EVENING = new Date(2026, 5, 11, 18, 30, 0).getTime();

function setup() {
  const state = defaultState();
  const mk = (title, patch = {}) => {
    const { task } = createTask(state, { title, date: DATE, now: T0 });
    Object.assign(task, patch);
    return task;
  };
  const a = mk('修复订单导入重复问题', { status: 'in_progress' });
  const b = mk('核对客户名单');
  const c = mk('整理需求文档');
  const d = mk('发版通知');
  const e = mk('写周报');
  state.captures.push({ id: 'c1', ts: T0 + 8 * 3600 * 1000, text: '已修复订单导入重复问题并提交', kind: 'done', taskId: a.id });
  state.activities.push({ date: DATE, start: T0 + 7 * 3600 * 1000, end: T0 + 7.5 * 3600 * 1000, app: 'Code', exe: '', title: 'orderImport.ts', url: null });
  return { state, a, b, c, d, e };
}

function decisionsFor(ctx) {
  return [
    { taskId: ctx.a.id, finalStatus: 'done', action: 'done', reason: '', nextStep: '', followUpDate: null, evidence: ['手动记录 17:00「已修复订单导入重复问题并提交」（标记为完成结果）'] },
    { taskId: ctx.b.id, finalStatus: 'in_progress', action: 'defer', reason: '等待销售确认', nextStep: '明早联系负责人', followUpDate: NEXT, evidence: [] },
    { taskId: ctx.c.id, finalStatus: 'blocked', action: 'snooze', reason: '需求未定', nextStep: '等产品评审', followUpDate: null, evidence: [] },
    { taskId: ctx.d.id, finalStatus: 'cancelled', action: 'cancel', reason: '', nextStep: '', followUpDate: null, evidence: [] },
    { taskId: ctx.e.id, finalStatus: 'in_progress', action: 'keep', reason: '', nextStep: '今晚写完', followUpDate: null, evidence: [] },
  ];
}

test('收工核对：确认后才写入状态，顺延任务带到选定日期', () => {
  const ctx = setup();
  const draft = computeReviewDraft(ctx.state, DATE);
  assert.equal(draft.items.length, 5);
  // 草稿阶段不改任何任务
  assert.equal(ctx.a.status, 'in_progress');
  assert.equal(ctx.state.reviews[DATE], undefined);

  const res = applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  assert.equal(res.ok, true);

  assert.equal(ctx.a.status, 'done');
  assert.equal(ctx.a.completedOn, DATE);
  assert.equal(ctx.b.status, 'in_progress');
  assert.equal(ctx.b.plannedDate, NEXT);
  assert.equal(ctx.b.carriedFrom, DATE);
  assert.equal(ctx.b.reason, '等待销售确认');
  assert.equal(ctx.b.nextStep, '明早联系负责人');
  assert.equal(ctx.b.followUpDate, NEXT);
  assert.equal(ctx.c.status, 'blocked');
  assert.equal(ctx.c.plannedDate, null);
  assert.equal(ctx.d.status, 'cancelled');
  assert.equal(ctx.d.plannedDate, null);
  assert.equal(ctx.e.plannedDate, DATE);
  assert.equal(ctx.e.followUpDate, DATE);
});

test('收工核对后当天视图按确认结果汇总', () => {
  const ctx = setup();
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  const view = buildDayView(ctx.state, DATE);
  assert.equal(view.confirmed, true);
  assert.deepEqual(view.summary, { done: 1, unfinished: 2, snoozed: 1, cancelled: 1 });
  assert.deepEqual(view.done.map((i) => i.id), [ctx.a.id]);
  assert.deepEqual(view.unfinished.map((i) => i.id).sort(), [ctx.b.id, ctx.e.id].sort());
  assert.equal(view.snoozed[0].id, ctx.c.id);
  assert.equal(view.cancelled[0].id, ctx.d.id);
  const bItem = view.unfinished.find((i) => i.id === ctx.b.id);
  assert.equal(bItem.action, 'defer');
  assert.equal(bItem.followUpDate, NEXT);
  assert.equal(bItem.evidence.length, 0);
});

test('第二天视图：顺延任务带着来源出现，继续处理的任务不会自动跑到第二天', () => {
  const ctx = setup();
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  const nextDay = buildDayView(ctx.state, NEXT);
  assert.equal(nextDay.confirmed, false);
  assert.deepEqual(nextDay.unfinished.map((i) => i.id), [ctx.b.id]);
  assert.equal(nextDay.unfinished[0].carriedFrom, DATE);
  assert.equal(nextDay.unfinished[0].reason, '等待销售确认');
});

test('日报包含完成依据、未完成原因/下一步/计划日期与明日计划', () => {
  const ctx = setup();
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  const md = buildReportMarkdown(ctx.state, DATE, EVENING);
  assert.match(md, /# 日报 · 2026-06-11/);
  assert.ok(!md.includes('草稿'));
  assert.match(md, /## 今日完成\n\n- 修复订单导入重复问题\n  - 依据：手动记录 17:00/);
  assert.match(md, /## 未完成/);
  assert.match(md, /- 核对客户名单\n  - 状态：进行中\n  - 原因：等待销售确认\n  - 下一步：明早联系负责人\n  - 计划日期：2026-06-12（明天）\n  - 安排：顺延/);
  assert.match(md, /- 写周报\n  - 状态：进行中\n  - 下一步：今晚写完/);
  assert.match(md, /## 暂缓\n\n- 整理需求文档/);
  assert.match(md, /## 取消\n\n- 发版通知/);
  assert.match(md, /## 明日计划\n\n- 核对客户名单（顺延）/);
});

test('未核对时生成的日报带草稿标记', () => {
  const ctx = setup();
  const md = buildReportMarkdown(ctx.state, DATE, EVENING);
  assert.ok(md.includes('> 草稿：尚未完成收工核对'));
  assert.match(md, /- 发版通知/); // 未完成列表里的存在
  assert.match(md, /## 今日完成\n\n- （无）/);
});

test('顺延没有填写或填了今天，默认带到明天', () => {
  const ctx = setup();
  const res = applyReview(ctx.state, DATE, [
    { taskId: ctx.a.id, finalStatus: 'in_progress', action: 'defer', followUpDate: '' },
    { taskId: ctx.b.id, finalStatus: 'blocked', action: 'defer', followUpDate: DATE },
  ], EVENING);
  assert.equal(res.ok, true);
  assert.equal(ctx.a.plannedDate, NEXT);
  assert.equal(ctx.b.plannedDate, NEXT);
});

test('核对可重复确认（幂等），改状态后会同步到当天快照', () => {
  const ctx = setup();
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  const d2 = decisionsFor(ctx).map((d) => (d.taskId === ctx.b.id ? { ...d, finalStatus: 'done', action: 'done', followUpDate: null } : d));
  applyReview(ctx.state, DATE, d2, EVENING + 60000);
  assert.equal(ctx.b.status, 'done');
  assert.equal(ctx.b.completedOn, DATE);
  assert.equal(ctx.b.plannedDate, DATE);
  const view = buildDayView(ctx.state, DATE);
  assert.equal(view.summary.done, 2);
  assert.equal(view.summary.unfinished, 1);
  assert.equal(buildDayView(ctx.state, NEXT).unfinished.length, 0);
});

test('不合法的状态会被拒绝，不产生任何改动', () => {
  const ctx = setup();
  const res = applyReview(ctx.state, DATE, [{ taskId: ctx.a.id, finalStatus: 'whatever' }], EVENING);
  assert.equal(res.ok, false);
  assert.equal(ctx.state.reviews[DATE], undefined);
  assert.equal(ctx.a.status, 'in_progress');
});

test('同一天内手动修改已核对任务，会同步进当天快照和日报；跨天修改不影响历史', () => {
  const ctx = setup();
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  // 当天晚上把顺延日期改到后天
  updateTask(ctx.state, ctx.b.id, { followUpDate: '2026-06-13' }, EVENING + 60000);
  let view = buildDayView(ctx.state, DATE);
  assert.equal(view.unfinished.find((i) => i.id === ctx.b.id).followUpDate, '2026-06-13');
  // 跨天（第二天）把它标记完成，昨天的快照仍然是“未完成/顺延”
  const nextDayEvening = new Date(2026, 5, 12, 18, 0, 0).getTime();
  updateTask(ctx.state, ctx.b.id, { status: 'done' }, nextDayEvening);
  assert.equal(ctx.b.completedOn, NEXT);
  view = buildDayView(ctx.state, DATE);
  assert.equal(view.unfinished.some((i) => i.id === ctx.b.id), true);
  assert.equal(view.done.some((i) => i.id === ctx.b.id), false);
  const nextView = buildDayView(ctx.state, NEXT);
  assert.deepEqual(nextView.done.map((i) => i.id), [ctx.b.id]);
  assert.equal(buildDayView(ctx.state, NEXT).confirmed, false);
});

test('已核对的任务不能删除，未核对的任务可以删除', () => {
  const ctx = setup();
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  const denied = deleteTask(ctx.state, ctx.a.id);
  assert.equal(denied.ok, false);
  const { task: extra } = createTask(ctx.state, { title: '临时任务', date: DATE, now: EVENING });
  assert.equal(deleteTask(ctx.state, extra.id).ok, true);
});

test('核对草稿会带出上次确认结果，候选任务只包含当天相关任务', () => {
  const ctx = setup();
  const other = createTask(ctx.state, { title: '昨天的任务', date: '2026-06-10', now: T0 }).task;
  applyReview(ctx.state, DATE, decisionsFor(ctx), EVENING);
  const draft = computeReviewDraft(ctx.state, DATE);
  assert.equal(draft.confirmed, true);
  assert.equal(draft.items.some((i) => i.taskId === other.id), false);
  const b = draft.items.find((i) => i.taskId === ctx.b.id);
  assert.equal(b.confirmed.finalStatus, 'in_progress');
  assert.equal(b.confirmed.action, 'defer');
  assert.equal(b.confirmed.followUpDate, NEXT);
  // 核对后又新增的任务会进入候选
  const late = createTask(ctx.state, { title: '临时加的任务', date: DATE, now: EVENING + 1000 }).task;
  const ids = getReviewCandidates(ctx.state, DATE).map((t) => t.id);
  assert.ok(ids.includes(late.id));
});
