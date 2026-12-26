// 半自动日报 / 周报草稿：本地规则汇总任务、核对快照、手动补记与窗口活动。
// 草稿只保存在 reportDrafts 中，不写回任务状态，也不会自动对外提交。

import { addDays, formatClock, formatMinutes, isDateStr, toDateStr, weekRange } from '../../shared/dates.js';
import { STATUS_LABELS } from '../store.js';
import { listActivities } from './activity.js';
import { extractTokens, matchScore, matchTokens } from './keywords.js';
import { buildDayView } from './view.js';

export const REPORT_TYPES = ['daily', 'weekly'];
export const MAX_REPORT_MARKDOWN = 50000;

const ACTIVITY_TITLE_SUFFIXES = [
  ' - Visual Studio Code',
  ' - Google Chrome',
  ' - Microsoft Edge',
  ' - Mozilla Firefox',
  ' - 微信',
];
const GENERIC_ACTIVITY_TITLES = new Set(['微信', '新标签页', '首页', '无标题', '桌面']);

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

function cleanTitle(title) {
  let text = String(title || '').trim();
  for (const suffix of ACTIVITY_TITLE_SUFFIXES) {
    if (text.toLowerCase().endsWith(suffix.toLowerCase())) {
      text = text.slice(0, -suffix.length).trim();
      break;
    }
  }
  return text.replace(/\s+/g, ' ').slice(0, 100) || '（无标题窗口）';
}

function datesInRange(start, end) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

function capturesInRange(state, start, end) {
  return state.captures
    .filter((c) => {
      const d = toDateStr(c.ts);
      return d >= start && d <= end;
    })
    .slice()
    .sort((a, b) => a.ts - b.ts);
}

function taskMap(state) {
  return new Map(state.tasks.map((t) => [t.id, t]));
}

function inlineCapture(text) {
  const compact = String(text || '').replace(/\s*\n\s*/g, '；').replace(/[ \t]+/g, ' ').trim();
  return compact.length > 300 ? `${compact.slice(0, 300)}…` : compact;
}

function latestTaskCapture(state, date, taskId, kind = null) {
  const matches = state.captures.filter((c) => {
    if (c.taskId !== taskId || toDateStr(c.ts) !== date) return false;
    return kind ? c.kind === kind : true;
  });
  return matches.length ? matches[matches.length - 1] : null;
}

function appendItemDetail(parts, item, { includeDate = true } = {}) {
  if (item.reason) parts.push(`原因：${item.reason}`);
  if (item.nextStep) parts.push(`下一步：${item.nextStep}`);
  if (includeDate && item.followUpDate) parts.push(`计划日期：${item.followUpDate}`);
  if (item.status && item.status !== 'in_progress' && item.status !== 'done') {
    parts.push(`状态：${STATUS_LABELS[item.status] || item.status}`);
  }
  return parts.length ? `（${parts.join('；')}）` : '';
}

function collectActivities(state, start, end, includedTaskTitles) {
  const groups = new Map();
  let totalSec = 0;
  for (const date of datesInRange(start, end)) {
    for (const seg of listActivities(state, date)) {
      const sec = Math.max(0, Math.round((seg.end - seg.start) / 1000));
      totalSec += sec;
      const title = cleanTitle(seg.title);
      const key = `${seg.app}::${title}`;
      const entry = groups.get(key) || { app: seg.app, title, sec: 0 };
      entry.sec += sec;
      groups.set(key, entry);
    }
  }

  const tokensByTask = includedTaskTitles.map((title) => extractTokens(title));
  const unmatched = [];
  for (const entry of groups.values()) {
    const related = tokensByTask.some((tokens) => matchScore(matchTokens(tokens, entry.title)) >= 4);
    if (!related) unmatched.push(entry);
  }
  const all = [...groups.values()].sort((a, b) => b.sec - a.sec);
  unmatched.sort((a, b) => b.sec - a.sec);
  return { all, unmatched, totalSec };
}

