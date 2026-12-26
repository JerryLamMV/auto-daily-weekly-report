// 报告生成服务：首次打开自动生成、周报逐日补齐日报、同一期的并发去重、迟到写入的冲突检查。
// 纯逻辑：状态经 getState 读取，采集、模型请求、落盘、进度和时钟都由调用方注入。

import { addDays, toDateStr } from '../../shared/dates.js';
import { reportDraftKey, resolveReportPeriod } from './report-draft.js';
import { summarize } from './llm-summary.js';
import { detectChanges } from './report-changes.js';
import { collectionForDay, makeSnapshot, snapshotDay } from './report-snapshot.js';

export class ReportServiceError extends Error {
  constructor(code) {
    super('报告类型或日期不合法');
    this.name = 'ReportServiceError';
    this.code = code;
  }
}

const datesBetween = (start, end) => {
  const out = [];
  for (let date = start; date <= end; date = addDays(date, 1)) out.push(date);
  return out;
};
// 旧结构（没有 items）的草稿视同不存在
const usable = (draft) => Boolean(draft) && typeof draft.revision === 'string' && Array.isArray(draft.items);

/**
 * 读取、生成草稿和检查来源变化。已有草稿的读取无需采集，调用方可另行检查其来源。
 * collect 同 collectCommits；writeDraft(draft) 同步落盘，失败抛错；progress({ key, message, step?, total? }) 报告进度。
 */
