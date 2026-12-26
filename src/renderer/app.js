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
    settingsPauseEdited: false,
    repos: [],
    clearAiKey: false,
    review: null,
    reviewBusy: false,
    refreshTimer: null,
    reportType: 'daily',
    reportDate: ADW.localToday(),
    reportWeekStart: ADW.startOfWeekStr(ADW.localToday()),
    reportDraft: null, // 主进程保存的草稿
    reportItems: [], // 编辑副本
    reportChanges: [],
    reportNotes: [],
    reportDirty: false,
    reportSaving: false,
    reportLoading: false,
    reportRequest: 0,
    reportProgress: '',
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
      if (S.reportDate === S.today) S.reportDate = nowToday;
      if (S.reportWeekStart === ADW.startOfWeekStr(S.today)) S.reportWeekStart = ADW.startOfWeekStr(nowToday);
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
    if (!S.settingsPauseEdited) $('#set-paused').checked = S.paused;
  }

  function setTab(tab) {
    S.tab = tab;
    if (S.boot) renderAll();
    return tab === 'report' && !(currentReport() && S.reportDirty) ? loadReportDraft() : Promise.resolve();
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
    $('#review-title').textContent = `收工核对 · ${S.today}`;

    if (S.tab === 'today') renderTodayView();
    else if (S.tab === 'timeline') ADW.renderTimeline(S.boot.viewDateTimeline);
    else if (S.tab === 'report') renderReportSection();
    else if (S.tab === 'settings') {
      // 有未保存修改时保留表单，否则按主进程返回的设置回填
      if (!S.settingsDirty) {
        S.repos = (S.boot.settings.reportRepos || []).map((repo) => ({ ...repo }));
        S.clearAiKey = false;
        ADW.fillSettings(S.boot.settings, S.boot.info);
      }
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

  // ---------- 时间线日期 ----------

  $('#timeline-date').addEventListener('change', (e) => {
    if (!e.target.value) return;
    S.viewDate = e.target.value;
    refresh();
  });
  // ---------- 报告草稿（日报 / 周报） ----------

  function expectedReportStart() {
    return S.reportType === 'weekly' ? S.reportWeekStart : S.reportDate;
  }

  // 当前选择对应的那一份已保存草稿；键不一致说明正在切换周期，这时不展示旧稿
  function currentReport() {
    return S.reportDraft && S.reportDraft.key === `${S.reportType}:${expectedReportStart()}` ? S.reportDraft : null;
  }

  const cloneItems = (items) => (Array.isArray(items) ? items : []).map((item) => ({ ...item, sources: (item.sources || []).map((source) => ({ ...source })) }));
  // 编辑副本和已保存版本是否一致：只看条目顺序、ID 和文字
  function reportDirtyNow() {
    const draft = currentReport();
    if (!draft) return false;
    const saved = draft.items || [];
    return S.reportItems.length !== saved.length
      || S.reportItems.some((item, index) => item.id !== saved[index].id || item.text !== saved[index].text);
  }

  const reportProps = () => {
    const draft = currentReport();
    return {
      draft,
      items: draft ? S.reportItems : [],
      changes: draft ? S.reportChanges : [],
      notes: draft ? S.reportNotes : [],
      dirty: Boolean(draft) && S.reportDirty,
      saving: S.reportSaving,
      loading: S.reportLoading,
      progress: S.reportProgress,
      reportType: S.reportType,
    };
  };
  // 全量重画（载入、保存、增删条目后）。左栏结构没变时 views 会跳过重画
  function renderReportSection() {
    $('#report-date').value = expectedReportStart();
    ADW.renderReportView(reportProps());
  }

  function applyLoadedReport(res) {
    const draft = res.draft;
    // 同一版草稿重新载入时保留未保存的编辑副本
    const keepEdits = S.reportDirty && Boolean(S.reportDraft)
      && S.reportDraft.key === draft.key && S.reportDraft.revision === draft.revision;
    S.reportType = draft.type;
    if (draft.type === 'weekly') S.reportWeekStart = draft.periodStart;
    else S.reportDate = draft.periodStart;
    S.reportDraft = draft;
    S.reportChanges = Array.isArray(res.changes) ? res.changes : [];
    S.reportNotes = [
      ...(res.conflict ? [{ tone: 'warn', text: '草稿在生成期间被修改，已保留当前版本。' }] : []),
      ...(res.retry ? [{ tone: 'warn', text: '所有仓库都读取失败，已保留原来的草稿，请稍后重试。' }] : []),
    ];
    if (!keepEdits) S.reportItems = cloneItems(draft.items);
    S.reportDirty = reportDirtyNow();
    renderReportSection();
  }

  // 已有草稿先显示快照，后台检查来源变化。
  async function loadReportDraft() {
    const token = ++S.reportRequest;
    const reqType = S.reportType;
    const reqDate = expectedReportStart();
    S.reportLoading = true;
    S.reportProgress = '';
    renderReportSection();
    const res = await api.invoke('adw:report-draft:get', { type: reqType, date: reqDate });
    if (token !== S.reportRequest) return; // 期间切换了周期：丢弃迟到的结果
    S.reportLoading = false;
    S.reportProgress = '';
    if (!res || !res.ok) {
      toast((res && res.error) || '加载报告草稿失败', 'error');
      renderReportSection();
      return;
    }
    applyLoadedReport(res);
    if (res.checkChanges) void refreshReportSources(res.draft, token);
  }

  async function refreshReportSources(draft, token) {
    const res = await api.invoke('adw:report-draft:changes', {
      type: draft.type, date: draft.periodStart, revision: draft.revision,
    }).catch(() => null);
    if (token !== S.reportRequest || currentReport()?.key !== draft.key || !res?.ok) return;
    S.reportChanges = res.changes;
    ADW.renderReportHeadline(reportProps());
  }

  function confirmDiscardReportChanges() {
    if (!currentReport() || !S.reportDirty) return true;
    return window.confirm('当前草稿有未保存的修改，切换后将丢失。确定继续吗？');
  }

  async function changeReportSelection(type = S.reportType, date = S.reportDate) {
    const nextStart = type === 'weekly' ? ADW.startOfWeekStr(date) : date;
    if (type === S.reportType && nextStart === expectedReportStart()) {
      $('#report-date').value = nextStart;
      if (currentReport() && S.reportDirty) return;
      if (!S.reportLoading) await loadReportDraft();
      return;
    }
    if (!confirmDiscardReportChanges()) {
      $('#report-date').value = expectedReportStart();
      return;
    }
    S.reportType = type;
    if (type === 'weekly') S.reportWeekStart = nextStart;
    else S.reportDate = nextStart;
    await loadReportDraft();
  }

  async function saveCurrentReport() {
    const draft = currentReport();
    if (!draft || S.reportSaving) return;
    const blank = new Set(S.reportItems.filter((item) => !item.id && !item.text.trim()));
    const submitted = S.reportItems.filter((item) => !blank.has(item));
    // 已有条目只提交文字；新条目由主进程分配 ID。
    const items = submitted.map((item) => (item.id ? { id: item.id, text: item.text } : { repoId: item.repoId, text: item.text }));
    S.reportSaving = true;
    ADW.renderReportStatus(reportProps());
    const res = await api.invoke('adw:report-draft:save', { type: draft.type, date: draft.periodStart, revision: draft.revision, items })
      .catch(() => null)
      .finally(() => {
        S.reportSaving = false;
        ADW.renderReportStatus(reportProps());
      });
    const current = currentReport();
    if (current?.key !== draft.key || current.revision !== draft.revision) return;
    if (!res || !res.ok) {
      let message = res?.error || '保存草稿失败';
      if (res?.code === 'stale-revision') {
        message = '草稿已在别处更新，没有保存。请先记下编辑框里的修改，再切换到其他周期并返回，载入最新版本';
      }
      const row = reportRow(submitted[res?.itemIndex]);
      if (row) {
        const group = row.closest('.report-group');
        const position = [...group.querySelectorAll('.report-item')].indexOf(row) + 1;
        message = `${group.querySelector('.report-group-name').textContent} 第 ${position} 条：${message}`;
        row.querySelector('.report-item-text').focus();
      }
      toast(message, 'error');
      return;
    }
    const active = document.activeElement;
    const focused = active?.matches('#report-items .report-item-text')
      ? S.reportItems[Number(active.closest('.report-item').dataset.index)] : null;
    // 把保存后的 ID 和规范化文字写回提交时的条目，保留往返期间新改的文字和增删操作。
    submitted.forEach((item, index) => {
      const text = item.text === items[index].text ? res.draft.items[index].text : item.text;
      Object.assign(item, res.draft.items[index], { text });
    });
    S.reportItems = S.reportItems.filter((item) => !blank.has(item) || item.text.trim());
    S.reportDraft = res.draft;
    S.reportDirty = reportDirtyNow();
    renderReportSection();
    const input = reportRow(focused)?.querySelector('.report-item-text');
    if (input && input !== active) {
      input.focus();
      input.setSelectionRange(active.selectionStart, active.selectionEnd, active.selectionDirection);
    }
    toast(S.reportDirty ? '草稿已保存，还有新修改待保存' : '草稿已保存');
  }

  function reportRow(item) {
    const index = S.reportItems.indexOf(item);
    return index < 0 ? null : $(`#report-items .report-item[data-index="${index}"]`);
  }

  // 输出（复制 / 导出）只针对当前已保存、已审核的版本，由主进程重新核验
  function outputRequest() {
    const draft = currentReport();
    if (!draft || S.reportDirty || S.reportSaving) return null;
    return { type: draft.type, date: draft.periodStart, revision: draft.revision };
  }

  // 生成进度只认当前这一期；周报逐日补日报时发出的 daily 进度也属于本周
  function progressForCurrentReport(key) {
    if (typeof key !== 'string') return false;
    const expected = `${S.reportType}:${expectedReportStart()}`;
    if (key === expected) return true;
    const date = key.startsWith('daily:') ? key.slice(6) : '';
    return S.reportType === 'weekly' && Boolean(date) && date >= expected.slice(7) && date <= ADW.addDaysStr(expected.slice(7), 6);
  }

  $('.report-kind-switch').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-report-type]');
    if (!btn || btn.dataset.reportType === S.reportType) return;
    changeReportSelection(btn.dataset.reportType, S.reportDate);
  });

  $('#report-date').addEventListener('change', (e) => {
    if (!e.target.value) return;
    changeReportSelection(S.reportType, e.target.value);
  });

  $('#btn-report-prev').addEventListener('click', () => {
    changeReportSelection(S.reportType, ADW.addDaysStr(expectedReportStart(), S.reportType === 'weekly' ? -7 : -1));
  });
  $('#btn-report-next').addEventListener('click', () => {
    changeReportSelection(S.reportType, ADW.addDaysStr(expectedReportStart(), S.reportType === 'weekly' ? 7 : 1));
  });
  $('#btn-report-current').addEventListener('click', () => changeReportSelection(S.reportType, S.today));

  // 改字只改 text，来源不变；只重画状态和右栏，不打断输入
  $('#report-items').addEventListener('input', (event) => {
    if (!event.target.classList.contains('report-item-text')) return;
    const item = S.reportItems[Number(event.target.closest('.report-item').dataset.index)];
    if (!item) return;
    item.text = event.target.value;
    event.target.title = item.text;
    S.reportDirty = reportDirtyNow();
    ADW.renderReportStatus(reportProps());
  });

  $('#report-items').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'go-settings') {
      setTab('settings');
      return;
    }
    // 「手动添加条目」在项目分组里，不在某一行内：新条目没有来源，保存时由主进程分配 ID
    if (btn.dataset.action === 'add-item') {
      const item = { id: null, repoId: btn.dataset.repoId, text: '', origin: 'manual', sources: [] };
      S.reportItems.push(item);
      S.reportDirty = true;
      renderReportSection();
      reportRow(item)?.querySelector('.report-item-text').focus();
      return;
    }
    const row = btn.closest('.report-item');
    if (!row) return;
    if (btn.dataset.action === 'toggle-sources') {
      ADW.toggleReportItemSources(row);
      return;
    }
    if (btn.dataset.action === 'remove-item') {
      S.reportItems.splice(Number(row.dataset.index), 1); // 连同引用一起删，右栏随之更新
      S.reportDirty = reportDirtyNow();
      renderReportSection();
    }
  });

  // 右栏的引用入口：定位到条目并展开它的来源
  $('#report-sources').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-action="focus-item"]');
    if (!btn) return;
    const row = $(`#report-items .report-item[data-index="${btn.dataset.index}"]`);
    if (!row) return;
    ADW.toggleReportItemSources(row, true);
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const input = row.querySelector('.report-item-text');
    if (input) input.focus();
  });

  $('#btn-save-report').addEventListener('click', () => saveCurrentReport());

  // 标记 / 取消已审核：针对当前已保存的版本；不再先自动保存
  $('#btn-review-report').addEventListener('click', async () => {
    const draft = currentReport();
    if (!draft) return;
    if (S.reportDirty) {
      toast('请先保存修改，再标记为已审核', 'error');
      return;
    }
    const reviewed = !Boolean(draft.reviewedAt);
    if (reviewed && !window.confirm('标记前请确认：已逐条对照右侧的来源，核实过每一条内容的事实、数字和措辞。\n\n未审核的草稿不能复制或导出。确定标记为已审核吗？')) return;
    const res = await api.invoke('adw:report-draft:review', { type: draft.type, date: draft.periodStart, revision: draft.revision, reviewed });
    if (!res || !res.ok) {
      toast((res && res.error) || '更新审核状态失败', 'error');
      return;
    }
    if (currentReport() === draft) {
      S.reportDraft = res.draft;
      S.reportDirty = reportDirtyNow();
      renderReportSection();
    }
    toast(reviewed ? '已标记为已审核，可以复制或导出；报告仍需你自行提交' : '已取消审核标记');
  });

  $('#btn-copy-report').addEventListener('click', async () => {
    const payload = outputRequest();
    if (!payload) return;
    const res = await api.invoke('adw:report-draft:copy', payload);
    if (res && res.ok) toast('已复制正文到剪贴板，请自行提交');
    else toast((res && res.error) || '复制失败', 'error');
  });

  $('#btn-export-report').addEventListener('click', async () => {
    const payload = outputRequest();
    if (!payload) return;
    const res = await api.invoke('adw:report-draft:export', payload);
    if (res && res.ok) toast(`已导出：${res.path}，请自行提交`);
    else if (res && !res.canceled) toast((res && res.error) || '导出失败', 'error');
  });

  $('#btn-regen-report').addEventListener('click', async () => {
    const draft = currentReport();
    if (!draft) return;
    if ((S.reportDirty || draft.edited || draft.reviewedAt)
      && !window.confirm('重新生成会覆盖当前草稿的条目和来源快照，并重置审核状态。确定继续吗？')) return;
    const token = ++S.reportRequest;
    S.reportLoading = true;
    S.reportProgress = '';
    renderReportSection();
    const res = await api.invoke('adw:report-draft:generate', { type: draft.type, date: draft.periodStart });
    if (token !== S.reportRequest) return; // 过期响应不更新页面
    S.reportLoading = false;
    S.reportProgress = '';
    if (!res || !res.ok) {
      toast((res && res.error) || '重新生成失败', 'error');
      renderReportSection();
      return;
    }
    applyLoadedReport(res);
    if (!res.conflict && !res.retry) toast('已重新生成草稿，请逐条核对后标记为已审核');
  });

  // ---------- 设置 ----------

  const savedAi = () => (S.boot && S.boot.settings && S.boot.settings.ai) || {};

  $('#view-settings').addEventListener('input', (event) => {
    S.settingsDirty = true;
    if (event.target.id === 'set-paused') S.settingsPauseEdited = true;
  });

  $('#btn-add-repo').addEventListener('click', async () => {
    const authors = $('#set-report-authors');
    const suggestAuthor = S.repos.length === 0 && !authors.value.trim();
    const picked = await api.invoke('adw:repo:pick', { suggestAuthor });
    if (!picked || !picked.ok) {
      if (picked && picked.error) toast(picked.error, 'error');
      return;
    }
    const first = S.repos.length === 0;
    S.repos = [...S.repos, { name: picked.name, path: picked.path }];
    S.settingsDirty = true;
    ADW.renderRepoList(S.repos);
    // 第一个仓库加进来时用本机 git 的全局邮箱预填作者，可以清空
    if (first && picked.gitEmail && !authors.value.trim()) authors.value = `${picked.gitEmail}\n`;
  });

  $('#repo-list').addEventListener('input', (event) => {
    const row = event.target.closest('.repo-row');
    const repo = row && S.repos[Number(row.dataset.repoIndex)];
    if (repo && event.target.dataset.repoField === 'name') repo.name = event.target.value;
  });

  $('#repo-list').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-action="remove-repo"]');
    if (!btn) return;
    S.repos = S.repos.filter((_, index) => index !== Number(btn.dataset.index));
    S.settingsDirty = true;
    ADW.renderRepoList(S.repos);
  });

  // 选服务商只是把地址和推荐模型填进输入框，仍可手改
  $('#set-ai-provider').addEventListener('change', () => {
    const preset = ADW.AI_PROVIDERS.find((p) => p.id === $('#set-ai-provider').value);
    if (preset && preset.baseUrl) {
      $('#set-ai-base-url').value = preset.baseUrl;
      $('#set-ai-model').value = preset.model;
    }
    ADW.updateAiKeyHint({ savedAi: savedAi(), clearKey: S.clearAiKey });
  });

  $('#set-ai-base-url').addEventListener('input', () => ADW.updateAiKeyHint({ savedAi: savedAi(), clearKey: S.clearAiKey }));
  $('#set-ai-key').addEventListener('input', () => {
    S.clearAiKey = false;
    ADW.updateAiKeyHint({ savedAi: savedAi(), clearKey: false });
  });
  $('#btn-clear-ai-key').addEventListener('click', () => {
    S.clearAiKey = true;
    $('#set-ai-key').value = '';
    S.settingsDirty = true;
    ADW.updateAiKeyHint({ savedAi: savedAi(), clearKey: true });
  });

  // 测试连接：用本次输入的 Key（或已绑定到该地址的已保存 Key），主进程只回状态和延迟
  $('#btn-ai-test').addEventListener('click', async () => {
    const out = $('#ai-test-result');
    const button = $('#btn-ai-test');
    const form = { baseUrl: $('#set-ai-base-url').value.trim(), model: $('#set-ai-model').value.trim() };
    const typed = $('#set-ai-key').value.trim();
    if (typed && !S.clearAiKey) form.apiKey = typed;
    out.textContent = '正在测试…';
    out.className = 'muted small';
    button.disabled = true;
    const res = await api.invoke('adw:ai:test', form);
    button.disabled = false;
    out.textContent = (res && res.message) || '连接失败';
    out.className = `muted small ${res && res.ok ? 'ai-test-ok' : 'ai-test-fail'}`;
  });

  $('#btn-save-settings').addEventListener('click', async () => {
    const patch = ADW.collectSettings({ repos: S.repos, clearKey: S.clearAiKey });
    if (S.settingsPauseEdited) patch.paused = $('#set-paused').checked;
    const res = await api.invoke('adw:settings:update', { patch });
    if (!res || !res.ok) {
      toast((res && res.error) || '保存失败', 'error');
      return;
    }
    S.settingsDirty = false;
    S.settingsPauseEdited = false;
    S.clearAiKey = false;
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
    // 收工核对不改变 Git 报告草稿，这里不需要重新载入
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
  // 生成进度：以草稿键匹配当前周期，别的周期的进度不更新页面
  api.on('adw:report-progress', (payload) => {
    if (!S.reportLoading || !payload || typeof payload.message !== 'string' || !progressForCurrentReport(payload.key)) return;
    S.reportProgress = payload.message;
    $('#report-progress').hidden = false;
    $('#report-progress').textContent = payload.message;
    $('#report-body').dataset.ready = '0';
  });
  api.on('adw:tracker-changed', (payload) => {
    S.paused = Boolean(payload && payload.paused);
    updateTrackerPill();
  });

  // 调试 / 冒烟测试用
  window.__adwDebug = {
    setTab: async (tab) => {
      await setTab(tab);
      await refresh();
    },
    openReview,
    closeReview,
    refresh,
    loadReport: ({ type, date }) => changeReportSelection(type, date),
    loadReportDraft: () => loadReportDraft(),
    getState: () => ({ tab: S.tab, today: S.today, viewDate: S.viewDate, boot: S.boot, review: S.review }),
  };

  refresh();
})();