export function buildReportDraftSources(state, type, date, now = Date.now()) {
  const period = resolveReportPeriod(type, date);
  if (!period) return null;
  const today = toDateStr(new Date(now));
  const effectiveEnd = period.periodEnd < today ? period.periodEnd : today;
  const days = period.periodStart <= effectiveEnd ? datesInRange(period.periodStart, effectiveEnd) : [];
  const taskById = taskMap(state);
  const periodCaptures = capturesInRange(state, period.periodStart, period.periodEnd);

  const taskTitles = new Set();
  for (const t of state.tasks) {
    if (t.plannedDate && t.plannedDate >= period.periodStart && t.plannedDate <= period.periodEnd) taskTitles.add(t.title);
  }
  for (const c of periodCaptures) {
    const task = c.taskId ? taskById.get(c.taskId) : null;
    if (task) taskTitles.add(task.title);
  }

  const activity = collectActivities(state, period.periodStart, period.periodEnd, [...taskTitles]);
  const reviewedDays = days.filter((d) => Boolean(state.reviews[d])).length;
  return {
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    effectiveEnd,
    elapsedDays: days.length,
    reviewedDays,
    totalActivitySec: activity.totalSec,
    topActivities: activity.all.filter((a) => a.sec >= 60).slice(0, 12),
    captures: periodCaptures.slice(-60).reverse().map((c) => {
      const task = c.taskId ? taskById.get(c.taskId) : null;
      return {
        id: c.id,
        date: toDateStr(c.ts),
        clock: formatClock(c.ts),
        kind: c.kind === 'done' ? 'done' : 'note',
        text: c.text,
        taskTitle: task ? task.title : '',
        linked: Boolean(c.taskId),
      };
    }),
  };
}

function buildDailyMarkdown(state, date) {
  const view = buildDayView(state, date);
  const tomorrow = addDays(date, 1);
  const lines = [`# 日报 · ${date}`, ''];

  lines.push('## 今日完成', '');
  if (!view.done.length) lines.push('- 暂无已确认完成事项');
  for (const item of view.done) {
    const doneCapture = latestTaskCapture(state, date, item.id, 'done');
    lines.push(`- ${item.title}${doneCapture ? `：${inlineCapture(doneCapture.text)}` : ''}`);
  }

  const progress = view.unfinished.filter((i) => i.status !== 'blocked');
  const risks = [...view.unfinished.filter((i) => i.status === 'blocked'), ...view.snoozed];
  lines.push('', '## 今日进展', '');
  if (!progress.length) lines.push('- 暂无进行中的事项');
  for (const item of progress) {
    const note = latestTaskCapture(state, date, item.id, 'note');
    const detail = [];
    if (item.status === 'not_started') detail.push('状态：未开始');
    if (item.nextStep) detail.push(`下一步：${item.nextStep}`);
    lines.push(`- ${item.title}${note ? `：${inlineCapture(note.text)}` : ''}${detail.length ? `（${detail.join('；')}）` : ''}`);
  }

  lines.push('', '## 问题与风险', '');
  if (!risks.length) lines.push('- 暂无');
  for (const item of risks) {
    const parts = [];
    if (item.reason) parts.push(`原因：${item.reason}`);
    if (item.nextStep) parts.push(`下一步：${item.nextStep}`);
    lines.push(`- ${item.title}${parts.length ? `（${parts.join('；')}）` : ''}`);
  }

  const plannedTomorrow = state.tasks
    .filter((t) => t.plannedDate === tomorrow && t.status !== 'done' && t.status !== 'cancelled')
    .map((t) => ({ id: t.id, title: t.title, nextStep: t.nextStep || '', followUpDate: t.followUpDate || null }));
  const tomorrowMap = new Map(plannedTomorrow.map((t) => [t.id, t]));
  for (const item of view.unfinished) {
    if (item.followUpDate === tomorrow) tomorrowMap.set(item.id, item);
  }
  lines.push('', '## 明日计划', '');
  if (!tomorrowMap.size) lines.push('- 待安排');
  for (const item of tomorrowMap.values()) {
    lines.push(`- ${item.title}${item.nextStep ? `：${item.nextStep}` : ''}`);
  }

  const includedIds = new Set([
    ...view.done, ...view.unfinished, ...view.snoozed, ...view.cancelled,
  ].map((i) => i.id));
  const standaloneCaptures = capturesInRange(state, date, date)
    .filter((c) => !c.taskId || !includedIds.has(c.taskId));
  const activity = collectActivities(state, date, date, view.done.concat(view.unfinished, view.snoozed).map((i) => i.title));
  const notableActivities = activity.unmatched.filter((a) => a.sec >= 15 * 60 && !GENERIC_ACTIVITY_TITLES.has(a.title)).slice(0, 4);
  if (standaloneCaptures.length || notableActivities.length) {
    lines.push('', '## 其他工作', '');
    for (const c of standaloneCaptures.slice(0, 12)) lines.push(`- ${inlineCapture(c.text)}`);
    for (const a of notableActivities) lines.push(`- ${a.title}（${a.app}，约 ${formatMinutes(a.sec)}）`);
  }

  return lines.join('\n');
}

