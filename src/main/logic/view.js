// “今日进展”的读模型：未核对时按任务当前状态实时计算；核对后按当天的核对快照展示，
// 这样后续几天继续推进任务时不会改写历史日报。

export function buildDayView(state, date) {
  const review = state.reviews[date] || null;
  const reviewItems = review ? review.items : [];
  const reviewedIds = new Set(reviewItems.map((i) => i.taskId));
  const tasksById = new Map(state.tasks.map((t) => [t.id, t]));

  const done = [];
  const unfinished = [];
  const snoozed = [];
  const cancelled = [];

  for (const ri of reviewItems) {
    const task = tasksById.get(ri.taskId);
    const item = {
      id: ri.taskId,
      title: ri.title || (task && task.title) || '（已删除的任务）',
      status: ri.finalStatus,
      reason: ri.reason || '',
      nextStep: ri.nextStep || '',
      followUpDate: ri.followUpDate || null,
      plannedDate: ri.action === 'keep' ? date : (ri.followUpDate || (task && task.plannedDate) || null),
      carriedFrom: ri.carriedFrom || (task && task.carriedFrom) || null,
      action: ri.action || null,
      evidence: Array.isArray(ri.evidence) ? ri.evidence : [],
      decided: true,
      fromReview: true,
    };
    if (ri.finalStatus === 'done') done.push(item);
    else if (ri.finalStatus === 'cancelled') cancelled.push(item);
    else if (ri.action === 'snooze') snoozed.push(item);
    else unfinished.push(item);
  }

  // 尚未纳入核对的任务（未核对当天的全部任务，或核对后又临时新增的任务）
  for (const t of state.tasks) {
    if (reviewedIds.has(t.id)) continue;
    const item = {
      id: t.id,
      title: t.title,
      status: t.status,
      reason: t.reason || '',
      nextStep: t.nextStep || '',
      followUpDate: t.followUpDate || null,
      plannedDate: t.plannedDate || null,
      carriedFrom: t.carriedFrom || null,
      action: t.decision || null,
      evidence: [],
      decided: t.decidedOn === date,
      fromReview: false,
    };
    if (t.status === 'done' && t.completedOn === date) done.push(item);
    else if (t.status === 'cancelled' && t.cancelledOn === date) cancelled.push(item);
    else if (t.plannedDate === date && t.status !== 'done' && t.status !== 'cancelled') unfinished.push(item);
    else if (t.status === 'blocked' && !t.plannedDate && t.decidedOn === date) snoozed.push(item);
  }

  const summary = {
    done: done.length,
    unfinished: unfinished.length,
    snoozed: snoozed.length,
    cancelled: cancelled.length,
  };

  return {
    date,
    confirmed: Boolean(review),
    confirmedAt: review ? review.confirmedAt : null,
    summary,
    done,
    unfinished,
    snoozed,
    cancelled,
  };
}

/** 收工核对要覆盖的任务：当天计划内 / 当天完成 / 上次核对过但尚未完成的 */
export function getReviewCandidates(state, date) {
  const review = state.reviews[date] || null;
  const seen = new Set();
  const ids = [];
  if (review) {
    for (const it of review.items) {
      if (state.tasks.some((t) => t.id === it.taskId) && !seen.has(it.taskId)) {
        seen.add(it.taskId);
        ids.push(it.taskId);
      }
    }
  }
  for (const t of state.tasks) {
    if (seen.has(t.id)) continue;
    if (t.status === 'cancelled') continue;
    if (t.plannedDate === date || t.completedOn === date) {
      seen.add(t.id);
      ids.push(t.id);
    }
  }
  const tasks = ids.map((id) => state.tasks.find((t) => t.id === id)).filter(Boolean);
  const order = { blocked: 0, in_progress: 1, not_started: 2, done: 3, cancelled: 4 };
  return tasks.sort((a, b) => {
    const oa = order[a.status] ?? 9;
    const ob = order[b.status] ?? 9;
    if (oa !== ob) return oa - ob;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
}
