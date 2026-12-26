// 规则版“AI 建议”：只根据线索提出待确认建议，绝不自动改写任务状态。
// 关键规则：
//   1) 今天没看到相关活动 ≠ 任务没完成 → 无线索时返回“线索不足”，交由用户自己确认；
//   2) 只打开过某个应用 ≠ 工作已完成 → 窗口活动最多只能建议“可能进行中”；
//   3) 只有“手动记录里明确写了完成结果”（或用户自己已标记完成）才会建议“已完成”。

import { formatClock, formatMinutes, toDateStr } from '../../shared/dates.js';
import { extractTokens, matchTokens, matchScore } from './keywords.js';
import { getReviewCandidates } from './view.js';

const MAX_CAPTURE_EVIDENCE = 5;
const MAX_ACTIVITY_EVIDENCE = 4;
const SPAN_GAP_MS = 2 * 60 * 1000;
// 关键词命中强度门槛：中文二元组每个 2 分、拉丁词 3 分；单命中一个泛化二元组（如“客户”）不算线索
const MIN_MATCH_SCORE = 4;

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function describeEvidence(ev) {
  if (ev.kind === 'capture') {
    let text = `手动记录 ${formatClock(ev.ts)}「${truncate(ev.text, 60)}」`;
    if (ev.captureKind === 'done') text += '（标记为完成结果）';
    return text;
  }
  const title = ev.title ? ` · ${truncate(ev.title, 50)}` : '（无标题）';
  return `应用活动 ${formatClock(ev.start)}–${formatClock(ev.end)} ${ev.app}${title}（${formatMinutes(ev.sec)}）`;
}

/** 为某个任务收集当天线索（手动记录 + 窗口活动），返回结构化证据列表 */
export function computeEvidence(state, date, task) {
  const tokens = extractTokens(task.title);
  const evidence = [];

  const captures = state.captures.filter((c) => toDateStr(c.ts) === date);
  const matchedCaptures = [];
  for (const c of captures) {
    const linked = c.taskId === task.id;
    const matched = !linked && !c.taskId && tokens.size > 0 ? matchTokens(tokens, c.text) : [];
    if (!linked && matchScore(matched) < MIN_MATCH_SCORE) continue;
    matchedCaptures.push({
      kind: 'capture',
      id: c.id,
      ts: c.ts,
      text: c.text,
      captureKind: c.kind === 'done' ? 'done' : 'note',
      linked,
      matches: matched,
      score: linked ? 100 : matchScore(matched),
      evidence: {
        kind: 'capture',
        id: c.id,
        ts: c.ts,
        text: c.text,
        captureKind: c.kind === 'done' ? 'done' : 'note',
        linked,
      },
    });
  }
  matchedCaptures.sort((a, b) => (
    (Number(b.captureKind === 'done') - Number(a.captureKind === 'done'))
    || (b.linked - a.linked)
    || (b.score - a.score)
    || (b.ts - a.ts)
  ));
  const doneCaptures = matchedCaptures.filter((capture) => capture.captureKind === 'done');
  const noteCaptures = matchedCaptures.filter((capture) => capture.captureKind !== 'done');
  for (const capture of doneCaptures) evidence.push(capture.evidence);
  for (const capture of noteCaptures.slice(0, MAX_CAPTURE_EVIDENCE)) evidence.push(capture.evidence);

  if (tokens.size > 0) {
    // 窗口活动：命中词元的片段，相邻同应用同标题的合成一段
    const acts = state.activities
      .filter((a) => a.date === date)
      .slice()
      .sort((a, b) => a.start - b.start);
    const spans = [];
    let current = null;
    let maxScore = 0;
    for (let i = 0; i < acts.length; i += 1) {
      const a = acts[i];
      const matched = matchTokens(tokens, a.title || '');
      if (matchScore(matched) < MIN_MATCH_SCORE) {
        current = null;
        maxScore = 0;
        continue;
      }
      const score = matchScore(matched);
      if (
        current &&
        current.app === a.app &&
        current.title === (a.title || '') &&
        a.start - current.end <= SPAN_GAP_MS
      ) {
        current.end = Math.max(current.end, a.end);
        current.sec += Math.max(0, Math.round((a.end - a.start) / 1000));
        current.score = Math.max(current.score, score);
      } else {
        current = {
          kind: 'activity',
          app: a.app,
          title: a.title || '',
          start: a.start,
          end: a.end,
          sec: Math.max(0, Math.round((a.end - a.start) / 1000)),
          score,
        };
        spans.push(current);
        if (score > maxScore) maxScore = score;
      }
    }
    spans.sort((x, y) => (y.score - x.score) || (y.sec - x.sec));
    for (const span of spans.slice(0, MAX_ACTIVITY_EVIDENCE)) {
      evidence.push({
        kind: 'activity',
        app: span.app,
        title: span.title,
        start: span.start,
        end: span.end,
        sec: span.sec,
      });
    }
  }

  return evidence;
}

/** 根据线索给出建议：只能是“可能已完成 / 可能进行中 / 线索不足”，不会降级为“未完成” */
export function buildSuggestion(evidence) {
  if (evidence.some((e) => e.kind === 'capture' && e.captureKind === 'done')) {
    return {
      status: 'done',
      label: '可能已完成',
      reason: '有标记为“完成结果”的手动记录',
      confidence: 'medium',
      source: 'rule',
    };
  }
  if (evidence.length > 0) {
    return {
      status: 'in_progress',
      label: '可能进行中',
      reason: '今天有与该任务相关的活动或手动记录',
      confidence: 'low',
      source: 'rule',
    };
  }
  return {
    status: null,
    label: '线索不足',
    reason: '今天没有找到与该任务相关的活动或手动记录。系统不会据此判定未完成，请自行确认。',
    confidence: 'none',
    source: 'rule',
  };
}

/** 生成某天的收工核对草稿（待用户逐项确认） */
export function computeReviewDraft(state, date) {
  const review = state.reviews[date] || null;
  const candidates = getReviewCandidates(state, date);

  const items = candidates.map((task) => {
    const existing = review ? review.items.find((i) => i.taskId === task.id) || null : null;
    const evidenceRaw = computeEvidence(state, date, task);
    const evidence = evidenceRaw.map(describeEvidence);

    let suggestion;
    if (task.status === 'done' && !existing) {
      suggestion = {
        status: 'done',
        label: '已标记为完成',
        reason: '你在“今天”里已手动标记为已完成',
        confidence: 'high',
        source: 'user',
      };
    } else {
      suggestion = buildSuggestion(evidenceRaw);
    }

    return {
      taskId: task.id,
      title: task.title,
      currentStatus: task.status,
      plannedDate: task.plannedDate || null,
      carriedFrom: task.carriedFrom || null,
      reason: task.reason || '',
      nextStep: task.nextStep || '',
      followUpDate: task.followUpDate || null,
      suggestion,
      evidence,
      confirmed: existing
        ? {
            finalStatus: existing.finalStatus,
            action: existing.action,
            reason: existing.reason || '',
            nextStep: existing.nextStep || '',
            followUpDate: existing.followUpDate || null,
          }
        : null,
      confirmedAt: review ? review.confirmedAt : null,
    };
  });

  return {
    date,
    confirmed: Boolean(review),
    confirmedAt: review ? review.confirmedAt : null,
    items,
  };
}
