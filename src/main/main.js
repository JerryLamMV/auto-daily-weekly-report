// Electron 主进程：窗口、托盘、全局快捷键、后台活动采样与 IPC 装配。
// 业务规则都在 ./logic/*.js（纯逻辑、可单测），这里只做胶水。

import { app, BrowserWindow, Tray, Menu, globalShortcut, powerMonitor, nativeImage, clipboard, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { activeWindow } from 'active-win';
import { Store } from './store.js';
import { toDateStr } from '../shared/dates.js';
import { TrackerCore } from './logic/tracker-core.js';
import { appendActivity, pruneActivities } from './logic/activity.js';
import { registerIpc } from './ipc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const SMOKE = process.argv.includes('--smoke-test');

const dataDir = process.env.ADW_DATA_DIR || path.join(app.getPath('appData'), 'AutoDailyWeekly');
if (!process.env.ADW_DATA_DIR || process.env.ADW_DATA_DIR === 'default') {
  app.setPath('userData', dataDir);
}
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

// ---------- 持久化与广播 ----------

function persistNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    store.save();
  } catch (err) {
    console.error('[store] 保存失败：', err.message);
  }
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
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

function applySettings(patch) {
  const clean = sanitizeSettingsPatch(patch);
  if (Object.keys(clean).length === 0) return { ok: true, settings: state.settings };
  const before = {
    paused: state.settings.paused,
    pollIntervalMs: state.settings.pollIntervalMs,
    shortcut: state.settings.quickCaptureShortcut,
    openAtLogin: state.settings.openAtLogin,
  };
  Object.assign(state.settings, clean);

  if (state.settings.paused !== before.paused) {
    if (state.settings.paused) flushTracker();
    updateTray();
    notifyTracker();
  }
  if (!SMOKE && state.settings.pollIntervalMs !== before.pollIntervalMs) startPolling();
  if (state.settings.quickCaptureShortcut !== before.shortcut) registerShortcut();
  if (state.settings.openAtLogin !== before.openAtLogin) applyLoginItem();

  return { ok: true, settings: state.settings };
}

function setPaused(paused) {
  if (Boolean(state.settings.paused) === paused) return { ok: true, paused };
  state.settings.paused = paused;
  if (paused) flushTracker();
  persistNow();
  updateTray();
  notifyTracker();
  notifyData('settings');
  return { ok: true, paused };
}

// ---------- 活动采样 ----------

