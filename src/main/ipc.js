// IPC 处理：把渲染进程的请求转成对纯逻辑层的调用。所有写操作落盘并广播 data-changed。

import { ipcMain, clipboard, dialog, shell } from 'electron';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDateStr, toDateStr } from '../shared/dates.js';
import { buildDayView } from './logic/view.js';
import { computeReviewDraft } from './logic/suggestions.js';
import { applyReview } from './logic/review.js';
import { buildReportMarkdown, regenerateReport } from './logic/report.js';
import {
  buildReportDraftSources,
  getOrCreateReportDraft,
  regenerateReportDraft,
  reportDraftFileName,
  saveReportDraft,
  setReportDraftReviewed,
} from './logic/report-draft.js';
import { createTask, updateTask, deleteTask, cleanText, cleanMultiline } from './logic/tasks.js';
import { buildTimeline } from './logic/activity.js';

function reportPayload(state, date) {
  const cached = state.reports[date];
  const confirmed = Boolean(state.reviews[date]);
  const markdown = confirmed && cached && cached.confirmed ? cached.markdown : buildReportMarkdown(state, date);
  return { date, confirmed, confirmedAt: state.reviews[date] ? state.reviews[date].confirmedAt : null, markdown, generatedAt: cached ? cached.generatedAt : null };
}

function captureOptions(state) {
  const today = toDateStr(new Date());
  const order = { blocked: 0, in_progress: 1, not_started: 2 };
  const tasks = state.tasks
    .filter((t) => t.plannedDate === today && t.status !== 'done' && t.status !== 'cancelled')
    .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (a.createdAt || 0) - (b.createdAt || 0))
    .map((t) => ({ id: t.id, title: t.title, status: t.status }));
  return tasks;
}