function buildWeeklyMarkdown(state, periodStart, periodEnd, now) {
  const today = toDateStr(new Date(now));
  const effectiveEnd = periodEnd < today ? periodEnd : today;
  const days = periodStart <= effectiveEnd ? datesInRange(periodStart, effectiveEnd) : [];
  const latestByTask = new Map();

  for (const date of days) {
    const view = buildDayView(state, date);
    const groups = [
      ['done', view.done],
      ['progress', view.unfinished.filter((i) => i.status !== 'blocked')],
      ['risk', view.unfinished.filter((i) => i.status === 'blocked').concat(view.snoozed)],
      ['cancelled', view.cancelled],
    ];
    for (const [kind, items] of groups) {
      for (const item of items) latestByTask.set(item.id, { kind, item, date });
    }
  }

  const done = [];
  const progress = [];
  const risks = [];
  for (const entry of latestByTask.values()) {
    if (entry.kind === 'done') done.push(entry);
    else if (entry.kind === 'progress') progress.push(entry);
    else if (entry.kind === 'risk') risks.push(entry);
  }

  const lines = [`# 周报 · ${periodStart} 至 ${periodEnd}`, ''];
  lines.push('## 本周完成', '');
  if (!done.length) lines.push('- 暂无已确认完成事项');
  for (const { item, date } of done) {
    const doneCapture = latestTaskCapture(state, date, item.id, 'done');
    lines.push(`- ${item.title}${doneCapture ? `：${inlineCapture(doneCapture.text)}` : ''}`);
  }

  lines.push('', '## 重点推进与进行中', '');
  if (!progress.length) lines.push('- 暂无进行中的事项');
  for (const { item } of progress) {
    const weekNotes = state.captures
      .filter((c) => c.taskId === item.id && c.kind === 'note')
      .filter((c) => {
        const d = toDateStr(c.ts);
        return d >= periodStart && d <= periodEnd;
      })
      .sort((a, b) => b.ts - a.ts);
    const note = weekNotes[0] ? inlineCapture(weekNotes[0].text) : '';
    lines.push(`- ${item.title}${note ? `：${note}` : ''}${appendItemDetail([], item, { includeDate: false })}`);
  }

  lines.push('', '## 问题与风险', '');
  if (!risks.length) lines.push('- 暂无');
  for (const { item } of risks) {
    lines.push(`- ${item.title}${appendItemDetail([], item)}`);
  }

  const nextWeekStart = addDays(periodStart, 7);
  const nextWeekEnd = addDays(periodStart, 13);
  const nextWeekMap = new Map();
  for (const t of state.tasks) {
    if (t.plannedDate && t.plannedDate >= nextWeekStart && t.plannedDate <= nextWeekEnd && t.status !== 'done' && t.status !== 'cancelled') {
      nextWeekMap.set(t.id, t);
    }
  }
  for (const { item } of [...progress, ...risks]) {
    if (item.followUpDate && item.followUpDate >= nextWeekStart && item.followUpDate <= nextWeekEnd) {
      nextWeekMap.set(item.id, item);
    }
  }
  lines.push('', '## 下周计划', '');
  if (!nextWeekMap.size) lines.push('- 待安排');
  for (const item of nextWeekMap.values()) {
    lines.push(`- ${item.title}${item.nextStep ? `：${item.nextStep}` : ''}`);
  }

  const includedIds = new Set(latestByTask.keys());
  const standaloneCaptures = capturesInRange(state, periodStart, periodEnd)
    .filter((c) => !c.taskId || !includedIds.has(c.taskId));
  const activity = collectActivities(state, periodStart, periodEnd, [...latestByTask.values()].map((e) => e.item.title));
  const notableActivities = activity.unmatched
    .filter((a) => a.sec >= 45 * 60 && !GENERIC_ACTIVITY_TITLES.has(a.title))
    .slice(0, 5);
  if (standaloneCaptures.length || notableActivities.length) {
    lines.push('', '## 其他工作', '');
    for (const c of standaloneCaptures.slice(0, 20)) {
      lines.push(`- ${toDateStr(c.ts).slice(5)}：${inlineCapture(c.text)}`);
    }
    for (const a of notableActivities) lines.push(`- ${a.title}（${a.app}，约 ${formatMinutes(a.sec)}）`);
  }

  return lines.join('\n');
}

