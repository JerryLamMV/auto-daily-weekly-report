// 日报 Markdown 生成：已核对的一天按核对快照生成；未核对时生成带“草稿”标记的版本。

import { addDays, formatDateTime } from '../../shared/dates.js';
import { ACTION_LABELS, STATUS_LABELS } from '../store.js';
import { buildDayView } from './view.js';

function pushDetail(lines, label, value) {
  if (value) lines.push(`  - ${label}：${value}`);
}

function pushUnfinishedItem(lines, item, date) {
  lines.push(`- ${item.title}`);
  lines.push(`  - 状态：${STATUS_LABELS[item.status] || item.status}`);
  pushDetail(lines, '原因', item.reason);
  pushDetail(lines, '下一步', item.nextStep);
  if (item.followUpDate) {
    let suffix = '';
    if (item.followUpDate === addDays(date, 1)) suffix = '（明天）';
    else if (item.followUpDate === date) suffix = '（今天）';
    lines.push(`  - 计划日期：${item.followUpDate}${suffix}`);
  }
  const actionLabel = ACTION_LABELS[item.action];
  if (item.fromReview && actionLabel && item.action !== 'done' && item.action !== 'cancel') {
    lines.push(`  - 安排：${actionLabel}`);
  }
  for (const ev of item.evidence || []) lines.push(`  - 依据：${ev}`);
}

export function buildReportMarkdown(state, date, now = Date.now()) {
  const view = buildDayView(state, date);
  const lines = [];
  lines.push(`# 日报 · ${date}`, '');
  if (!view.confirmed) {
    lines.push('> 草稿：尚未完成收工核对，以下状态来自当前记录，待你确认。', '');
  }

  lines.push('## 今日完成', '');
  if (view.done.length === 0) lines.push('- （无）');
  for (const item of view.done) {
    lines.push(`- ${item.title}`);
    const ev = item.evidence || [];
    if (ev.length) {
      for (const e of ev) lines.push(`  - 依据：${e}`);
    } else {
      lines.push(`  - 依据：${item.fromReview ? '收工核对确认' : '手动标记为已完成'}`);
    }
  }

  lines.push('', '## 未完成', '');
  if (view.unfinished.length === 0) lines.push('- （无）');
  for (const item of view.unfinished) pushUnfinishedItem(lines, item, date);

  if (view.snoozed.length) {
    lines.push('', '## 暂缓', '');
    for (const item of view.snoozed) pushUnfinishedItem(lines, item, date);
  }
  if (view.cancelled.length) {
    lines.push('', '## 取消', '');
    for (const item of view.cancelled) lines.push(`- ${item.title}`);
  }

  const unfinished = view.unfinished;
  const tomorrow = addDays(date, 1);
  const tomorrowItems = unfinished.filter((i) => i.followUpDate === tomorrow);
  const laterItems = unfinished.filter((i) => i.followUpDate && i.followUpDate > tomorrow);
  const unscheduled = unfinished.filter((i) => !i.followUpDate || i.followUpDate <= date);

  lines.push('', '## 明日计划', '');
  if (tomorrowItems.length === 0) lines.push('- （无）');
  for (const item of tomorrowItems) {
    const tag = item.carriedFrom || item.action === 'defer' ? '（顺延）' : '';
    lines.push(`- ${item.title}${tag}`);
  }
  if (laterItems.length) {
    lines.push('', '## 后续计划', '');
    const byDate = new Map();
    for (const item of laterItems) {
      if (!byDate.has(item.followUpDate)) byDate.set(item.followUpDate, []);
      byDate.get(item.followUpDate).push(item);
    }
    for (const [d, items] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`### ${d}`);
      for (const item of items) lines.push(`- ${item.title}`);
    }
  }
  if (unscheduled.length) {
    lines.push('', '## 待安排', '');
    for (const item of unscheduled) lines.push(`- ${item.title}（未设置下一步日期）`);
  }

  lines.push('', `> 生成时间：${formatDateTime(now)}`);
  return lines.join('\n');
}

/** 把最新生成的日报写入缓存（reports[date]），用于展示与导出 */
export function regenerateReport(state, date, now = Date.now()) {
  const markdown = buildReportMarkdown(state, date, now);
  state.reports[date] = {
    markdown,
    generatedAt: now,
    confirmed: Boolean(state.reviews[date]),
  };
  return state.reports[date];
}