export function createReportService({ getState, collect, fetchImpl, writeDraft, progress = () => {}, clock = Date.now }) {
  const inflight = new Map();
  const stored = (key) => {
    const draft = getState()?.reportDrafts?.[key];
    return usable(draft) ? draft : null;
  };

  // 同一期只跑一个任务：后来的调用（包括强制重生成）等待同一个在途 Promise，结束时移除
  function track(key, start) {
    const pending = inflight.get(key);
    if (pending) return pending;
    const task = start().finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
  }

  // 不落盘的空视图：没有仓库，或整期还在未来。不持久化是为了不妨碍之后首次生成。
  const emptyView = (period, emptyReason) => ({
    draft: {
      key: reportDraftKey(period.type, period.periodStart),
      type: period.type,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      generatedBy: 'none',
      model: null,
      fallbackReason: null,
      notice: {},
      repos: [],
      [period.type === 'daily' ? 'commits' : 'days']: [],
      items: [],
      revision: null,
      generatedAt: clock(),
      updatedAt: null,
      reviewedAt: null,
      edited: false,
      emptyReason,
    },
    created: false,
    changes: [],
  });

  // 审核只改变 reviewedAt，因此写入前同时核对正文版本和审核状态。
  function commit(key, draft, base) {
    const current = stored(key);
    if (current?.revision !== base?.revision || current?.reviewedAt !== base?.reviewedAt) {
      progress({ key, message: '草稿在生成期间被修改，已保留当前版本' });
      return { draft: current, created: false, conflict: true, changes: [] };
    }
    writeDraft(draft);
    return { draft, created: true, changes: [] };
  }

  function keepDraftOnCollectionFailure(key, statuses) {
    if (!statuses.length || !statuses.every((repo) => repo.error)) return null;
    const draft = stored(key);
    if (!draft) return null;
    progress({ key, message: '所有仓库都读取失败，已保留原来的草稿，请稍后重试' });
    return { draft, created: false, changes: [], retry: true };
  }

  // 生成一天的日报。collected 由周报流程传入（复用整周的采集结果），直接打开时自己采集。
  async function runDaily(period, { force, collected }) {
    const key = reportDraftKey('daily', period.periodStart);
    const today = toDateStr(new Date(clock())); // 单次操作固定一个本地日期
    const settings = getState().settings || {};
    const repos = settings.reportRepos || [];
    if (!force && period.periodStart > today) return emptyView(period, 'future');
    if (!force && !repos.length) return emptyView(period, 'no-repos');
    const existing = stored(key);
    if (!force && existing) return { draft: existing, created: false, changes: [] };
    const date = period.periodStart;
    const result = collected || await collect(repos, settings.reportAuthors || [], { start: date, end: date });
    const kept = keepDraftOnCollectionFailure(key, result.repos || []);
    if (kept) return kept;
    const commits = result.byDate[date] || [];
    progress({ key, message: '正在总结当天的提交…' });
    const summary = await summarize('daily', { date, repos, commits }, settings.ai, fetchImpl);
    return commit(key, makeSnapshot(period, { repos: result.repos, commits }, summary, clock()), existing);
  }

  async function runWeekly(period, force) {
    const key = reportDraftKey('weekly', period.periodStart);
    const today = toDateStr(new Date(clock())); // 单次操作固定一个本地日期
    const settings = getState().settings || {};
    const repos = settings.reportRepos || [];
    if (period.periodStart > today) return emptyView(period, 'future');
    const existing = stored(key);
    if (!force && !repos.length) return existing ? { draft: existing, created: false, changes: [] } : emptyView(period, 'no-repos');

    // 一次采到 min(今天, 周日)，按天复用分桶结果
    const end = period.periodEnd < today ? period.periodEnd : today;
    const collected = await collect(repos, settings.reportAuthors || [], { start: period.periodStart, end });
    const kept = keepDraftOnCollectionFailure(key, collected.repos || []);
    if (kept) return kept;

    // 项目按保存的仓库 ID 关联：配置里的在前，已从配置移除的历史项目保留快照里的名称
    const names = new Map(repos.map((repo) => [repo.id, repo.name]));
    const snaps = new Map();
    // 固定某一天的证据：日报版本、有依据的条目和提交，以及当天采集状态
    const capture = (date) => {
      const daily = stored(reportDraftKey('daily', date));
      for (const repo of daily?.repos || []) if (!names.has(repo.id)) names.set(repo.id, repo.name);
      snaps.set(date, snapshotDay(date, daily, collectionForDay(date, collected, repos, today)));
    };
    // 生成开始时先固定已有的日报；有提交但缺日报的日期留待补齐
    const missing = [];
    for (const date of datesBetween(period.periodStart, end)) {
      if (stored(reportDraftKey('daily', date)) || !(collected.byDate[date] || []).length) capture(date);
      else missing.push(date);
    }
    let step = 0;
    for (const date of missing) {
      step += 1;
      progress({ key, message: `正在生成 ${date.slice(5)} 的日报（${step}/${missing.length}）`, step, total: missing.length });
      // 走与直接打开日报相同的入口：别的窗口正在生成同一天时复用它的在途任务
      await track(reportDraftKey('daily', date), () => runDaily(resolveReportPeriod('daily', date), { force: false, collected }));
      capture(date); // 补齐的日期拿到结果后立即固定
    }
    for (const date of datesBetween(period.periodStart, period.periodEnd)) if (!snaps.has(date)) capture(date);

    progress({ key, message: '正在汇总本周的日报…' });
    const repoList = [...names].map(([id, name]) => ({ id, name }));
    const days = datesBetween(period.periodStart, period.periodEnd).map((date) => snaps.get(date));
    const summary = await summarize('weekly', { range: { start: period.periodStart, end: period.periodEnd }, repos: repoList, days }, settings.ai, fetchImpl);
    const result = commit(key, makeSnapshot(period, { repos: repoList, days }, summary, clock()), existing);
    if (result.conflict) return result;
    // 返回前复用本次采集算一次差异：周报用到的已有日报可能已落后于本地提交
    return { ...result, changes: detectChanges(result.draft, collected, getState().reportDrafts, today, repos) };
  }

  function normalize(type, date) {
    const period = resolveReportPeriod(type, date);
    if (!period) throw new ReportServiceError('invalid-period');
    return period;
  }
  const run = (period, force) => track(reportDraftKey(period.type, period.periodStart), () => (
    period.type === 'daily' ? runDaily(period, { force, collected: null }) : runWeekly(period, force)
  ));

  return {
    /** 草稿不存在时生成；已有草稿直接返回保存的快照。 */
    async getOrCreateReportDraft(type, date) {
      const period = normalize(type, date);
      const existing = stored(reportDraftKey(period.type, period.periodStart));
      return existing ? { draft: existing, created: false, changes: [], checkChanges: true } : run(period, false);
    },
    async checkSourceChanges(type, date, revision) {
      const period = normalize(type, date);
      const draft = stored(reportDraftKey(period.type, period.periodStart));
      if (!draft || draft.revision !== revision) return [];
      const settings = getState().settings || {};
      const repos = settings.reportRepos || [];
      const today = toDateStr(new Date(clock()));
      if (period.periodStart > today) return [];
      if (!repos.length) return detectChanges(draft, null, getState().reportDrafts, today, repos);
      const end = period.periodEnd;
      const collected = await collect(repos, settings.reportAuthors || [], { start: period.periodStart, end: end < today ? end : today });
      return detectChanges(draft, collected, getState().reportDrafts, today, repos);
    },
    /** 强制重新生成并覆盖。曾编辑或已审核时由界面先确认。 */
    async regenerateReportDraft(type, date) {
      return run(normalize(type, date), true);
    },
  };
}