function handleSegments(segments) {
  if (!segments || segments.length === 0) return;
  let changed = false;
  for (const seg of segments) changed = appendActivity(state, seg) || changed;
  if (changed) {
    schedulePersist();
    notifyData('activity');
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

// ---------- 冒烟测试（开发/CI 用） ----------

const smokeErrors = [];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runSmoke() {
  const outDir = process.env.ADW_SMOKE_DIR || '';
  const wc = mainWindow.webContents;
  wc.on('console-message', (event) => {
    const msg = event && event.message;
    const lvl = event && event.level;
    if (lvl === 'error' || lvl === 3) smokeErrors.push(String(msg));
  });
  try {
    if (wc.isLoading()) await new Promise((resolve) => wc.once('did-finish-load', resolve));
    // 隐藏窗口不会重绘，冒烟测试时用 showInactive 展示（不抢焦点），便于逐页截图
    mainWindow.showInactive();
    await delay(900);
    const shot = async (name) => {
      if (!outDir) return;
      const img = await wc.capturePage();
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, name), img.toPNG());
    };
    const summary = await wc.executeJavaScript("document.querySelector('#today-summary')?.textContent || ''");
    const sections = await wc.executeJavaScript("document.querySelectorAll('#today-sections .task-row').length");
    console.log('[smoke] summary:', summary, '| task rows:', sections);
    await shot('01-today.png');
    await wc.executeJavaScript("window.__adwDebug.setTab('timeline')");
    await delay(600);
    await shot('02-timeline.png');
    await wc.executeJavaScript("window.__adwDebug.setTab('report')");
    await delay(500);
    const initialDraft = await wc.executeJavaScript("document.querySelector('#report-editor')?.value || ''");
    if (!initialDraft.includes('# 日报 · ') || !initialDraft.includes('## 明日计划')) {
      smokeErrors.push('日报草稿未自动生成');
    }
    await shot('03-report.png');
    await wc.executeJavaScript("window.__adwDebug.setTab('settings')");
    await delay(400);
    await shot('04-settings.png');
    await wc.executeJavaScript("window.__adwDebug.setTab('today')");
    await delay(400);
    await wc.executeJavaScript('window.__adwDebug.openReview()');
    await delay(700);
    const reviewCount = await wc.executeJavaScript("document.querySelectorAll('.review-item').length");
    console.log('[smoke] review items:', reviewCount);
    await shot('05-review.png');

    // 端到端：全部采纳建议 → 确认核对 → 今天/日报应切换为“已核对”结果
    await wc.executeJavaScript("document.querySelector('#btn-adopt-all')?.click()");
    await delay(400);
    await wc.executeJavaScript("document.querySelector('#btn-review-confirm')?.click()");
    await delay(900);
    const confirmedSummary = await wc.executeJavaScript("document.querySelector('#today-summary')?.textContent || ''");
    const overlayHidden = await wc.executeJavaScript("document.querySelector('#review-overlay')?.hidden");
    console.log('[smoke] after confirm:', confirmedSummary, '| overlay hidden:', overlayHidden);
    await shot('06-today-confirmed.png');
    await wc.executeJavaScript("window.__adwDebug.setTab('report')");
    await delay(600);
    const reportText = await wc.executeJavaScript("document.querySelector('#report-editor')?.value || ''");
    console.log('[smoke] report draft synced:', reportText.includes('## 今日完成'), '| has 明日计划:', reportText.includes('## 明日计划'));
    await shot('07-report-confirmed.png');

    // 周报草稿：切换类型 → 手动修改 → 保存 → 标记已审核
    await wc.executeJavaScript("document.querySelector('[data-report-type=\"weekly\"]')?.click()");
    await delay(600);
    const weeklyDraft = await wc.executeJavaScript("document.querySelector('#report-editor')?.value || ''");
    if (!weeklyDraft.includes('# 周报 · ') || !weeklyDraft.includes('## 本周完成') || !weeklyDraft.includes('## 下周计划')) {
      smokeErrors.push('周报草稿未自动生成或缺少关键章节');
    }
    await shot('08-weekly-draft.png');
    await wc.executeJavaScript(`(() => {
      const editor = document.querySelector('#report-editor');
      editor.value += '\\n- 冒烟测试补充事项';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-save-report').click();
    })()`);
    await delay(500);
    await wc.executeJavaScript("document.querySelector('#btn-review-report')?.click()");
    await delay(500);
    const weeklyReviewed = await wc.executeJavaScript(`({
      text: document.querySelector('#report-editor')?.value || '',
      pill: document.querySelector('#report-status')?.textContent || '',
      dirtyHidden: document.querySelector('#report-dirty-badge')?.hidden
    })`);
    if (!weeklyReviewed.text.includes('冒烟测试补充事项') || !weeklyReviewed.pill.includes('已审核') || !weeklyReviewed.dirtyHidden) {
      smokeErrors.push(`草稿保存/审核流程未生效：${JSON.stringify(weeklyReviewed)}`);
    }
    await shot('09-weekly-reviewed.png');

    await wc.executeJavaScript("document.querySelector('#btn-copy-report')?.click()");
    await delay(300);
    const clipboardText = await clipboard.readText();
    if (!clipboardText.includes('冒烟测试补充事项')) smokeErrors.push('复制正文未写入剪贴板');

    const exportPath = path.join(dataDir, 'weekly-export.md');
    const originalShowSaveDialog = dialog.showSaveDialog;
    try {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportPath });
      const exportResult = await wc.executeJavaScript(`window.adw.invoke('adw:report-draft:export', { type: 'weekly', date: '${toDateStr(new Date())}' })`);
      const exportedText = fs.existsSync(exportPath) ? fs.readFileSync(exportPath, 'utf8') : '';
      if (!exportResult || !exportResult.ok || exportedText !== weeklyReviewed.text) {
        smokeErrors.push(`导出报告草稿失败：${JSON.stringify(exportResult)}`);
      }
    } catch (err) {
      smokeErrors.push(`导出报告草稿异常：${err.message}`);
    } finally {
      dialog.showSaveDialog = originalShowSaveDialog;
    }

    await wc.executeJavaScript("window.__adwDebug.setTab('timeline')");
    await delay(500);
    await wc.executeJavaScript('window.scrollTo(0, document.body.scrollHeight)');
    await delay(400);
    await shot('10-timeline-blocks.png');
    await wc.executeJavaScript('window.scrollTo(0, 0)');

    if (!summary || !summary.includes('项完成')) smokeErrors.push('今日摘要未渲染');
    if (reviewCount === 0) smokeErrors.push('收工核对条目为空');
    if (!overlayHidden) smokeErrors.push('确认后收工核对弹层未关闭');
    if (!confirmedSummary.includes('2 项完成') || !confirmedSummary.includes('4 项未完成')) {
      smokeErrors.push(`确认后的汇总不符合预期：${confirmedSummary}`);
    }
    if (!reportText.includes('## 明日计划')) smokeErrors.push('日报缺少明日计划');

    // 验证窗口采集原生模块在 Electron 主进程里可用
    try {
      const win = await activeWindow();
      console.log('[smoke] activeWindow ok:', win && win.owner ? win.owner.name : '(none)');
    } catch (err) {
      smokeErrors.push(`activeWindow 调用失败：${err.message}`);
    }
  } catch (err) {
    smokeErrors.push(String((err && err.message) || err));
  }
  if (smokeErrors.length) {
    console.error('[smoke] errors:', smokeErrors);
    console.log('SMOKE_FAIL');
    app.exit(1);
  } else {
    console.log('SMOKE_OK');
    app.exit(0);
  }
}

// ---------- 启动 ----------

if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(() => {
    const removed = pruneActivities(state, toDateStr(new Date()));
    if (removed > 0) schedulePersist();

    registerIpc({
      getState: () => state,
      persist: persistNow,
      notifyData,
      applySettings,
      setPaused,
      openCaptureWindow,
      getInfo: () => ({
        dataDir,
        version: app.getVersion(),
        packaged: app.isPackaged,
        shortcutRegistered,
        shortcut: state.settings.quickCaptureShortcut,
      }),
    });

    createMainWindow();

    if (SMOKE) {
      runSmoke();
      return;
    }

    createTray();
    registerShortcut();
    startPolling();

    powerMonitor.on('suspend', () => {
      flushTracker();
      persistNow();
    });
    powerMonitor.on('lock-screen', () => {
      flushTracker();
      persistNow();
    });
    powerMonitor.on('shutdown', () => {
      isQuitting = true;
      flushTracker();
      persistNow();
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
    persistNow();
    globalShortcut.unregisterAll();
  });
}
