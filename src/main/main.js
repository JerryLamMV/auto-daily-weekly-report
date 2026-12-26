// Electron 主进程：窗口、托盘、全局快捷键、后台活动采样与 IPC 装配。
// 业务规则都在 ./logic/*.js（纯逻辑、可单测），这里只做胶水。

import { app, BrowserWindow, Tray, Menu, globalShortcut, powerMonitor, nativeImage, net } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { activeWindow } from 'active-win';
import { Store } from './store.js';
import { toDateStr } from '../shared/dates.js';
import { TrackerCore } from './logic/tracker-core.js';
import { appendActivity, pruneActivities } from './logic/activity.js';
import { registerIpc } from './ipc.js';
import { collectCommits, inspectRepo } from './git.js';
import { mergeReportSettings, publicSettings, SettingsError } from './logic/report-settings.js';
import { createReportService } from './logic/report-service.js';
import { createDraftWriter } from './report-actions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const SMOKE = process.argv.includes('--smoke-test');

const defaultDataDir = path.join(app.getPath('appData'), 'AutoDailyWeekly');
const configuredDataDir = process.env.ADW_DATA_DIR;
const dataDir = configuredDataDir && configuredDataDir !== 'default' ? path.resolve(configuredDataDir) : defaultDataDir;
if (configuredDataDir && configuredDataDir !== 'default') app.setPath('userData', path.join(dataDir, 'userData'));
else app.setPath('userData', dataDir);
app.setAppUserModelId('com.autodailyweekly.app');

const store = new Store(path.join(dataDir, 'data.json'));
const state = store.load();
const tracker = new TrackerCore({ selfPid: process.pid });

let mainWindow = null;
let captureWindow = null;
let tray = null;
let pollTimer = null;
let polling = false;
let isQuitting = false;
let shortcutRegistered = false;
let persistTimer = null;
let lastActivityNotify = 0;
let suppressActivityNotifications = false;

class PersistenceError extends Error {
  constructor() {
    super('保存失败，请重试');
    this.name = 'PersistenceError';
    this.code = 'save-failed';
  }
}

// ---------- 持久化与广播 ----------

function persistNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    store.save();
    return { ok: true };
  } catch (err) {
    console.error('[store] 保存失败：', (err && (err.code || err.name)) || 'Error');
    throw new PersistenceError();
  }
}

function persistQuietly() {
  try {
    return persistNow();
  } catch {
    return { ok: false, error: '保存失败，请重试', code: 'save-failed' };
  }
}

function restoreState(snapshot) {
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, snapshot);
}

function commitStateMutation(reason, mutate) {
  const before = structuredClone(state);
  const hadPendingPersist = Boolean(persistTimer);
  try {
    const result = mutate();
    if (!result || result.ok === false) {
      restoreState(before);
      return result;
    }
    persistNow();
    notifyData(reason);
    return result;
  } catch (err) {
    restoreState(before);
    if (hadPendingPersist) schedulePersist();
    if (err && err.code === 'save-failed') return { ok: false, error: '保存失败，请重试', code: 'save-failed' };
    throw err;
  }
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistQuietly();
  }, 800);
}

function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function notifyData(reason) {
  if (reason === 'activity') {
    const now = Date.now();
    if (now - lastActivityNotify < 15000) {
      schedulePersist();
      return;
    }
    lastActivityNotify = now;
  }
  broadcast('adw:data-changed', { reason });
}

function notifyTracker() {
  broadcast('adw:tracker-changed', { paused: Boolean(state.settings.paused) });
}

// ---------- 设置 ----------

function sanitizeSettingsPatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  const num = (v, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, n));
  };
  if (typeof patch.paused === 'boolean') out.paused = patch.paused;
  if (patch.idleThresholdSec != null) {
    const n = num(patch.idleThresholdSec, 30, 7200);
    if (n != null) out.idleThresholdSec = Math.round(n);
  }
  if (patch.pollIntervalMs != null) {
    const n = num(patch.pollIntervalMs, 1000, 60000);
    if (n != null) out.pollIntervalMs = Math.round(n);
  }
  if (patch.retentionDays != null) {
    const n = num(patch.retentionDays, 1, 365);
    if (n != null) out.retentionDays = Math.round(n);
  }
  if (typeof patch.openAtLogin === 'boolean') out.openAtLogin = patch.openAtLogin;
  if (typeof patch.quickCaptureShortcut === 'string') {
    const s = patch.quickCaptureShortcut.trim().slice(0, 100);
    if (s) out.quickCaptureShortcut = s;
  }
  if (Array.isArray(patch.excludedApps)) {
    out.excludedApps = [...new Set(patch.excludedApps.map((v) => String(v || '').trim().slice(0, 260)).filter(Boolean))].slice(0, 100);
  }
  if (Array.isArray(patch.excludedTitleKeywords)) {
    out.excludedTitleKeywords = [...new Set(patch.excludedTitleKeywords.map((v) => String(v || '').trim().slice(0, 100)).filter(Boolean))].slice(0, 200);
  }
  return out;
}

function applyLoginItem() {
  if (!app.isPackaged || SMOKE) return;
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(state.settings.openAtLogin) });
  } catch (err) {
    console.error('[login-item]', err.message);
  }
}

