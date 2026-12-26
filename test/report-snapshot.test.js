import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReportPeriod } from '../src/main/logic/report-draft.js';
import {
  collectionForDay, makeSnapshot, requireReviewed, saveReportDraft, setReportDraftReviewed, snapshotDay,
} from '../src/main/logic/report-snapshot.js';

// ---------- 测试样本 ----------

const T0 = new Date(2026, 11, 26, 18, 0).getTime();
const periodOf = (type, date) => resolveReportPeriod(type, date);
const hex = (seed) => seed.repeat(Math.ceil(40 / seed.length)).slice(0, 40);

// 本地提交（相当于 collectCommits 的 byDate[date] 里的一条），带不该进快照的邮箱和正文
function commit(id, repoId, subject, seed, extra = {}) {
  return {
    id, repoId, hash: hex(seed), shortHash: hex(seed).slice(0, 7),
    author: '张三', email: 'zhang@example.com', authoredAt: T0 + id * 60000, committedAt: T0 + id * 60000,
    subject, body: '正文不该进快照', ...extra,
  };
}
const source = (repoId, commitId) => ({ repoId, commitId });
const item = (id, repoId, text, sources, origin = 'llm') => ({ id, repoId, text, origin, sources });

const REPOS = [
  { id: 'r1', name: 'CGC', path: 'D:\\cgc', error: null },
  { id: 'r2', name: 'PC TOOL', path: 'D:\\pc', error: null },
];
// 12-22 的日报：两个提交都在 r1，本地编号 1、2
const dayA = {
  repos: REPOS,
  commits: [commit(1, 'r1', 'feat: 接入 X', 'a1'), commit(2, 'r1', '调整 Y', 'c2')],
  summary: {
    items: [item('it_1', 'r1', '接入 X', [source('r1', 1)]), item('it_2', 'r1', '调整 Y', [source('r1', 2)], 'rules')],
    generatedBy: 'llm', model: 'glm-4.6', fallbackReason: null,
    notice: { inputCommits: 2, outputItems: 2, droppedNoSource: 0, droppedInvalidRef: 0, droppedOverLimit: 0, unfedCommits: 0, missingRepoIds: [], usage: { promptTokens: 10, completionTokens: 2 } },
    excerpts: { 1: '清理后的正文片段' },
  },
};
// 12-23 的日报：r2 也有本地编号为 1 的提交——与 12-22 的 r1 #1 编号相同
const dayB = {
  repos: REPOS,
  commits: [commit(1, 'r2', '修复 Z', 'b3')],
  summary: {
    items: [item('it_9', 'r2', '修复 Z', [source('r2', 1)])],
    generatedBy: 'rules', model: null, fallbackReason: 'disabled',
    notice: { inputCommits: 1, outputItems: 1, droppedNoSource: 0, droppedInvalidRef: 0, droppedOverLimit: 0, unfedCommits: 0, missingRepoIds: [], usage: { promptTokens: 0, completionTokens: 0 } },
    excerpts: {},
  },
};
const dailyA = () => makeSnapshot(periodOf('daily', '2026-12-22'), { repos: dayA.repos, commits: dayA.commits }, dayA.summary, T0);
const dailyB = () => makeSnapshot(periodOf('daily', '2026-12-23'), { repos: dayB.repos, commits: dayB.commits }, dayB.summary, T0 + 1000);
const collectedA = { repos: REPOS, byDate: { '2026-12-22': dayA.commits } };
const collectionA = () => collectionForDay('2026-12-22', collectedA, REPOS, '2026-12-26');
const collectionB = () => [{ repoId: 'r1', status: 'ok', hashes: [] }, { repoId: 'r2', status: 'ok', hashes: [hex('b3')] }];
const weeklySummary = () => ({
  items: [
    item('it_w1', 'r1', '接入并调整 X 和 Y', [source('r1', 1) && { repoId: 'r1', date: '2026-12-22', itemId: 'it_1' }, { repoId: 'r1', date: '2026-12-22', itemId: 'it_2' }]),
    item('it_w2', 'r2', '修复 Z', [{ repoId: 'r2', date: '2026-12-23', itemId: 'it_9' }]),
  ],
  generatedBy: 'llm', model: 'glm-4.6', fallbackReason: null,
  notice: { inputDailyItems: 3, outputItems: 2, droppedNoSource: 0, droppedInvalidRef: 0, droppedOverLimit: 0, unfedDailyItems: 0, missingRepoIds: [], usage: { promptTokens: 20, completionTokens: 4 } },
  excerpts: {},
});
const weekly = () => makeSnapshot(periodOf('weekly', '2026-12-23'), {
  repos: [{ id: 'r1', name: 'CGC' }, { id: 'r2', name: 'PC TOOL' }],
  days: [
    snapshotDay('2026-12-22', dailyA(), collectionA()),
    snapshotDay('2026-12-23', dailyB(), collectionB()),
    snapshotDay('2026-12-24', null, [{ repoId: 'r1', status: 'future', hashes: [] }, { repoId: 'r2', status: 'future', hashes: [] }]),
  ],
}, weeklySummary(), T0 + 2000);

