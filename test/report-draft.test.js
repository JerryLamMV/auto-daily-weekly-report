import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, defaultState } from '../src/main/store.js';
import { createTask, updateTask } from '../src/main/logic/tasks.js';
import { applyReview } from '../src/main/logic/review.js';
import { reportDraftFileName, reportDraftKey, resolveReportPeriod } from '../src/main/logic/report-draft.js';
import { makeSnapshot } from '../src/main/logic/report-snapshot.js';
import { createReportService } from '../src/main/logic/report-service.js';
import { createDraftWriter, createReportActions } from '../src/main/report-actions.js';

const DATE = '2026-06-11'; // 周四
const WEEK_START = '2026-06-08'; // 周一
const at = (dayOffset, hour, minute = 0) => new Date(2026, 5, 8 + dayOffset, hour, minute, 0).getTime();
// 固定在 2026-12-26（周六）18:00
const NOW = new Date(2026, 11, 26, 18, 0).getTime();
const REPO = { id: 'r1', name: 'CGC', path: 'D:\\cgc', error: null };

// 一份新结构的日报快照：一条手动条目，没有提交
function sampleDraft(date = DATE, now = 100) {
  return makeSnapshot(resolveReportPeriod('daily', date), { repos: [REPO], commits: [] }, {
    items: [{ id: 'it_manual00001', repoId: 'r1', text: '整理接口文档', origin: 'manual', sources: [] }],
    generatedBy: 'none', model: null, fallbackReason: null, notice: {}, excerpts: {},
  }, now);
}

test('报告周期解析：日报为当天，周报归一到周一至周日，非法输入返回 null', () => {
  assert.deepEqual(resolveReportPeriod('daily', DATE), { type: 'daily', periodStart: DATE, periodEnd: DATE });
  assert.deepEqual(resolveReportPeriod('weekly', DATE), { type: 'weekly', periodStart: WEEK_START, periodEnd: '2026-06-14' });
  assert.deepEqual(resolveReportPeriod('weekly', '2026-06-14'), { type: 'weekly', periodStart: WEEK_START, periodEnd: '2026-06-14' });
  assert.equal(resolveReportPeriod('monthly', DATE), null);
  assert.equal(resolveReportPeriod('daily', '2026-02-30'), null);
  assert.equal(resolveReportPeriod('daily', ''), null);
});

test('草稿键与文件名：按类型和起始日期确定', () => {
  assert.equal(reportDraftKey('daily', DATE), `daily:${DATE}`);
  assert.equal(reportDraftKey('weekly', WEEK_START), `weekly:${WEEK_START}`);
  assert.equal(reportDraftFileName({ type: 'daily', periodStart: DATE }), `日报-${DATE}.md`);
  assert.equal(reportDraftFileName({ type: 'weekly', periodStart: WEEK_START, periodEnd: '2026-06-14' }), `周报-${WEEK_START}-至-2026-06-14.md`);
});

test('核对和任务更新不改变 Git 草稿', () => {
  const state = defaultState();
  state.settings.reportRepos = [{ id: 'r1', name: 'CGC', path: 'D:\\cgc' }];
  const { task } = createTask(state, { title: '整理接口文档', date: DATE, now: at(3, 9) });
  state.reportDrafts[reportDraftKey('daily', DATE)] = sampleDraft();
  state.reportDrafts[reportDraftKey('weekly', WEEK_START)] = sampleDraft(WEEK_START, 200);
  const beforeReview = structuredClone(state.reportDrafts);

  // 收工核对：旧的核对日报照常生成，Git 草稿不动
  applyReview(state, DATE, [{ taskId: task.id, finalStatus: 'done', action: 'done' }], at(3, 18));
  assert.ok(state.reports[DATE] && typeof state.reports[DATE].markdown === 'string');
  assert.deepEqual(state.reportDrafts, beforeReview);

  // 核对之后再改任务：核对日报重新生成，Git 草稿仍然不动
  updateTask(state, task.id, { status: 'in_progress' }, at(3, 19));
  updateTask(state, task.id, { status: 'blocked', reason: '等待确认' }, at(3, 20));
  createTask(state, { title: '新增的任务', date: DATE, now: at(3, 21) });
  assert.deepEqual(state.reportDrafts, beforeReview);
});

test('未来日期边界：明天的日报和整周在未来的周报只返回空视图，不采集也不落盘', async () => {
  const state = defaultState();
  state.settings.reportRepos = [REPO];
  state.settings.ai = { mode: 'rules' };
  let collected = 0;
  const writeDraft = createDraftWriter({ getState: () => state, save: () => {} });
  const service = createReportService({
    getState: () => state,
    collect: async () => {
      collected += 1;
      return { repos: [REPO], byDate: {} };
    },
    writeDraft,
    clock: () => NOW,
  });
  const actions = createReportActions({ service, getState: () => state, writeDraft, clock: () => NOW, clipboard: {}, showSaveDialog: async () => ({ canceled: true }), writeFile: async () => {} });

  const tomorrow = await actions.get({ type: 'daily', date: '2026-12-27' });
  assert.equal(tomorrow.ok, true);
  assert.equal(tomorrow.created, false);
  assert.equal(tomorrow.draft.emptyReason, 'future');
  assert.equal(tomorrow.draft.revision, null);
  const nextWeek = await actions.get({ type: 'weekly', date: '2026-12-28' });
  assert.equal(nextWeek.draft.emptyReason, 'future');
  assert.equal(collected, 0);
  assert.deepEqual(state.reportDrafts, {});

  // 今天所在的周按已经过去的天数正常生成
  const thisWeek = await actions.get({ type: 'weekly', date: '2026-12-26' });
  assert.equal(thisWeek.created, true);
  assert.equal(thisWeek.draft.emptyReason, undefined);
  assert.equal(collected, 1);
  assert.equal(thisWeek.draft.days[6].date, '2026-12-27');
});

test('草稿可经 Store 持久化：新结构往返一致，缺字段和旧的 Markdown 草稿都兼容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adw-drafts-'));
  const file = path.join(dir, 'data.json');
  try {
    const store = new Store(file);
    const state = store.load();
    assert.deepEqual(state.reportDrafts, {});
    const draft = sampleDraft();
    const weekly = sampleDraft(WEEK_START, 200);
    state.reportDrafts[draft.key] = draft;
    state.reportDrafts[weekly.key] = { ...weekly, reviewedAt: 600 };
    store.save();

    const loaded = new Store(file).load();
    assert.deepEqual(loaded.reportDrafts, state.reportDrafts);
    assert.equal(loaded.reportDrafts[weekly.key].reviewedAt, 600);

    // 旧版本的数据没有 reportDrafts 字段
    delete loaded.reportDrafts;
    fs.writeFileSync(file, JSON.stringify(loaded), 'utf8');
    assert.deepEqual(new Store(file).load().reportDrafts, {});

    // 旧版本的 Markdown 草稿原样读出，直到被重新生成覆盖
    const legacyKey = 'daily:2026-06-10';
    const legacy = { key: legacyKey, type: 'daily', periodStart: '2026-06-10', periodEnd: '2026-06-10', markdown: '# 旧稿\n\n- 重点事项', generatedAt: 1, updatedAt: 2, reviewedAt: 3, edited: true };
    const again = new Store(file).load();
    again.reportDrafts[legacyKey] = legacy;
    const store2 = new Store(file);
    store2.state = again;
    store2.save();
    assert.deepEqual(new Store(file).load().reportDrafts[legacyKey], legacy);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
