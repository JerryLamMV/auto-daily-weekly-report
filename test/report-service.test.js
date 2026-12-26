import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReportPeriod } from '../src/main/logic/report-draft.js';
import { createReportService } from '../src/main/logic/report-service.js';
import { makeSnapshot, requireReviewed, saveReportDraft, setReportDraftReviewed } from '../src/main/logic/report-snapshot.js';
import { renderMarkdown } from '../src/main/logic/report-text.js';

// ---------- 测试样本 ----------

// 固定在 2026-12-26（周六）18:00
const NOW = new Date(2026, 11, 26, 18, 0).getTime();
const V1 = 'https://a.test/v1';
const RULES = { mode: 'rules' };
const LLM = { mode: 'llm', baseUrl: V1, model: 'glm-4.6', apiKey: 'sk-test-key', apiKeyBaseUrl: V1, timeoutMs: 5000 };
const REPOS = [
  { id: 'r1', name: 'CGC', path: 'D:\\cgc' },
  { id: 'r2', name: 'PC TOOL', path: 'D:\\pc' },
  { id: 'rBroken', name: '坏仓库', path: 'D:\\x' },
];
const STATUSES = [
  { ...REPOS[0], error: null },
  { ...REPOS[1], error: null },
  { ...REPOS[2], error: { code: 'git-failed', message: 'Git 读取失败' } },
];
const ALL_FAILED = REPOS.map((repo) => ({ ...repo, error: { code: 'git-failed', message: 'Git 读取失败' } }));
const hash = (seed) => seed.repeat(40 / seed.length);
const commit = (id, repoId, subject) => ({
  id, repoId, hash: hash(`a${id}${repoId.length}`), shortHash: hash(`a${id}${repoId.length}`).slice(0, 7),
  author: '张三', email: 'me@example.com', authoredAt: NOW - 3600000 * (10 - id), committedAt: NOW - 3600000 * (10 - id), subject, body: '',
});
// 周二 r1 两个提交，周六 r2 一个提交；其余日期没有
const WEEK_COMMITS = { '2026-12-22': [commit(1, 'r1', 'feat: 接入 X'), commit(2, 'r1', '调整 Y')], '2026-12-26': [commit(1, 'r2', '修复 Z')] };
const sourced = (id, repoId, text, commitId) => ({ id, repoId, text, origin: 'rules', sources: [{ repoId, commitId }] });
// 周一已有日报；周四的日报只有一条手动条目
const monday = () => makeSnapshot(resolveReportPeriod('daily', '2026-12-21'), { repos: STATUSES, commits: [commit(1, 'r1', '周一的提交')] }, {
  items: [sourced('it_mon', 'r1', '周一的工作', 1)], generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
}, NOW - 5 * 86400000);
const thursday = () => makeSnapshot(resolveReportPeriod('daily', '2026-12-24'), { repos: STATUSES, commits: [] }, {
  items: [{ id: 'it_thu', repoId: 'r1', text: '纯手工条目', origin: 'manual', sources: [] }], generatedBy: 'none', model: null, fallbackReason: null, notice: {}, excerpts: {},
}, NOW - 2 * 86400000);

const completion = (content) => new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
const DAILY_OUTPUT = '{"repos":[{"id":1,"items":[{"text":"模型总结","commits":[1]}]}]}';
const WEEKLY_OUTPUT = '{"repos":[{"id":1,"items":[{"text":"本周完成接入与调整","dailyItems":[1,2]}]}]}';

// 立即应答的 fetch：按输入是日报还是周报给出模型输出，并按日期计数
function immediateFetch() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const payload = JSON.parse(JSON.parse(options.body).messages[1].content);
    calls.push(payload.week ? `weekly:${payload.week.start}` : `daily:${payload.date}`);
    return completion(payload.week ? WEEKLY_OUTPUT : DAILY_OUTPUT);
  };
  return { fetchImpl, calls };
}

