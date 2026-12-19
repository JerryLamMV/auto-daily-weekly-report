// 活动片段存储、清理与展示聚合。

import { addDays, formatClock, formatMinutes, toDateStr } from '../../shared/dates.js';

/** 追加片段；与上一条完全衔接（同应用、同标题、时间连续）时合并，返回是否新增了一条 */
export function appendActivity(state, seg) {
  if (!seg) return false;
  const acts = state.activities;
  const last = acts[acts.length - 1];
  const contiguous = last && seg.start - last.end <= 1000;
  if (last && contiguous && last.date === seg.date && last.app === seg.app && last.title === seg.title && last.exe === seg.exe) {
    last.end = Math.max(last.end, seg.end);
    return false;
  }
  acts.push(seg);
  return true;
}

/** 只保留最近 retentionDays 天（含今天）的活动 */
export function pruneActivities(state, today) {
  const days = state.settings.retentionDays || 30;
  const cutoff = addDays(today, -(days - 1));
  const before = state.activities.length;
  state.activities = state.activities.filter((a) => a.date >= cutoff);
  return before - state.activities.length;
}

export function listActivities(state, date) {
  return state.activities
    .filter((a) => a.date === date)
    .slice()
    .sort((a, b) => a.start - b.start);
}

function segSeconds(seg) {
  return Math.max(0, Math.round((seg.end - seg.start) / 1000));
}

/**
 * 把同一天连续的活动片段按应用聚成时间块，块内再按标题汇总。
 * 用于“时间线”页面展示，避免每 5 秒一条刷屏。
 */
export function buildBlocks(segments) {
  const blocks = [];
  for (const seg of segments) {
    let block = blocks[blocks.length - 1];
    const contiguous = block && block.app === seg.app && seg.start - block.end <= 2 * 60 * 1000;
    if (!contiguous) {
      block = { app: seg.app, start: seg.start, end: seg.end, sec: 0, titles: new Map() };
      blocks.push(block);
    }
    block.start = Math.min(block.start, seg.start);
    block.end = Math.max(block.end, seg.end);
    const dur = segSeconds(seg);
    block.sec += dur;
    const entry = block.titles.get(seg.title) || { title: seg.title, sec: 0, count: 0 };
    entry.sec += dur;
    entry.count += 1;
    block.titles.set(seg.title, entry);
  }
  return blocks.map((b) => ({
    app: b.app,
    start: b.start,
    end: b.end,
    sec: b.sec,
    titles: [...b.titles.values()].sort((x, y) => y.sec - x.sec),
  }));
}

export function buildTimeline(state, date) {
  const segments = listActivities(state, date);
  const totalSec = segments.reduce((sum, s) => sum + segSeconds(s), 0);
  const byAppMap = new Map();
  for (const s of segments) {
    const entry = byAppMap.get(s.app) || { app: s.app, sec: 0, count: 0 };
    entry.sec += segSeconds(s);
    entry.count += 1;
    byAppMap.set(s.app, entry);
  }
  const byApp = [...byAppMap.values()].sort((a, b) => b.sec - a.sec);
  const blocks = buildBlocks(segments).map((b) => ({
    ...b,
    timeRange: `${formatClock(b.start)}–${formatClock(b.end)}`,
    duration: formatMinutes(b.sec),
  }));
  const captures = state.captures
    .filter((c) => toDateStr(c.ts) === date)
    .slice()
    .sort((a, b) => b.ts - a.ts)
    .map((c) => ({
      ...c,
      clock: formatClock(c.ts),
      taskTitle: c.taskId ? ((state.tasks.find((t) => t.id === c.taskId) || {}).title || '') : '',
    }));
  return { date, totalSec, byApp, blocks, segments, captures };
}
