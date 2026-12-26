import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReportPeriod } from '../src/main/logic/report-draft.js';
import { detectChanges } from '../src/main/logic/report-changes.js';
import { makeSnapshot, snapshotDay } from '../src/main/logic/report-snapshot.js';

// ---------- 测试样本 ----------

const TODAY = '2026-12-26';
const NOW = new Date(2026, 11, 26, 18, 0).getTime();
const hash = (seed) => seed.repeat(40 / seed.length);
const commit = (id, repoId, seed) => ({
  id, repoId, hash: hash(seed), shortHash: hash(seed).slice(0, 7),
  author: '张三', email: 'me@example.com', authoredAt: NOW, committedAt: NOW, subject: `提交 ${seed}`, body: '',
});
const REPOS = [
  { id: 'r1', name: 'CGC', path: 'D:\\cgc', error: null },
  { id: 'r2', name: 'PC TOOL', path: 'D:\\pc', error: null },
];
const FAILED = { code: 'git-failed', message: 'Git 读取失败' };
// 采集结果：statuses 是各仓库的读取状态，byDate 是按天分桶的提交
const collected = (statuses, byDate = {}) => ({ repos: statuses, byDate });
const ok = (repos = REPOS) => repos.map((repo) => ({ ...repo, error: null }));
const failing = (id) => REPOS.map((repo) => (repo.id === id ? { ...repo, error: FAILED } : { ...repo, error: null }));
const snapshot = (date, daily, entries) => snapshotDay(date, daily, entries.map(([repoId, status, hashes]) => ({ repoId, status, hashes })));

function dailyDraft(date, commits, revision = 'd_orig') {
  const draft = makeSnapshot(resolveReportPeriod('daily', date), { repos: ok(), commits }, {
    items: commits.map((entry, n) => ({ id: `it_${n + 1}`, repoId: entry.repoId, text: `条目 ${n + 1}`, origin: 'rules', sources: [{ repoId: entry.repoId, commitId: entry.id }] })),
    generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
  }, NOW);
  return { ...draft, revision };
}
const c1 = commit(1, 'r1', 'a1');
const c2 = commit(2, 'r1', 'c2');
const c3 = commit(3, 'r2', 'e3');
const withHash = (entry, seed) => ({ ...entry, hash: hash(seed), shortHash: hash(seed).slice(0, 7) });