const newRepoId = () => `r_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

// 设置补丁里的报告部分：新加入的仓库先解析到仓库根，由主进程分配 ID。
// 已保存的仓库路径和 ID 以已存配置为准，只接受改名和删除——带着已知 ID 的条目不再解析路径。
async function prepareReportPatch(patch) {
  const out = {};
  if (patch.reportRepos !== undefined) {
    if (!Array.isArray(patch.reportRepos)) throw new SettingsError('invalid-settings');
    const stored = new Map((state.settings.reportRepos || []).map((repo) => [repo.id, repo]));
    out.reportRepos = [];
    for (const entry of patch.reportRepos) {
      if (!entry || typeof entry !== 'object') throw new SettingsError('invalid-settings');
      const known = typeof entry.id === 'string' ? stored.get(entry.id) : null;
      if (known) {
        out.reportRepos.push({ id: known.id, name: entry.name, path: known.path });
        continue;
      }
      const { root, name } = await inspectRepo(entry.path);
      // 没填项目名时用仓库文件夹名
      out.reportRepos.push({ id: newRepoId(), name: (typeof entry.name === 'string' && entry.name.trim()) || name, path: root });
    }
  }
  if (patch.reportAuthors !== undefined) out.reportAuthors = patch.reportAuthors;
  if (patch.ai !== undefined) out.ai = patch.ai;
  return out;
}

function settingsFailure(err) {
  if (err && err.code === 'save-failed') return { ok: false, error: '保存失败，请重试', code: 'save-failed' };
  if (err && (err instanceof SettingsError || err.name === 'GitError')) return { ok: false, error: err.message, code: err.code };
  console.error('[settings] 保存失败：', (err && err.name) || 'Error');
  return { ok: false, error: '设置保存失败' };
}

// 保存是异步的（可能要调用 git），排队执行，避免两次保存互相覆盖
let settingsQueue = Promise.resolve();
let trackerPauseVersion = 0;
function applySettings(patch) {
  const pauseVersion = trackerPauseVersion;
  const run = () => applySettingsNow(patch, pauseVersion);
  const result = settingsQueue.then(run, run);
  settingsQueue = result.catch(() => {});
  return result;
}

async function applySettingsNow(patch, pauseVersion) {
  const clean = sanitizeSettingsPatch(patch);
  let before;
  try {
    const report = await prepareReportPatch(patch);
    before = state.settings;
    // 保存设置期间发生的托盘或首页操作优先于保存开始时的暂停选项。
    if (pauseVersion !== trackerPauseVersion) delete clean.paused;
    if (Object.keys(clean).length === 0 && Object.keys(report).length === 0) return { ok: true, settings: publicSettings(before) };
    // 全部校验通过才整体替换，任何一处失败都不写入一部分字段
    state.settings = mergeReportSettings({ ...before, ...clean }, report);
  } catch (err) {
    return settingsFailure(err);
  }

  const hadPendingPersist = Boolean(persistTimer);
  try {
    persistNow();
  } catch (err) {
    state.settings = before;
    if (hadPendingPersist) schedulePersist();
    return settingsFailure(err);
  }

  if (state.settings.paused !== before.paused) {
    if (state.settings.paused) flushTracker();
    updateTray();
    notifyTracker();
  }
  if (!SMOKE && state.settings.pollIntervalMs !== before.pollIntervalMs) startPolling();
  if (state.settings.quickCaptureShortcut !== before.quickCaptureShortcut) registerShortcut();
  if (state.settings.openAtLogin !== before.openAtLogin) applyLoginItem();

  return { ok: true, settings: publicSettings(state.settings) };
}

function setPaused(paused) {
  if (Boolean(state.settings.paused) === paused) return { ok: true, paused };
  const pauseVersionBefore = trackerPauseVersion;
  trackerPauseVersion += 1;
  const trackerBefore = structuredClone(tracker.current);
  const result = commitStateMutation('settings', () => {
    state.settings.paused = paused;
    if (paused) {
      suppressActivityNotifications = true;
      try {
        flushTracker();
      } finally {
        suppressActivityNotifications = false;
      }
    }
    return { ok: true, paused };
  });
  if (!result.ok) {
    trackerPauseVersion = pauseVersionBefore;
    tracker.current = trackerBefore;
  }
  if (result.ok) {
    updateTray();
    notifyTracker();
  }
  return result;
}

// ---------- 报告草稿 ----------

// 报告写入要把结果交给调用方：先放进内存再保存，失败就还原并抛固定错误；
// 成功后才通知渲染层
const writeReportDraft = createDraftWriter({
  getState: () => state,
  save: () => store.save(),
  onSaved: () => notifyData('report-draft'),
  onError: (err) => console.error('[report-draft] 落盘失败：', (err && (err.code || err.name)) || 'Error'),
});

// 模型请求统一走 Chromium 的网络栈；计数供冒烟测试确认规则模式下没有发过请求
let modelRequests = 0;
const modelFetch = (url, options) => {
  if (SMOKE) modelRequests += 1;
  return net.fetch(url, options);
};

// 生成服务是单例：同一期的在途任务在这里去重。进度只发给主窗口
const reportService = createReportService({
  getState: () => state,
  collect: (repos, authors, range) => collectCommits(repos, authors, range),
  fetchImpl: modelFetch,
  writeDraft: writeReportDraft,
  progress: ({ key, message, step, total }) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('adw:report-progress', { key, message, step, total });
  },
  clock: Date.now,
});

// ---------- 活动采样 ----------

function handleSegments(segments) {
  if (!segments || segments.length === 0) return;
  let changed = false;
  for (const seg of segments) changed = appendActivity(state, seg) || changed;
  if (changed) {
    if (!suppressActivityNotifications) {
      schedulePersist();
      notifyData('activity');
    }
  }
}

function flushTracker() {
  try {
    handleSegments(tracker.flush());
  } catch (err) {
    console.error('[tracker] flush:', err.message);
  }
}

async function pollOnce() {
  if (polling) return;
  polling = true;
  try {
    const s = state.settings;
    const idleSec = powerMonitor.getSystemIdleTime();
    let win = null;
    if (!s.paused) {
      try {
        win = await activeWindow();
      } catch {
        win = null;
      }
    }
    const closed = tracker.sample({ ts: Date.now(), win, idleSec: s.paused ? null : idleSec, settings: s });
    handleSegments(closed);
  } catch (err) {
    console.error('[tracker] poll:', err.message);
  } finally {
    polling = false;
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollOnce, state.settings.pollIntervalMs);
  pollOnce();
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

// ---------- 窗口 ----------

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'AutoDailyWeekly',
    backgroundColor: '#f4f6fb',
    icon: path.join(ROOT, 'assets/icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(ROOT, 'src/renderer/index.html'));
  mainWindow.once('ready-to-show', () => {
    if (!SMOKE) mainWindow.show();
  });
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function openCaptureWindow() {
  if (SMOKE) return;
  if (!captureWindow || captureWindow.isDestroyed()) {
    captureWindow = new BrowserWindow({
      width: 580,
      height: 360,
      resizable: false,
      frame: false,
      show: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      backgroundColor: '#ffffff',
      title: '快速补记',
      webPreferences: {
        preload: path.join(__dirname, '../preload/preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    captureWindow.loadFile(path.join(ROOT, 'src/renderer/capture.html'));
    captureWindow.once('ready-to-show', () => {
      captureWindow.show();
      captureWindow.focus();
    });
    captureWindow.on('blur', () => {
      if (captureWindow && !captureWindow.isDestroyed()) captureWindow.hide();
    });
    captureWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        captureWindow.hide();
      }
    });
  } else {
    captureWindow.show();
    captureWindow.focus();
  }
  const wc = captureWindow.webContents;
  if (!wc.isLoading()) wc.send('adw:capture:open');
  else wc.once('did-finish-load', () => wc.send('adw:capture:open'));
}

// ---------- 托盘与快捷键 ----------

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const paused = Boolean(state.settings.paused);
  tray.setImage(nativeImage.createFromPath(path.join(ROOT, paused ? 'assets/tray-paused.png' : 'assets/tray.png')));
  tray.setToolTip(paused ? 'AutoDailyWeekly · 已暂停记录' : 'AutoDailyWeekly · 正在记录');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开今日进展', click: () => showMainWindow() },
    { label: '快速补记…', click: () => openCaptureWindow() },
    { type: 'separator' },
    { label: paused ? '恢复记录' : '暂停记录', click: () => setPaused(!paused) },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } },
  ]));
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(ROOT, 'assets/tray.png')));
  updateTray();
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function registerShortcut() {
  globalShortcut.unregisterAll();
  shortcutRegistered = false;
  const accel = state.settings.quickCaptureShortcut;
  if (!accel) return;
  try {
    shortcutRegistered = globalShortcut.register(accel, () => openCaptureWindow());
  } catch (err) {
    console.error('[shortcut]', err.message);
  }
  if (!shortcutRegistered) console.warn('[shortcut] 快捷键注册失败（可能被占用）：', accel);
}

// ---------- 启动 ----------

if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(async () => {
    const removed = pruneActivities(state, toDateStr(new Date()));
    if (removed > 0) schedulePersist();

    registerIpc({
      getState: () => state,
      commitMutation: commitStateMutation,
      notifyData,
      applySettings,
      setPaused,
      openCaptureWindow,
      getMainWindow: () => mainWindow,
      getCaptureWindow: () => captureWindow,
      // 模型请求统一走 Chromium 的网络栈；纯逻辑层只认这个注入的 fetch
      fetchImpl: modelFetch,
      reportService,
      writeDraft: writeReportDraft,
      getInfo: () => ({
        dataDir,
        version: app.getVersion(),
        packaged: app.isPackaged,
        shortcutRegistered,
        shortcut: state.settings.quickCaptureShortcut,
      }),
    });

    if (SMOKE) {
      try {
        const { runSmoke } = await import('../../scripts/smoke-checks.mjs');
        createMainWindow();
        app.exit(await runSmoke({ mainWindow, dataDir, state, getModelRequests: () => modelRequests }));
      } catch (err) {
        console.error('[smoke]', err);
        app.exit(1);
      }
      return;
    }

    createMainWindow();
    createTray();
    registerShortcut();
    startPolling();

    powerMonitor.on('suspend', () => {
      flushTracker();
      persistQuietly();
    });
    powerMonitor.on('lock-screen', () => {
      flushTracker();
      persistQuietly();
    });
    powerMonitor.on('shutdown', () => {
      isQuitting = true;
      flushTracker();
      persistQuietly();
    });
  });

  app.on('window-all-closed', () => {
    if (SMOKE) app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopPolling();
    try {
      flushTracker();
    } catch {
      /* ignore */
    }
    persistQuietly();
    globalShortcut.unregisterAll();
  });
}
