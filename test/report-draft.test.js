import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, defaultState } from '../src/main/store.js';
import { createTask } from '../src/main/logic/tasks.js';
import { applyReview } from '../src/main/logic/review.js';
import {
  buildReportDraftMarkdown,
  buildReportDraftSources,
  getOrCreateReportDraft,
  regenerateReportDraft,
  reportDraftKey,
  resolveReportPeriod,
  saveReportDraft,
  setReportDraftReviewed,
} from '../src/main/logic/report-draft.js';

const DATE = '2026-06-11'; // 周四
const WEEK_START = '2026-06-08'; // 周一
const T0 = new Date(2026, 5, 8, 9, 0, 0).getTime();
const at = (dayOffset, hour, minute = 0) => T0 + ((dayOffset * 24 + hour - 9) * 60 + minute) * 60000;

function addTask(state, title, date = DATE, patch = {}) {
  const { task } = createTask(state, { title, date, now: at(0, 8) });
  Object.assign(task, patch);
  return task;
}

function addActivity(date, startHour, endHour, app, title) {
  const [y, m, d] = date.split('-').map(Number);
  return {
    date,
    start: new Date(y, m - 1, d, startHour, 0).getTime(),
    end: new Date(y, m - 1, d, endHour, 0).getTime(),
    app,
    exe: '',
    title,
    url: null,
  };
}

test('报告周期解析：日报为当天，周报归一到周一至周日，非法输入返回 null', () => {
  assert.deepEqual(resolveReportPeriod('daily', DATE), { type: 'daily', periodStart: DATE, periodEnd: DATE });
  assert.deepEqual(resolveReportPeriod('weekly', DATE), { type: 'weekly', periodStart: WEEK_START, periodEnd: '2026-06-14' });
  assert.deepEqual(resolveReportPeriod('weekly', '2026-06-14'), { type: 'weekly', periodStart: WEEK_START, periodEnd: '2026-06-14' });
  assert.equal(resolveReportPeriod('monthly', DATE), null);
  assert.equal(resolveReportPeriod('daily', '2026-02-30'), null);
});

