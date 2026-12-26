import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReportPeriod } from '../src/main/logic/report-draft.js';
import { reportDraftFileName } from '../src/main/logic/report-draft.js';
import { detectChanges } from '../src/main/logic/report-changes.js';
import { makeSnapshot, snapshotDay } from '../src/main/logic/report-snapshot.js';
import { renderClipboard, renderMarkdown } from '../src/main/logic/report-text.js';

// ---------- 测试样本 ----------

const at = (h, m) => new Date(2026, 11, 22, h, m).getTime();
const hash = (seed) => seed.repeat(40 / seed.length);
const commit = (id, repoId, seed, subject, time) => ({
  id, repoId, hash: hash(seed), shortHash: hash(seed).slice(0, 7), author: '张三', authoredAt: at(...time), subject,
});
const source = (repoId, commitId) => ({ repoId, commitId });
const c1 = commit(1, 'r1', 'abc1234', 'feat: 接入 X', [14, 28]);
const c2 = commit(2, 'r1', 'be00000', 'chore: 调整 Y', [11, 6]);
const c3 = commit(3, 'r2', 'def5678', 'fix: 修复 Y', [9, 5]);
const DAILY = makeSnapshot(resolveReportPeriod('daily', '2026-12-22'), {
  repos: [{ id: 'r1', name: 'A&B <b>', path: 'D:\\a', error: null }, { id: 'r2', name: 'PC TOOL', path: 'D:\\b', error: null }, { id: 'r3', name: '空项目', path: 'D:\\c', error: null }],
  commits: [c1, c2, c3],
}, {
  items: [
    { id: 'it_1', repoId: 'r1', text: '接入 <X>', origin: 'llm', sources: [source('r1', 1), source('r1', 2)] },
    { id: 'it_2', repoId: 'r1', text: '手工事项', origin: 'manual', sources: [] },
    { id: 'it_3', repoId: 'r2', text: '修复 "Y"', origin: 'rules', sources: [source('r2', 3)] },
  ],
  generatedBy: 'llm', model: 'glm-4.6', fallbackReason: null, notice: {}, excerpts: {},
}, at(18, 0));

const tuesday = { ...DAILY, key: 'daily:2026-12-22', items: [{ id: 'it_t', repoId: 'r1', text: '周二接入 X', origin: 'llm', sources: [source('r1', 1)] }] };
const wednesday = makeSnapshot(resolveReportPeriod('daily', '2026-12-23'), {
  repos: [{ id: 'r1', name: 'A&B <b>', path: 'D:\\a', error: null }],
  commits: [commit(1, 'r1', '0f00f00', 'feat: 周三的工作', [10, 0])],
}, {
  items: [{ id: 'it_w', repoId: 'r1', text: '周三改好了', origin: 'rules', sources: [source('r1', 1)] }, { id: 'it_m', repoId: 'r1', text: '周三手工', origin: 'manual', sources: [] }],
  generatedBy: 'rules', model: null, fallbackReason: null, notice: {}, excerpts: {},
}, at(19, 0));
const weekly = () => makeSnapshot(resolveReportPeriod('weekly', '2026-12-23'), {
  repos: [{ id: 'r1', name: 'A&B <b>' }, { id: 'r2', name: 'PC TOOL' }],
  days: [
    { date: '2026-12-21', dailyRevision: null, generatedBy: null, collection: [], dailyItems: [], commits: [] },
    { date: '2026-12-22', dailyRevision: 'd_tue', generatedBy: 'llm', collection: [], dailyItems: [{ ...tuesday.items[0] }], commits: [{ ...c1 }] },
    { date: '2026-12-23', dailyRevision: 'd_wed', generatedBy: 'rules', collection: [], dailyItems: wednesday.items.map((entry) => ({ ...entry })), commits: wednesday.commits.map((entry) => ({ ...entry })) },
  ],
}, {
  items: [
    { id: 'it_w1', repoId: 'r1', text: '接入 X 并完成周三的工作', origin: 'llm', sources: [{ repoId: 'r1', date: '2026-12-22', itemId: 'it_t' }, { repoId: 'r1', date: '2026-12-23', itemId: 'it_w' }] },
    { id: 'it_w2', repoId: 'r1', text: '周报手工', origin: 'manual', sources: [] },
  ],
  generatedBy: 'llm', model: 'glm-4.6', fallbackReason: null, notice: {}, excerpts: {},
}, at(20, 0));

