import test from 'node:test';
import assert from 'node:assert/strict';
import { createDraftWriter, createReportActions } from '../src/main/report-actions.js';
import { createReportService } from '../src/main/logic/report-service.js';
import { renderClipboard, renderMarkdown } from '../src/main/logic/report-text.js';

// ---------- 测试样本 ----------

// 固定在 2026-12-26（周六）18:00
const NOW = new Date(2026, 11, 26, 18, 0).getTime();
const DAY = '2026-12-26';
const KEY = `daily:${DAY}`;
const RULES = { mode: 'rules' };
const REPOS = [{ id: 'r1', name: 'CGC', path: 'D:\\cgc' }, { id: 'r2', name: 'PC TOOL', path: 'D:\\pc' }];
const STATUSES = REPOS.map((repo) => ({ ...repo, error: null }));
const hash = (seed) => seed.repeat(40 / seed.length);
const commit = (id, repoId, subject) => ({
  id, repoId, hash: hash(`a${id}${repoId.length}`), shortHash: hash(`a${id}${repoId.length}`).slice(0, 7),
  author: '张三', email: 'me@example.com', authoredAt: NOW - 3600000 * id, committedAt: NOW - 3600000 * id, subject, body: '',
});
const COMMITS = { [DAY]: [commit(1, 'r1', 'feat: 接入订单校验'), commit(2, 'r1', 'fix: 修正金额展示')] };
const OUT = 'C:\\out\\日报.md';
const INVALID_PERIOD = { ok: false, error: '报告类型或日期不合法', code: 'invalid-period' };
const SAVE_FAILED = { ok: false, error: '保存失败，请重试', code: 'save-failed' };
const isSaveFailed = (err) => err.name === 'ReportDraftError' && err.code === 'save-failed';

// 真实的生成服务 + 假剪贴板、假保存框、假写文件。failNext() 让之后几次落盘抛出带路径和系统原文的错误
function harness({ commits = COMMITS, ai = RULES, dialog = async () => ({ canceled: true }), fileError = null } = {}) {
  const state = { settings: { reportRepos: structuredClone(REPOS), reportAuthors: [], ai: { ...ai } }, reportDrafts: {} };
  const clipboardWrites = [];
  const writtenFiles = [];
  const dialogOptions = [];
  const notified = [];
  const saveErrors = [];
  let pendingFailures = 0;
  let saveCount = 0;
  const writeDraft = createDraftWriter({
    getState: () => state,
    save: () => {
      if (pendingFailures > 0) {
        pendingFailures -= 1;
        throw Object.assign(new Error(`EACCES: permission denied, open '${OUT}'`), { code: 'EACCES' });
      }
      saveCount += 1;
    },
    onSaved: (draft) => notified.push(draft.key),
    onError: (err) => saveErrors.push(err),
  });
  const service = createReportService({
    getState: () => state,
    collect: async () => ({ repos: structuredClone(STATUSES), byDate: structuredClone(commits) }),
    writeDraft,
    progress: () => {},
    clock: () => NOW,
  });
  const actions = createReportActions({
    service,
    getState: () => state,
    writeDraft,
    clock: () => NOW,
    clipboard: { write: async (entry) => { clipboardWrites.push(entry); } },
    showSaveDialog: async (options) => {
      dialogOptions.push(options);
      return dialog(options);
    },
    writeFile: async (file, data) => {
      if (fileError) throw fileError;
      writtenFiles.push({ file, data });
    },
  });
  return {
    state, actions, clipboardWrites, writtenFiles, dialogOptions, notified, saveErrors,
    saveCount: () => saveCount,
    failNext: (count = 1) => { pendingFailures += count; },
  };
}

// 打开一份草稿并标记已审核
async function reviewedDraft(h, { type = 'daily', date = DAY } = {}) {
  const { draft } = await h.actions.get({ type, date });
  const marked = await h.actions.review({ type, date, revision: draft.revision, reviewed: true });
  assert.equal(marked.ok, true);
  return draft;
}

