// 任务（计划事项）的创建、修改、删除。所有手动改动都会走这里，便于保持一致的状态字段。

import { randomUUID } from 'node:crypto';
import { isDateStr, toDateStr } from '../../shared/dates.js';
import { STATUSES } from '../store.js';
import { regenerateReport } from './report.js';
import { refreshPristineDailyDraft } from './report-draft.js';

export function cleanText(value, max = 300) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function cleanMultiline(value, max = 2000) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

export function findTask(state, id) {
  return state.tasks.find((t) => t.id === id) || null;
}

export function createTask(state, { title, date, status = 'not_started', now = Date.now() }) {
  const text = cleanText(title, 200);
  if (!text) return { ok: false, error: '任务标题不能为空' };
  if (!isDateStr(date)) return { ok: false, error: '日期不合法' };
  const finalStatus = STATUSES.includes(status) ? status : 'not_started';
  const task = {
    id: randomUUID(),
    title: text,
    plannedDate: date,
    status: finalStatus,
    reason: '',
    nextStep: '',
    followUpDate: null,
    origin: 'plan',
    carriedFrom: null,
    createdAt: now,
    updatedAt: now,
    completedOn: null,
    cancelledOn: null,
    decidedOn: null,
    decision: null,
    evidenceNote: '',
  };
  state.tasks.push(task);
  return { ok: true, task };
}

/** 手动编辑任务（今日进展页面 / 重新打开计划）。 */
export function updateTask(state, id, patch, now = Date.now()) {
  const task = findTask(state, id);
  if (!task) return { ok: false, error: '任务不存在' };
  const p = patch || {};
  const today = toDateStr(now);
  const before = { status: task.status, plannedDate: task.plannedDate, followUpDate: task.followUpDate };

  if (typeof p.title === 'string') {
    const title = cleanText(p.title, 200);
    if (!title) return { ok: false, error: '任务标题不能为空' };
    task.title = title;
  }
  if (typeof p.reason === 'string') task.reason = cleanText(p.reason, 300);
  if (typeof p.nextStep === 'string') task.nextStep = cleanText(p.nextStep, 300);

  if (p.followUpDate === null || p.followUpDate === '') task.followUpDate = null;
  else if (isDateStr(p.followUpDate)) task.followUpDate = p.followUpDate;

  if (p.plannedDate === null || p.plannedDate === '') {
    task.plannedDate = null;
  } else if (isDateStr(p.plannedDate) && p.plannedDate !== task.plannedDate) {
    if (p.plannedDate > today) {
      task.carriedFrom = today;
      task.origin = 'carryover';
    }
    task.plannedDate = p.plannedDate;
  }

  if (p.status && STATUSES.includes(p.status)) {
    const next = p.status;
    if (next === 'done') {
      task.status = 'done';
      task.completedOn = today;
      task.cancelledOn = null;
      task.plannedDate = task.plannedDate || today;
    } else if (next === 'cancelled') {
      task.status = 'cancelled';
      task.cancelledOn = today;
      task.completedOn = null;
      task.plannedDate = null;
    } else {
      task.status = next;
      if (before.status === 'done') task.completedOn = null;
      if (before.status === 'cancelled') task.cancelledOn = null;
      if (task.plannedDate == null) task.plannedDate = today; // 从“已暂缓”恢复
    }
  }

  task.updatedAt = now;

  const synced = syncReviewSnapshot(state, task, now);
  if (synced) {
    regenerateReport(state, task.decidedOn, now);
    refreshPristineDailyDraft(state, task.decidedOn, now);
  }

  return { ok: true, task };
}

export function deleteTask(state, id) {
  const index = state.tasks.findIndex((t) => t.id === id);
  if (index < 0) return { ok: false, error: '任务不存在' };
  const id2 = id;
  for (const review of Object.values(state.reviews)) {
    if (review && Array.isArray(review.items) && review.items.some((i) => i.taskId === id2)) {
      return { ok: false, error: '该任务已被收工核对记录，不能删除；可将状态改为“取消”' };
    }
  }
  state.tasks.splice(index, 1);
  return { ok: true };
}

function deriveAction(task, date) {
  if (task.status === 'done') return 'done';
  if (task.status === 'cancelled') return 'cancel';
  if (task.plannedDate == null) return 'snooze';
  if (task.plannedDate > date) return 'defer';
  return 'keep';
}

/**
 * 如果当天已完成收工核对，且用户在“当天”之内又手动改了任务，就把改动同步进当天快照，
 * 保证当天日报与今日进展一致。跨天之后修改不回写历史。
 */
export function syncReviewSnapshot(state, task, now = Date.now()) {
  const today = toDateStr(now);
  if (task.decidedOn !== today) return false;
  const review = state.reviews[today];
  if (!review) return false;
  const item = review.items.find((i) => i.taskId === task.id);
  if (!item) return false;
  item.title = task.title;
  item.finalStatus = task.status;
  item.reason = task.reason || '';
  item.nextStep = task.nextStep || '';
  item.followUpDate = task.followUpDate || null;
  item.carriedFrom = task.carriedFrom || null;
  item.action = deriveAction(task, today);
  item.at = now;
  return true;
}