export function buildReportDraftMarkdown(state, type, date, now = Date.now()) {
  const period = resolveReportPeriod(type, date);
  if (!period) return null;
  return period.type === 'daily'
    ? buildDailyMarkdown(state, period.periodStart)
    : buildWeeklyMarkdown(state, period.periodStart, period.periodEnd, now);
}

function makeDraft(state, period, now) {
  return {
    key: reportDraftKey(period.type, period.periodStart),
    type: period.type,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    markdown: buildReportDraftMarkdown(state, period.type, period.periodStart, now),
    generatedAt: now,
    updatedAt: now,
    reviewedAt: null,
    edited: false,
  };
}

export function getOrCreateReportDraft(state, type, date, now = Date.now()) {
  const period = resolveReportPeriod(type, date);
  if (!period) return null;
  const key = reportDraftKey(period.type, period.periodStart);
  if (state.reportDrafts[key]) return { draft: state.reportDrafts[key], created: false };
  const draft = makeDraft(state, period, now);
  state.reportDrafts[key] = draft;
  return { draft, created: true };
}

export function regenerateReportDraft(state, type, date, now = Date.now()) {
  const period = resolveReportPeriod(type, date);
  if (!period) return null;
  const draft = makeDraft(state, period, now);
  state.reportDrafts[draft.key] = draft;
  return draft;
}

export function saveReportDraft(state, type, date, markdown, now = Date.now()) {
  const existing = getOrCreateReportDraft(state, type, date, now);
  if (!existing) return { ok: false, error: '报告类型或日期不合法' };
  const text = String(markdown ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_REPORT_MARKDOWN).trimEnd();
  if (!text) return { ok: false, error: '草稿正文不能为空' };
  const draft = existing.draft;
  draft.markdown = text;
  draft.updatedAt = now;
  draft.edited = true;
  draft.reviewedAt = null;
  return { ok: true, draft };
}

export function setReportDraftReviewed(state, type, date, reviewed, now = Date.now()) {
  const existing = getOrCreateReportDraft(state, type, date, now);
  if (!existing) return { ok: false, error: '报告类型或日期不合法' };
  const draft = existing.draft;
  if (!draft.markdown || !draft.markdown.trim()) return { ok: false, error: '草稿正文为空，不能标记为已审核' };
  draft.reviewedAt = reviewed ? now : null;
  draft.updatedAt = now;
  return { ok: true, draft };
}

/** 收工核对后自动同步尚未被手动编辑过的日报草稿；改过的草稿保留用户原文。 */
export function refreshPristineDailyDraft(state, date, now = Date.now()) {
  const draft = state.reportDrafts[reportDraftKey('daily', date)];
  if (!draft || draft.edited) return false;
  state.reportDrafts[draft.key] = makeDraft(state, resolveReportPeriod('daily', date), now);
  return true;
}

export function reportDraftFileName(draft) {
  if (draft.type === 'weekly') return `周报-${draft.periodStart}-至-${draft.periodEnd}.md`;
  return `日报-${draft.periodStart}.md`;
}