// 保存框挂起到 release() 才返回，用来模拟「弹窗期间草稿变了」
function gatedDialog(result) {
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  return { dialog: async () => { await gate; return result; }, release: () => release() };
}

const retitle = (draft, texts) => draft.items.map((item, index) => ({ id: item.id, text: texts[index] }));

test('获取与生成：首次打开自动生成并落盘，再次打开不动，generate 强制覆盖', async (t) => {
  await t.test('首次打开生成；已有草稿原样返回且不重新落盘、不重复通知', async () => {
    const h = harness();
    const first = await h.actions.get({ type: 'daily', date: DAY });
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.equal(first.draft.key, KEY);
    assert.equal(first.draft.items.length, 2); // 规则模式：一条提交一条
    assert.equal(h.state.reportDrafts[KEY], first.draft);
    assert.equal(h.saveCount(), 1);
    assert.deepEqual(h.notified, [KEY]);

    const again = await h.actions.get({ type: 'daily', date: DAY });
    assert.equal(again.ok, true);
    assert.equal(again.created, false);
    assert.equal(again.draft, first.draft);
    assert.deepEqual(again.changes, []);
    assert.equal(h.saveCount(), 1, '没有写入就不该再落盘');
    assert.equal(h.notified.length, 1, '没有写入就不该再通知');
  });

  await t.test('generate 强制重新生成：换版本、清掉编辑和审核状态', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const edited = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: retitle(draft, ['手工改写', '第二条也改了']) });
    assert.equal(edited.ok, true);
    await h.actions.review({ type: 'daily', date: DAY, revision: edited.draft.revision, reviewed: true });

    const forced = await h.actions.generate({ type: 'daily', date: DAY });
    assert.equal(forced.ok, true);
    assert.equal(forced.created, true);
    assert.notEqual(forced.draft.revision, edited.draft.revision);
    assert.equal(forced.draft.edited, false);
    assert.equal(forced.draft.reviewedAt, null);
    assert.equal(h.state.reportDrafts[KEY], forced.draft);
    assert.equal(JSON.stringify(forced.draft.items).includes('手工改写'), false);
  });

  await t.test('周报走同一个入口：补出来的日报也落盘', async () => {
    const h = harness();
    const week = await h.actions.get({ type: 'weekly', date: DAY });
    assert.equal(week.ok, true);
    assert.equal(week.draft.key, `weekly:2026-12-21`);
    assert.equal(week.draft.periodStart, '2026-12-21');
    assert.equal(week.draft.periodEnd, '2026-12-27');
    assert.equal(week.draft.days.length, 7);
    assert.ok(h.state.reportDrafts[KEY], '周报流程补出来的日报要落盘');
    assert.equal(h.notified.includes(KEY), true);
  });

  await t.test('类型或日期不合法：固定错误，不采集也不写入', async () => {
    const h = harness();
    assert.deepEqual(await h.actions.get({ type: 'daily', date: '2026-02-30' }), INVALID_PERIOD);
    assert.deepEqual(await h.actions.generate({ type: 'monthly', date: DAY }), INVALID_PERIOD);
    assert.deepEqual(await h.actions.get({}), INVALID_PERIOD);
    assert.deepEqual(h.state.reportDrafts, {});
    assert.equal(h.saveCount(), 0);
  });
});

