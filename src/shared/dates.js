// 日期与格式化工具：全部按本地时区处理，避免跨时区时“今天”错位。

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toDateStr(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function isDateStr(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export function parseDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

export function addDays(dateStr, n) {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() + n);
  return toDateStr(d);
}

export function diffDays(a, b) {
  return Math.round((parseDate(a).getTime() - parseDate(b).getTime()) / 86400000);
}

// 周一为一周起点（周日归到刚过去的这一周）
export function startOfWeek(dateStr) {
  const day = parseDate(dateStr).getDay();
  const offset = day === 0 ? -6 : 1 - day;
  return addDays(dateStr, offset);
}

export function weekRange(dateStr) {
  const start = startOfWeek(dateStr);
  return { start, end: addDays(start, 6) };
}

export function formatClock(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDateTime(ts) {
  const d = new Date(ts);
  return `${toDateStr(d)} ${formatClock(ts)}`;
}

// 把秒数格式化成“1 小时 20 分 / 35 分钟 / 20 秒”
export function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} 秒`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

// 精确到分钟的时长（用于列表里的“40 分钟”）
export function formatMinutes(sec) {
  const mins = Math.floor(Math.max(0, sec) / 60);
  if (mins < 1) return '不足 1 分钟';
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}