export function registerIpc(ctx) {
  const { getState, persist, notifyData, applySettings, setPaused, openCaptureWindow, getInfo } = ctx;
  const state = getState();

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, payload) => {
      try {
        return await fn(payload && typeof payload === 'object' ? payload : {});
      } catch (err) {
        console.error(`[ipc] ${channel}:`, err);
        return { ok: false, error: (err && err.message) || String(err) };
      }
    });
  };

  const changed = (reason) => {
    persist();
    notifyData(reason);
  };

  handle('adw:bootstrap', ({ date }) => {
    const s = getState();
    const today = toDateStr(new Date());
    const viewDate = isDateStr(date) ? date : today;
    const todayView = buildDayView(s, today);
    const backlog = s.tasks
      .filter((t) => t.status === 'blocked' && !t.plannedDate && t.decidedOn !== today)
      .map((t) => ({ id: t.id, title: t.title, reason: t.reason || '', nextStep: t.nextStep || '', followUpDate: t.followUpDate || null }));
    return {
      ok: true,
      today,
      viewDate,
      settings: s.settings,
      tracker: { paused: Boolean(s.settings.paused) },
      info: getInfo(),
      todayView,
      todayDraft: computeReviewDraft(s, today),
      todayBacklog: backlog,
      viewDateView: viewDate === today ? todayView : buildDayView(s, viewDate),
      viewDateTimeline: buildTimeline(s, viewDate),
      viewDateReport: reportPayload(s, viewDate),
    };
  });

  handle('adw:review:draft', ({ date }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    const draft = computeReviewDraft(s, d);
    return { ok: true, ...draft };
  });

  handle('adw:task:add', ({ title, date }) => {
    const s = getState();
    const today = toDateStr(new Date());
    const result = createTask(s, { title, date: isDateStr(date) ? date : today, now: Date.now() });
    if (result.ok) changed('tasks');
    return result;
  });

  handle('adw:task:update', ({ id, patch }) => {
    const s = getState();
    const result = updateTask(s, String(id || ''), patch || {}, Date.now());
    if (result.ok) changed('tasks');
    return result;
  });

  handle('adw:task:delete', ({ id }) => {
    const s = getState();
    const result = deleteTask(s, String(id || ''));
    if (result.ok) changed('tasks');
    return result;
  });

  handle('adw:capture:add', ({ text, kind, taskId }) => {
    const s = getState();
    const content = cleanMultiline(text, 2000);
    if (!content) return { ok: false, error: '补记内容不能为空' };
    const task = taskId ? s.tasks.find((t) => t.id === taskId) : null;
    const capture = {
      id: randomUUID(),
      ts: Date.now(),
      text: content,
      kind: kind === 'done' ? 'done' : 'note',
      taskId: task ? task.id : null,
    };
    s.captures.push(capture);
    changed('captures');
    return { ok: true, capture };
  });

  handle('adw:capture:options', () => {
    const s = getState();
    return { ok: true, tasks: captureOptions(s), paused: Boolean(s.settings.paused), shortcut: s.settings.quickCaptureShortcut };
  });

  handle('adw:review:confirm', ({ date, decisions }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    const result = applyReview(s, d, decisions, Date.now());
    if (result.ok) changed('review');
    return result;
  });

  handle('adw:report:regenerate', ({ date }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    regenerateReport(s, d, Date.now());
    changed('report');
    return { ok: true, report: reportPayload(s, d) };
  });

  handle('adw:report:export', async ({ date }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    const payload = reportPayload(s, d);
    const result = await dialog.showSaveDialog({
      title: '导出日报',
      defaultPath: `日报-${d}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(result.filePath, payload.markdown, 'utf8');
    return { ok: true, path: result.filePath };
  });

  const draftResult = (s, draft) => ({
    ok: true,
    draft,
    sources: buildReportDraftSources(s, draft.type, draft.periodStart),
  });

  handle('adw:report-draft:get', ({ type, date }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    const result = getOrCreateReportDraft(s, type || 'daily', d, Date.now());
    if (!result) return { ok: false, error: '报告类型或日期不合法' };
    if (result.created) persist();
    return draftResult(s, result.draft);
  });

  handle('adw:report-draft:generate', ({ type, date }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    const draft = regenerateReportDraft(s, type || 'daily', d, Date.now());
    if (!draft) return { ok: false, error: '报告类型或日期不合法' };
    changed('report-draft');
    return draftResult(s, draft);
  });

  handle('adw:report-draft:save', ({ type, date, markdown }) => {
    const s = getState();
    const result = saveReportDraft(s, type || 'daily', date, markdown, Date.now());
    if (!result.ok) return result;
    changed('report-draft');
    return draftResult(s, result.draft);
  });

  handle('adw:report-draft:review', ({ type, date, reviewed }) => {
    const s = getState();
    const result = setReportDraftReviewed(s, type || 'daily', date, Boolean(reviewed), Date.now());
    if (!result.ok) return result;
    changed('report-draft');
    return draftResult(s, result.draft);
  });

  handle('adw:report-draft:export', async ({ type, date }) => {
    const s = getState();
    const d = isDateStr(date) ? date : toDateStr(new Date());
    const result = getOrCreateReportDraft(s, type || 'daily', d, Date.now());
    if (!result) return { ok: false, error: '报告类型或日期不合法' };
    const draft = result.draft;
    const saveResult = await dialog.showSaveDialog({
      title: draft.type === 'weekly' ? '导出周报草稿' : '导出日报草稿',
      defaultPath: reportDraftFileName(draft),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (saveResult.canceled || !saveResult.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(saveResult.filePath, draft.markdown, 'utf8');
    return { ok: true, path: saveResult.filePath };
  });

  handle('adw:clipboard:write', async ({ text }) => {
    await clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  handle('adw:settings:update', ({ patch }) => {
    const s = getState();
    const result = applySettings(patch || {});
    if (result.ok) changed('settings');
    return result;
  });

  handle('adw:tracker:set-paused', ({ paused }) => {
    const result = setPaused(Boolean(paused));
    return result;
  });

  handle('adw:capture:open', () => {
    openCaptureWindow();
    return { ok: true };
  });

  handle('adw:app:open-data-dir', async () => {
    const info = getInfo();
    await shell.openPath(info.dataDir);
    return { ok: true };
  });

  return { reportPayload, captureOptions, sanitize: { cleanText } };
}