test('保存：只操作已存版本，按整份条目保存；旧版本、改来源、不存在的草稿都失败且原稿不变', async (t) => {
  await t.test('改文字：换版本、标记已编辑、清掉审核；原样保存不落盘', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    await h.actions.review({ type: 'daily', date: DAY, revision: draft.revision, reviewed: true });
    const items = retitle(draft, ['第 1 条：已核实', '第 2 条：已核实']);
    const saved = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items });
    assert.equal(saved.ok, true);
    assert.equal(saved.draft.edited, true);
    assert.equal(saved.draft.reviewedAt, null, '修改后必须重新审核');
    assert.notEqual(saved.draft.revision, draft.revision);
    assert.deepEqual(saved.draft.items.map((item) => item.text), ['第 1 条：已核实', '第 2 条：已核实']);
    assert.equal(h.state.reportDrafts[KEY], saved.draft);
    assert.deepEqual(h.notified, [KEY, KEY, KEY], '生成、审核、保存各落盘一次、各通知一次');

    const same = await h.actions.save({ type: 'daily', date: DAY, revision: saved.draft.revision, items: saved.draft.items });
    assert.equal(same.ok, true);
    assert.equal(same.draft, saved.draft);
    assert.equal(h.saveCount(), 3, '生成、审核、保存共落盘三次；原样保存不再落盘');
  });

  await t.test('旧版本号：拒绝，原稿不变', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const newer = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: retitle(draft, ['新的一版', draft.items[1].text]) });
    const stale = { type: 'daily', date: DAY, revision: draft.revision, items: [{ id: draft.items[0].id, text: '迟到的修改' }] };
    const result = await h.actions.save(stale);
    assert.deepEqual(result, { ok: false, error: '草稿已更新，请重新载入', code: 'stale-revision' });
    assert.equal(h.state.reportDrafts[KEY], newer.draft);
  });

  await t.test('编辑失败后原稿可恢复：改了来源或文字不合法都不写入', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const originalDraft = h.state.reportDrafts[KEY];
    const movedRepo = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: [{ ...draft.items[0], repoId: 'r2' }] });
    assert.equal(movedRepo.code, 'invalid-source');
    const forgedSource = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: [{ ...draft.items[0], sources: [{ repoId: 'r1', commitId: 999 }] }] });
    assert.equal(forgedSource.code, 'invalid-source');
    const emptyText = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: [{ id: draft.items[0].id, text: '   ' }] });
    assert.equal(emptyText.code, 'invalid-items');
    assert.equal(h.state.reportDrafts[KEY], originalDraft);
    assert.equal(h.saveCount(), 1, '失败的保存不落盘');
  });

  await t.test('新增一条手动条目、删除一条：由主进程分配 ID，来源为空', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const saved = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: [{ id: draft.items[0].id, text: draft.items[0].text }, { repoId: 'r2', text: '和团队对齐了接口口径' }] });
    assert.equal(saved.ok, true);
    assert.equal(saved.draft.items.length, 2);
    assert.equal(saved.draft.items[1].origin, 'manual');
    assert.deepEqual(saved.draft.items[1].sources, []);
    assert.match(saved.draft.items[1].id, /^it_[0-9a-f]{12}$/);
  });

  await t.test('草稿不存在或还是旧的 Markdown 结构：不能保存', async () => {
    const h = harness();
    const missing = await h.actions.save({ type: 'daily', date: '2026-12-25', revision: 'd_abc', items: [{ repoId: 'r1', text: '无中生有' }] });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'stale-revision');
    const legacyKey = 'daily:2026-12-25';
    h.state.reportDrafts[legacyKey] = { key: legacyKey, type: 'daily', periodStart: '2026-12-25', periodEnd: '2026-12-25', markdown: '# 旧稿', reviewedAt: 1 };
    const legacy = await h.actions.save({ type: 'daily', date: '2026-12-25', revision: undefined, items: [{ repoId: 'r1', text: 'x' }] });
    assert.equal(legacy.ok, false);
    assert.equal(h.state.reportDrafts[legacyKey].markdown, '# 旧稿');
  });
});