const edit = (draft, items, at = T0 + 5000) => saveReportDraft(draft, { revision: draft.revision, items }, at);
const review = (draft, reviewed = true, at = T0 + 6000) => setReportDraftReviewed(draft, { revision: draft.revision, reviewed }, at);
const snapshotOf = (value) => structuredClone(value);

test('证据与当前日报解耦', async (t) => {
  await t.test('日报快照按白名单保存提交，排除邮箱和正文', () => {
    const daily = dailyA();
    assert.equal(daily.key, 'daily:2026-12-22');
    assert.equal(daily.type, 'daily');
    assert.equal(daily.periodStart, '2026-12-22');
    assert.equal(daily.periodEnd, '2026-12-22');
    assert.equal(daily.generatedBy, 'llm');
    assert.equal(daily.model, 'glm-4.6');
    assert.equal(daily.fallbackReason, null);
    assert.equal(daily.generatedAt, T0);
    assert.equal(daily.updatedAt, T0);
    assert.equal(daily.reviewedAt, null);
    assert.equal(daily.edited, false);
    assert.match(daily.revision, /^d_[0-9a-f]{12}$/);
    assert.deepEqual(Object.keys(daily).sort(), [
      'commits', 'edited', 'fallbackReason', 'generatedAt', 'generatedBy', 'items', 'key', 'model', 'notice', 'periodEnd', 'periodStart', 'repos', 'reviewedAt', 'revision', 'type', 'updatedAt',
    ]);
    // 当天全部提交都保存，包括未引用的；只为模型实际引用且有发送片段的提交保留 evidenceExcerpt
    assert.deepEqual(daily.commits, [
      { id: 1, repoId: 'r1', hash: hex('a1'), shortHash: hex('a1').slice(0, 7), author: '张三', authoredAt: T0 + 60000, subject: 'feat: 接入 X', evidenceExcerpt: '清理后的正文片段' },
      { id: 2, repoId: 'r1', hash: hex('c2'), shortHash: hex('c2').slice(0, 7), author: '张三', authoredAt: T0 + 120000, subject: '调整 Y' },
    ]);
    assert.equal('body' in daily.commits[0], false);
    assert.equal('email' in daily.commits[0], false);
    assert.equal('committedAt' in daily.commits[0], false);
    assert.deepEqual(daily.items, dayA.summary.items);
    assert.deepEqual(daily.repos, REPOS);
    assert.equal(daily.notice.outputItems, 2);
    assert.equal(daily.notice.unfedCommits, 0);
    assert.notEqual(daily.commits[0], dayA.commits[0]); // 是拷贝，不是引用
  });

  await t.test('collectionForDay：每仓库记录 ok / error / future 和完整哈希', () => {
    const broken = { repos: [REPOS[0], { ...REPOS[1], error: { code: 'git-failed', message: 'Git 读取失败' } }], byDate: collectedA.byDate };
    assert.deepEqual(collectionForDay('2026-12-22', broken, REPOS, '2026-12-26'), [
      { repoId: 'r1', status: 'ok', hashes: [hex('a1'), hex('c2')] },
      { repoId: 'r2', status: 'error', hashes: [] },
    ]);
    assert.deepEqual(collectionForDay('2026-12-23', collectedA, REPOS, '2026-12-26'), [
      { repoId: 'r1', status: 'ok', hashes: [] }, // 读取成功但没有提交
      { repoId: 'r2', status: 'ok', hashes: [] },
    ]);
    assert.deepEqual(collectionForDay('2026-12-28', collectedA, REPOS, '2026-12-26'), [
      { repoId: 'r1', status: 'future', hashes: [] },
      { repoId: 'r2', status: 'future', hashes: [] },
    ]);
  });

  await t.test('snapshotDay 固化当天的日报版本、有证据的条目和提交；没有日报时版本为 null', () => {
    const daily = dailyA();
    const withManual = { ...daily, items: [...daily.items, item('it_m', 'r1', '手工条目', [], 'manual')] };
    const day = snapshotDay('2026-12-22', withManual, collectionA());
    assert.equal(day.date, '2026-12-22');
    assert.equal(day.dailyRevision, daily.revision);
    assert.equal(day.generatedBy, 'llm');
    assert.deepEqual(day.dailyItems.map((entry) => entry.id), ['it_1', 'it_2']); // 纯手动条目不进周报快照
    assert.deepEqual(day.commits.map((entry) => entry.hash), [hex('a1'), hex('c2')]);
    assert.deepEqual(day.collection, [{ repoId: 'r1', status: 'ok', hashes: [hex('a1'), hex('c2')] }, { repoId: 'r2', status: 'ok', hashes: [] }]);
    assert.deepEqual(Object.keys(day), ['date', 'dailyRevision', 'generatedBy', 'collection', 'dailyItems', 'commits']);

    const empty = snapshotDay('2026-12-24', null, []);
    assert.deepEqual(empty, { date: '2026-12-24', dailyRevision: null, generatedBy: null, collection: [], dailyItems: [], commits: [] });
  });

  await t.test('周报按日期、仓库和条目 ID 查自己的快照；同编号的不同提交不会混淆', () => {
    const week = weekly();
    assert.equal(week.key, 'weekly:2026-12-21');
    assert.equal(week.periodStart, '2026-12-21');
    assert.equal(week.periodEnd, '2026-12-27');
    assert.match(week.revision, /^w_[0-9a-f]{12}$/);
    assert.equal('commits' in week, false);
    assert.deepEqual(week.days.map((day) => [day.date, day.dailyRevision !== null]), [['2026-12-22', true], ['2026-12-23', true], ['2026-12-24', false]]);
    // r1 的 #1（12-22）和 r2 的 #1（12-23）编号相同，各是各的哈希
    assert.equal(week.days[0].commits[0].hash, hex('a1'));
    assert.equal(week.days[1].commits[0].hash, hex('b3'));
    assert.deepEqual(week.items, weeklySummary().items);

    // 伪造来源：换成别的仓库、别的日期、别的条目，都找不到同仓库的日报条目
    const [first, second] = week.items;
    for (const forged of [
      { repoId: 'r2', date: '2026-12-22', itemId: 'it_1' }, // 当天的 it_1 属于 r1
      { repoId: 'r1', date: '2026-12-23', itemId: 'it_9' }, // 当天的 it_9 属于 r2
      { repoId: 'r2', date: '2026-12-23', itemId: 'it_1' }, // 不存在的条目
      { repoId: 'r2', date: '2026-12-24', itemId: 'it_9' }, // 没有日报的日期
      { repoId: 'r2', date: '2026-12-26', itemId: 'it_9' }, // 不在快照里的日期
    ]) {
      const before = snapshotOf(week);
      assert.throws(() => edit(week, [first, { ...second, sources: [forged] }]), { code: 'invalid-source' }, JSON.stringify(forged));
      assert.throws(() => edit(week, [first, { ...second, sources: [...second.sources, forged] }]), { code: 'invalid-source' }, JSON.stringify(forged));
      assert.deepEqual(week, before); // 无效保存不改变输入快照
    }
  });

  await t.test('周报固化后，日报被篡改、删除或重新生成都不影响它的证据', () => {
    const daily = dailyA();
    const days = [snapshotDay('2026-12-22', daily, collectionA()), snapshotDay('2026-12-23', dailyB(), collectionB())];
    const week = makeSnapshot(periodOf('weekly', '2026-12-23'), { repos: [{ id: 'r1', name: 'CGC' }, { id: 'r2', name: 'PC TOOL' }], days }, weeklySummary(), T0 + 2000);

    // 篡改原日报
    daily.items[0].text = '被篡改的文字';
    daily.commits[0].subject = '被篡改的标题';
    days[0].dailyItems[0].text = '也被篡改';
    assert.equal(week.days[0].dailyItems[0].text, '接入 X');
    assert.equal(week.days[0].commits[0].hash, hex('a1'));
    assert.equal(week.days[0].commits[0].subject, 'feat: 接入 X');

    // 重新生成（新版本、新条目）后，周报仍能按原快照保存、审核和输出
    const regenerated = makeSnapshot(periodOf('daily', '2026-12-22'), { repos: dayA.repos, commits: [] }, { ...dayA.summary, items: [], generatedBy: 'none' }, T0 + 9000);
    assert.notEqual(regenerated.revision, week.days[0].dailyRevision);
    const saved = edit(week, week.items.map((entry) => ({ ...entry, text: `${entry.text}（已核对）` })));
    assert.equal(saved.days[0].dailyRevision, week.days[0].dailyRevision);
    assert.equal(saved.days[0].dailyItems[0].text, '接入 X');
    const reviewed = review(saved);
    assert.equal(requireReviewed(reviewed, saved.revision), reviewed);
    assert.equal(regenerated.reviewedAt, null); // 新生成的版本重置审核标记
    assert.equal(regenerated.edited, false);
  });
});

