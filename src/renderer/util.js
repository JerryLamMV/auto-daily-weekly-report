// 渲染进程公共工具（经典脚本，挂在 window.ADW 命名空间下，供 views.js / app.js 使用）。
(function () {
  'use strict';
  const ADW = (window.ADW = {});

  ADW.STATUS_ORDER = ['not_started', 'in_progress', 'done', 'blocked', 'cancelled'];
  ADW.STATUS_LABELS = {
    not_started: '未开始',
    in_progress: '进行中',
    done: '已完成',
    blocked: '受阻',
    cancelled: '取消',
  };
  ADW.ACTION_LABELS = {
    done: '完成',
    defer: '顺延',
    keep: '继续处理',
    snooze: '暂缓',
    cancel: '取消',
  };

  ADW.esc = function (value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  };

  ADW.$ = (sel, root) => (root || document).querySelector(sel);
  ADW.$$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const p2 = (n) => String(n).padStart(2, '0');

  ADW.localToday = function () {
    const d = new Date();
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  };

  ADW.addDaysStr = function (dateStr, n) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const dt = new Date(y, m - 1, d + n);
    return `${dt.getFullYear()}-${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}`;
  };

  ADW.startOfWeekStr = function (dateStr) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    const day = dt.getDay();
    const offset = day === 0 ? -6 : 1 - day;
    dt.setDate(dt.getDate() + offset);
    return `${dt.getFullYear()}-${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}`;
  };

  ADW.fmtClock = function (ts) {
    const d = new Date(ts);
    return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  };

  ADW.fmtDur = function (sec) {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s} 秒`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    const r = m % 60;
    return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
  };

  ADW.fmtMin = function (sec) {
    const m = Math.floor(Math.max(0, sec) / 60);
    if (m < 1) return '不足 1 分钟';
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    const r = m % 60;
    return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
  };

  ADW.truncate = function (text, max) {
    const s = String(text || '');
    return s.length > max ? `${s.slice(0, max)}…` : s;
  };

  let toastTimer = null;
  ADW.toast = function (message, kind) {
    const el = ADW.$('#toast');
    if (!el) return;
    el.textContent = message;
    el.className = `toast${kind === 'error' ? ' error' : ''}`;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  };
})();