test('审核：标记与取消只改审核状态；空草稿、旧版本不能标记', async () => {
  const h = harness();
  const { draft } = await h.actions.get({ type: 'daily', date: DAY });
  const marked = await h.actions.review({ type: 'daily', date: DAY, revision: draft.revision, reviewed: true });
  assert.equal(marked.ok, true);
  assert.equal(marked.draft.revision, draft.revision, '审核不换版本');
  assert.equal(marked.draft.reviewedAt, NOW);
  assert.equal(marked.draft.updatedAt, draft.updatedAt, '审核不更新修改时间');
  assert.equal(marked.draft.items, draft.items);
  assert.equal(h.state.reportDrafts[KEY], marked.draft);

  const revoked = await h.actions.review({ type: 'daily', date: DAY, revision: draft.revision, reviewed: false });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.draft.reviewedAt, null);

  const empty = harness({ commits: {} });
  const { draft: emptyDraft } = await empty.actions.get({ type: 'daily', date: DAY });
  const rejected = await empty.actions.review({ type: 'daily', date: DAY, revision: emptyDraft.revision, reviewed: true });
  assert.deepEqual(rejected, { ok: false, error: '空草稿不能标记为已审核', code: 'empty-draft' });

  const stale = await h.actions.review({ type: 'daily', date: DAY, revision: 'd_outdated', reviewed: true });
  assert.equal(stale.code, 'stale-revision');
  assert.equal(h.state.reportDrafts[KEY].reviewedAt, null);
});

test('复制：只输出已审核的当前版本，同写纯文本和 HTML，忽略客户端正文', async () => {
  const h = harness();
  const { draft } = await h.actions.get({ type: 'daily', date: DAY });

  const unreviewed = await h.actions.copy({ type: 'daily', date: DAY, revision: draft.revision });
  assert.deepEqual(unreviewed, { ok: false, error: '请先保存并标记为已审核', code: 'not-reviewed' });
  assert.equal(h.clipboardWrites.length, 0);

  await h.actions.review({ type: 'daily', date: DAY, revision: draft.revision, reviewed: true });
  const copied = await h.actions.copy({ type: 'daily', date: DAY, revision: draft.revision, markdown: '# 伪造的正文', html: '<b>伪造</b>' });
  assert.deepEqual(copied, { ok: true });
  assert.equal(h.clipboardWrites.length, 1);
  assert.deepEqual(h.clipboardWrites[0], renderClipboard(h.state.reportDrafts[KEY]));
  assert.match(h.clipboardWrites[0].text, /CGC/);
  assert.match(h.clipboardWrites[0].html, /CGC/);
  assert.equal(JSON.stringify(h.clipboardWrites[0]).includes('伪造'), false);

  // 保存修改会清掉审核并换版本：旧版本号不能再输出，未审核的新版也不能
  await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: retitle(draft, ['改过的文字', draft.items[1].text]) });
  const stale = { type: 'daily', date: DAY, revision: draft.revision };
  assert.equal((await h.actions.copy(stale)).ok, false);
  const current = h.state.reportDrafts[KEY];
  assert.equal((await h.actions.copy({ type: 'daily', date: DAY, revision: current.revision })).ok, false);
  assert.equal((await h.actions.copy({ type: 'daily', date: '2026-12-25', revision: 'd_none' })).ok, false);
  assert.equal(h.clipboardWrites.length, 1);
});