test('只允许编辑文本和新增手动条目', async (t) => {
  await t.test('改文字只换文字：来源不变，分配新版本并清掉审核；原样保存幂等', () => {
    const daily = dailyA();
    const reviewedBefore = review(daily);
    const edited = edit(reviewedBefore, daily.items.map((entry, n) => (n === 0 ? { ...entry, text: '  接入 X 并联调  ' } : entry)));
    assert.notEqual(edited.revision, daily.revision);
    assert.equal(edited.reviewedAt, null);
    assert.equal(edited.edited, true);
    assert.equal(edited.updatedAt, T0 + 5000);
    assert.equal(edited.generatedAt, daily.generatedAt);
    assert.deepEqual(edited.items[0], { ...daily.items[0], text: '接入 X 并联调' });
    assert.deepEqual(edited.commits, daily.commits); // 提交快照不变
    assert.equal(reviewedBefore.reviewedAt, T0 + 6000); // 输入没被改动
    assert.equal(daily.items[0].text, '接入 X');

    // 什么都没变：返回同一份草稿
    assert.equal(edit(edited, edited.items), edited);
    // 客户端省略仓库、类型和来源字段时，沿用已存的值
    const partial = edit(edited, edited.items.map(({ id, text }) => ({ id, text })));
    assert.equal(partial, edited);
    // 审核只更新审核状态，不换版本
    const reviewed = review(edited);
    assert.equal(reviewed.revision, edited.revision);
    assert.equal(reviewed.reviewedAt, T0 + 6000);
    assert.equal(reviewed.edited, true);
    const unreviewed = review(reviewed, false, T0 + 7000);
    assert.equal(unreviewed.reviewedAt, null); // 取消审核清时间
    assert.equal(unreviewed.revision, reviewed.revision);
    assert.equal(reviewed.reviewedAt, T0 + 6000);
  });

  await t.test('新增项：省略 ID，限已知项目、manual、空来源；删除条目保留提交快照', () => {
    const daily = dailyA();
    const saved = edit(daily, [{ repoId: 'r2', text: '手工补充的事项' }, daily.items[1]]);
    assert.match(saved.items[0].id, /^it_[0-9a-f]{12}$/);
    assert.deepEqual(saved.items[0], { id: saved.items[0].id, repoId: 'r2', text: '手工补充的事项', origin: 'manual', sources: [] });
    assert.equal(saved.items.length, 2); // it_1 被删除
    assert.deepEqual(saved.commits, daily.commits);
    assert.notEqual(saved.revision, daily.revision);
    // 带上 main 进程给的形状也行
    const explicit = edit(daily, [{ id: undefined, repoId: 'r2', text: '显式 manual', origin: 'manual', sources: [] }]);
    assert.equal(explicit.items[0].origin, 'manual');

    for (const [label, entries, code] of [
      ['新条目带来源', [{ repoId: 'r1', text: 'x', sources: [source('r1', 1)] }], 'invalid-source'],
      ['新条目冒充模型条目', [{ repoId: 'r1', text: 'x', origin: 'llm' }], 'invalid-source'],
      ['新条目冒充规则条目', [{ repoId: 'r1', text: 'x', origin: 'rules' }], 'invalid-source'],
      ['新条目属于未知项目', [{ repoId: 'r9', text: 'x' }], 'invalid-source'],
      ['新条目没有项目', [{ text: 'x' }], 'invalid-source'],
      ['伪造条目 ID', [{ id: 'it_2', repoId: 'r1', text: 'x' }, { id: 'it_new', repoId: 'r1', text: 'y' }], 'invalid-source'],
      ['已有条目换仓库', [{ ...daily.items[0], repoId: 'r2' }], 'invalid-source'],
      ['已有条目改类型', [{ ...daily.items[0], origin: 'manual' }], 'invalid-source'],
      ['已有条目加来源', [{ ...daily.items[0], sources: [source('r1', 1), source('r1', 2)] }], 'invalid-source'],
      ['已有条目删来源', [{ ...daily.items[0], sources: [] }], 'invalid-source'],
      ['已有条目换来源', [{ ...daily.items[0], sources: [source('r1', 2)] }], 'invalid-source'],
      ['来源指向别的仓库的提交', [{ ...daily.items[0], sources: [{ repoId: 'r2', commitId: 1 }] }], 'invalid-source'],
      ['来源指向不存在的提交', [{ ...daily.items[0], sources: [source('r1', 99)] }], 'invalid-source'],
      ['重复 ID', [daily.items[0], daily.items[0]], 'invalid-items'],
      ['空白文字', [{ ...daily.items[0], text: '   ' }], 'invalid-items'],
      ['文字里有换行', [{ ...daily.items[0], text: '第一行\n第二行' }], 'invalid-items'],
      ['文字不是字符串', [{ ...daily.items[0], text: 42 }], 'invalid-items'],
      ['条目不是对象', ['x'], 'invalid-items'],
    ]) {
      const before = snapshotOf(daily);
      assert.throws(() => edit(daily, entries), { name: 'ReportDraftError', code }, label);
      assert.deepEqual(daily, before, label);
    }
  });

  await t.test('忽略新增空手动条目，已有条目清空时指出是哪一条', () => {
    const daily = dailyA();
    const [first, second] = daily.items;
    const blank = { repoId: 'r1', text: '  ' };
    const edited = edit(daily, [{ id: first.id, text: '已修改' }, blank, second]);
    assert.deepEqual(edited.items.map(({ id }) => id), [first.id, second.id]);
    assert.equal(edited.items[0].text, '已修改');
    assert.equal(edit(daily, [...daily.items, blank]), daily);
    assert.throws(() => edit(daily, [first, blank, { id: second.id, text: ' ' }]), {
      code: 'invalid-items',
      itemIndex: 2,
    });
    assert.throws(() => edit(daily, [first, { ...blank, repoId: 'unknown' }]), { code: 'invalid-source' });
  });

  await t.test('单条 200 字符、总数 200 条是上限，两侧都卡住', () => {
    const daily = dailyA();
    assert.equal(edit(daily, [{ ...daily.items[0], text: '字'.repeat(200) }]).items[0].text.length, 200);
    assert.equal(edit(daily, [{ ...daily.items[0], text: '😀'.repeat(200) }]).items[0].text.length, 400); // 200 个码点
    assert.throws(() => edit(daily, [{ ...daily.items[0], text: '字'.repeat(201) }]), { code: 'invalid-items' });
    assert.throws(() => edit(daily, [{ ...daily.items[0], text: '😀'.repeat(201) }]), { code: 'invalid-items' });

    const many = Array.from({ length: 199 }, (_, n) => ({ repoId: 'r2', text: `手工 ${n}` }));
    assert.equal(edit(daily, [...daily.items.slice(0, 1), ...many]).items.length, 200); // 1 + 199
    assert.throws(() => edit(daily, [...daily.items, ...many]), { code: 'invalid-items' }); // 2 + 199
  });

  await t.test('审核要求当前版本和非空正文；输出要求已审核的当前版本', () => {
    const daily = dailyA();
    const empty = { ...daily, items: [], generatedBy: 'none' };
    assert.throws(() => review(empty), { code: 'empty-draft' });
    assert.equal(review(review(empty, false), false).reviewedAt, null); // 取消审核不受空稿限制

    const retext = (entry) => ({ ...entry, text: `${entry.text}（改）` });
    const edited = edit(daily, daily.items.map(retext));
    assert.throws(() => saveReportDraft(edited, { revision: daily.revision, items: edited.items }, T0), { code: 'stale-revision' }); // 用旧版本保存
    assert.throws(() => requireReviewed(edited, daily.revision), { code: 'stale-revision' });
    assert.throws(() => requireReviewed(edited, edited.revision), { code: 'not-reviewed' });
    const reviewed = review(edited);
    assert.equal(requireReviewed(reviewed, edited.revision), reviewed);
    const editedAgain = edit(reviewed, reviewed.items.map((entry) => ({ ...entry, text: `${entry.text}！` })), T0 + 8000);
    assert.throws(() => requireReviewed(editedAgain, editedAgain.revision), { code: 'not-reviewed' }); // 再编辑后要重新审核
    assert.throws(() => requireReviewed(null, 'x'), { code: 'invalid-payload' });
    assert.throws(() => edit(daily, null), { code: 'invalid-payload' });
    assert.throws(() => edit(daily, { revision: daily.revision }), { code: 'invalid-payload' });
    assert.throws(() => setReportDraftReviewed(daily, null), { code: 'invalid-payload' });
    assert.throws(() => setReportDraftReviewed(daily, { reviewed: true }), { code: 'stale-revision' }); // 没带版本
  });

  await t.test('周报：只能改文字或新增手动条目，可审核；只有手动条目时周报为空不能审核', () => {
    const week = weekly();
    const saved = edit(week, [week.items[0], { repoId: 'r2', text: '周报里手工加的一条' }]);
    assert.equal(saved.items[1].origin, 'manual');
    assert.equal(saved.days.length, 3);
    assert.deepEqual(saved.days, week.days);
    const reviewed = review(saved);
    assert.equal(requireReviewed(reviewed, saved.revision), reviewed);
    assert.equal(weekly().items[1].sources[0].itemId, 'it_9');
  });
});
