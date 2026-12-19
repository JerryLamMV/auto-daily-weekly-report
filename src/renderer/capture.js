// 快速补记小窗：全局快捷键唤起，写一条进展或完成结果，可关联今天的任务。
(function () {
  'use strict';
  const api = window.adw;
  const $ = (sel) => document.querySelector(sel);

  let kind = 'note';
  let saving = false;

  function setKind(next) {
    kind = next === 'done' ? 'done' : 'note';
    for (const btn of document.querySelectorAll('#cap-kinds button')) {
      btn.classList.toggle('active', btn.dataset.kind === kind);
    }
    const tip = $('#cap-tip');
    if (tip) {
      tip.textContent = kind === 'done'
        ? '“完成结果”会作为线索，收工核对时提示可能已完成，但仍需你确认'
        : '';
    }
  }

  async function refreshOptions() {
    const res = await api.invoke('adw:capture:options', {});
    const select = $('#cap-task');
    select.innerHTML = '<option value="">不关联具体任务</option>';
    if (res && res.ok && Array.isArray(res.tasks)) {
      for (const t of res.tasks) {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.title;
        select.appendChild(opt);
      }
    }
    $('#cap-text').value = '';
    select.value = '';
    setKind('note');
    $('#cap-save').disabled = false;
    $('#cap-text').focus();
  }

  async function save() {
    if (saving) return;
    const text = $('#cap-text').value.trim();
    if (!text) {
      $('#cap-text').focus();
      return;
    }
    saving = true;
    $('#cap-save').disabled = true;
    const res = await api.invoke('adw:capture:add', {
      text,
      kind,
      taskId: $('#cap-task').value || null,
    });
    saving = false;
    $('#cap-save').disabled = false;
    if (res && res.ok) {
      window.close(); // 主进程会拦截 close 并隐藏窗口
    } else {
      const tip = $('#cap-tip');
      tip.textContent = (res && res.error) || '保存失败，请重试';
    }
  }

  document.querySelectorAll('#cap-kinds button').forEach((btn) => {
    btn.addEventListener('click', () => setKind(btn.dataset.kind));
  });
  $('#cap-save').addEventListener('click', save);
  $('#cap-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      save();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      window.close();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.close();
  });

  api.on('adw:capture:open', () => {
    refreshOptions();
  });

  refreshOptions();
})();