test('导出：写出含来源附录的 Markdown；未审核、弹窗取消、导出中被改版或撤销审核都不写文件', async (t) => {
  await t.test('未审核、旧版本、不存在的草稿：核验不过就不弹保存框', async () => {
    let dialogs = 0;
    const h = harness({ dialog: async () => { dialogs += 1; return { canceled: false, filePath: OUT }; } });
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const unreviewed = { type: 'daily', date: DAY, revision: draft.revision };
    assert.equal((await h.actions.exportFile(unreviewed)).ok, false);
    assert.equal((await h.actions.exportFile({ type: 'daily', date: DAY, revision: 'd_old' })).ok, false);
    assert.equal((await h.actions.exportFile({ type: 'daily', date: '2026-12-25', revision: 'd_none' })).ok, false);
    assert.equal(h.writtenFiles.length, 0);
    assert.equal(dialogs, 0);
  });

  await t.test('弹窗取消：不写文件', async () => {
    const h = harness(); // 默认的保存框返回取消
    const draft = await reviewedDraft(h);
    const canceled = await h.actions.exportFile({ type: 'daily', date: DAY, revision: draft.revision });
    assert.deepEqual(canceled, { ok: false, canceled: true });
    assert.equal(h.writtenFiles.length, 0);
    assert.equal(h.dialogOptions[0].defaultPath, `日报-${DAY}.md`);
    assert.equal(h.dialogOptions[0].filters[0].extensions[0], 'md');
  });

  await t.test('导出中撤销审核：弹窗确认后不再写文件', async () => {
    const gate = gatedDialog({ canceled: false, filePath: OUT });
    const h = harness({ dialog: gate.dialog });
    const draft = await reviewedDraft(h);
    const pending = h.actions.exportFile({ type: 'daily', date: DAY, revision: draft.revision });
    assert.equal(h.dialogOptions.length, 1, '第一次核验通过，已经弹窗');
    await h.actions.review({ type: 'daily', date: DAY, revision: draft.revision, reviewed: false });
    gate.release();
    const pendingExportAfterRevoke = await pending;
    assert.deepEqual(pendingExportAfterRevoke, { ok: false, error: '请先保存并标记为已审核', code: 'not-reviewed' });
    assert.equal(h.writtenFiles.length, 0);
  });

  await t.test('导出中保存了修改：版本变了，不再写文件', async () => {
    const gate = gatedDialog({ canceled: false, filePath: OUT });
    const h = harness({ dialog: gate.dialog });
    const draft = await reviewedDraft(h);
    const pending = h.actions.exportFile({ type: 'daily', date: DAY, revision: draft.revision });
    assert.equal(h.dialogOptions.length, 1);
    await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: retitle(draft, ['导出期间改了', draft.items[1].text]) });
    gate.release();
    const result = await pending;
    assert.equal(result.code, 'stale-revision');
    assert.equal(h.writtenFiles.length, 0);
  });

  await t.test('正常导出：内容取自主进程重读的已审核草稿，含来源附录', async () => {
    const h = harness({ dialog: async () => ({ canceled: false, filePath: OUT }) });
    const draft = await reviewedDraft(h);
    const exported = await h.actions.exportFile({ type: 'daily', date: DAY, revision: draft.revision, markdown: '# 伪造' });
    assert.deepEqual(exported, { ok: true, path: OUT });
    assert.equal(h.writtenFiles.length, 1);
    assert.equal(h.writtenFiles[0].file, OUT);
    assert.equal(h.writtenFiles[0].data, renderMarkdown(h.state.reportDrafts[KEY]));
    assert.match(h.writtenFiles[0].data, /## 来源/);
    assert.equal(h.writtenFiles[0].data.includes('伪造'), false);
  });

  await t.test('周报的默认文件名带起止日期', async () => {
    const h = harness();
    const draft = await reviewedDraft(h, { type: 'weekly', date: DAY });
    await h.actions.exportFile({ type: 'weekly', date: DAY, revision: draft.revision });
    assert.equal(h.dialogOptions[0].defaultPath, '周报-2026-12-21-至-2026-12-27.md');
    assert.equal(h.dialogOptions[0].title, '导出周报');
  });

  await t.test('写文件失败：返回固定错误，不带路径和系统原文', async () => {
    const diskError = Object.assign(new Error(`EACCES: permission denied, open '${OUT}'`), { code: 'EACCES' });
    const h = harness({ dialog: async () => ({ canceled: false, filePath: OUT }), fileError: diskError });
    const draft = await reviewedDraft(h);
    const result = await h.actions.exportFile({ type: 'daily', date: DAY, revision: draft.revision });
    assert.deepEqual(result, SAVE_FAILED);
    assert.equal(h.writtenFiles.length, 0);
  });
});

