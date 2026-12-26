// git 提交记录的解析、筛选与分桶：纯逻辑，不执行 Git（执行在 ../git.js），也不依赖 electron。

import { toDateStr } from '../../shared/dates.js';

// git log 的参数。配合 -z，每条记录依次是完整哈希、短哈希、作者名、作者邮箱、作者时间（秒）、提交时间（秒）、
// 标题、正文这 FIELD_COUNT 个字段，字段之间和记录结尾都用 NUL 分隔。
// 不用 --since / --since-as-filter：它们按提交时间截断历史，会漏掉作者时间在区间内、提交时间更早的提交。
export const GIT_LOG_ARGS = Object.freeze([
  'log', '--branches', '--no-merges', '-z',
  '--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%ct%x00%s%x00%b',
]);

const FIELD_COUNT = 8;
const UNIX_SECONDS = /^-?\d+$/;

// %at、%ct 是秒级 Unix 时间戳，统一换成毫秒；格式不对说明记录被破坏
function toRecord([hash, shortHash, author, email, authoredAt, committedAt, subject, body]) {
  if (!UNIX_SECONDS.test(authoredAt) || !UNIX_SECONDS.test(committedAt)) throw new Error('git log 记录格式不正确');
  return {
    hash, shortHash, author, email,
    authoredAt: Number(authoredAt) * 1000,
    committedAt: Number(committedAt) * 1000,
    subject, body,
  };
}

/**
 * 把 git log 的输出块流解析为提交记录。每个字段读到自己的结束 NUL 才整体解码，所以被块边界切断的多字节字符能复原，
 * 空正文（标题后紧跟两个 NUL）也保留。流结束时若还有没凑齐的字段或没读到终止符的字节，说明输出被截断，抛错。
 */
export async function* parseGitLog(chunks) {
  const fields = [];
  let pending = Buffer.alloc(0);
  for await (const chunk of chunks) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = pending.indexOf(0); end !== -1; end = pending.indexOf(0, start)) {
      fields.push(pending.toString('utf8', start, end));
      start = end + 1;
      if (fields.length === FIELD_COUNT) {
        yield toRecord(fields);
        fields.length = 0;
      }
    }
    pending = pending.subarray(start);
  }
  if (pending.length || fields.length) throw new Error('git log 输出不完整');
}

// 作者邮箱在列表里（忽略大小写）且作者时间的本地日期落在闭区间内。邮箱列表为空 = 不按作者过滤。
export function matchesScope({ email, authoredAt }, authors, range) {
  if (authors && authors.length) {
    const wanted = String(email || '').trim().toLowerCase();
    if (!authors.some((author) => String(author).trim().toLowerCase() === wanted)) return false;
  }
  const day = toDateStr(authoredAt);
  return day >= range.start && day <= range.end;
}

/**
 * 把各仓库的记录（已带 repoId）按作者时间的本地日期分桶。
 * 筛掉区间外和作者不匹配的记录 → 仓库内按完整哈希去重 → 每天按作者时间、仓库配置顺序、完整哈希排序并从 1 编号。
 * 返回 { [日期]: Commit[] }，日期升序，只含有提交的日期。
 */
export function bucketCommits(records, repos, authors, range) {
  const order = new Map(repos.map((repo, index) => [repo.id, index]));
  const rank = (repoId) => order.get(repoId) ?? order.size;
  const seen = new Set();
  const days = new Map();
  for (const record of records) {
    if (!matchesScope(record, authors, range)) continue;
    const key = `${record.repoId}\n${record.hash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const day = toDateStr(record.authoredAt);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(record);
  }

  const byDate = {};
  for (const day of [...days.keys()].sort()) {
    const list = days.get(day);
    list.sort((a, b) => a.authoredAt - b.authoredAt
      || rank(a.repoId) - rank(b.repoId)
      || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
    byDate[day] = list.map((record, index) => ({
      id: index + 1,
      repoId: record.repoId,
      hash: record.hash,
      shortHash: record.shortHash,
      author: record.author,
      email: record.email,
      authoredAt: record.authoredAt,
      committedAt: record.committedAt,
      subject: record.subject,
      body: record.body,
    }));
  }
  return byDate;
}
