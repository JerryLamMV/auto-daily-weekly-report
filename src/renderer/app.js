// 主窗口交互逻辑：状态刷新、页面切换、今天列表操作、收工核对弹层、设置保存。
(function () {
  'use strict';
  const ADW = window.ADW;
  const { $, $$, toast } = ADW;
  const api = window.adw;

  const S = {
    tab: 'today',
    today: ADW.localToday(),
    viewDate: ADW.localToday(),
    boot: null,
    paused: false,
    settingsDirty: false,
    review: null,
    reviewBusy: false,
    refreshTimer: null,
  };

  window.addEventListener('error', (event) => {
    console.error('[renderer error]', event.message, event.filename, event.lineno);
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    console.error('[renderer rejection]', reason && (reason.stack || reason.message) || String(reason));
  });

  function syncToday() {
    const nowToday = ADW.localToday();
    if (nowToday !== S.today) {
      if (S.viewDate === S.today) S.viewDate = nowToday;
      S.today = nowToday;
    }
  }

  async function refresh() {
    syncToday();
    const res = await api.invoke('adw:bootstrap', { date: S.viewDate, today: S.today });
    if (!res || !res.ok) {
      toast((res && res.error) || '刷新失败', 'error');
      return;
    }
    S.boot = res;
    S.today = res.today;
    S.paused = Boolean(res.tracker && res.tracker.paused);
    if (!S.viewDate) S.viewDate = res.viewDate;
    renderAll();
  }

  function scheduleRefresh() {
    if (S.refreshTimer) return;
    S.refreshTimer = setTimeout(() => {
      S.refreshTimer = null;
      refresh();
    }, 500);
  }

  function updateTrackerPill() {
    const pill = $('#tracker-pill');
    pill.textContent = S.paused ? '已暂停' : '记录中';
    pill.className = `pill ${S.paused ? 'pill-paused' : 'pill-ok'}`;
    $('#btn-pause').textContent = S.paused ? '恢复记录' : '暂停记录';
  }

  function setTab(tab) {
    S.tab = tab;
    if (S.boot) renderAll();
  }

  function renderAll() {
    if (!S.boot) return;
    updateTrackerPill();

    const [y, m, d] = S.today.split('-').map(Number);
    const week = ['日', '一', '二', '三', '四', '五', '六'][new Date(y, m - 1, d).getDay()];
    $('#date-label').textContent = `${S.today} · 星期${week}`;

    for (const btn of $$('#tabs .tab')) btn.classList.toggle('active', btn.dataset.tab === S.tab);
    for (const name of ['today', 'timeline', 'report', 'settings']) {
      $(`#view-${name}`).hidden = name !== S.tab;
    }

    $('#timeline-date').value = S.viewDate;
    $('#report-date').value = S.viewDate;
    $('#review-title').textContent = `收工核对 · ${S.today}`;

    if (S.tab === 'today') renderTodayView();
    else if (S.tab === 'timeline') ADW.renderTimeline(S.boot.viewDateTimeline);
    else if (S.tab === 'report') ADW.renderReport(S.boot.viewDateReport);
    else if (S.tab === 'settings') {
      if (!S.settingsDirty) ADW.fillSettings(S.boot.settings, S.boot.info);
    }
  }

  // ---------- 今天 ----------

  function renderTodayView() {
    const view = S.boot.todayView;
    const draft = S.boot.todayDraft;
    const backlog = S.boot.todayBacklog || [];
    const sum = view.summary;

    let text = `今天：${sum.done} 项完成 · ${sum.unfinished} 项未完成`;
    if (sum.snoozed) text += ` · ${sum.snoozed} 项暂缓`;
    if (sum.cancelled) text += ` · ${sum.cancelled} 项取消`;
    $('#today-summary').textContent = text;

    if (view.confirmed) {
      $('#today-meta').textContent = `已于 ${ADW.fmtClock(view.confirmedAt)} 完成收工核对，下面是确认后的结果`;
    } else if (draft.items.length > 0) {
      $('#today-meta').textContent = '尚未收工核对：当前状态为实时记录，核对确认后才算正式结果';
    } else {
      $('#today-meta').textContent = '今天还没有计划事项';
    }
    $('#btn-review').textContent = view.confirmed ? '重新核对' : '收工核对';
    $('#today-sections').innerHTML = ADW.renderTodaySections(view, draft, backlog, S.today);
  }

  async function addTask() {
    const input = $('#add-task-input');
    const title = input.value.trim();
    if (!title) {
      input.focus();
      return;
    }
    const res = await api.invoke('adw:task:add', { title, date: S.today });
    if (!res.ok) {
      toast(res.error || '添加失败', 'error');
      return;
    }
    input.value = '';
    input.focus();
    await refresh();
  }

  $('#add-task-btn').addEventListener('click', addTask);
  $('#add-task-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addTask();
    }
  });

  $('#today-sections').addEventListener('change', async (e) => {
    const sel = e.target.closest('select[data-action="status"]');
    if (!sel) return;
    const res = await api.invoke('adw:task:update', { id: sel.dataset.id, patch: { status: sel.value } });
    if (!res.ok) toast(res.error || '更新失败', 'error');
    else if (sel.value === 'done') toast('已标记为完成；收工核对时仍会请你确认依据');
    await refresh();
  });

  $('#today-sections').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === 'delete') {
      if (!window.confirm('确定删除这个任务吗？')) return;
      const res = await api.invoke('adw:task:delete', { id });
      if (!res.ok) toast(res.error || '删除失败', 'error');
      else toast('已删除');
      await refresh();
    } else if (action === 'resume') {
      const res = await api.invoke('adw:task:update', { id, patch: { status: 'in_progress', plannedDate: S.today } });
      if (!res.ok) toast(res.error || '恢复失败', 'error');
      else toast('已恢复到今天');
      await refresh();
    }
  });

  // ---------- 顶栏 ----------

  $('#tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    setTab(btn.dataset.tab);
    refresh();
  });

  $('#btn-pause').addEventListener('click', async () => {
    const res = await api.invoke('adw:tracker:set-paused', { paused: !S.paused });
    if (!res || !res.ok) {
      toast((res && res.error) || '切换失败', 'error');
      return;
    }
    S.paused = Boolean(res.paused);
    updateTrackerPill();
    toast(S.paused ? '已暂停记录，恢复前的活动不会写入' : '已恢复记录');
    await refresh();
  });

  $('#btn-capture').addEventListener('click', () => api.invoke('adw:capture:open'));
  $('#btn-review').addEventListener('click', openReview);

  // ---------- 时间线 / 日报 日期 ----------

  $('#timeline-date').addEventListener('change', (e) => {
    if (!e.target.value) return;
    S.viewDate = e.target.value;
    refresh();
  });
  $('#report-date').addEventListener('change', (e) => {
    if (!e.target.value) return;
    S.viewDate = e.target.value;
    refresh();
  });

  // ---------- 日报 ----------

  $('#btn-copy-report').addEventListener('click', async () => {
    const report = S.boot && S.boot.viewDateReport;
    if (!report) return;
    const res = await api.invoke('adw:clipboard:write', { text: report.markdown });
    if (res && res.ok) toast('已复制 Markdown 到剪贴板');
    else toast('复制失败', 'error');
  });

  $('#btn-export-report').addEventListener('click', async () => {
    const res = await api.invoke('adw:report:export', { date: S.viewDate });
    if (res && res.ok) toast(`已导出：${res.path}`);
    else if (res && !res.canceled) toast(res.error || '导出失败', 'error');
  });

  $('#btn-regen-report').addEventListener('click', async () => {
    const res = await api.invoke('adw:report:regenerate', { date: S.viewDate });
    if (res && res.ok) {
      toast('已按当前记录刷新日报');
      await refresh();
    } else {
      toast((res && res.error) || '刷新失败', 'error');
    }
  });

  // ---------- 设置 ----------

  $('#view-settings').addEventListener('input', () => {
    S.settingsDirty = true;
  });

  $('#btn-save-settings').addEventListener('click', async () => {
    const patch = ADW.collectSettings();
    const res = await api.invoke('adw:settings:update', { patch });
    if (!res || !res.ok) {
      toast((res && res.error) || '保存失败', 'error');
      return;
    }
    S.settingsDirty = false;
    toast('设置已保存');
    await refresh();
  });

  $('#btn-open-data').addEventListener('click', () => api.invoke('adw:app:open-data-dir'));

  // ---------- 收工核对弹层 ----------

  function reviewItemFromDraft(d, today) {
    const tomorrow = ADW.addDaysStr(today, 1);
    let form;
    if (d.confirmed) {
      form = {
        finalStatus: d.confirmed.finalStatus,
        action: d.confirmed.action,
        reason: d.confirmed.reason || '',
        nextStep: d.confirmed.nextStep || '',
        followUpDate: d.confirmed.followUpDate || tomorrow,
      };
    } else {
      let action = 'defer';
      if (d.currentStatus === 'done') action = 'done';
      else if (d.currentStatus === 'cancelled') action = 'cancel';
      const followUpDate = d.followUpDate && d.followUpDate > today ? d.followUpDate : tomorrow;
      form = {
        finalStatus: d.currentStatus,
        action,
        reason: d.reason || '',
        nextStep: d.nextStep || '',
        followUpDate,
      };
    }
    if (form.action === 'defer' && (!form.followUpDate || form.followUpDate <= today)) form.followUpDate = tomorrow;
    return { ...d, form, error: '' };
  }

  async function openReview() {
    const res = await api.invoke('adw:review:draft', { date: S.today });
    if (!res || !res.ok) {
      toast((res && res.error) || '无法生成核对草稿', 'error');
      return;
    }
    S.review = {
      date: res.date,
      confirmed: res.confirmed,
      confirmedAt: res.confirmedAt,
      items: res.items.map((d) => reviewItemFromDraft(d, S.today)),
    };
    $('#review-title').textContent = `收工核对 · ${S.today}`;
    $('#review-overlay').hidden = false;
    renderReview();
  }

  async function closeReview() {
    S.review = null;
    $('#review-overlay').hidden = true;
    await refresh();
  }

  function renderReview() {
    const body = $('#review-body');
    if (!S.review || S.review.items.length === 0) {
      body.innerHTML = '<div class="empty" style="padding:34px 16px">今天还没有需要核对的任务。<br/>先在“今天”里添加今天计划做的事，再回来收工核对。</div>';
      $('#btn-review-confirm').disabled = true;
      $('#btn-adopt-all').disabled = true;
      $('#review-hint').textContent = '没有待核对事项';
      return;
    }
    body.innerHTML = S.review.items.map((it, idx) => ADW.renderReviewCard(it, idx, S.review.date)).join('');
    $('#btn-review-confirm').disabled = S.reviewBusy;
    $('#btn-adopt-all').disabled = S.reviewBusy;
    $('#review-hint').textContent = S.review.confirmed
      ? '这一天已核对过；修改后再次确认会同步更新当天日报'
      : `共 ${S.review.items.length} 项 · 系统不会自动判定完成，确认后才写入正式状态`;
  }

  function applyAdopt(item) {
    const s = item.suggestion;
    if (!s || !s.status) return false;
    const today = S.review.date;
    const tomorrow = ADW.addDaysStr(today, 1);
    item.form.finalStatus = s.status;
    if (s.status === 'done') {
      item.form.action = 'done';
    } else if (s.status === 'cancelled') {
      item.form.action = 'cancel';
    } else {
      if (!['defer', 'keep', 'snooze'].includes(item.form.action)) item.form.action = 'defer';
      if (!item.form.followUpDate || item.form.followUpDate <= today) item.form.followUpDate = tomorrow;
    }
    item.error = '';
    return true;
  }

  const reviewBody = $('#review-body');

  reviewBody.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !S.review) return;
    const idx = Number(btn.dataset.idx);
    const item = S.review.items[idx];
    if (!item) return;
    const act = btn.dataset.act;
    const today = S.review.date;
    const tomorrow = ADW.addDaysStr(today, 1);

    if (act === 'adopt') {
      applyAdopt(item);
    } else if (act === 'status') {
      const val = btn.dataset.value;
      item.form.finalStatus = val;
      item.error = '';
      if (val === 'done' || val === 'cancelled') {
        item.form.action = val === 'done' ? 'done' : 'cancel';
      } else if (!['defer', 'keep', 'snooze'].includes(item.form.action)) {
        item.form.action = 'defer';
        if (!item.form.followUpDate || item.form.followUpDate <= today) item.form.followUpDate = tomorrow;
      }
    } else if (act === 'action') {
      const action = btn.dataset.value;
      item.form.action = action;
      item.error = '';
      if (action === 'snooze') item.form.finalStatus = 'blocked';
      if (action === 'keep' && (item.form.finalStatus === 'done' || item.form.finalStatus === 'cancelled')) {
        item.form.finalStatus = 'in_progress';
      }
      if (action === 'defer' && (!item.form.followUpDate || item.form.followUpDate <= today)) {
        item.form.followUpDate = tomorrow;
      }
    } else {
      return;
    }
    renderReview();
  });

  reviewBody.addEventListener('input', (e) => {
    const el = e.target.closest('input[data-field]');
    if (!el || !S.review) return;
    const idx = Number(el.dataset.idx);
    const item = S.review.items[idx];
    if (!item) return;
    item.form[el.dataset.field] = el.value;
    item.error = '';
    if (el.dataset.field === 'followUpDate') {
      // 只更新提示文字，不整块重绘，避免中断输入
      const hint = el.closest('.arrange') && el.closest('.arrange').querySelector('.arrange-hint');
      if (hint) hint.textContent = `将顺延到 ${el.value || '（请选择日期）'}，并在那天的“今天”里标注“顺延自 ${S.review.date}”。`;
    }
  });

  $('#btn-adopt-all').addEventListener('click', () => {
    if (!S.review) return;
    let n = 0;
    for (const item of S.review.items) if (applyAdopt(item)) n += 1;
    renderReview();
    toast(n ? `已采纳 ${n} 条建议，请检查后确认` : '没有可采纳的建议');
  });

  $('#btn-review-close').addEventListener('click', () => closeReview());

  $('#btn-review-confirm').addEventListener('click', async () => {
    if (!S.review || S.reviewBusy) return;
    const today = S.review.date;
    let hasError = false;
    for (const item of S.review.items) {
      item.error = '';
      const f = item.form;
      const unfinished = f.finalStatus !== 'done' && f.finalStatus !== 'cancelled';
      if (!unfinished) continue;
      if (!['defer', 'keep', 'snooze'].includes(f.action)) f.action = 'keep';
      if (f.action === 'defer' && (!f.followUpDate || f.followUpDate <= today)) {
        item.error = '顺延需要选择今天之后的计划日期';
        hasError = true;
      }
      if (f.action === 'snooze') f.finalStatus = 'blocked';
    }
    if (hasError) {
      renderReview();
      toast('还有条目需要补充计划日期', 'error');
      return;
    }

    S.reviewBusy = true;
    $('#btn-review-confirm').disabled = true;
    $('#btn-review-confirm').textContent = '正在保存…';
    const decisions = S.review.items.map((it) => ({
      taskId: it.taskId,
      finalStatus: it.form.finalStatus,
      action: it.form.action,
      reason: it.form.reason || '',
      nextStep: it.form.nextStep || '',
      followUpDate: it.form.followUpDate || null,
      evidence: it.evidence || [],
    }));
    const res = await api.invoke('adw:review:confirm', { date: today, decisions });
    S.reviewBusy = false;
    $('#btn-review-confirm').disabled = false;
    $('#btn-review-confirm').textContent = '确认核对结果并生成日报';
    if (!res || !res.ok) {
      toast((res && res.error) || '确认失败', 'error');
      return;
    }
    await closeReview();
    toast('已确认核对结果，状态与日报已更新');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && S.review) closeReview();
  });

  // ---------- 来自主进程的事件 ----------

  api.on('adw:data-changed', () => {
    if (S.review) return; // 核对过程中不打断，关闭后再刷新
    scheduleRefresh();
  });
  api.on('adw:tracker-changed', (payload) => {
    S.paused = Boolean(payload && payload.paused);
    updateTrackerPill();
  });

  // 调试 / 冒烟测试用
  window.__adwDebug = {
    setTab: async (tab) => {
      setTab(tab);
      await refresh();
    },
    openReview,
    closeReview,
    refresh,
    getState: () => ({ tab: S.tab, today: S.today, viewDate: S.viewDate, boot: S.boot, review: S.review }),
  };

  refresh();
})();
