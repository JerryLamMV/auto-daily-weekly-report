// 报告通道的主进程入口（spec §7.9）：读取和生成交给 ReportService；保存、审核、复制、导出都从这里
// 重读主进程里的草稿并核验版本与审核状态，不采用渲染层发来的正文。
// 服务、状态、落盘、时钟、剪贴板、保存框、写文件全部注入，离线可测。

import { reportDraftFileName, reportDraftKey, resolveReportPeriod } from './logic/report-draft.js';
import { ReportDraftError, requireReviewed, saveReportDraft, setReportDraftReviewed } from './logic/report-snapshot.js';
import { ReportServiceError } from './logic/report-service.js';
import { renderClipboard, renderMarkdown } from './logic/report-text.js';

const MD_FILTER = [{ name: 'Markdown', extensions: ['md'] }];
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// 只有固定的错误码和本地短消息的错误才能回给渲染层；其它异常原样抛出
const isSafe = (err) => err instanceof ReportDraftError || err instanceof ReportServiceError;
const fail = (err) => {
  if (isSafe(err)) return {
    ok: false,
    error: err.message,
    code: err.code,
    ...(Number.isInteger(err.itemIndex) ? { itemIndex: err.itemIndex } : {}),
  };
  throw err;
};

/**
 * 落盘写入器：先把草稿放进内存再调用 save()。save() 抛错时把内存还原成写入前的样子，并抛出固定错误
 * （不带文件路径和系统错误原文，原文只交给 onError）。成功后才调用 onSaved(draft)。
 */
export function createDraftWriter({ getState, save, onSaved = () => {}, onError = () => {} }) {
  return function writeDraft(draft) {
    if (!isObject(draft) || typeof draft.key !== 'string' || !draft.key) throw new ReportDraftError('invalid-payload');
    const drafts = getState()?.reportDrafts;
    if (!isObject(drafts)) throw new ReportDraftError('save-failed');
    const existed = Object.prototype.hasOwnProperty.call(drafts, draft.key);
    const previous = drafts[draft.key];
    drafts[draft.key] = draft;
    try {
      save();
    } catch (err) {
      if (existed) drafts[draft.key] = previous;
      else delete drafts[draft.key];
      onError(err);
      throw new ReportDraftError('save-failed');
    }
    onSaved(draft);
  };
}

/**
 * 创建报告动作，返回 { get, generate, save, review, copy, exportFile }，各接收 §7.9 对应的 payload，
 * 返回 { ok, ...结果 } 或 { ok: false, error, code }；导出被取消时是 { ok: false, canceled: true }。
 */
export function createReportActions({ service, getState, writeDraft, clock = Date.now, clipboard, showSaveDialog, writeFile }) {
  // 按类型和日期找到主进程里保存的草稿
  const stored = (payload) => {
    if (!isObject(payload)) return null;
    const period = resolveReportPeriod(payload.type, payload.date);
    return period ? getState().reportDrafts[reportDraftKey(period.type, period.periodStart)] || null : null;
  };
  // 保存、审核、输出只针对已存的草稿；找不到（或类型日期不合法）按「草稿已更新」处理
  const requireStored = (payload) => {
    const draft = stored(payload);
    if (!draft) throw new ReportDraftError('stale-revision');
    return draft;
  };
  const settle = async (run) => {
    try {
      return { ok: true, ...(await run()) };
    } catch (err) {
      return fail(err);
    }
  };
  // 复制和导出前的核验：指定版本的、已审核的草稿
  const reviewed = (payload) => requireReviewed(requireStored(payload), payload?.revision);

  return {
    /** 草稿不存在则生成；已存在时原样返回，由界面另行查来源变化。 */
    get: (payload) => settle(() => service.getOrCreateReportDraft(payload?.type, payload?.date)),
    changes: (payload) => settle(async () => ({
      changes: await service.checkSourceChanges(payload?.type, payload?.date, payload?.revision),
    })),
    /** 强制重新生成并覆盖。曾编辑或已审核时由界面先确认。 */
    generate: (payload) => settle(() => service.regenerateReportDraft(payload?.type, payload?.date)),

    /** 按整份条目保存，只接受当前版本；没有变化就不落盘。 */
    save: (payload) => settle(async () => {
      const draft = requireStored(payload);
      const next = saveReportDraft(draft, { revision: payload.revision, items: payload.items }, clock());
      if (next !== draft) writeDraft(next);
      return { draft: next };
    }),

    /** 标记或取消已审核，只接受当前版本。 */
    review: (payload) => settle(async () => {
      const next = setReportDraftReviewed(requireStored(payload), { revision: payload.revision, reviewed: Boolean(payload.reviewed) }, clock());
      writeDraft(next);
      return { draft: next };
    }),

    /** 从已保存的已审核草稿生成纯文本和 HTML，写入剪贴板。 */
    async copy(payload) {
      let draft;
      try {
        draft = reviewed(payload);
      } catch (err) {
        return fail(err);
      }
      await clipboard.write(renderClipboard(draft));
      return { ok: true };
    },

    /** 导出含来源附录的 .md。弹窗前、弹窗确认后写文件前各核验一次；取消不写文件。 */
    async exportFile(payload) {
      let draft;
      try {
        draft = reviewed(payload);
      } catch (err) {
        return fail(err);
      }
      const picked = await showSaveDialog({
        title: draft.type === 'weekly' ? '导出周报' : '导出日报',
        defaultPath: reportDraftFileName(draft),
        filters: MD_FILTER,
      });
      if (!picked || picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      try {
        // 弹窗期间草稿可能被改版或取消审核
        draft = reviewed(payload);
      } catch (err) {
        return fail(err);
      }
      try {
        await writeFile(picked.filePath, renderMarkdown(draft), 'utf8');
      } catch {
        return fail(new ReportDraftError('save-failed')); // 不带文件路径和系统错误原文
      }
      return { ok: true, path: picked.filePath };
    },
  };
}