test('落盘失败：内存还原成写入前的样子，只返回固定错误，不通知；之后可以重试', async (t) => {
  await t.test('写入器：覆盖失败回到旧值，新建失败删掉半份草稿', () => {
    const state = { reportDrafts: { existed: { key: 'existed', revision: 'old' } } };
    const events = [];
    let fail = false;
    const writeDraft = createDraftWriter({
      getState: () => state,
      save: () => {
        if (fail) throw new Error('disk full');
        events.push('save');
      },
      onSaved: (draft) => events.push(`saved:${draft.key}`),
      onError: (err) => events.push(`error:${err.message}`),
    });
    const fresh = { key: 'fresh', revision: 'new' };
    writeDraft(fresh);
    assert.deepEqual(state.reportDrafts.fresh, fresh);
    assert.deepEqual(events, ['save', 'saved:fresh'], '保存成功后才通知');

    fail = true;
    assert.throws(() => writeDraft({ key: 'existed', revision: 'newer' }), isSaveFailed);
    assert.deepEqual(state.reportDrafts.existed, { key: 'existed', revision: 'old' });
    delete state.reportDrafts.fresh;
    assert.throws(() => writeDraft(fresh), isSaveFailed);
    assert.deepEqual(Object.keys(state.reportDrafts), ['existed']);
    assert.equal(events.includes('saved:existed'), false, '写失败不通知');
    assert.deepEqual(events.slice(2), ['error:disk full', 'error:disk full'], '原始错误只交给 onError');
    assert.throws(() => writeDraft({}), (err) => err.code === 'invalid-payload');
  });

  await t.test('重新生成时落盘失败：原稿还在，返回固定错误且不带系统原文', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const originalDraft = h.state.reportDrafts[KEY];
    h.failNext();
    const failed = await h.actions.generate({ type: 'daily', date: DAY });
    assert.deepEqual(failed, SAVE_FAILED);
    assert.equal(draft.revision, originalDraft.revision);
    const afterFailedSave = h.state.reportDrafts[KEY];
    assert.deepEqual(afterFailedSave, originalDraft);
    assert.equal(h.notified.length, 1, '写失败不通知');
    assert.equal(h.saveErrors.length, 1);
    assert.equal(h.saveErrors[0].code, 'EACCES');

    // 之后可以重试成功
    const retried = await h.actions.generate({ type: 'daily', date: DAY });
    assert.equal(retried.ok, true);
    assert.notEqual(retried.draft.revision, originalDraft.revision);
  });

  await t.test('保存和审核时落盘失败：内存里的草稿不变', async () => {
    const h = harness();
    const { draft } = await h.actions.get({ type: 'daily', date: DAY });
    const originalDraft = h.state.reportDrafts[KEY];
    h.failNext(2);
    const notSaved = await h.actions.save({ type: 'daily', date: DAY, revision: draft.revision, items: retitle(draft, ['存不下去', draft.items[1].text]) });
    assert.deepEqual(notSaved, SAVE_FAILED);
    const notReviewed = await h.actions.review({ type: 'daily', date: DAY, revision: draft.revision, reviewed: true });
    assert.deepEqual(notReviewed, SAVE_FAILED);
    assert.equal(h.state.reportDrafts[KEY], originalDraft);
    assert.equal((await h.actions.copy({ type: 'daily', date: DAY, revision: draft.revision })).ok, false, '审核没存成，仍然不能输出');
  });

  await t.test('首次生成就落盘失败：不留半份草稿，之后仍能生成', async () => {
    const h = harness();
    h.failNext();
    const failed = await h.actions.get({ type: 'daily', date: DAY });
    assert.deepEqual(failed, SAVE_FAILED);
    assert.deepEqual(h.state.reportDrafts, {});
    assert.equal(h.notified.length, 0);
    const later = await h.actions.get({ type: 'daily', date: DAY });
    assert.equal(later.created, true);
    assert.equal(h.state.reportDrafts[KEY], later.draft);
  });
});
