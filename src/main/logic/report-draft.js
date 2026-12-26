// 报告周期的公共工具：类型归一、周期解析、草稿键与导出文件名。
// 草稿的生成、保存与审核、输出分别见 report-service.js、report-snapshot.js、report-text.js。

import { isDateStr, weekRange } from '../../shared/dates.js';

export const REPORT_TYPES = ['daily', 'weekly'];

export function normalizeReportType(type) {
  return REPORT_TYPES.includes(type) ? type : null;
}

export function resolveReportPeriod(type, date) {
  const validType = normalizeReportType(type);
  if (!validType || !isDateStr(date)) return null;
  if (validType === 'daily') return { type: validType, periodStart: date, periodEnd: date };
  const { start, end } = weekRange(date);
  return { type: validType, periodStart: start, periodEnd: end };
}

export function reportDraftKey(type, periodStart) {
  return `${type}:${periodStart}`;
}

export function reportDraftFileName(draft) {
  if (draft.type === 'weekly') return `周报-${draft.periodStart}-至-${draft.periodEnd}.md`;
  return `日报-${draft.periodStart}.md`;
}

/**
 * 条目的来源里，能在这一天的提交快照里找到同仓库提交的那些（spec §7.4「有依据」）。
 * 这是可追溯性的核心判据：请求映射、规则回退、计数、周报快照和保存校验都用它，不要各写一份。
 */
export function groundedSources(commits, item) {
  const snapshot = new Set((commits || []).map((commit) => `${commit.repoId}\n${commit.id}`));
  return (Array.isArray(item?.sources) ? item.sources : [])
    .filter((source) => source && source.repoId === item.repoId && snapshot.has(`${source.repoId}\n${source.commitId}`));
}
