// 收工核对确认：把用户明确选定的状态与后续安排写回任务，并保存当天快照。
// 只有在用户点击“确认核对结果”后才会调用，系统不会自动调用。

import { addDays, isDateStr } from '../../shared/dates.js';
import { STATUSES } from '../store.js';
import { cleanText, findTask } from './tasks.js';
import { regenerateReport } from './report.js';
import { refreshPristineDailyDraft } from './report-draft.js';
import { getReviewCandidates } from './view.js';

function sanitizeEvidence(value) {
  if (!Array.isArray(value)) return null;
  return value
    .map((v) => cleanText(v, 300))
    .filter(Boolean)
    .slice(0, 10);
}

export function applyReview(state, date, decisions, now = Date.now()) {
  if (!Array.isArray(decisions)) return { ok: false, error: '缺少核对结果' };

  const candidates = getReviewCandidates(state, date);
  const candidateOrder = candidates.map((t) => t.id);
  const existingReview = state.reviews[date] || null;
  const existingById = new Map(((existingReview && existingReview.items) || []).map((i) => [i.taskId, i]));

  const decisionById = new Map();
  for (const d of decisions) {
    if (!d || typeof d.taskId !== 'string') continue;
    if (!STATUSES.includes(d.finalStatus)) return { ok: false, error: '存在不合法的状态选项' };
    decisionById.set(d.taskId, d);
  }

  // 候选任务在前（保持稳定顺序），再追加已有快照里的任务
  const orderedIds = [];
  for (const id of candidateOrder) if (!orderedIds.includes(id)) orderedIds.push(id);
  for (const d of decisions) {
    if (d && typeof d.taskId === 'string' && !orderedIds.includes(d.taskId)) orderedIds.push(d.taskId);
  }

  const items = [];

  for (const taskId of orderedIds) {
    const task = findTask(state, taskId);
    const existing = existingById.get(taskId) || null;
    const d = decisionById.get(taskId);

    if (!task) {
      // 任务已被删除时保留旧快照（如果有）
      if (existing) items.push(existing);
      continue;
    }
    if (!d) {
      // 本次没有对这项做决定：如果之前核对过则原样保留，否则不纳入快照
      if (existing) items.push(existing);
      continue;
    }

    const finalStatus = d.finalStatus;
    let action;
    if (finalStatus === 'done') action = 'done';
    else if (finalStatus === 'cancelled') action = 'cancel';
    else if (d.action === 'defer' || d.action === 'snooze' || d.action === 'keep') action = d.action;
    else action = 'keep';

    const reason = typeof d.reason === 'string'
      ? cleanText(d.reason, 300)
      : (existing ? existing.reason : task.reason) || '';
    const nextStep = typeof d.nextStep === 'string'
      ? cleanText(d.nextStep, 300)
      : (existing ? existing.nextStep : task.nextStep) || '';

    let followUpDate = isDateStr(d.followUpDate) ? d.followUpDate : null;
    if (action === 'defer') {
      // 顺延必须落到未来的某一天；没填或填了今天及更早，默认顺延到明天
      if (!followUpDate || followUpDate <= date) followUpDate = addDays(date, 1);
    } else if (action === 'keep') {
      followUpDate = date;
    } else if (action === 'done' || action === 'cancel') {
      followUpDate = null;
    }

    const evidence = sanitizeEvidence(d.evidence) ?? (existing && existing.evidence) ?? [];

    // 写回任务
    task.reason = reason;
    task.nextStep = nextStep;
    task.updatedAt = now;
    task.decidedOn = date;
    task.decision = action;
    task.evidenceNote = evidence.join('；');
    task.followUpDate = followUpDate;

    if (finalStatus === 'done') {
      task.status = 'done';
      task.completedOn = date;
      task.cancelledOn = null;
      task.plannedDate = date;
    } else if (finalStatus === 'cancelled') {
      task.status = 'cancelled';
      task.cancelledOn = date;
      task.completedOn = null;
      task.plannedDate = null;
    } else {
      task.status = finalStatus;
      task.completedOn = null;
      task.cancelledOn = null;
      if (action === 'defer') {
        task.plannedDate = followUpDate;
        task.carriedFrom = date;
        task.origin = 'carryover';
      } else if (action === 'keep') {
        task.plannedDate = date;
      } else {
        // 暂缓：移出今日计划，由用户之后在“已暂缓”里恢复
        task.plannedDate = null;
      }
    }

    items.push({
      taskId,
      title: task.title,
      finalStatus,
      action,
      reason,
      nextStep,
      followUpDate,
      evidence,
      carriedFrom: task.carriedFrom || null,
      at: now,
    });
  }

  state.reviews[date] = { confirmedAt: now, items };
  regenerateReport(state, date, now);
  refreshPristineDailyDraft(state, date, now);
  return { ok: true, review: state.reviews[date], report: state.reports[date] };
}
