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

  // ---------- 报告工作台 ----------

  // 规则回退的原因：只有这些固定短句，不含服务端原文
  const FALLBACK_REASONS = {
    disabled: '未启用大模型总结',
    'invalid-config': '接口地址或模型名没有配置好',
    'no-key': '没有可用的 API Key',
    'no-shareable-input': '清理后没有可发送的素材',
    network: '网络错误',
    timeout: '超时',
    'bad-output': '模型输出无法使用',
  };
  const fallbackText = (reason) => (/^http-\d+$/.test(String(reason)) ? `服务返回 HTTP ${String(reason).slice(5)}` : FALLBACK_REASONS[reason] || '原因未知');
  const CHANGE_TEXT = {
    commits: '提交有变化',
    unknown: '现在读取失败，无法确认变更',
    recovered: '生成时读取失败，现在可以读取了',
    'repo-removed': '仓库已从设置里移除，无法确认变更',
    'repo-added': '新加入的仓库，这一天的提交还没有进草稿，重新生成后才会包含',
    'daily-revision': '日报已变化（新增、删除或修改）',
    'daily-outdated': '本地提交比这一天的日报新，请先核对或重新生成日报',
  };
  const usableDraft = (draft) => Boolean(draft) && typeof draft.revision === 'string';
  const commitKey = (source) => `${source.repoId}\n${source.commitId}`;
  const clockOf = (ts) => (Number.isFinite(ts) ? ADW.fmtClock(ts) : '--:--');
  const repoName = (draft, repoId) => ((draft.repos || []).find((repo) => repo.id === repoId) || {}).name || repoId;
  const changeLine = (draft) => (change) => {
    const day = change.until ? `${change.date.slice(5)} 至 ${change.until.slice(5)}` : change.date.slice(5);
    const parts = [day];
    if (change.repoId) parts.push(change.name || repoName(draft, change.repoId));
    parts.push(CHANGE_TEXT[change.kind] || '来源有变化');
    if (change.kind === 'repo-added') parts.push(`（${change.added} 个提交）`);
    else if (change.added || change.removed) parts.push(`（新增 ${change.added || 0} 个，移除 ${change.removed || 0} 个）`);
    return parts.join(' ');
  };
  // 引用了这个来源的条目入口（按编辑中的副本算）
  const refEntries = (indexes, items) => indexes.map((index) => {
    const item = items[index];
    return item ? `<button type="button" class="ref-entry" data-action="focus-item" data-index="${index}" title="定位到这条内容">↳ ${esc(ADW.truncate(item.text || '（空条目）', 40))}</button>` : '';
  }).join('');
  // 一条提交：时间、短哈希、标题，以及发送给模型时用到的片段。cls 在右栏顶层取 source-commit，嵌在别的行里时取 source-line
  const commitLine = (commit, cls = 'source-line') => `<div class="${cls}" data-hash="${esc(commit.hash)}">
      <span class="source-time">${esc(clockOf(commit.authoredAt))}</span> <code>${esc(commit.shortHash)}</code> <span class="source-subject">${esc(commit.subject)}</span>
      ${commit.evidenceExcerpt ? `<div class="source-excerpt muted small">${esc(commit.evidenceExcerpt)}</div>` : ''}
    </div>`;

  // 条目左栏里的一行来源：日报展开到提交；周报先到那一天的日报条目，再列它的提交
  function itemSourceLine(source, draft) {
    if (draft.type === 'daily') {
      const commit = (draft.commits || []).find((entry) => entry.id === source.commitId && entry.repoId === source.repoId);
      return commit ? `<li>${commitLine(commit)}</li>` : '<li class="muted">来源在快照里找不到</li>';
    }
    const day = (draft.days || []).find((entry) => entry.date === source.date);
    const dailyItem = day && (day.dailyItems || []).find((entry) => entry.id === source.itemId);
    if (!dailyItem) return '<li class="muted">来源在快照里找不到</li>';
    const commits = (dailyItem.sources || [])
      .map((entry) => (day.commits || []).find((commit) => commit.id === entry.commitId && commit.repoId === entry.repoId))
      .filter(Boolean);
    return `<li><span class="source-time">${esc(source.date.slice(5))}</span> 日报条目：<span class="source-subject">${esc(dailyItem.text)}</span>
      ${commits.length ? `<ul class="source-nested">${commits.map((commit) => `<li>${commitLine(commit)}</li>`).join('')}</ul>` : ''}</li>`;
  }

  function reportItemRow({ item, index }, draft) {
    const manual = item.origin === 'manual';
    const fresh = !item.id;
    const pendingModel = item.origin === 'llm' && !draft.reviewedAt;
    const originTag = manual
      ? '<span class="tag item-origin">手动添加 · 无提交来源</span>'
      : item.origin === 'llm'
        ? `<span class="tag${pendingModel ? ' warn' : ''} item-origin">${pendingModel ? '待核实' : '模型总结'}</span>`
        : '<span class="tag item-origin">规则整理</span>';
    const count = (item.sources || []).length;
    const sources = manual ? '' : (item.sources || []).map((source) => itemSourceLine(source, draft)).join('');
    return `<div class="report-item${manual ? ' is-manual' : ''}${fresh ? ' is-new' : ''}" data-item-id="${esc(item.id || '')}" data-index="${index}">
      <div class="report-item-row">
        <input type="text" class="report-item-text" maxlength="200" value="${esc(item.text)}" aria-label="条目文字" title="${esc(item.text)}"${fresh ? ' placeholder="写一条没有提交来源的工作…"' : ''} />
        ${originTag}
        ${count ? `<button type="button" class="btn ghost small item-sources-toggle" data-action="toggle-sources" aria-expanded="false">${count} 个${draft.type === 'weekly' ? '日报条目' : '提交'} ▾</button>` : ''}
        <button type="button" class="icon-btn" data-action="remove-item" title="删除条目">✕</button>
      </div>
      <div class="report-item-sources" data-role="sources" hidden><ul class="item-source-list">${sources}</ul></div>
    </div>`;
  }

  function setSourcesOpen(row, open) {
    const panel = row.querySelector('[data-role="sources"]');
    const toggle = row.querySelector('[data-action="toggle-sources"]');
    if (!panel || !toggle) return;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = `${toggle.textContent.replace(/\s*[▾▴]$/, '')} ${open ? '▴' : '▾'}`;
  }

  // 展开了来源的条目按 ID 记住，重画左栏后恢复
  const expandedItems = new Set();
  ADW.toggleReportItemSources = function (row, open = null) {
    const panel = row && row.querySelector('[data-role="sources"]');
    if (!panel) return;
    const next = open === null ? panel.hidden : open;
    setSourcesOpen(row, next);
    if (row.dataset.itemId) {
      if (next) expandedItems.add(row.dataset.itemId);
      else expandedItems.delete(row.dataset.itemId);
    }
  };

  ADW.renderReportItems = function ({ draft, items = [], loading }) {
    const host = ADW.$('#report-items');
    if (!usableDraft(draft)) {
      const reason = draft ? draft.emptyReason : '';
      host.innerHTML = reason === 'no-repos'
        ? '<div class="empty">先在设置里添加要统计的 git 仓库。<div class="report-empty-action"><button type="button" class="btn ghost" data-action="go-settings">去设置</button></div></div>'
        : reason === 'future'
          ? '<div class="empty">这一期还没有到来，暂时没有内容。</div>'
          : loading
            ? '<div class="empty">正在生成草稿…</div>'
            : '<div class="empty">草稿没有载入，请重新打开这一期。</div>';
      return;
    }
    const daily = draft.type === 'daily';
    const indexed = items.map((item, index) => ({ item, index }));
    // 条目按项目分组，项目顺序沿用快照；不属于任何已知项目的条目归到「其他」
    const repos = [...(draft.repos || [])];
    const groups = repos.map((repo) => ({ repo, entries: indexed.filter((entry) => entry.item.repoId === repo.id) }));
    const rest = indexed.filter((entry) => !repos.some((repo) => repo.id === entry.item.repoId));
    if (rest.length) groups.push({ repo: { id: '', name: '其他' }, entries: rest });
    host.innerHTML = groups.map(({ repo, entries }) => {
      const commits = daily ? (draft.commits || []).filter((commit) => commit.repoId === repo.id).length : 0;
      const head = `<div class="report-group-head">
          <span class="report-group-name">${esc(repo.name)}</span>
          ${daily ? `<span class="muted small">· ${commits} 个提交</span>` : ''}
          ${repo.error ? `<span class="tag warn">读取失败：${esc((repo.error && repo.error.message) || '')}</span>` : ''}
          ${entries.length ? '' : '<span class="muted small">· 暂无条目</span>'}
        </div>`;
      const rows = entries.map((entry) => reportItemRow(entry, draft)).join('');
      const add = `<button type="button" class="btn ghost small report-add-item" data-action="add-item" data-repo-id="${esc(repo.id)}">＋ 手动添加条目</button>`;
      return `<section class="report-group" data-repo-id="${esc(repo.id)}">${head}<div class="report-group-items">${rows}</div>${add}</section>`;
    }).join('') || '<div class="empty">这一期没有可用的项目。</div>';
    for (const row of ADW.$$('#report-items .report-item')) ADW.toggleReportItemSources(row, expandedItems.has(row.dataset.itemId));
  };

  ADW.renderReportHeadline = function ({ draft, changes = [], notes = [] }) {
    const headline = ADW.$('#report-headline');
    const box = ADW.$('#report-notice');
    if (!usableDraft(draft)) {
      headline.textContent = '';
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const daily = draft.type === 'daily';
    const notice = draft.notice || {};
    const input = daily ? (draft.commits || []).length : notice.inputDailyItems || 0;
    const noSource = notice.droppedNoSource || 0;
    const invalidRefs = notice.droppedInvalidRef || 0;
    const drops = [
      ...(noSource ? [`丢弃 ${noSource} 条无来源条目`] : []),
      ...(invalidRefs ? [`剔除 ${invalidRefs} 个无效引用`] : []),
    ];
    headline.textContent = draft.generatedBy === 'llm'
      ? [`由 ${draft.model} 总结 · ${input} ${daily ? '个提交' : '条日报条目'} → ${draft.items.length} 条`, ...drops].join(' · ')
      : draft.generatedBy === 'rules'
        ? `按本地规则整理 · ${input} ${daily ? '个提交' : '条日报条目'} → ${draft.items.length} 条`
        : '没有可整理的提交';

    const lines = [];
    if (draft.generatedBy === 'rules' && draft.fallbackReason) {
      lines.push({ tone: 'warn', text: `未能使用模型（原因：${fallbackText(draft.fallbackReason)}），以下为${daily ? '按规则整理的提交标题' : '按规则汇总的日报条目'}。` });
    }
    const missing = (notice.missingRepoIds || []).map((id) => repoName(draft, id));
    if (missing.length) lines.push({ tone: 'warn', text: `以下项目没有拿到模型结果，请手动补充或重新生成：${missing.join('、')}` });
    if (drops.length) lines.push({ tone: '', text: `${drops.join('，')}。` });
    const unfed = daily ? notice.unfedCommits || 0 : notice.unfedDailyItems || 0;
    if (unfed) lines.push({ tone: '', text: `有 ${unfed} ${daily ? '个提交' : '条日报条目'}没有发送给模型（超出单次上限或清理后为空），右侧来源里仍能看到。` });
    if (notice.droppedOverLimit) lines.push({ tone: '', text: `有 ${notice.droppedOverLimit} 条内容因相似合并或超出条数上限没有单独列出。` });
    for (const note of notes) lines.push(note);
    if (changes.length) {
      lines.push({ tone: 'warn', title: '来源有更新（已保存的草稿和审核状态不变；需要时请重新生成）', list: changes.map(changeLine(draft)) });
    }
    box.hidden = !lines.length;
    box.innerHTML = lines.map((line) => `<div class="report-notice-line${line.tone === 'warn' ? ' is-warn' : ''}">
        ${line.title ? `<div>${esc(line.title)}</div>` : ''}${line.text ? `<div>${esc(line.text)}</div>` : ''}
        ${line.list ? `<ul>${line.list.map((entry) => `<li>${esc(entry)}</li>`).join('')}</ul>` : ''}
      </div>`).join('');
  };

  ADW.renderReportSources = function ({ draft, items = [] }) {
    const host = ADW.$('#report-sources');
    if (!usableDraft(draft)) {
      const reason = draft ? draft.emptyReason : '';
      host.innerHTML = reason === 'no-repos'
        ? '<div class="empty">还没有配置仓库。</div>'
        : reason === 'future'
          ? '<div class="empty">这一期还没有到来。</div>'
          : '<div class="empty">正在汇总来源…</div>';
      return;
    }
    if (draft.type === 'daily') {
      // 反向索引：提交 → 引用它的条目；删掉最后一条引用才显示「未被引用」
      const refs = new Map();
      items.forEach((item, index) => {
        for (const source of item.sources || []) {
          if (!refs.has(commitKey(source))) refs.set(commitKey(source), []);
          refs.get(commitKey(source)).push(index);
        }
      });
      host.innerHTML = (draft.repos || []).map((repo) => {
        const commits = (draft.commits || []).filter((commit) => commit.repoId === repo.id);
        const rows = commits.map((commit) => {
          const refIndexes = refs.get(commitKey({ repoId: repo.id, commitId: commit.id })) || [];
          const referenced = refIndexes.length > 0;
          return `<div class="source-commit ${referenced ? 'is-referenced' : 'is-unreferenced'}" data-hash="${esc(commit.hash)}">
              <span class="source-mark" title="${referenced ? '已被条目引用' : '未被引用'}">${referenced ? '✓' : '○'}</span>
              <div class="source-commit-main">${commitLine(commit)}${referenced ? '' : '<span class="muted small">未被引用</span>'}${refEntries(refIndexes, items)}</div>
            </div>`;
        }).join('');
        const unused = commits.filter((commit) => !(refs.get(commitKey({ repoId: repo.id, commitId: commit.id })) || []).length).length;
        return `<section class="source-repo">
            <h4>${esc(repo.name)}${commits.length ? `<span class="muted small"> · ${commits.length} 个提交${unused ? `，${unused} 个未被引用` : ''}</span>` : ''}</h4>
            ${repo.error ? `<div class="tag warn">读取失败：${esc((repo.error && repo.error.message) || '')}</div>` : ''}
            ${rows || `<div class="muted small source-empty">${repo.error ? '无法读取这一天的提交' : '当天没有提交'}</div>`}
          </section>`;
      }).join('');
      return;
    }

    // 周报：按天显示生成时的日报状态和来源快照
    const dayRefs = new Map();
    items.forEach((item, index) => {
      for (const source of item.sources || []) {
        const key = `${source.repoId}\n${source.date}\n${source.itemId}`;
        if (!dayRefs.has(key)) dayRefs.set(key, []);
        dayRefs.get(key).push(index);
      }
    });
    const today = ADW.localToday();
    host.innerHTML = (draft.days || []).map((day) => {
      const states = day.collection || [];
      const failed = states.filter((entry) => entry.status === 'error').map((entry) => repoName(draft, entry.repoId));
      const commits = day.commits || [];
      const label = day.date > today
        ? '尚未到来'
        : states.length && states.every((entry) => entry.status === 'error')
          ? '读取失败'
          : day.dailyRevision
            ? `日报 · ${day.generatedBy === 'llm' ? '模型总结' : '规则'}`
            : commits.length
              ? '有提交，但没有生成日报'
              : '没有提交';
      const dailyItems = (day.dailyItems || []).map((entry) => {
        const refIndexes = dayRefs.get(`${entry.repoId}\n${day.date}\n${entry.id}`) || [];
        const nested = (entry.sources || [])
          .map((source) => commits.find((commit) => commit.id === source.commitId && commit.repoId === source.repoId))
          .filter(Boolean)
          .map((commit) => `<li>${commitLine(commit, 'source-commit')}</li>`)
          .join('');
        const origin = entry.origin === 'manual'
          ? '<span class="tag">手动添加 · 无提交来源</span>'
          : entry.origin === 'llm'
            ? `<span class="tag${draft.reviewedAt ? '' : ' warn'}">${draft.reviewedAt ? '模型总结' : '待核实'}</span>`
            : '';
        return `<div class="source-daily-item">
            <div class="source-daily-text">${esc(entry.text)} ${origin}</div>
            ${refEntries(refIndexes, items)}
            ${nested ? `<ul class="source-nested">${nested}</ul>` : ''}
          </div>`;
      }).join('');
      const used = new Set((day.dailyItems || []).flatMap((entry) => (entry.sources || []).map((source) => source.commitId)));
      const loose = commits.filter((commit) => !used.has(commit.id));
      return `<section class="source-day" data-date="${esc(day.date)}">
          <div class="source-day-head"><b>${esc(day.date.slice(5))}</b><span class="muted small">${esc(label)}</span>${failed.length ? `<span class="tag warn">${esc(failed.join('、'))} 读取失败，无法确认</span>` : ''}</div>
          ${dailyItems}
          ${loose.length ? `<div class="source-loose">${loose.map((commit) => `${commitLine(commit, 'source-commit')}<span class="muted small">未被日报引用</span>`).join('')}</div>` : ''}
          ${!dailyItems && !loose.length && day.dailyRevision ? '<div class="muted small source-empty">这一天的日报里没有能追到提交的条目</div>' : ''}
        </section>`;
    }).join('');
  };

  // 状态胶囊、按钮、说明和右栏：输入文字时也会调用，不碰左栏的输入框
  ADW.renderReportStatus = function ({ draft, items = [], changes = [], notes = [], dirty, saving, loading, progress, reportType }) {
    for (const btn of ADW.$$('[data-report-type]')) btn.classList.toggle('active', btn.dataset.reportType === reportType);

    const usable = usableDraft(draft);
    const reviewed = Boolean(draft && draft.reviewedAt);
    const pill = ADW.$('#report-status');
    if (usable && reviewed) {
      pill.textContent = dirty ? '已审核 · 有未保存修改' : `已审核 · ${ADW.fmtClock(draft.reviewedAt)}`;
      pill.className = `pill ${dirty ? 'pill-draft' : 'pill-confirmed'}`;
    } else if (loading) {
      pill.textContent = '生成中…';
      pill.className = 'pill pill-draft';
    } else if (draft && ['future', 'no-repos'].includes(draft.emptyReason)) {
      pill.textContent = '暂无草稿';
      pill.className = 'pill pill-draft';
    } else {
      pill.textContent = '草稿 · 待审核';
      pill.className = 'pill pill-draft';
    }
    ADW.$('#report-dirty-badge').hidden = !dirty;
    ADW.$('#report-period-label').textContent = draft
      ? (reportType === 'weekly' ? `周期：${draft.periodStart} 至 ${draft.periodEnd}` : `日期：${draft.periodStart}`)
      : '';
    ADW.$('#report-meta').textContent = usable
      ? `更新于 ${ADW.fmtClock(draft.updatedAt ?? draft.generatedAt)} · ${draft.edited ? '手动修改已保存' : '生成后未修改'}`
      : '';

    // §7.6：有未保存修改时不能标记审核、复制、导出；空草稿不能标记审核；只有已审核的已保存版本才能输出
    const empty = !items.length;
    const busy = Boolean(loading || saving);
    const lockOutput = !usable || busy || dirty || !reviewed;
    ADW.$('#btn-regen-report').disabled = busy || !usable;
    const saveBtn = ADW.$('#btn-save-report');
    saveBtn.disabled = !usable || busy || !dirty;
    saveBtn.textContent = saving ? '保存中…' : '保存草稿';
    ADW.$('#btn-review-report').disabled = !usable || busy || dirty || (!reviewed && empty);
    ADW.$('#btn-copy-report').disabled = lockOutput;
    ADW.$('#btn-export-report').disabled = lockOutput;
    const reviewBtn = ADW.$('#btn-review-report');
    reviewBtn.textContent = reviewed ? '取消审核标记' : '标记已审核';
    reviewBtn.className = `btn ${reviewed ? 'ghost' : 'primary'}`;
    reviewBtn.title = dirty ? '有未保存修改：请先保存' : (!reviewed && empty) ? '空草稿不能标记为已审核' : '';
    const outputTitle = reviewed ? (dirty ? '有未保存修改，不能输出' : '') : '先保存并标记为已审核，才能输出';
    ADW.$('#btn-copy-report').title = outputTitle;
    ADW.$('#btn-export-report').title = outputTitle;

    ADW.renderReportHeadline({ draft, changes, notes });
    ADW.renderReportSources({ draft, items });

    const progressEl = ADW.$('#report-progress');
    progressEl.hidden = !progress;
    progressEl.textContent = progress || '';
    const body = ADW.$('#report-body');
    body.dataset.key = draft ? draft.key : '';
    body.dataset.ready = loading ? '0' : '1';
  };

  // 左栏的结构（这一期、版本、条目和来源）没变就不重画：后台刷新不打断输入焦点和光标
  let itemsSignature = '';
  ADW.renderReportView = function (props) {
    ADW.renderReportStatus(props);
    const items = props.items || [];
    const signature = JSON.stringify([
      props.draft ? props.draft.key : '', props.draft ? props.draft.revision : null, props.draft ? props.draft.emptyReason : '', Boolean(props.loading),
      items.map((item) => [item.id, item.repoId, item.origin, item.sources]),
    ]);
    if (signature === itemsSignature) return;
    itemsSignature = signature;
    ADW.renderReportItems(props);
  };

  // 服务商预置：只是地址和推荐模型的快捷填入，都能改。地址按各家官方文档核对（2026-12-26）。
  const AI_PROVIDERS = Object.freeze([
    { id: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.4' },
    { id: 'moonshot', name: 'Moonshot Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro' },
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { id: 'ollama', name: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434/v1', model: 'gpt-oss:20b' },
    { id: 'custom', name: '自定义', baseUrl: '', model: '' },
  ]);
  ADW.AI_PROVIDERS = AI_PROVIDERS;
  // 地址与某个预置一致（忽略尾斜杠）就是那个预置，否则是自定义
  ADW.providerIdFor = (baseUrl) => (AI_PROVIDERS.find((p) => p.baseUrl && p.baseUrl === String(baseUrl || '').trim().replace(/\/+$/, '')) || AI_PROVIDERS[AI_PROVIDERS.length - 1]).id;

  ADW.renderRepoList = function (repos) {
    ADW.$('#repo-list').innerHTML = repos.length
      ? repos.map((repo, index) => `
        <div class="repo-row" data-repo-index="${index}">
          <input type="text" class="repo-name" data-repo-field="name" maxlength="40" value="${esc(repo.name)}" aria-label="项目名" />
          <span class="repo-path muted small" title="${esc(repo.path)}">${esc(repo.path)}</span>
          <button type="button" class="btn ghost small" data-action="remove-repo" data-index="${index}">删除</button>
        </div>`).join('')
      : '<div class="empty">还没有配置仓库。添加后，日报和周报草稿会统计这些仓库的提交。</div>';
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

    ADW.renderRepoList(settings.reportRepos || []);
    ADW.$('#set-report-authors').value = (settings.reportAuthors || []).join('\n');

    const ai = settings.ai || {};
    ADW.$('#set-ai-mode').checked = ai.mode === 'llm';
    const provider = ADW.$('#set-ai-provider');
    provider.innerHTML = AI_PROVIDERS.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    provider.value = ADW.providerIdFor(ai.baseUrl);
    ADW.$('#set-ai-base-url').value = ai.baseUrl || '';
    ADW.$('#set-ai-model').value = ai.model || '';
    ADW.$('#set-ai-timeout').value = String(Math.round((ai.timeoutMs || 60000) / 1000));
    ADW.$('#ai-test-result').textContent = '';
    // 已保存的 Key 不回填，密码框永远是空的，只显示掩码
    ADW.$('#set-ai-key').value = '';
    ADW.updateAiKeyHint({ savedAi: ai, clearKey: false });

    ADW.$('#settings-info').textContent = info
      ? `数据位置：${info.dataDir} · 版本 ${info.version} · 状态建议：本地规则（不联网） · 报告总结：${ai.mode === 'llm' ? '大模型' : '本地规则（不联网）'}`
      : '';
  };

  // Key 输入框下方的提示：清除待保存 / 输入了新 Key / 改了地址（原 Key 不沿用）；顺带同步服务商下拉
  ADW.updateAiKeyHint = function ({ savedAi, clearKey }) {
    const baseUrl = ADW.$('#set-ai-base-url').value.trim().replace(/\/+$/, '');
    const typed = ADW.$('#set-ai-key').value.trim();
    ADW.$('#set-ai-provider').value = ADW.providerIdFor(baseUrl);
    ADW.$('#btn-clear-ai-key').hidden = !savedAi.apiKeySet || Boolean(clearKey) || Boolean(typed);
    const hint = ADW.$('#set-ai-key-hint');
    if (clearKey) hint.textContent = '保存后将清除已保存的 Key';
    else if (typed) hint.textContent = '保存后绑定到当前的接口地址';
    else if (savedAi.apiKeySet && baseUrl !== savedAi.baseUrl) hint.textContent = '接口地址已更改：原来的 Key 不会沿用到新地址，请重新输入并保存';
    else hint.textContent = savedAi.apiKeySet ? `已设置（${savedAi.apiKeyHint}）。留空则沿用` : '尚未设置';
  };

  // repos 是设置页的仓库工作副本（app.js 维护），clearKey 表示用户点了「清除已保存的 Key」
  ADW.collectSettings = function ({ repos = [], clearKey = false } = {}) {
    const lines = (sel) => ADW.$(sel).value.split('\n').map((s) => s.trim()).filter(Boolean);
    const idleMin = Number(ADW.$('#set-idle').value);
    const retention = Number(ADW.$('#set-retention').value);
    const timeoutSec = Number(ADW.$('#set-ai-timeout').value);
    const key = ADW.$('#set-ai-key').value.trim();
    const patch = {
      quickCaptureShortcut: ADW.$('#set-shortcut').value.trim(),
      openAtLogin: ADW.$('#set-open-at-login').checked,
      excludedApps: lines('#set-excluded-apps'),
      excludedTitleKeywords: lines('#set-excluded-keywords'),
      reportRepos: repos.map((repo) => ({ id: repo.id, name: repo.name, path: repo.path })),
      reportAuthors: lines('#set-report-authors'),
      ai: {
        mode: ADW.$('#set-ai-mode').checked ? 'llm' : 'rules',
        baseUrl: ADW.$('#set-ai-base-url').value.trim(),
        model: ADW.$('#set-ai-model').value.trim(),
      },
    };
    if (Number.isFinite(idleMin) && idleMin > 0) patch.idleThresholdSec = Math.round(idleMin * 60);
    if (Number.isFinite(retention) && retention > 0) patch.retentionDays = Math.round(retention);
    if (Number.isFinite(timeoutSec) && timeoutSec > 0) patch.ai.timeoutMs = Math.round(timeoutSec * 1000);
    // Key 有三种状态：没碰过就不发（沿用已保存的），点「清除」发空字符串，输入了新值才发出去
    if (clearKey) patch.ai.apiKey = '';
    else if (key) patch.ai.apiKey = key;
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