// 不自动应答的 fetch：请求排队，由测试决定何时应答
function deferredFetch() {
  const queue = [];
  const fetchImpl = (url, options) => new Promise((resolve) => {
    queue.push({ payload: JSON.parse(JSON.parse(options.body).messages[1].content), resolve, answered: false });
  });
  const nextCall = async (match) => {
    for (let n = 0; n < 400; n += 1) {
      const call = queue.find((entry) => !entry.answered && match(entry.payload));
      if (call) return call;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('没有等到请求');
  };
  const respond = (call) => {
    call.answered = true;
    call.resolve(completion(call.payload.week ? WEEKLY_OUTPUT : DAILY_OUTPUT));
  };
  return { fetchImpl, nextCall, respond, queue };
}

function harness({ now = NOW, commits = WEEK_COMMITS, statuses = STATUSES, repos = REPOS, drafts = {}, ai = RULES, fetch, failWrites = [] } = {}) {
  const state = { settings: { reportRepos: structuredClone(repos), reportAuthors: [], ai: { ...ai } }, reportDrafts: structuredClone(drafts) };
  const written = [];
  const progress = [];
  let collectCount = 0;
  const service = createReportService({
    getState: () => state,
    collect: async (_repos, _authors, range) => {
      collectCount += 1;
      const byDate = {};
      // 读取失败的仓库不会有提交
      const failed = new Set(statuses.filter((repo) => repo.error).map((repo) => repo.id));
      for (const [date, list] of Object.entries(commits)) {
        if (date >= range.start && date <= range.end) byDate[date] = list.filter((entry) => !failed.has(entry.repoId));
      }
      return { repos: structuredClone(statuses), byDate };
    },
    fetchImpl: fetch?.fetchImpl,
    writeDraft: (draft) => {
      const index = failWrites.indexOf(draft.key);
      if (index !== -1) {
        failWrites.splice(index, 1);
        throw new Error('写入失败');
      }
      written.push(draft.key);
      state.reportDrafts[draft.key] = draft;
    },
    progress: (entry) => progress.push(entry),
    clock: () => now,
  });
  return { state, service, written, progress, collectCount: () => collectCount };
}

test('周报逐日补齐并复用当日请求', async (t) => {
  await t.test('首次打开周报：只采集一次，只为有提交又缺日报的日期生成日报，再写周报', async () => {
    const mon = monday();
    const thu = thursday();
    const h = harness({ drafts: { 'daily:2026-12-21': mon, 'daily:2026-12-24': thu } });
    const weekOnly = await h.service.getOrCreateReportDraft('weekly', '2026-12-26');

    assert.equal(h.collectCount(), 1);
    assert.deepEqual(h.written, ['daily:2026-12-22', 'daily:2026-12-26', 'weekly:2026-12-21']);
    assert.equal(weekOnly.created, true);
    assert.equal(weekOnly.draft.key, 'weekly:2026-12-21');
    assert.equal(weekOnly.draft.periodStart, '2026-12-21');
    assert.equal(weekOnly.draft.periodEnd, '2026-12-27');
    assert.equal(weekOnly.draft.days.length, 7);
    assert.equal(weekOnly.draft.days[6].date, '2026-12-27');
    assert.equal(weekOnly.draft.days[6].collection[0].status, 'future');
    const byDate = Object.fromEntries(weekOnly.draft.days.map((day) => [day.date, day]));
    // 周一、周四的日报原样引用，不被覆盖
    assert.equal(byDate['2026-12-21'].dailyRevision, mon.revision);
    assert.equal(byDate['2026-12-21'].dailyItems[0].text, '周一的工作');
    assert.equal(byDate['2026-12-24'].dailyRevision, thu.revision);
    assert.deepEqual(byDate['2026-12-24'].dailyItems, []); // 纯手动条目不进周报
    // 周二、周六补上了日报
    for (const date of ['2026-12-22', '2026-12-26']) {
      const daily = h.state.reportDrafts[`daily:${date}`];
      assert.equal(daily.key, `daily:${date}`);
      assert.equal(daily.generatedBy, 'rules');
      assert.equal(byDate[date].dailyRevision, daily.revision);
      assert.equal(byDate[date].dailyItems.length, daily.items.length);
    }
    // 周三、周五没有提交也没有日报
    for (const date of ['2026-12-23', '2026-12-25']) {
      assert.equal(byDate[date].dailyRevision, null);
      assert.deepEqual(byDate[date].collection.map((entry) => entry.status), ['ok', 'ok', 'error']);
    }
    // 读取失败的仓库在每一天都标 error，其余仓库照常
    assert.deepEqual(byDate['2026-12-22'].collection, [
      { repoId: 'r1', status: 'ok', hashes: WEEK_COMMITS['2026-12-22'].map((c) => c.hash) },
      { repoId: 'r2', status: 'ok', hashes: [] },
      { repoId: 'rBroken', status: 'error', hashes: [] },
    ]);
    assert.deepEqual(weekOnly.draft.repos.map((repo) => repo.id), ['r1', 'r2', 'rBroken']);
    // 规则模式下不请求模型
    assert.equal(weekOnly.draft.generatedBy, 'rules');
    assert.equal(weekOnly.draft.fallbackReason, 'disabled');
    assert.deepEqual(weekOnly.draft.items.map((entry) => [entry.repoId, entry.text]), [['r1', '周一的工作'], ['r1', '接入 X'], ['r1', '调整 Y'], ['r2', '修复 Z']]);
    assert.deepEqual(weekOnly.draft.items[1].sources, [{ repoId: 'r1', date: '2026-12-22', itemId: byDate['2026-12-22'].dailyItems[0].id }]);
    assert.equal(h.state.reportDrafts['daily:2026-12-21'].revision, mon.revision); // 周报不覆盖人工日报
    assert.deepEqual(weekOnly.changes, []);
    // 逐日进度
    assert.deepEqual(h.progress.filter((entry) => entry.step), [
      { key: 'weekly:2026-12-21', message: '正在生成 12-22 的日报（1/2）', step: 1, total: 2 },
      { key: 'weekly:2026-12-21', message: '正在生成 12-26 的日报（2/2）', step: 2, total: 2 },
    ]);
  });

  await t.test('启用模型时整周最多 7 次日报总结加 1 次周报总结，项目按保存的仓库 ID 关联', async () => {
    const fetch = immediateFetch();
    const h = harness({ ai: LLM, fetch, drafts: { 'daily:2026-12-21': monday(), 'daily:2026-12-24': thursday() } });
    const result = await h.service.getOrCreateReportDraft('weekly', '2026-12-26');
    assert.deepEqual(fetch.calls, ['daily:2026-12-22', 'daily:2026-12-26', 'weekly:2026-12-21']);
    assert.equal(result.draft.generatedBy, 'llm');
    // 模型只给了 r1 一条，引用周一和周二的日报条目；r2 的日报条目没被用上
    assert.deepEqual(result.draft.items.map((entry) => [entry.repoId, entry.text]), [['r1', '本周完成接入与调整']]);
    assert.deepEqual(result.draft.items[0].sources.map((s) => s.date), ['2026-12-21', '2026-12-22']);
    assert.deepEqual(result.draft.notice.missingRepoIds, ['r2']);
    assert.equal(result.draft.notice.usage.promptTokens, 1);
    assert.deepEqual(result.draft.repos.map((repo) => [repo.id, repo.name]), [['r1', 'CGC'], ['r2', 'PC TOOL'], ['rBroken', '坏仓库']]);
  });

  await t.test('同时打开日报和周报：同一天只生成一份日报', async () => {
    const fetch = deferredFetch();
    const h = harness({ ai: LLM, fetch, drafts: { 'daily:2026-12-21': monday(), 'daily:2026-12-24': thursday() } });
    const weekly = h.service.getOrCreateReportDraft('weekly', '2026-12-26');
    const first = await fetch.nextCall((payload) => payload.date === '2026-12-22');
    // 周报正在生成 12-22 的日报时，另一个窗口也打开了这一天
    const daily = h.service.getOrCreateReportDraft('daily', '2026-12-22');
    await new Promise((resolve) => setTimeout(resolve, 20));
    fetch.respond(first);
    fetch.respond(await fetch.nextCall((payload) => payload.date === '2026-12-26'));
    fetch.respond(await fetch.nextCall((payload) => payload.week));
    const [week, day] = await Promise.all([weekly, daily]);
    const dailyCalls = new Map();
    for (const call of fetch.queue) {
      const key = call.payload.week ? 'weekly' : call.payload.date;
      dailyCalls.set(key, (dailyCalls.get(key) || 0) + 1);
    }
    assert.equal(dailyCalls.get('2026-12-22'), 1);
    assert.equal(dailyCalls.get('weekly'), 1);
    assert.equal(h.collectCount(), 1);
    assert.equal(h.written.filter((key) => key === 'daily:2026-12-22').length, 1);
    assert.equal(day.draft.key, 'daily:2026-12-22');
    assert.equal(day.created, true);
    assert.equal(week.draft.days[1].dailyRevision, day.draft.revision);
    assert.equal(week.draft.generatedBy, 'llm');
  });

  await t.test('生成期间用户保存了修改：迟到的模型结果不覆盖', async () => {
    const fetch = deferredFetch();
    const base = makeSnapshot(resolveReportPeriod('daily', '2026-12-22'), { repos: STATUSES, commits: WEEK_COMMITS['2026-12-22'] }, {
      items: [sourced('it_old', 'r1', '原来的文字', 1)], generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
    }, NOW - 86400000);
    const h = harness({ ai: LLM, fetch, drafts: { 'daily:2026-12-22': base } });
    const key = 'daily:2026-12-22';
    const regenerating = h.service.regenerateReportDraft('daily', '2026-12-22');
    const call = await fetch.nextCall((payload) => payload.date === '2026-12-22');
    // 模型还在生成时，用户改了文字并保存
    const savedWhilePending = saveReportDraft(base, { revision: base.revision, items: base.items.map((entry) => ({ ...entry, text: '用户改过的文字' })) }, NOW + 1000);
    h.state.reportDrafts[key] = savedWhilePending;
    fetch.respond(call);
    const result = await regenerating;
    assert.equal(result.conflict, true);
    assert.equal(result.created, false);
    assert.equal(result.draft.revision, savedWhilePending.revision);
    assert.equal(h.state.reportDrafts[key].revision, savedWhilePending.revision);
    assert.equal(h.state.reportDrafts[key].items[0].text, '用户改过的文字');
    assert.equal(h.written.includes(key), false);
    assert.ok(h.progress.some((entry) => entry.key === key && entry.message.includes('被修改')));
    // 没有并发修改时，重新生成正常覆盖并清掉审核标记
    const again = h.service.regenerateReportDraft('daily', '2026-12-22');
    fetch.respond(await fetch.nextCall((payload) => payload.date === '2026-12-22'));
    const clean = await again;
    assert.equal(clean.conflict, undefined);
    assert.equal(clean.draft.revision !== savedWhilePending.revision, true);
    assert.equal(clean.draft.reviewedAt, null);
  });

  await t.test('生成期间变更审核状态：即使版本号未变也保留当前草稿', async () => {
    const date = '2026-12-21';
    const base = monday();
    const fetch = deferredFetch();
    const h = harness({ commits: { [date]: base.commits }, ai: LLM, fetch, drafts: { [base.key]: base } });
    const pending = h.service.regenerateReportDraft('daily', date);
    const call = await fetch.nextCall((payload) => payload.date === date);
    const reviewed = setReportDraftReviewed(base, { revision: base.revision, reviewed: true }, NOW);
    h.state.reportDrafts[base.key] = reviewed;
    fetch.respond(call);
    const result = await pending;
    assert.equal(reviewed.revision, base.revision);
    assert.equal(result.conflict, true);
    assert.equal(result.draft, reviewed);
    assert.deepEqual(h.written, []);
  });

  await t.test('某一份日报落盘失败：整次报错；重试时跳过已存的日期', async () => {
    const h = harness({ drafts: { 'daily:2026-12-21': monday(), 'daily:2026-12-24': thursday() }, failWrites: ['daily:2026-12-26'] });
    await assert.rejects(h.service.getOrCreateReportDraft('weekly', '2026-12-26'), /写入失败/);
    assert.deepEqual(h.written, ['daily:2026-12-22']);
    const before = h.written.length;
    const retry = await h.service.getOrCreateReportDraft('weekly', '2026-12-26');
    const alreadyStoredKey = 'daily:2026-12-22';
    const retryKeys = h.written.slice(before);
    assert.equal(retryKeys.includes(alreadyStoredKey), false);
    assert.deepEqual(retryKeys, ['daily:2026-12-26', 'weekly:2026-12-21']);
    assert.equal(retry.draft.days[1].dailyRevision, h.state.reportDrafts[alreadyStoredKey].revision);
    assert.equal(h.collectCount(), 2);
    // 失败的在途任务已清掉：周报和那一天的日报都能再次生成
    assert.equal((await h.service.regenerateReportDraft('daily', '2026-12-26')).created, true);
  });

  await t.test('已有草稿时直接返回，不采集也不请求；仓库移除后旧稿仍可查阅', async () => {
    const fetch = immediateFetch();
    const existing = makeSnapshot(resolveReportPeriod('weekly', '2026-12-26'), { repos: [{ id: 'old', name: '旧项目' }], days: [] }, {
      items: [], generatedBy: 'none', model: null, fallbackReason: null, notice: {}, excerpts: {},
    }, NOW - 60000);
    const h = harness({ fetch, repos: [], drafts: { 'weekly:2026-12-21': existing } });
    const result = await h.service.getOrCreateReportDraft('weekly', '2026-12-26');
    assert.equal(result.draft, h.state.reportDrafts['weekly:2026-12-21']);
    assert.equal(result.draft.revision, existing.revision);
    assert.equal(result.created, false);
    assert.equal(h.collectCount(), 0);
    assert.equal(fetch.calls.length, 0);
    assert.deepEqual(h.written, []);
  });

  await t.test('没有仓库、或整期还在未来：返回空视图，不落盘，不妨碍之后首次生成', async () => {
    const h = harness({ repos: [] });
    const noRepos = await h.service.getOrCreateReportDraft('daily', '2026-12-26');
    assert.equal(noRepos.draft.emptyReason, 'no-repos');
    assert.equal(noRepos.draft.key, 'daily:2026-12-26');
    assert.equal(noRepos.draft.generatedBy, 'none');
    assert.equal(noRepos.created, false);
    assert.equal('daily:2026-12-26' in h.state.reportDrafts, false);
    assert.equal((await h.service.getOrCreateReportDraft('weekly', '2026-12-26')).draft.emptyReason, 'no-repos');
    assert.equal(h.collectCount(), 0);

    const future = harness();
    assert.equal((await future.service.getOrCreateReportDraft('daily', '2026-12-28')).draft.emptyReason, 'future');
    assert.equal((await future.service.getOrCreateReportDraft('weekly', '2026-12-28')).draft.emptyReason, 'future');
    assert.equal((await future.service.regenerateReportDraft('weekly', '2026-12-28')).draft.emptyReason, 'future');
    assert.deepEqual(Object.keys(future.state.reportDrafts), []);
    assert.equal(future.collectCount(), 0);

    // 配置好仓库之后，同一期可以正常首次生成
    h.state.settings.reportRepos = structuredClone(REPOS);
    assert.equal((await h.service.getOrCreateReportDraft('daily', '2026-12-26')).created, true);
    assert.equal(h.collectCount(), 1);
  });

  await t.test('缺 items 的旧稿视同不存在；非法类型或日期被拒绝', async () => {
    const h = harness({ drafts: { 'daily:2026-12-22': { key: 'daily:2026-12-22', type: 'daily', periodStart: '2026-12-22', markdown: '# 旧稿' } } });
    const result = await h.service.getOrCreateReportDraft('daily', '2026-12-22');
    assert.equal(result.created, true);
    assert.equal(Array.isArray(result.draft.items), true);
    assert.equal(h.state.reportDrafts['daily:2026-12-22'].markdown, undefined);
    assert.equal(h.collectCount(), 1);

    for (const [type, date] of [['monthly', '2026-12-26'], ['daily', '2026-13-01'], ['daily', 'x'], ['', '2026-12-26'], ['daily', '']]) {
      await assert.rejects(h.service.getOrCreateReportDraft(type, date), { code: 'invalid-period' }, `${type} ${date}`);
      await assert.rejects(h.service.regenerateReportDraft(type, date), { code: 'invalid-period' }, `${type} ${date}`);
    }
    assert.equal(h.collectCount(), 1);
  });

  await t.test('跨年的周：周一到周日跨过元旦，只补到今天', async () => {
    const eve = new Date(2026, 11, 31, 12, 0).getTime();
    const h = harness({ now: eve, commits: { '2026-12-29': [commit(1, 'r1', '年底的提交')], '2026-12-31': [commit(1, 'r2', '最后一天')], '2027-01-01': [commit(1, 'r1', '还没到的提交')] } });
    const result = await h.service.getOrCreateReportDraft('weekly', '2026-12-31');
    assert.equal(result.draft.key, 'weekly:2026-12-28');
    assert.equal(result.draft.periodEnd, '2027-01-03');
    assert.deepEqual(h.written, ['daily:2026-12-29', 'daily:2026-12-31', 'weekly:2026-12-28']);
    assert.deepEqual(result.draft.days.map((day) => day.date), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
    assert.deepEqual(result.draft.days.map((day) => day.dailyRevision !== null), [false, true, false, true, false, false, false]);
    assert.equal(result.draft.days[7 - 1].collection[0].status, 'future');
    assert.equal(h.collectCount(), 1);
  });

  await t.test('所有仓库都读取失败：有旧稿就保留并提示重试，没有旧稿才生成一份带失败状态的空稿', async () => {
    const fetch = immediateFetch();
    const existing = makeSnapshot(resolveReportPeriod('weekly', '2026-12-26'), { repos: [{ id: 'r1', name: 'CGC' }], days: [] }, {
      items: [], generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
    }, NOW - 60000);
    const kept = harness({ statuses: ALL_FAILED, fetch, drafts: { 'weekly:2026-12-21': existing } });
    const result = await kept.service.regenerateReportDraft('weekly', '2026-12-26');
    assert.equal(result.draft, kept.state.reportDrafts['weekly:2026-12-21']);
    assert.equal(result.draft.revision, existing.revision);
    assert.equal(result.created, false);
    assert.equal(result.retry, true);
    assert.deepEqual(kept.written, []);
    assert.equal(fetch.calls.length, 0);
    assert.ok(kept.progress.some((entry) => entry.message.includes('读取失败')));

    const fresh = harness({ statuses: ALL_FAILED });
    const empty = await fresh.service.getOrCreateReportDraft('weekly', '2026-12-26');
    assert.equal(empty.created, true);
    assert.equal(empty.draft.generatedBy, 'none');
    assert.deepEqual(empty.draft.days[0].collection.map((entry) => [entry.repoId, entry.status]), [['r1', 'error'], ['r2', 'error'], ['rBroken', 'error']]);
    assert.deepEqual(fresh.written, ['weekly:2026-12-21']); // 没有提交，不需要补日报
  });

  await t.test('所有仓库都读取失败时保留已审核日报', async () => {
    const base = { ...monday(), reviewedAt: NOW };
    const h = harness({ statuses: ALL_FAILED, drafts: { [base.key]: base } });
    const result = await h.service.regenerateReportDraft('daily', base.periodStart);
    assert.equal(result.retry, true);
    assert.equal(result.created, false);
    assert.deepEqual(result.draft, base);
    assert.deepEqual(h.written, []);
  });
});

test('打开已有草稿与新生成周报都附带变化列表', async (t) => {
  const oldCommit = commit(1, 'r1', '周一原有的提交');
  const newCommit = commit(2, 'r1', '周一后来补的提交');
  const mondayBeforeNewCommit = () => makeSnapshot(resolveReportPeriod('daily', '2026-12-21'), { repos: STATUSES, commits: [oldCommit] }, {
    items: [sourced('it_mon', 'r1', '周一的工作', 1)], generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
  }, NOW - 5 * 86400000);

  await t.test('新生成的周报返回前用本次采集算差异：所用的日报落后于本地提交时提示先更新日报，不重复采集', async () => {
    const h = harness({ commits: { '2026-12-21': [oldCommit, newCommit], '2026-12-22': WEEK_COMMITS['2026-12-22'] }, drafts: { 'daily:2026-12-21': mondayBeforeNewCommit() } });
    const generated = await h.service.getOrCreateReportDraft('weekly', '2026-12-26');
    assert.equal(h.collectCount(), 1);
    assert.ok(generated.changes.some((c) => c.date === '2026-12-21' && c.repoId === 'r1' && c.kind === 'daily-outdated'));
    assert.equal(generated.changes.some((c) => c.kind === 'commits'), false);
    const regenerated = await h.service.regenerateReportDraft('weekly', '2026-12-26');
    assert.equal(h.collectCount(), 2);
    assert.ok(regenerated.changes.some((c) => c.kind === 'daily-outdated'));
    // 新生成的日报与采集结果一致，没有变化
    assert.deepEqual((await h.service.regenerateReportDraft('daily', '2026-12-22')).changes, []);
  });

  await t.test('打开已有日报无需采集，单独查询来源变化时保留正文、审核时间和导出内容', async () => {
    const h = harness({ commits: { '2026-12-21': [oldCommit, newCommit] }, drafts: { 'daily:2026-12-21': mondayBeforeNewCommit() } });
    const reviewed = { ...h.state.reportDrafts['daily:2026-12-21'], reviewedAt: NOW - 4000 };
    h.state.reportDrafts['daily:2026-12-21'] = reviewed;
    const before = structuredClone(reviewed);
    const beforeMarkdown = renderMarkdown(reviewed);

    const opened = await h.service.getOrCreateReportDraft('daily', '2026-12-21');
    assert.equal(opened.created, false);
    assert.equal(opened.draft, h.state.reportDrafts['daily:2026-12-21']);
    assert.equal(h.collectCount(), 0);
    assert.equal(opened.checkChanges, true);
    const changes = await h.service.checkSourceChanges('daily', '2026-12-21', opened.draft.revision);
    assert.deepEqual(changes, [{ date: '2026-12-21', repoId: 'r1', kind: 'commits', added: 1, removed: 0 }]);
    assert.equal(h.collectCount(), 1);
    assert.equal(h.written.length, 0);
    assert.deepEqual(h.state.reportDrafts['daily:2026-12-21'], before);
    assert.equal(h.state.reportDrafts['daily:2026-12-21'].reviewedAt, NOW - 4000);
    assert.equal(renderMarkdown(h.state.reportDrafts['daily:2026-12-21']), beforeMarkdown);
    // 仍然可以按已审核的版本输出
    assert.equal(requireReviewed(h.state.reportDrafts['daily:2026-12-21'], reviewed.revision).reviewedAt, NOW - 4000);
  });

  await t.test('没有变化时列表为空；仓库已全部移除时直接报告变化', async () => {
    const h = harness({ commits: { '2026-12-21': [oldCommit] }, drafts: { 'daily:2026-12-21': mondayBeforeNewCommit() } });
    const opened = await h.service.getOrCreateReportDraft('daily', '2026-12-21');
    assert.deepEqual(await h.service.checkSourceChanges(opened.draft.type, opened.draft.periodStart, opened.draft.revision), []);
    assert.equal(h.collectCount(), 1);
    assert.deepEqual(await h.service.checkSourceChanges('daily', '2026-12-21', 'old-revision'), []);
    assert.equal(h.collectCount(), 1);
    h.state.settings.reportRepos = [];
    assert.deepEqual(await h.service.checkSourceChanges(opened.draft.type, opened.draft.periodStart, opened.draft.revision),
      STATUSES.map((repo) => ({ date: '2026-12-21', repoId: repo.id, kind: 'repo-removed' })));
    assert.equal(h.collectCount(), 1);
  });
});
