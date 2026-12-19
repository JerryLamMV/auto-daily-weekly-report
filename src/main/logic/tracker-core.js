// 活动记录核心：纯逻辑，不依赖 Electron，便于单元测试。
// 输入是“某一时刻的前台窗口 + 空闲秒数 + 设置”，输出是已经闭合的活动片段。

import { toDateStr } from '../../shared/dates.js';

function normalizeAppName(value) {
  return String(value || '').trim().toLowerCase().replace(/\.exe$/i, '');
}

/** 是否属于被排除的应用 / 窗口标题关键词 */
export function isExcluded(win, settings) {
  if (!win) return true;
  const name = normalizeAppName(win.owner && win.owner.name);
  const exePath = String((win.owner && win.owner.path) || '').toLowerCase();
  const base = normalizeAppName(exePath.split(/[\\/]/).pop() || '');

  for (const raw of (settings && settings.excludedApps) || []) {
    const entry = String(raw || '').trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes('\\') || entry.includes('/')) {
      if (exePath === entry) return true;
      continue;
    }
    const entryName = normalizeAppName(entry);
    if (name && name === entryName) return true;
    if (base && base === entryName) return true;
  }

  const title = String(win.title || '').toLowerCase();
  for (const raw of (settings && settings.excludedTitleKeywords) || []) {
    const kw = String(raw || '').trim().toLowerCase();
    if (kw && title.includes(kw)) return true;
  }
  return false;
}

export class TrackerCore {
  constructor({ selfPid = null } = {}) {
    this.selfPid = selfPid;
    this.current = null;
  }

  /** endTs 省略时按最后一次采样时间闭合，避免把空闲时间算进去 */
  _close(endTs) {
    if (!this.current) return null;
    const cur = this.current;
    this.current = null;
    const end = endTs == null ? cur.end : endTs;
    if (end - cur.start < 1000) return null; // 一闪而过的窗口不算
    const { _key, ...segment } = cur;
    segment.end = end;
    return segment;
  }

  /**
   * 采样一次。
   * @param {{ts:number, win:object|null, idleSec:number|null, settings:object}} input
   * @returns {Array<object>} 本次采样闭合的活动片段（0 或 1 个）
   */
  sample({ ts, win, idleSec, settings }) {
    const s = settings || {};
    const flushAt = (endTs) => {
      const seg = this._close(endTs);
      return seg ? [seg] : [];
    };
    const flushIdle = () => flushAt(null);

    // 暂停 / 空闲：只算到最后一次采样时间，不把空闲算进去
    if (s.paused) return flushIdle();
    if (idleSec != null && idleSec >= (s.idleThresholdSec ?? 180)) return flushIdle();
    // 切到自己的窗口 / 被排除的窗口 / 无前台窗口：上一段延续到切换时刻
    if (!win) return flushAt(ts);
    if (this.selfPid != null && win.owner && win.owner.processId === this.selfPid) return flushAt(ts);
    if (isExcluded(win, s)) return flushAt(ts);

    const app = (win.owner && win.owner.name) || '未知应用';
    const title = win.title || '';
    const key = `${app}\n${title}`;

    if (this.current && this.current._key === key) {
      this.current.end = ts;
      return [];
    }

    // 切换到新窗口：上一个片段延续到切换时刻
    const flushed = this._close(ts);
    this.current = {
      _key: key,
      date: toDateStr(ts),
      start: ts,
      end: ts,
      app,
      exe: (win.owner && win.owner.path) || '',
      title,
      url: win.url || null,
    };
    return flushed ? [flushed] : [];
  }

  /** 暂停 / 锁屏 / 退出时调用 */
  flush() {
    const seg = this._close();
    return seg ? [seg] : [];
  }
}
