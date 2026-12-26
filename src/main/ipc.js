// IPC 处理：把渲染进程的请求转成对纯逻辑层的调用。所有写操作落盘并广播 data-changed。

import { ipcMain, clipboard, dialog, shell, ClipboardItem } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDateStr, toDateStr } from '../shared/dates.js';
import { buildDayView } from './logic/view.js';
import { computeReviewDraft } from './logic/suggestions.js';
import { applyReview } from './logic/review.js';
import { buildReportMarkdown, regenerateReport } from './logic/report.js';
import { createTask, updateTask, deleteTask, cleanText, cleanMultiline } from './logic/tasks.js';
import { buildTimeline } from './logic/activity.js';
import { inspectRepo, globalGitEmail } from './git.js';
import { publicSettings } from './logic/report-settings.js';
import { testConnection } from './logic/model-client.js';
import { createReportActions } from './report-actions.js';

const RENDERER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'renderer');
const pageKey = (file) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

// 本地页面 → 所属窗口和允许调用的通道；channels 为 null 表示主窗口页面不限
const CAPTURE_CHANNELS = new Set(['adw:capture:options', 'adw:capture:add']);
const PAGES = new Map([
  [pageKey(path.join(RENDERER_DIR, 'index.html')), { window: 'main', channels: null }],
  [pageKey(path.join(RENDERER_DIR, 'capture.html')), { window: 'capture', channels: CAPTURE_CHANNELS }],
]);

// 这些通道的失败不把异常原文带回渲染层或写进日志：可能夹带设置、报告素材或服务端响应
const SENSITIVE_CHANNELS = new Set([
  'adw:settings:update',
  'adw:repo:pick',
  'adw:ai:test',
  'adw:report-draft:get',
  'adw:report-draft:changes',
  'adw:report-draft:generate',
  'adw:report-draft:save',
  'adw:report-draft:review',
  'adw:report-draft:copy',
  'adw:report-draft:export',
]);
// 这几类错误只有固定的错误码和本地中文短句，可以原样返回
const SAFE_ERRORS = new Set(['SettingsError', 'ReportDraftError', 'ReportServiceError', 'GitError']);

// 测试连接的提示：只有状态、HTTP 状态码和本地短消息，不带服务端原文
const PROBE_MESSAGES = {
  network: '连接失败：无法访问接口地址',
  timeout: '连接超时',
  'invalid-config': '接口地址或模型名不合法（远程服务须用 https，本机服务可用 http）',
  'no-key': '没有可用的 Key：请输入，或把接口地址改回保存 Key 时使用的地址',
};
const probeMessage = (result) => {
  if (result.ok) return `连接成功 · ${result.latencyMs} ms`;
  if (/^http-\d+$/.test(result.reason)) return `服务返回 HTTP ${result.reason.slice(5)}（请检查 Key、模型名和地址）`;
  return PROBE_MESSAGES[result.reason] || '连接失败';
};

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
  const { getState, persist, notifyData, applySettings, setPaused, openCaptureWindow, getInfo, getMainWindow, getCaptureWindow, fetchImpl, reportService, writeDraft } = ctx;

  // 只接受应用自己的窗口、顶层 frame、已加载的本地页面发来的调用
  const senderPage = (event) => {
    try {
      const wc = event.sender;
      const frame = event.senderFrame;
      if (!wc || wc.isDestroyed() || !frame || frame.routingId !== wc.mainFrame.routingId) return null;
      if (!frame.url.startsWith('file:')) return null;
      const page = PAGES.get(pageKey(fileURLToPath(frame.url)));
      if (!page) return null;
      const owner = page.window === 'main' ? getMainWindow() : getCaptureWindow();
      if (!owner || owner.isDestroyed() || owner.webContents !== wc) return null;
      return page;
    } catch {
      return null;
    }
  };

  const fail = (channel, err) => {
    if (err && SAFE_ERRORS.has(err.name)) return { ok: false, error: err.message, code: err.code };
    if (SENSITIVE_CHANNELS.has(channel)) {
      console.error(`[ipc] ${channel}: ${(err && err.name) || 'Error'}`);
      return { ok: false, error: '操作失败，请重试' };
    }
    console.error(`[ipc] ${channel}:`, err);
    return { ok: false, error: (err && err.message) || String(err) };
  };

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, payload) => {
      const page = senderPage(event);
      if (!page || (page.channels && !page.channels.has(channel))) return { ok: false, error: '不允许的调用来源' };
      try {
        return await fn(payload && typeof payload === 'object' ? payload : {});
      } catch (err) {
        return fail(channel, err);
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
      // 不含 apiKey：渲染层只拿得到「是否已设置」和掩码
      settings: publicSettings(s.settings),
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

  // 选文件夹并确认是 git 工作树，返回归一后的仓库根；不是仓库时返回固定原因
  handle('adw:repo:pick', async ({ suggestAuthor }) => {
    const win = getMainWindow();
    const options = { title: '选择 git 仓库所在的文件夹', properties: ['openDirectory'] };
    const picked = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    const { root, name } = await inspectRepo(picked.filePaths[0]);
    const gitEmail = suggestAuthor === true ? await globalGitEmail() : null;
    return { ok: true, path: root, name, gitEmail };
  });

  // 只发一句固定提示；Key 用这次输入的，不保存，也不返回模型回复
  handle('adw:ai:test', async (form) => {
    const result = await testConnection(getState().settings.ai, form, fetchImpl);
    return { ...result, message: probeMessage(result) };
  });

  // 报告通道：载荷只有类型、日期和版本（保存另带整份条目）。正文、来源和审核状态都以主进程保存的为准
  const reportActions = createReportActions({
    service: reportService,
    getState,
    writeDraft,
    // Electron 45 的剪贴板按 W3C ClipboardItem 写入：一次调用同时提交纯文本和 HTML
    clipboard: {
      write: ({ text, html }) => clipboard.write([new ClipboardItem({ 'text/plain': text, 'text/html': html })]),
    },
    showSaveDialog: (options) => {
      const win = getMainWindow();
      return win && !win.isDestroyed() ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options);
    },
    writeFile: (file, data) => fs.promises.writeFile(file, data, 'utf8'),
  });
  handle('adw:report-draft:get', ({ type, date }) => reportActions.get({ type, date }));
  handle('adw:report-draft:changes', ({ type, date, revision }) => reportActions.changes({ type, date, revision }));
  handle('adw:report-draft:generate', ({ type, date }) => reportActions.generate({ type, date }));
  handle('adw:report-draft:save', ({ type, date, revision, items }) => reportActions.save({ type, date, revision, items }));
  handle('adw:report-draft:review', ({ type, date, revision, reviewed }) => reportActions.review({ type, date, revision, reviewed: Boolean(reviewed) }));
  handle('adw:report-draft:copy', ({ type, date, revision }) => reportActions.copy({ type, date, revision }));
  handle('adw:report-draft:export', ({ type, date, revision }) => reportActions.exportFile({ type, date, revision }));

  handle('adw:clipboard:write', async ({ text }) => {
    await clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  // 报告设置里可能要解析仓库根目录，保存是异步的；校验失败时一个字段都不写
  handle('adw:settings:update', async ({ patch }) => {
    const result = await applySettings(patch || {});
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
