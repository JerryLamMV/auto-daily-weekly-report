// 报告输出（spec §7.7）：从已保存、已审核的草稿快照渲染复制用的 HTML 与纯文本，以及带来源附录的 Markdown。
// 只读草稿自身保存的证据，不依赖当前的任务、日报或仓库状态。

import { formatClock } from '../../shared/dates.js';

const MANUAL_MARK = '手动添加 · 无提交来源';

const escapeHtml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const numbered = (items) => items.map((item, index) => `${index + 1}. ${item.text}`);

// 按快照里的仓库顺序列出有条目的项目（空项目跳过）；快照里找不到的仓库排在最后，用仓库 ID 当名字
function groupsOf(draft) {
  const byRepo = new Map();
  for (const item of draft.items || []) {
    if (!byRepo.has(item.repoId)) byRepo.set(item.repoId, []);
    byRepo.get(item.repoId).push(item);
  }
  const groups = [];
  for (const repo of draft.repos || []) {
    if (byRepo.has(repo.id)) groups.push({ id: repo.id, name: repo.name, items: byRepo.get(repo.id) });
  }
  for (const [repoId, items] of byRepo) {
    if (!groups.some((group) => group.id === repoId)) groups.push({ id: repoId, name: repoId, items });
  }
  return groups;
}

const commitsOf = (dailyItem, commits) => dailyItem.sources
  .filter((source) => source.repoId === dailyItem.repoId)
  .map((source) => commits.find((commit) => commit.id === source.commitId && commit.repoId === source.repoId))
  .filter(Boolean)
  .sort((a, b) => a.authoredAt - b.authoredAt);

/** 复制正文：不含标题行和来源标记。HTML 让项目名成为标题、条目成为编号列表；纯文本每个项目重新编号，项目之间空一行。 */
export function renderClipboard(draft) {
  const groups = groupsOf(draft);
  return {
    text: groups.map((group) => [group.name, ...numbered(group.items)].join('\n')).join('\n\n'),
    html: groups.map((group) => `<h3>${escapeHtml(group.name)}</h3><ol>${group.items.map((item) => `<li>${escapeHtml(item.text)}</li>`).join('')}</ol>`)
      .join('<p><br></p>'),
  };
}

// 附录里每条的来源行：一级是 `   - `，周报里挂在日报下面的提交再缩进一级
const bullet = (depth) => (depth === 1 ? '   - ' : '     - ');

/** 某一条的来源：日报逐个列提交；周报先列日报日期和原文，再列提交；手动项标「手动添加 · 无提交来源」。 */
function sourceLines(draft, item) {
  const commitLine = (commit) => `${formatClock(commit.authoredAt)} \`${commit.shortHash}\` ${commit.subject}`;
  if (!item.sources.length) return [`${bullet(1)}${MANUAL_MARK}`];
  if (draft.type === 'weekly') {
    const lines = [];
    for (const source of item.sources) {
      const day = (draft.days || []).find((entry) => entry.date === source.date);
      const dailyItem = day?.dailyItems.find((entry) => entry.id === source.itemId);
      if (!dailyItem) continue;
      lines.push(`${bullet(1)}${source.date} 日报：${dailyItem.text}`);
      for (const commit of commitsOf(dailyItem, day.commits)) lines.push(`${bullet(2)}${commitLine(commit)}`);
    }
    return lines;
  }
  return item.sources
    .map((source) => draft.commits.find((commit) => commit.id === source.commitId && commit.repoId === source.repoId))
    .filter(Boolean)
    .sort((a, b) => a.authoredAt - b.authoredAt)
    .map((commit) => `${bullet(1)}${commitLine(commit)}`);
}

/** 导出的 .md：标题 + 按项目的编号列表 + 「来源」附录（附录里的编号与正文一致）。 */
export function renderMarkdown(draft) {
  const title = draft.type === 'weekly'
    ? `# 周报 · ${draft.periodStart} 至 ${draft.periodEnd}`
    : `# 日报 · ${draft.periodStart}`;
  const groups = groupsOf(draft);
  if (!groups.length) return title;
  const body = groups.map((group) => [`### ${group.name}`, '', ...numbered(group.items)].join('\n'));
  const sources = groups.map((group) => [
    `### ${group.name}`,
    '',
    ...group.items.flatMap((item, index) => [`${index + 1}. ${item.text}`, ...sourceLines(draft, item)]),
  ].join('\n'));
  return [title, '', body.join('\n\n'), '', '## 来源', '', sources.join('\n\n')].join('\n');
}
