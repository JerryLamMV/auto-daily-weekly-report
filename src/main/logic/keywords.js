// 关键词提取与匹配：用于把“任务”与“窗口标题 / 手动记录”做弱关联，只作为线索，不作为结论。

const STOP_CJK = new Set([
  '问题', '处理', '完成', '任务', '工作', '今天', '明天', '昨天', '可以', '需要', '一个', '这个', '那个',
  '以及', '然后', '进行', '相关', '一下', '我们', '自己', '时候', '部分', '继续', '开始', '准备',
  '整理', '确认', '查看', '检查', '修改', '更新', '写一', '做一', '搞一', '弄一', '关于', '对于',
  '一些', '所有', '其它', '其他', '东西', '事情', '并且', '或者', '如果', '因为', '所以', '但是',
]);

const STOP_LATIN = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'task', 'todo', 'to', 'in', 'on', 'of', 'at',
  'is', 'are', 'be', 'by', 'or', 'an', 'as', 'it', 'my', 'me', 'we', 'do', 'done', 'all', 'not',
  'new', 'add', 'fix', 'update', 'work', 'today', 'review', 'check',
]);

/**
 * 从一段文本里抽取用于匹配的词元：
 * - 拉丁字母/数字词（长度 >= 2，去掉常见虚词）
 * - 连续中文切成二元组（去掉常见动宾虚词）
 */
export function extractTokens(text) {
  const tokens = new Set();
  const lower = String(text || '').toLowerCase();
  if (!lower.trim()) return tokens;

  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_.\-#]{1,}/g)) {
    const word = m[0];
    if (word.length < 2 || STOP_LATIN.has(word)) continue;
    tokens.add(word);
  }

  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (STOP_CJK.has(bigram)) continue;
      tokens.add(bigram);
    }
  }
  return tokens;
}

const CJK_RE = /[\u4e00-\u9fff]/;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function tokenMatches(text, token) {
  const lower = String(text || '').toLowerCase();
  if (!token || !lower) return false;
  if (CJK_RE.test(token)) return lower.includes(token);
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(token)}([^a-z0-9]|$)`, 'i');
  return re.test(lower);
}

/** 返回任务词元里在 text 中出现的那些（去重） */
export function matchTokens(tokens, text) {
  const matched = [];
  for (const token of tokens) {
    if (tokenMatches(text, token)) matched.push(token);
  }
  return matched;
}

/** 匹配强度：拉丁词 / 更长的中文词权重更高，用于排序与截断 */
export function matchScore(matched) {
  let score = 0;
  for (const t of matched) {
    score += CJK_RE.test(t) ? 2 : 3;
    if (t.length > 3) score += 1;
  }
  return score;
}