test('旧周报按原快照导出', async (t) => {
  await t.test('复制正文：项目名加编号列表，不含标题行和来源标记，仓库之间空一行', () => {
    const single = { ...DAILY, repos: [{ id: 'r1', name: 'A&B' }], items: [DAILY.items[0]] };
    assert.deepEqual(renderClipboard(single), {
      text: 'A&B\n1. 接入 <X>', html: '<h3>A&amp;B</h3><ol><li>接入 &lt;X&gt;</li></ol>',
    });
    // HTML 逐字段转义；空项目跳过；纯文本每组重新编号
    assert.deepEqual(renderClipboard(DAILY), {
      text: 'A&B <b>\n1. 接入 <X>\n2. 手工事项\n\nPC TOOL\n1. 修复 "Y"',
      html: '<h3>A&amp;B &lt;b&gt;</h3><ol><li>接入 &lt;X&gt;</li><li>手工事项</li></ol><p><br></p><h3>PC TOOL</h3><ol><li>修复 &quot;Y&quot;</li></ol>',
    });
    assert.deepEqual(renderClipboard({ ...DAILY, items: [] }), { text: '', html: '' });
  });

  await t.test('导出 Markdown：标题、三级项目名、编号列表和来源附录；手工项单独标注', () => {
    assert.equal(renderMarkdown(DAILY), [
      '# 日报 · 2026-12-22',
      '',
      '### A&B <b>',
      '',
      '1. 接入 <X>',
      '2. 手工事项',
      '',
      '### PC TOOL',
      '',
      '1. 修复 "Y"',
      '',
      '## 来源',
      '',
      '### A&B <b>',
      '',
      '1. 接入 <X>',
      '   - 11:06 `be00000` chore: 调整 Y',
      '   - 14:28 `abc1234` feat: 接入 X',
      '2. 手工事项',
      '   - 手动添加 · 无提交来源',
      '',
      '### PC TOOL',
      '',
      '1. 修复 "Y"',
      '   - 09:05 `def5678` fix: 修复 Y',
    ].join('\n'));
  });

  await t.test('周报导出：先列日报日期和原文，再列提交；文件名跨年', () => {
    const week = weekly();
    assert.equal(reportDraftFileName(week), '周报-2026-12-21-至-2026-12-27.md');
    assert.equal(reportDraftFileName(DAILY), '日报-2026-12-22.md');
    const crossYear = { ...week, type: 'weekly', periodStart: '2026-12-28', periodEnd: '2027-01-03' };
    assert.equal(reportDraftFileName(crossYear), '周报-2026-12-28-至-2027-01-03.md');
    assert.equal(renderMarkdown(crossYear).split('\n')[0], '# 周报 · 2026-12-28 至 2027-01-03');
    assert.equal(renderMarkdown(week), [
      '# 周报 · 2026-12-21 至 2026-12-27',
      '',
      '### A&B <b>',
      '',
      '1. 接入 X 并完成周三的工作',
      '2. 周报手工',
      '',
      '## 来源',
      '',
      '### A&B <b>',
      '',
      '1. 接入 X 并完成周三的工作',
      '   - 2026-12-22 日报：周二接入 X',
      '     - 14:28 `abc1234` feat: 接入 X',
      '   - 2026-12-23 日报：周三改好了',
      '     - 10:00 `0f00f00` feat: 周三的工作',
      '2. 周报手工',
      '   - 手动添加 · 无提交来源',
    ].join('\n'));
    assert.deepEqual(renderClipboard(week), {
      text: 'A&B <b>\n1. 接入 X 并完成周三的工作\n2. 周报手工',
      html: '<h3>A&amp;B &lt;b&gt;</h3><ol><li>接入 X 并完成周三的工作</li><li>周报手工</li></ol>',
    });
  });

  await t.test('原日报被删除、修改或重新生成后，已审核的周报仍按原快照导出；变更检测不改内容', () => {
    const week = weekly();
    const beforeDailyRemoval = renderMarkdown(week);
    const beforeClipboard = renderClipboard(week);
    const drafts = { 'daily:2026-12-22': tuesday, 'daily:2026-12-23': wednesday };
    // 周报生成后，来源日报被删除、重新生成
    const changed = detectChanges(week, { repos: [], byDate: {} }, { 'daily:2026-12-23': { ...wednesday, revision: 'd_new', items: [] } }, '2026-12-26');
    assert.ok(changed.some((c) => c.kind === 'daily-revision'));
    assert.equal(renderMarkdown(week), beforeDailyRemoval);
    assert.deepEqual(renderClipboard(week), beforeClipboard);
    assert.deepEqual(week.days[2].dailyItems.map((entry) => entry.text), ['周三改好了', '周三手工']);
    assert.equal(week.days[2].commits[0].shortHash, '0f00f00');
    void drafts;
  });
});