test('日报草稿汇总完成/进展/风险/明日计划，并吸收未关联补记与高时长活动线索', () => {
  const state = defaultState();
  const done = addTask(state, '修复订单导入重复问题', DATE, { status: 'done', completedOn: DATE });
  const doing = addTask(state, '整理季度汇报材料', DATE, { status: 'in_progress', nextStep: '补充核心数据' });
  const blocked = addTask(state, '核对供应商合同', DATE, { status: 'blocked', reason: '等待法务确认条款' });
  addTask(state, '预研新版报表', '2026-06-12', { status: 'not_started' });

  state.captures.push(
    { id: 'c1', ts: at(3, 11), text: '完成订单导入幂等校验并提交代码', kind: 'done', taskId: done.id },
    { id: 'c2', ts: at(3, 14), text: '已完成框架和前两节', kind: 'note', taskId: doing.id },
    { id: 'c3', ts: at(3, 15), text: '参加客户交付答疑会\n整理答疑纪要', kind: 'note', taskId: null },
  );
  state.activities.push(
    addActivity(DATE, 9, 10, 'Code', '修复订单导入重复问题.ts'),
    addActivity(DATE, 13, 14, 'Excel', '季度经营数据透视表.xlsx'),
    addActivity(DATE, 16, 17, 'WeChat', '微信'),
  );

  const tasksBefore = JSON.stringify(state.tasks);
  const md = buildReportDraftMarkdown(state, 'daily', DATE, at(3, 18));
  assert.match(md, /# 日报 · 2026-06-11/);
  assert.match(md, /- 修复订单导入重复问题：完成订单导入幂等校验并提交代码/);
  assert.match(md, /- 整理季度汇报材料：已完成框架和前两节（下一步：补充核心数据）/);
  assert.match(md, /## 问题与风险\n\n- 核对供应商合同（原因：等待法务确认条款）/);
  assert.match(md, /## 明日计划\n\n- 预研新版报表/);
  assert.match(md, /## 其他工作/);
  assert.match(md, /- 参加客户交付答疑会；整理答疑纪要/);
  assert.match(md, /季度经营数据透视表.xlsx（Excel，约 1 小时）/);
  assert.ok(!md.includes('Code，约 1 小时'), '已匹配任务的窗口活动不应重复写入其他工作');
  assert.ok(!md.includes('微信（WeChat'), '泛化应用窗口标题不应写入其他工作');
  assert.equal(JSON.stringify(state.tasks), tasksBefore, '生成草稿不能改写任务状态');
});

test('周报草稿按任务最新状态去重汇总、聚合下周计划，并纳入未关联补记', () => {
  const state = defaultState();
  const done = addTask(state, '上线订单幂等修复', WEEK_START);
  applyReview(state, WEEK_START, [{ taskId: done.id, finalStatus: 'in_progress', action: 'keep', reason: '', nextStep: '继续验证' }], at(0, 18));
  applyReview(state, '2026-06-10', [{ taskId: done.id, finalStatus: 'done', action: 'done' }], at(2, 18));

  const ongoing = addTask(state, '推进年度客户续约', WEEK_START, { plannedDate: '2026-06-12', status: 'in_progress' });
  applyReview(state, WEEK_START, [
    { taskId: done.id, finalStatus: 'in_progress', action: 'keep' },
    { taskId: ongoing.id, finalStatus: 'in_progress', action: 'keep', reason: '', nextStep: '先梳理客户名单' },
  ], at(0, 18));
  applyReview(state, '2026-06-11', [
    { taskId: done.id, finalStatus: 'done', action: 'done' },
    { taskId: ongoing.id, finalStatus: 'in_progress', action: 'defer', followUpDate: '2026-06-15', reason: '部分客户休假', nextStep: '下周逐家回访' },
  ], at(3, 18));

  addTask(state, '下周启动数据迁移', '2026-06-16');
  state.captures.push(
    { id: 'w1', ts: at(2, 11), text: '参加行业方案分享会', kind: 'note', taskId: null },
    { id: 'w2', ts: at(7, 11), text: '下周一才发生的记录', kind: 'note', taskId: null },
  );

  const md = buildReportDraftMarkdown(state, 'weekly', DATE, at(5, 18, 0) + 23 * 3600000);
  assert.match(md, /# 周报 · 2026-06-08 至 2026-06-14/);
  const doneSection = md.split('## 本周完成')[1].split('## 重点推进与进行中')[0];
  assert.match(doneSection, /上线订单幂等修复/);
  assert.equal((doneSection.match(/上线订单幂等修复/g) || []).length, 1);

  const progressSection = md.split('## 重点推进与进行中')[1].split('## 问题与风险')[0];
  assert.ok(!progressSection.includes('上线订单幂等修复'), '周内已完成事项不再列为进行中');
  assert.match(progressSection, /推进年度客户续约（原因：部分客户休假；下一步：下周逐家回访）/);
  assert.match(md, /## 下周计划\n\n- 推进年度客户续约：下周逐家回访\n- 下周启动数据迁移/);
  assert.match(md, /06-10：参加行业方案分享会/);
  assert.ok(!md.includes('下周一才发生的记录'), '周报不能混入下周记录');
});

test('周报草稿只汇总本期已经过去的天数，未来周返回待审核骨架', () => {
  const state = defaultState();
  const future = '2026-12-30';
  addTask(state, '未来任务', future);
  const sources = buildReportDraftSources(state, 'weekly', '2026-12-26', new Date(2026, 11, 26, 12).getTime());
  assert.equal(sources.periodStart, '2026-12-21');
  assert.equal(sources.periodEnd, '2026-12-27');
  assert.equal(sources.elapsedDays, 6);
  const futureSources = buildReportDraftSources(state, 'weekly', '2027-01-06', new Date(2026, 11, 26, 12).getTime());
  assert.equal(futureSources.elapsedDays, 0);
  assert.equal(futureSources.reviewedDays, 0);
});

test('草稿生命周期：保留手动编辑、保存后重置审核、标记已审核与重新生成', () => {
  const state = defaultState();
  addTask(state, '修复登录偶发失败', DATE);
  const first = getOrCreateReportDraft(state, 'daily', DATE, 100);
  assert.equal(first.created, true);
  assert.equal(first.draft.reviewedAt, null);
  assert.equal(first.draft.edited, false);

  const same = getOrCreateReportDraft(state, 'daily', DATE, 200);
  assert.equal(same.created, false);
  assert.equal(same.draft.generatedAt, 100);

  const badSave = saveReportDraft(state, 'daily', DATE, '   \n  ', 300);
  assert.equal(badSave.ok, false);

  const saved = saveReportDraft(state, 'daily', DATE, '# 我的日报\r\n\r\n  - 缩进保留\r\n- 第二项  \n', 400);
  assert.equal(saved.ok, true);
  assert.equal(saved.draft.markdown, '# 我的日报\n\n  - 缩进保留\n- 第二项');
  assert.equal(saved.draft.edited, true);

  const reviewed = setReportDraftReviewed(state, 'daily', DATE, true, 500);
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.draft.reviewedAt, 500);

  const savedAgain = saveReportDraft(state, 'daily', DATE, '# 修改后的正文', 600);
  assert.equal(savedAgain.draft.reviewedAt, null, '正文修改保存后必须重新审核');

  setReportDraftReviewed(state, 'daily', DATE, true, 700);
  const regenerated = regenerateReportDraft(state, 'daily', DATE, 800);
  assert.equal(regenerated.edited, false);
  assert.equal(regenerated.reviewedAt, null);
  assert.match(regenerated.markdown, /修复登录偶发失败/);
});

test('收工核对只自动刷新未手动编辑过的日报草稿，不覆盖用户改过的正文', () => {
  const state = defaultState();
  const task = addTask(state, '编写接口文档', DATE);
  getOrCreateReportDraft(state, 'daily', DATE, 100);
  applyReview(state, DATE, [{ taskId: task.id, finalStatus: 'done', action: 'done' }], 200);
  const pristineKey = reportDraftKey('daily', DATE);
  assert.match(state.reportDrafts[pristineKey].markdown, /- 编写接口文档/);
  assert.match(state.reportDrafts[pristineKey].markdown.split('## 今日完成')[1].split('## 今日进展')[0], /编写接口文档/);

  saveReportDraft(state, 'daily', DATE, '# 用户定制内容', 300);
  applyReview(state, DATE, [{ taskId: task.id, finalStatus: 'in_progress', action: 'keep' }], 400);
  assert.equal(state.reportDrafts[pristineKey].markdown, '# 用户定制内容');
});

test('草稿与核对参考素材可经 Store 持久化并兼容旧数据缺字段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adw-drafts-'));
  const file = path.join(dir, 'data.json');
  try {
    const store = new Store(file);
    const state = store.load();
    assert.deepEqual(state.reportDrafts, {});
    const task = addTask(state, '整理周报素材', DATE);
    state.captures.push({ id: 'cap-x', ts: at(3, 10), text: '和客户确认了需求优先级', kind: 'note', taskId: task.id });
    state.activities.push(addActivity(DATE, 9, 11, 'Code', '整理周报素材.js'));
    saveReportDraft(state, 'weekly', DATE, '# 周总结\n\n- 重点事项', 500);
    setReportDraftReviewed(state, 'weekly', DATE, true, 600);
    store.save();

    const loaded = new Store(file).load();
    const saved = loaded.reportDrafts[reportDraftKey('weekly', WEEK_START)];
    assert.equal(saved.markdown, '# 周总结\n\n- 重点事项');
    assert.equal(saved.reviewedAt, 600);

    const sources = buildReportDraftSources(loaded, 'weekly', DATE, at(3, 18));
    assert.equal(sources.captures.length, 1);
    assert.equal(sources.captures[0].taskTitle, '整理周报素材');
    assert.equal(sources.topActivities[0].app, 'Code');

    delete loaded.reportDrafts;
    fs.writeFileSync(file, JSON.stringify(loaded), 'utf8');
    assert.deepEqual(new Store(file).load().reportDrafts, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
