// 纯视图渲染：把 IPC 返回的数据拼成 HTML / 填进表单。交互逻辑在 app.js。
(function () {
  'use strict';
  const ADW = window.ADW;
  const { esc, STATUS_LABELS, STATUS_ORDER, ACTION_LABELS } = ADW;

  function sectionTitle(label, count, cls, hint) {
    return `<div class="section-title ${cls || ''}">
      <span>${esc(label)}</span>
      <span class="count">${count}</span>
      ${hint ? `<span class="section-hint">${esc(hint)}</span>` : ''}
    </div>`;
  }

  function evidenceList(evidence, max) {
    if (!evidence || !evidence.length) return '';
    const shown = max ? evidence.slice(0, max) : evidence;
    const more = evidence.length - shown.length;
    return `<ul class="evidence">${shown.map((e) => `<li>${esc(e)}</li>`).join('')}${more > 0 ? `<li class="muted">…还有 ${more} 条线索，收工核对时可查看</li>` : ''}</ul>`;
  }

  function statusSelect(item) {
    const options = STATUS_ORDER.map(
      (s) => `<option value="${s}"${s === item.status ? ' selected' : ''}>${STATUS_LABELS[s]}</option>`,
    ).join('');
    return `<select class="status-select" data-action="status" data-id="${esc(item.id)}" title="手动调整状态">${options}</select>`;
  }

  function taskRow(item, ctx) {
    const evidence = ctx.evidence || [];
    const status = item.status;
    const sub = [];
    if (item.carriedFrom && item.carriedFrom !== ctx.today) {
      sub.push(`<span class="kv"><b>顺延自</b> ${esc(item.carriedFrom)}</span>`);
    }
    if (item.reason) sub.push(`<span class="kv"><b>原因</b> ${esc(item.reason)}</span>`);
    if (item.nextStep) sub.push(`<span class="kv next-step"><b>下一步</b> ${esc(item.nextStep)}</span>`);
    if (item.followUpDate && status !== 'done' && status !== 'cancelled' && item.followUpDate !== ctx.today) {
      sub.push(`<span class="kv"><b>计划</b> ${esc(item.followUpDate)}</span>`);
    }
    if (item.fromReview && item.action && item.action !== 'done' && item.action !== 'cancel') {
      const tone = item.action === 'defer' ? 'primary' : item.action === 'snooze' ? 'warn' : '';
      sub.push(`<span class="tag ${tone}">${esc(ACTION_LABELS[item.action] || item.action)}</span>`);
    }

    const cls = ['task-row'];
    if (status === 'done') cls.push('is-done');
    if (status === 'cancelled') cls.push('is-cancelled');

    let controls = statusSelect(item);
    if (ctx.mode === 'snoozed') {
      controls = `<button type="button" class="btn ghost small" data-action="resume" data-id="${esc(item.id)}">恢复到今天</button>` + controls;
    }
    if (!item.fromReview) {
      controls += `<button type="button" class="icon-btn" data-action="delete" data-id="${esc(item.id)}" title="删除任务">✕</button>`;
    }

    return `<div class="${cls.join(' ')}" data-row-id="${esc(item.id)}">
      <span class="status-dot st-${esc(status)}"></span>
      <div class="task-main">
        <div class="task-title">${esc(item.title)}</div>
        ${sub.length ? `<div class="task-sub">${sub.join('')}</div>` : ''}
        ${evidenceList(evidence, 3)}
      </div>
      ${controls}
    </div>`;
  }

  ADW.renderTodaySections = function (view, draft, backlog, today) {
    const evidenceByTask = new Map();
    for (const it of (draft && draft.items) || []) evidenceByTask.set(it.taskId, it.evidence || []);
    const parts = [];

    // 未完成
    parts.push(sectionTitle(
      '未完成', view.unfinished.length, '',
      view.confirmed ? '' : '点右上角“收工核对”补原因、下一步与计划日期',
    ));
    if (!view.unfinished.length) {
      const hint = !view.confirmed && draft && draft.items.length === 0
        ? '还没有任务 —— 先在上方添加今天计划做的事'
        : '这一天没有未完成的事项';
      parts.push(`<div class="empty">${esc(hint)}</div>`);
    } else {
      parts.push('<div class="task-list">');
      for (const it of view.unfinished) {
        parts.push(taskRow(it, {
          mode: 'unfinished',
          today,
          evidence: it.evidence && it.evidence.length ? it.evidence : evidenceByTask.get(it.id) || [],
        }));
      }
      parts.push('</div>');
    }

    // 已完成
    parts.push(sectionTitle('已完成', view.done.length, 'done-title'));
    if (!view.done.length) {
      parts.push('<div class="empty">还没有完成的事项</div>');
    } else {
      parts.push('<div class="task-list">');
      for (const it of view.done) {
        parts.push(taskRow(it, {
          mode: 'done',
          today,
          evidence: it.evidence && it.evidence.length ? it.evidence : evidenceByTask.get(it.id) || [],
        }));
      }
      parts.push('</div>');
    }

    // 当天暂缓
    if (view.snoozed.length) {
      parts.push(sectionTitle('暂缓', view.snoozed.length, 'warn-title', '已移出今天的计划'));
      parts.push('<div class="task-list">');
      for (const it of view.snoozed) {
        parts.push(taskRow(it, { mode: 'snoozed', today, evidence: it.evidence || [] }));
      }
      parts.push('</div>');
    }

    // 更早暂缓、尚未安排日期的事项
    const snoozedIds = new Set(view.snoozed.map((i) => i.id));
    const backlogItems = (backlog || []).filter((b) => !snoozedIds.has(b.id));
    if (backlogItems.length) {
      parts.push(sectionTitle('已暂缓（未安排日期）', backlogItems.length, 'warn-title', '恢复后会回到今天'));
      parts.push('<div class="task-list">');
      for (const b of backlogItems) {
        parts.push(`<div class="task-row" data-row-id="${esc(b.id)}">
          <span class="status-dot st-blocked"></span>
          <div class="task-main">
            <div class="task-title">${esc(b.title)}</div>
            <div class="task-sub">
              ${b.reason ? `<span class="kv"><b>原因</b> ${esc(b.reason)}</span>` : ''}
              ${b.nextStep ? `<span class="kv next-step"><b>下一步</b> ${esc(b.nextStep)}</span>` : ''}
              ${b.followUpDate ? `<span class="kv"><b>原计划日期</b> ${esc(b.followUpDate)}</span>` : ''}
            </div>
          </div>
          <button type="button" class="btn ghost small" data-action="resume" data-id="${esc(b.id)}">恢复到今天</button>
        </div>`);
      }
      parts.push('</div>');
    }

    // 已取消
    if (view.cancelled.length) {
      parts.push(sectionTitle('已取消', view.cancelled.length));
      parts.push('<div class="task-list">');
      for (const it of view.cancelled) {
        parts.push(taskRow(it, { mode: 'cancelled', today, evidence: it.evidence || [] }));
      }
      parts.push('</div>');
    }

    return parts.join('');
  };

  ADW.renderTimeline = function (data) {
    const appsEl = ADW.$('#timeline-apps');
    const capsEl = ADW.$('#timeline-captures');
    const blocksEl = ADW.$('#timeline-blocks');
    ADW.$('#timeline-total').textContent = data.totalSec > 0
      ? `共记录 ${ADW.fmtDur(data.totalSec)} · ${data.byApp.length} 个应用`
      : '没有活动记录';

    if (!data.byApp.length) {
      appsEl.innerHTML = '<h3>应用时长</h3><div class="empty">这一天还没有活动记录（可能处于暂停状态，或没有可记录的前台窗口）</div>';
    } else {
      const max = Math.max(...data.byApp.map((a) => a.sec), 1);
      appsEl.innerHTML = `<h3>应用时长</h3>${data.byApp.map((a) => `
        <div class="app-row">
          <span class="app-name" title="${esc(a.app)}">${esc(a.app)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(3, Math.round((a.sec / max) * 100))}%"></div></div>
          <span class="app-dur">${esc(ADW.fmtDur(a.sec))}</span>
        </div>`).join('')}`;
    }

    if (!data.captures.length) {
      capsEl.innerHTML = '<h3>手动补记</h3><div class="empty">这一天没有手动补记</div>';
    } else {
      capsEl.innerHTML = `<h3>手动补记（${data.captures.length}）</h3>${data.captures.map((c) => `
        <div class="capture-row">
          <span class="capture-time">${esc(c.clock)}</span>
          <div class="capture-text">
            <div class="capture-msg">${esc(c.text)}</div>
            <div class="capture-meta">${c.kind === 'done' ? '<span class="tag ok">完成结果</span>' : '<span class="tag">进展</span>'}${c.taskTitle ? `<span class="tag primary">${esc(ADW.truncate(c.taskTitle, 24))}</span>` : ''}</div>
          </div>
        </div>`).join('')}`;
    }

    const blocks = data.blocks || [];
    const shown = blocks.slice(-160);
    if (!shown.length) {
      blocksEl.innerHTML = '<h3>应用与窗口</h3><div class="empty">这一天还没有窗口活动记录</div>';
    } else {
      const head = `<h3>应用与窗口${blocks.length > shown.length ? `（仅显示最近 ${shown.length} / ${blocks.length} 段）` : ''}</h3>`;
      blocksEl.innerHTML = head + shown.map((b) => `
        <div class="block">
          <div class="block-time">${esc(b.timeRange)}</div>
          <div>
            <div class="block-head">
              <span class="block-app">${esc(b.app)}</span>
              <span class="block-dur">${esc(b.duration)}</span>
            </div>
            <div class="block-titles">
              ${b.titles.slice(0, 6).map((t) => `
                <div class="block-title-row">
                  <span class="block-title-text" title="${esc(t.title)}">${esc(t.title || '（无标题窗口）')}</span>
                  <span class="block-title-dur">${esc(ADW.fmtMin(t.sec))}</span>
                </div>`).join('')}
              ${b.titles.length > 6 ? `<div class="block-title-row muted">…还有 ${b.titles.length - 6} 个窗口</div>` : ''}
            </div>
          </div>
        </div>`).join('');
    }
  };

  ADW.renderReportView = function ({ draft, sources, dirty, loading, editorText, reportType }) {
    for (const btn of ADW.$$('[data-report-type]')) {
      btn.classList.toggle('active', btn.dataset.reportType === reportType);
    }

    const pill = ADW.$('#report-status');
    if (draft && draft.reviewedAt) {
      pill.textContent = dirty ? '已审核 · 有未保存修改' : `已审核 · ${ADW.fmtClock(draft.reviewedAt)}`;
      pill.className = `pill ${dirty ? 'pill-draft' : 'pill-confirmed'}`;
    } else {
      pill.textContent = '草稿 · 待审核';
      pill.className = 'pill pill-draft';
    }
    ADW.$('#report-dirty-badge').hidden = !dirty;

    const reviewBtn = ADW.$('#btn-review-report');
    reviewBtn.textContent = draft && draft.reviewedAt ? '取消审核标记' : '标记已审核';
    reviewBtn.className = `btn ${draft && draft.reviewedAt ? 'ghost' : 'primary'}`;
    reviewBtn.disabled = !draft || loading;
    ADW.$('#btn-save-report').disabled = !draft || loading;
    ADW.$('#btn-regen-report').disabled = !draft || loading;

    const editor = ADW.$('#report-editor');
    if (editor.value !== editorText) editor.value = editorText || '';

    if (!draft) {
      ADW.$('#report-meta').textContent = loading ? '正在生成草稿…' : '';
      ADW.$('#report-period-label').textContent = '';
      ADW.$('#report-sources').innerHTML = '<div class="empty">正在汇总本期工作素材…</div>';
      return;
    }

    ADW.$('#report-period-label').textContent = draft.type === 'weekly'
      ? `周期：${draft.periodStart} 至 ${draft.periodEnd}`
      : `日期：${draft.periodStart}`;
    ADW.$('#report-meta').textContent = `更新于 ${ADW.fmtClock(draft.updatedAt)} · ${draft.edited ? '手动修改已保存' : '规则自动生成'}`;

    if (!sources) {
      ADW.$('#report-sources').innerHTML = '';
      return;
    }
    const isWeekly = draft.type === 'weekly';
    const reviewLine = isWeekly
      ? `本周已汇总 ${sources.elapsedDays} 天（含今天），完成收工核对 ${sources.reviewedDays} 天`
      : `收工核对：${sources.reviewedDays ? '已核对' : '未核对（草稿使用当前任务状态）'}`;

    const capturesHTML = sources.captures.length
      ? sources.captures.map((c) => `<div class="source-capture">
          <div class="muted small">${esc(c.date.slice(5))} ${esc(c.clock)}
            ${c.kind === 'done' ? '<span class="tag ok">完成结果</span>' : '<span class="tag">进展</span>'}
            ${c.taskTitle ? `<span class="tag primary">${esc(ADW.truncate(c.taskTitle, 14))}</span>` : '<span class="tag warn">未关联任务</span>'}
          </div>
          <div class="source-capture-text">${esc(c.text)}</div>
        </div>`).join('')
      : '<div class="muted small source-empty">本期没有手动补记；可用 Ctrl+Shift+J 补记关键成果。</div>';

    const activitiesHTML = sources.topActivities.length
      ? sources.topActivities.map((a) => `<div class="source-activity">
          <span class="source-activity-title" title="${esc(a.title)}">${esc(a.title)}</span>
          <span class="muted small">${esc(a.app)} · ${esc(ADW.fmtDur(a.sec))}</span>
        </div>`).join('')
      : '<div class="muted small source-empty">本期没有可展示的窗口活动汇总。</div>';

    ADW.$('#report-sources').innerHTML = `
      <div class="source-summary">${esc(reviewLine)}</div>
      <p class="muted small">窗口活动按窗口标题聚合，只作核对线索；未关联任务的补记与高时长未匹配活动会尝试写入「其他工作」，请审核删减。</p>
      <h4>手动补记（${sources.captures.length}）</h4>
      <div class="source-list">${capturesHTML}</div>
      <h4>主要窗口活动（总记录 ${esc(ADW.fmtDur(sources.totalActivitySec))}）</h4>
      <div class="source-list">${activitiesHTML}</div>`;
  };

  ADW.fillSettings = function (settings, info) {
    ADW.$('#set-idle').value = String(Math.round((settings.idleThresholdSec / 60) * 10) / 10);
    ADW.$('#set-retention').value = String(settings.retentionDays);
    ADW.$('#set-shortcut').value = settings.quickCaptureShortcut || '';
    ADW.$('#set-open-at-login').checked = Boolean(settings.openAtLogin);
    ADW.$('#set-paused').checked = Boolean(settings.paused);
    ADW.$('#set-excluded-apps').value = (settings.excludedApps || []).join('\n');
    ADW.$('#set-excluded-keywords').value = (settings.excludedTitleKeywords || []).join('\n');
    ADW.$('#set-shortcut-hint').textContent = info && info.shortcutRegistered
      ? `快捷键已生效：${settings.quickCaptureShortcut}（按下打开快速补记）`
      : `快捷键当前未生效（可能被其他程序占用），可以更换后保存。`;
    ADW.$('#settings-info').textContent = info
      ? `数据位置：${info.dataDir} · 版本 ${info.version} · 状态建议：本地规则（不联网）`
      : '';
  };

  ADW.collectSettings = function () {
    const lines = (sel) => ADW.$(sel).value.split('\n').map((s) => s.trim()).filter(Boolean);
    const idleMin = Number(ADW.$('#set-idle').value);
    const retention = Number(ADW.$('#set-retention').value);
    const patch = {
      quickCaptureShortcut: ADW.$('#set-shortcut').value.trim(),
      openAtLogin: ADW.$('#set-open-at-login').checked,
      paused: ADW.$('#set-paused').checked,
      excludedApps: lines('#set-excluded-apps'),
      excludedTitleKeywords: lines('#set-excluded-keywords'),
    };
    if (Number.isFinite(idleMin) && idleMin > 0) patch.idleThresholdSec = Math.round(idleMin * 60);
    if (Number.isFinite(retention) && retention > 0) patch.retentionDays = Math.round(retention);
    return patch;
  };

  ADW.renderReviewCard = function (item, idx, today) {
    const form = item.form;
    const tomorrow = ADW.addDaysStr(today, 1);
    const unfinished = form.finalStatus !== 'done' && form.finalStatus !== 'cancelled';
    const s = item.suggestion || { status: null, label: '线索不足', reason: '' };

    const statusButtons = STATUS_ORDER.map((st) => `
      <button type="button" data-act="status" data-idx="${idx}" data-value="${st}"
        class="${form.finalStatus === st ? 'active' : ''}">${STATUS_LABELS[st]}</button>`).join('');

    const actionButtons = ['defer', 'keep', 'snooze'].map((a) => `
      <button type="button" data-act="action" data-idx="${idx}" data-value="${a}"
        class="${form.action === a ? 'active' : ''}">${{ defer: '顺延到计划日期', keep: '继续处理（仍在今天）', snooze: '暂缓' }[a]}</button>`).join('');

    let hint = '';
    if (form.action === 'defer') hint = `将顺延到 ${form.followUpDate || '（请选择日期）'}，并在那天的“今天”里标注“顺延自 ${today}”。`;
    else if (form.action === 'keep') hint = '留在今天，不会带入明天。';
    else if (form.action === 'snooze') hint = '移出今日计划，之后可在“已暂缓”里恢复到某一天。';

    const evidenceHTML = item.evidence && item.evidence.length
      ? `<div class="muted small" style="margin-top:8px">线索（供参考，不代表结论）</div>${evidenceList(item.evidence)}`
      : (s.status ? '<div class="muted small" style="margin-top:8px">没有找到相关线索 —— 这不代表任务没完成，请按实际情况确认。</div>' : '');

    return `<div class="review-item${item.error ? ' has-error' : ''}" data-idx="${idx}">
      <div class="review-top">
        <div>
          <div class="review-title">${esc(item.title)}
            ${item.carriedFrom && item.carriedFrom !== today ? `<span class="tag warn">顺延自 ${esc(item.carriedFrom)}</span>` : ''}
            ${item.confirmed ? '<span class="tag ok">已核对过</span>' : ''}
          </div>
          <div class="review-sub">当前状态：${esc(STATUS_LABELS[item.currentStatus] || item.currentStatus)}${item.plannedDate ? ` · 计划日期 ${esc(item.plannedDate)}` : ''}</div>
        </div>
      </div>

      <div class="suggest${s.status ? '' : ' none'}">
        <div><strong>${s.source === 'user' ? '当前' : '建议'}：${esc(s.label)}</strong>${s.reason ? ` <span class="muted">· ${esc(s.reason)}</span>` : ''}</div>
        ${s.status && s.status !== form.finalStatus
          ? `<button type="button" class="btn ghost small" data-act="adopt" data-idx="${idx}">采纳建议：${STATUS_LABELS[s.status]}</button>`
          : ''}
      </div>

      ${evidenceHTML}

      <div class="field-row">
        <span class="label">确认状态</span>
        <div class="seg">${statusButtons}</div>
      </div>

      ${unfinished ? `<div class="arrange">
        <div class="field-row">
          <span class="label">下一步安排</span>
          <div class="seg">${actionButtons}</div>
        </div>
        <div class="inputs-3">
          <label>原因
            <input type="text" data-field="reason" data-idx="${idx}" maxlength="300" value="${esc(form.reason)}" placeholder="例如：等待销售确认" />
          </label>
          <label>下一步
            <input type="text" data-field="nextStep" data-idx="${idx}" maxlength="300" value="${esc(form.nextStep)}" placeholder="例如：明早联系负责人" />
          </label>
          <label>计划日期
            <input type="date" data-field="followUpDate" data-idx="${idx}" value="${esc(form.followUpDate || tomorrow)}" ${form.action === 'defer' ? '' : 'disabled'} />
          </label>
        </div>
        <div class="arrange-hint">${esc(hint)}</div>
      </div>` : ''}

      ${item.error ? `<div class="error-text">${esc(item.error)}</div>` : ''}
    </div>`;
  };
})();
