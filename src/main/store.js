import fs from 'node:fs';
import path from 'node:path';

export const STATUSES = ['not_started', 'in_progress', 'done', 'blocked', 'cancelled'];

export const STATUS_LABELS = {
  not_started: '未开始',
  in_progress: '进行中',
  done: '已完成',
  blocked: '受阻',
  cancelled: '取消',
};

export const ACTION_LABELS = {
  done: '完成',
  defer: '顺延',
  keep: '继续处理',
  snooze: '暂缓',
  cancel: '取消',
};

export const CAPTURE_KINDS = ['note', 'done'];

export function defaultSettings() {
  return {
    pollIntervalMs: 5000,
    idleThresholdSec: 180,
    excludedApps: ['AutoDailyWeekly', 'electron'],
    excludedTitleKeywords: [],
    paused: false,
    quickCaptureShortcut: 'CommandOrControl+Shift+J',
    openAtLogin: false,
    retentionDays: 30,
    ai: { mode: 'rules' },
  };
}

export function defaultState() {
  return {
    version: 1,
    settings: defaultSettings(),
    tasks: [],
    captures: [],
    activities: [],
    reviews: {},
    reports: {},
    reportDrafts: {},
  };
}

function normalizeState(data) {
  const base = defaultState();
  if (!data || typeof data !== 'object') return base;
  const settings = { ...base.settings, ...(data.settings || {}) };
  settings.ai = { ...base.settings.ai, ...((data.settings && data.settings.ai) || {}) };
  if (!Array.isArray(settings.excludedApps)) settings.excludedApps = base.settings.excludedApps;
  if (!Array.isArray(settings.excludedTitleKeywords)) settings.excludedTitleKeywords = [];
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  settings.pollIntervalMs = num(settings.pollIntervalMs, base.settings.pollIntervalMs, 1000, 60000);
  settings.idleThresholdSec = num(settings.idleThresholdSec, base.settings.idleThresholdSec, 30, 7200);
  settings.retentionDays = num(settings.retentionDays, base.settings.retentionDays, 1, 365);
  settings.paused = Boolean(settings.paused);
  settings.openAtLogin = Boolean(settings.openAtLogin);
  settings.quickCaptureShortcut = typeof settings.quickCaptureShortcut === 'string' && settings.quickCaptureShortcut.trim()
    ? settings.quickCaptureShortcut.trim()
    : base.settings.quickCaptureShortcut;

  return {
    version: 1,
    settings,
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
    captures: Array.isArray(data.captures) ? data.captures : [],
    activities: Array.isArray(data.activities) ? data.activities : [],
    reviews: data.reviews && typeof data.reviews === 'object' && !Array.isArray(data.reviews) ? data.reviews : {},
    reports: data.reports && typeof data.reports === 'object' && !Array.isArray(data.reports) ? data.reports : {},
    reportDrafts: data.reportDrafts && typeof data.reportDrafts === 'object' && !Array.isArray(data.reportDrafts) ? data.reportDrafts : {},
  };
}

export class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.state = defaultState();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      this.state = normalizeState(JSON.parse(raw));
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.error('[store] 读取数据失败，使用空数据启动：', err.message);
      }
      this.state = defaultState();
    }
    return this.state;
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}