test('同数量替换与空周报新增日期', async (t) => {
  await t.test('日报：比较每仓库的完整哈希集合，包括未引用的提交', () => {
    const daily = dailyDraft('2026-12-22', [c1, c2, c3]);
    assert.deepEqual(detectChanges(daily, collected(ok(), { '2026-12-22': [c1, c2, c3] }), {}, TODAY), []);

    // 数量不变但有一个哈希被替换
    const replaced = detectChanges(daily, collected(ok(), { '2026-12-22': [c1, withHash(c2, 'b2'), c3] }), {}, TODAY);
    assert.deepEqual(replaced, [{ date: '2026-12-22', repoId: 'r1', kind: 'commits', added: 1, removed: 1 }]);
    // 新增一个没有被任何条目引用的提交也算变化
    assert.deepEqual(detectChanges(daily, collected(ok(), { '2026-12-22': [c1, c2, c3, commit(4, 'r2', 'd4')] }), {}, TODAY), [
      { date: '2026-12-22', repoId: 'r2', kind: 'commits', added: 1, removed: 0 },
    ]);
    // 删除
    assert.deepEqual(detectChanges(daily, collected(ok(), { '2026-12-22': [c1, c3] }), {}, TODAY), [
      { date: '2026-12-22', repoId: 'r1', kind: 'commits', added: 0, removed: 1 },
    ]);
    // 多个仓库都有变化时按仓库顺序列出
    assert.deepEqual(detectChanges(daily, collected(ok(), {}), {}, TODAY), [
      { date: '2026-12-22', repoId: 'r1', kind: 'commits', added: 0, removed: 2 },
      { date: '2026-12-22', repoId: 'r2', kind: 'commits', added: 0, removed: 1 },
    ]);
  });

  await t.test('读取失败标 unknown，恢复标 recovered；失败不当成删除', () => {
    const daily = dailyDraft('2026-12-22', [c1, c3]);
    const failed = detectChanges(daily, collected(failing('r1'), { '2026-12-22': [c3] }), {}, TODAY);
    assert.equal(failed[0].kind, 'unknown');
    assert.deepEqual(failed, [{ date: '2026-12-22', repoId: 'r1', kind: 'unknown' }]); // r2 没变化，不列
    // 配置里已经没有这个仓库：是用户主动移除，不是读取失败（第 5 个参数是当前配置的仓库）
    const onlyR2 = [REPOS[1]];
    assert.deepEqual(detectChanges(daily, collected(onlyR2, { '2026-12-22': [c3] }), {}, TODAY, onlyR2), [{ date: '2026-12-22', repoId: 'r1', kind: 'repo-removed' }]);

    // 生成时读取失败、现在恢复
    const withError = { ...dailyDraft('2026-12-22', [c3]), repos: [{ ...REPOS[0], error: FAILED }, REPOS[1]] };
    assert.deepEqual(detectChanges(withError, collected(ok(), { '2026-12-22': [c1, c3] }), {}, TODAY), [{ date: '2026-12-22', repoId: 'r1', kind: 'recovered' }]);
    // 一直失败：保持安静
    assert.deepEqual(detectChanges(withError, collected(failing('r1'), { '2026-12-22': [c3] }), {}, TODAY), []);
  });

  await t.test('设置里新增的仓库：有当天的提交才提示 repo-added，读取失败或没有提交不提示', () => {
    const daily = dailyDraft('2026-12-22', [c1, c3]);
    const r3 = { id: 'r3', name: 'NEW', path: 'D:\new', error: null };
    const c9 = commit(9, 'r3', 'i9');
    const config = [...REPOS, r3];
    assert.deepEqual(detectChanges(daily, collected([...ok(), r3], { '2026-12-22': [c1, c3, c9] }), {}, TODAY, config), [
      { date: '2026-12-22', repoId: 'r3', name: 'NEW', kind: 'repo-added', added: 1 },
    ]);
    // 当天没有提交：没什么可补的
    assert.deepEqual(detectChanges(daily, collected([...ok(), r3], { '2026-12-22': [c1, c3] }), {}, TODAY, config), []);
    // 新仓库现在读取失败：读不到提交，不提示
    const broken = { ...r3, error: FAILED };
    assert.deepEqual(detectChanges(daily, collected([...ok(), broken], { '2026-12-22': [c1, c3] }), {}, TODAY, config), []);
    // 不传配置时不去猜哪些仓库是新加的
    assert.deepEqual(detectChanges(daily, collected([...ok(), r3], { '2026-12-22': [c1, c3, c9] }), {}, TODAY), []);
  });

  await t.test('周报：移除的仓库只列一次并给出日期范围，新增仓库按天提示', () => {
    const blank = { items: [], generatedBy: 'none', model: null, fallbackReason: null, notice: {}, excerpts: {} };
    const week = makeSnapshot(resolveReportPeriod('weekly', '2026-12-26'), { repos: [{ id: 'r1', name: 'CGC' }, { id: 'r2', name: 'PC TOOL' }], days: [
      snapshot('2026-12-21', null, [['r1', 'ok', []], ['r2', 'ok', []]]),
      snapshot('2026-12-22', null, [['r1', 'ok', []], ['r2', 'ok', []]]),
      snapshot('2026-12-23', null, [['r1', 'future', []], ['r2', 'future', []]]),
      snapshot('2026-12-24', null, [['r1', 'future', []], ['r2', 'future', []]]),
      snapshot('2026-12-25', null, [['r1', 'future', []], ['r2', 'future', []]]),
      snapshot('2026-12-26', null, [['r1', 'future', []], ['r2', 'future', []]]),
      snapshot('2026-12-27', null, [['r1', 'future', []], ['r2', 'future', []]]),
    ] }, blank, NOW);
    const r3 = { id: 'r3', name: 'NEW', path: 'D:\new', error: null };
    const config = [REPOS[0], r3];
    const result = detectChanges(week, collected([REPOS[0], r3], { '2026-12-22': [commit(9, 'r3', 'i9')] }), {}, TODAY, config);
    // r2 从周一到今天都在快照里：合并成一条；r3 在周二有提交
    assert.deepEqual(result, [
      { date: '2026-12-21', until: '2026-12-26', repoId: 'r2', kind: 'repo-removed' },
      { date: '2026-12-22', repoId: 'r3', name: 'NEW', kind: 'repo-added', added: 1 },
    ]);
  });

  await t.test('周报：逐日比较采集结果和当前日报版本，覆盖未引用、没有日报和尚未到来的日期', () => {
    const mon = dailyDraft('2026-12-21', [c1], 'd_mon');
    const tue = dailyDraft('2026-12-22', [c2], 'd_tue');
    const week = makeSnapshot(resolveReportPeriod('weekly', '2026-12-26'), { repos: [{ id: 'r1', name: 'CGC' }, { id: 'r2', name: 'PC TOOL' }], days: [
      snapshot('2026-12-21', mon, [['r1', 'ok', [hash('a1')]], ['r2', 'ok', []]]),
      snapshot('2026-12-22', tue, [['r1', 'ok', [hash('c2')]], ['r2', 'error', []]]),
      snapshot('2026-12-23', null, [['r1', 'ok', []], ['r2', 'ok', []]]),
      snapshot('2026-12-24', null, [['r1', 'ok', [hash('f4')]], ['r2', 'ok', []]]),
      snapshot('2026-12-25', null, [['r1', 'future', []], ['r2', 'future', []]]),
      snapshot('2026-12-26', null, [['r1', 'future', []], ['r2', 'future', []]]),
      snapshot('2026-12-27', null, [['r1', 'future', []], ['r2', 'future', []]]),
    ] }, { items: [], generatedBy: 'none', model: null, fallbackReason: null, notice: {}, excerpts: {} }, NOW);
    const drafts = { 'daily:2026-12-21': mon, 'daily:2026-12-22': tue };
    const same = collected(ok(), { '2026-12-21': [c1], '2026-12-22': [c2], '2026-12-24': [commit(4, 'r1', 'f4')] });
    assert.deepEqual(detectChanges(week, same, drafts, TODAY), [{ date: '2026-12-22', repoId: 'r2', kind: 'recovered' }]); // 快照里 r2 读失败，现在读到了

    const changed = detectChanges(week, collected(failing('r2'), {
      '2026-12-21': [c1, withHash(c1, 'b9')], // 周一 r1 多了一个提交，但日报没更新 → 日报滞后
      '2026-12-22': [c2],
      '2026-12-23': [commit(5, 'r1', 'e5')], // 周三出现了新提交，仍然没有日报
      '2026-12-24': [],
      '2026-12-25': [commit(6, 'r1', 'a6')], // 原本是未来日期，现在有提交了
    }), {
      ...drafts,
      'daily:2026-12-22': { ...tue, revision: 'd_tue_edited' }, // 周二日报在汇总之后被改过
      'daily:2026-12-23': dailyDraft('2026-12-23', [commit(5, 'r1', 'e5')], 'd_wed'), // 周三新出现了日报
    }, TODAY);
    assert.deepEqual(changed, [
      { date: '2026-12-21', repoId: 'r1', kind: 'commits', added: 1, removed: 0 },
      { date: '2026-12-21', repoId: 'r2', kind: 'unknown' }, // r2 现在读不了
      { date: '2026-12-21', repoId: 'r1', kind: 'daily-outdated' }, // 周一多了一个提交，但日报没更新
      { date: '2026-12-22', kind: 'daily-revision' }, // 周二日报在汇总之后被改过；r2 一直是读取失败，保持安静
      { date: '2026-12-23', repoId: 'r1', kind: 'commits', added: 1, removed: 0 },
      { date: '2026-12-23', repoId: 'r2', kind: 'unknown' },
      { date: '2026-12-23', kind: 'daily-revision' }, // 从没有日报到有日报
      { date: '2026-12-24', repoId: 'r1', kind: 'commits', added: 0, removed: 1 },
      { date: '2026-12-24', repoId: 'r2', kind: 'unknown' },
      { date: '2026-12-25', repoId: 'r1', kind: 'commits', added: 1, removed: 0 }, // 原本是未来日期，现在有提交了
      { date: '2026-12-25', repoId: 'r2', kind: 'unknown' },
      { date: '2026-12-26', repoId: 'r2', kind: 'unknown' }, // r1 从 future 变成无提交、无日报：安静
    ]);
  });

  await t.test('空周报之后出现新日报或新提交；删除日报；恢复；从 future 变成无提交时安静', () => {
    const emptyWeek = makeSnapshot(resolveReportPeriod('weekly', '2026-12-26'), { repos: [{ id: 'r1', name: 'CGC' }], days: [
      snapshot('2026-12-21', null, []),
      snapshot('2026-12-22', null, [['r1', 'ok', []]]),
      snapshot('2026-12-23', null, [['r1', 'ok', []]]),
      snapshot('2026-12-24', null, [['r1', 'error', []]]),
      snapshot('2026-12-25', null, [['r1', 'future', []]]),
      snapshot('2026-12-26', null, [['r1', 'future', []]]),
      snapshot('2026-12-27', null, [['r1', 'future', []]]),
    ] }, { items: [], generatedBy: 'none', model: null, fallbackReason: null, notice: {}, excerpts: {} }, NOW);
    const mon = dailyDraft('2026-12-21', [c1], 'd_mon');
    const tue = dailyDraft('2026-12-22', [c2], 'd_tue');
    const changes = detectChanges(emptyWeek, collected(ok(), { '2026-12-23': [commit(5, 'r1', 'e5')] }), { 'daily:2026-12-21': mon, 'daily:2026-12-22': tue }, TODAY);
    assert.ok(changes.some((c) => c.date === '2026-12-21' && c.kind === 'daily-revision'));
    assert.ok(changes.some((c) => c.date === '2026-12-22' && c.kind === 'daily-revision'));
    assert.ok(changes.some((c) => c.date === '2026-12-23' && c.kind === 'commits' && c.added === 1));
    assert.equal(changes.some((c) => c.date === '2026-12-23' && c.kind === 'daily-revision'), false); // 周三仍没有日报
    assert.deepEqual(changes.find((c) => c.date === '2026-12-24'), { date: '2026-12-24', repoId: 'r1', kind: 'recovered' });
    assert.equal(changes.some((c) => c.date === '2026-12-25'), false); // future → 无提交、无日报：安静
    assert.equal(changes.some((c) => c.date === '2026-12-26'), false);
    assert.equal(changes.some((c) => c.date === '2026-12-27'), false); // 还没到的那一天不比

    // 删除日报：从有版本变成没有
    const used = { ...emptyWeek, days: [{ date: '2026-12-22', dailyRevision: 'd_tue', generatedBy: 'rules', collection: [{ repoId: 'r1', status: 'ok', hashes: [hash('c2')] }], dailyItems: [], commits: [] }] };
    assert.deepEqual(detectChanges(used, collected(ok(), { '2026-12-22': [c2] }), {}, TODAY), [{ date: '2026-12-22', kind: 'daily-revision' }]);
    // 缺 items 的旧稿视同不存在
    assert.deepEqual(detectChanges(used, collected(ok(), { '2026-12-22': [c2] }), { 'daily:2026-12-22': { key: 'daily:2026-12-22', markdown: '# 旧' } }, TODAY), [{ date: '2026-12-22', kind: 'daily-revision' }]);
  });

  await t.test('检测不改动任何草稿；空视图和未来的日报没有变化', () => {
    const mon = dailyDraft('2026-12-21', [c1], 'd_mon');
    const tue = dailyDraft('2026-12-22', [c2], 'd_tue');
    const week = makeSnapshot(resolveReportPeriod('weekly', '2026-12-26'), { repos: [{ id: 'r1', name: 'CGC' }], days: [snapshot('2026-12-21', mon, [['r1', 'ok', [hash('a1')]]]), snapshot('2026-12-22', tue, [['r1', 'ok', [hash('c2')]]])] }, {
      items: [{ id: 'it_w', repoId: 'r1', text: '周报条目', origin: 'rules', sources: [{ repoId: 'r1', date: '2026-12-21', itemId: 'it_1' }] }],
      generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
    }, NOW);
    const reviewed = { ...week, reviewedAt: NOW };
    const before = structuredClone({ reviewed, mon, tue });
    detectChanges(reviewed, collected(ok(), { '2026-12-22': [c2, commit(9, 'r1', 'i9')] }), { 'daily:2026-12-21': mon, 'daily:2026-12-22': tue }, TODAY);
    assert.deepEqual({ reviewed, mon, tue }, before);
    assert.equal(reviewed.reviewedAt, NOW);

    assert.deepEqual(detectChanges({ ...mon, emptyReason: 'no-repos' }, collected(ok()), {}, TODAY), []);
    assert.deepEqual(detectChanges(dailyDraft('2026-12-28', []), collected(ok()), {}, TODAY), []);
    assert.deepEqual(detectChanges(null, collected(ok()), {}, TODAY), []);
  });
});
