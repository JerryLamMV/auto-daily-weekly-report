// 报告快照与编辑、审核规则（spec §7.5、§7.6）：草稿的结构、生成时固化的证据、按条目保存、审核标记。
// 纯转换：都返回新对象，不修改传入的草稿；不合法时抛出带固定 code 的 ReportDraftError。

import { randomUUID } from 'node:crypto';
import { groundedSources, reportDraftKey } from './report-draft.js';
import { clip } from './report-input.js';

export const ITEM_TEXT_MAX = 200; // 单条文字的码点上限
export const ITEMS_MAX = 200; // 每份草稿的条目上限
const EXCERPT_MAX = 500;

const MESSAGES = {
  'invalid-payload': '保存内容不合法',
  'stale-revision': '草稿已更新，请重新载入',
  'invalid-source': '条目的来源不合法',
  'invalid-items': '条目不合法',
  'empty-draft': '空草稿不能标记为已审核',
  'not-reviewed': '请先保存并标记为已审核',
  'save-failed': '保存失败，请重试',
};

export class ReportDraftError extends Error {
  constructor(code, itemIndex, message = MESSAGES[code]) {
    super(message);
    this.name = 'ReportDraftError';
    this.code = code;
    if (itemIndex !== undefined) this.itemIndex = itemIndex;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const randomHex = () => randomUUID().replace(/-/g, '').slice(0, 12);
const newRevision = (type) => `${type === 'weekly' ? 'w' : 'd'}_${randomHex()}`;
const newItemId = () => `it_${randomHex()}`;
const pick = (object, keys) => Object.fromEntries(keys.filter((key) => object[key] !== undefined).map((key) => [key, object[key]]));
const copySource = (source) => ({ ...source });
const copyItem = (item) => ({ ...item, sources: item.sources.map(copySource) });
const lengthOf = (text) => Array.from(text).length;

// 周报来源 { repoId, date, itemId } → 周报自身快照里同仓库的日报条目，且该条目至少有一个同仓库的提交快照
function dailyItemFor(draft, source) {
  const day = (draft.days || []).find((entry) => entry.date === source?.date);
  const item = day?.dailyItems.find((entry) => entry.id === source.itemId);
  if (!item || item.repoId !== source.repoId) return null;
  return groundedSources(day.commits, item).length ? item : null;
}

// 一个来源能否在草稿自己的快照里找到同仓库的依据
function resolves(draft, source, repoId) {
  if (!isObject(source) || source.repoId !== repoId) return false;
  return draft.type === 'daily'
    ? groundedSources(draft.commits, { repoId, sources: [source] }).length > 0
    : Boolean(dailyItemFor(draft, source));
}

// 已存条目必须自洽：属于草稿里的项目；手动条目没有来源，自动条目至少有一个能追溯的同仓库来源
function assertItemGrounded(draft, item) {
  if (!draft.repos.some((repo) => repo.id === item.repoId)) throw new ReportDraftError('invalid-source');
  if (item.origin === 'manual') {
    if (item.sources.length) throw new ReportDraftError('invalid-source');
    return;
  }
  if (!item.sources.length || !item.sources.every((source) => resolves(draft, source, item.repoId))) throw new ReportDraftError('invalid-source');
}

// 文字：去首尾空白后 1–200 个码点，不能有换行
function itemText(value, index) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new ReportDraftError('invalid-items', index, '请填写条目文字');
  if (lengthOf(text) > ITEM_TEXT_MAX || /[\r\n]/.test(text)) {
    throw new ReportDraftError('invalid-items', index, `条目文字不能超过 ${ITEM_TEXT_MAX} 字或包含换行`);
  }
  return text;
}

const sameSource = (a, b) => a?.repoId === b.repoId && a?.commitId === b.commitId && a?.date === b.date && a?.itemId === b.itemId;
const sameSourceList = (client, stored) => Array.isArray(client) && client.length === stored.length
  && stored.every((source) => client.filter((candidate) => sameSource(candidate, source)).length === 1);
const sameItems = (a, b) => a.length === b.length && a.every((item, index) => {
  const other = b[index];
  return item.id === other.id && item.repoId === other.repoId && item.text === other.text
    && item.origin === other.origin && sameSourceList(item.sources, other.sources);
});

const checkRevision = (draft, revision) => {
  if (typeof revision !== 'string' || revision !== draft.revision) throw new ReportDraftError('stale-revision');
};

/** 某天的采集结果：每个仓库记 ok（附完整哈希）、error 或 future。collected 是 collectCommits 的整期结果。 */
export function collectionForDay(date, collected, repos, today) {
  const statuses = new Map((collected?.repos || []).map((repo) => [repo.id, repo]));
  return (repos || []).map((repo) => {
    if (today !== undefined && date > today) return { repoId: repo.id, status: 'future', hashes: [] };
    const status = statuses.get(repo.id);
    if (!status || status.error) return { repoId: repo.id, status: 'error', hashes: [] };
    const hashes = ((collected.byDate || {})[date] || []).filter((commit) => commit.repoId === repo.id).map((commit) => commit.hash);
    return { repoId: repo.id, status: 'ok', hashes };
  });
}

/** 固化某天进周报的证据：日报版本、有提交依据的条目、提交快照和当天采集状态。没有日报时版本为 null。 */
export function snapshotDay(date, daily, collection) {
  const grounded = (item) => groundedSources(daily.commits, item).length > 0;
  return {
    date,
    dailyRevision: daily ? daily.revision : null,
    generatedBy: daily ? daily.generatedBy : null,
    collection: (collection || []).map((entry) => ({ repoId: entry.repoId, status: entry.status, hashes: [...(entry.hashes || [])] })),
    dailyItems: daily ? daily.items.filter(grounded).map(copyItem) : [],
    commits: daily ? daily.commits.map((commit) => ({ ...commit })) : [],
  };
}

/**
 * 生成一份草稿快照。period 取 resolveReportPeriod(type, date)，summary 取 summarize()。
 * 日报的 source 是 { repos, commits }（repos 为 collectCommits.repos，commits 为 byDate[date]）；
 * 周报的 source 是 { repos, days }（days 为 snapshotDay 的结果）。条目的来源在创建快照时再按快照本身验证一次，
 * 没有有效来源的自动条目不进快照。
 */
export function makeSnapshot(period, source, summary, now) {
  if (!period || !isObject(summary)) throw new ReportDraftError('invalid-payload');
  const daily = period.type === 'daily';
  const draft = {
    key: reportDraftKey(period.type, period.periodStart),
    type: period.type,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    revision: newRevision(period.type),
    generatedAt: now,
    updatedAt: now,
    reviewedAt: null,
    edited: false,
    generatedBy: summary.generatedBy,
    model: summary.model ?? null,
    fallbackReason: summary.fallbackReason ?? null,
    repos: (source.repos || []).map((repo) => pick(repo, daily ? ['id', 'name', 'path', 'error'] : ['id', 'name'])),
  };
  if (daily) {
    // 当天全部提交（含未发送、未引用的）按白名单保存；只为带发送片段的提交留 evidenceExcerpt
    draft.commits = (source.commits || []).map((commit) => {
      const snapshot = pick(commit, ['id', 'repoId', 'hash', 'shortHash', 'author', 'authoredAt', 'subject']);
      const excerpt = summary.excerpts?.[commit.id];
      return excerpt ? { ...snapshot, evidenceExcerpt: clip(String(excerpt), EXCERPT_MAX) } : snapshot;
    });
  } else {
    draft.days = (source.days || []).map((day) => ({
      ...day,
      collection: day.collection.map((entry) => ({ ...entry, hashes: [...entry.hashes] })),
      dailyItems: day.dailyItems.map(copyItem),
      commits: day.commits.map((commit) => ({ ...commit })),
    }));
  }
  draft.items = (summary.items || [])
    .filter((item) => isObject(item) && draft.repos.some((repo) => repo.id === item.repoId))
    .map((item) => {
      const sources = (Array.isArray(item.sources) ? item.sources : []).filter((source) => resolves(draft, source, item.repoId));
      if (item.origin !== 'manual' && sources.length === 0) return null;
      return { id: item.id || newItemId(), repoId: item.repoId, text: item.text, origin: item.origin, sources: sources.map(copySource) };
    })
    .filter(Boolean);
  draft.notice = { ...(summary.notice || {}), outputItems: draft.items.length };
  return draft;
}

/**
 * 按条目保存整份 items（spec §7.6）。已有条目只接受改文字——仓库、类型和引用以已存的为准，客户端改了就拒绝；
 * 新增条目省略 ID，只能是已知项目里的手动条目。实际有变化才分配新版本并清掉审核；原样保存返回同一份草稿。
 */
export function saveReportDraft(draft, payload, now) {
  if (!isObject(draft) || !isObject(payload) || !Array.isArray(payload.items)) throw new ReportDraftError('invalid-payload');
  checkRevision(draft, payload.revision);
  if (payload.items.length > ITEMS_MAX) throw new ReportDraftError('invalid-items', undefined, `草稿最多可保存 ${ITEMS_MAX} 条`);
  const stored = new Map(draft.items.map((item) => [item.id, item]));
  const knownRepos = new Set(draft.repos.map((repo) => repo.id));
  const seen = new Set();

  const items = [];
  for (const [index, entry] of payload.items.entries()) {
    if (!isObject(entry)) throw new ReportDraftError('invalid-items', index);
    const existing = entry.id != null && entry.id !== '' ? stored.get(entry.id) : null;
    if (existing) {
      if (seen.has(existing.id)) throw new ReportDraftError('invalid-items', index);
      seen.add(existing.id);
      const changed = (entry.repoId !== undefined && entry.repoId !== existing.repoId)
        || (entry.origin !== undefined && entry.origin !== existing.origin)
        || (entry.sources !== undefined && !sameSourceList(entry.sources, existing.sources));
      if (changed) throw new ReportDraftError('invalid-source', index);
      items.push({ ...existing, text: itemText(entry.text, index) });
      continue;
    }
    if (entry.id != null && entry.id !== '') throw new ReportDraftError('invalid-source', index); // 不认识的条目 ID
    const manual = (entry.origin === undefined || entry.origin === 'manual') && (entry.sources === undefined || (Array.isArray(entry.sources) && entry.sources.length === 0));
    if (!knownRepos.has(entry.repoId) || !manual) throw new ReportDraftError('invalid-source', index);
    if (typeof entry.text === 'string' && !entry.text.trim()) continue;
    items.push({ id: newItemId(), repoId: entry.repoId, text: itemText(entry.text, index), origin: 'manual', sources: [] });
  }
  for (const item of items) assertItemGrounded(draft, item);
  if (sameItems(items, draft.items)) return draft;
  return { ...draft, items, revision: newRevision(draft.type), updatedAt: now, edited: true, reviewedAt: null };
}

/** 标记或取消已审核：只更新审核状态，不换版本。要求当前版本；标记时草稿不能为空。 */
export function setReportDraftReviewed(draft, payload, now) {
  if (!isObject(draft) || !isObject(payload)) throw new ReportDraftError('invalid-payload');
  checkRevision(draft, payload.revision);
  if (payload.reviewed) {
    if (!draft.items.length) throw new ReportDraftError('empty-draft');
    for (const item of draft.items) assertItemGrounded(draft, item);
  }
  return { ...draft, reviewedAt: payload.reviewed ? now : null };
}

/** 输出前的核验：必须是指定版本的、已审核的草稿。返回这份草稿本身。 */
export function requireReviewed(draft, revision) {
  if (!isObject(draft)) throw new ReportDraftError('invalid-payload');
  checkRevision(draft, revision);
  if (!draft.reviewedAt) throw new ReportDraftError('not-reviewed');
  return draft;
}
