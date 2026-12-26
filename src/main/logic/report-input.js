// 可发送输入与本地引用对照表：把本地采集结果投影成发给模型的输入——先清理、再截断、最后限量——
// 并保留「请求内编号 → 本地真实 ID」的映射。只有 payload 可以交给网络模块，refs 和 repoIds 留在主进程。

import { formatClock } from '../../shared/dates.js';
import { groundedSources } from './report-draft.js';

export const DAILY_SUBJECT_MAX = 200;
export const DAILY_BODY_MAX = 500;
export const DAILY_COMMITS_MAX = 150;
export const PAYLOAD_MAX = 40000;

// 按 Unicode 码点截断，不切坏代理对
export function clip(text, max) {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : text;
}

// ---------- 清理 ----------

const FENCE = /^(?:```+|~~~+)[\w+-]*$/;
const PATCH_HEAD = /^(?:diff --git|index [0-9a-f]+\.\.[0-9a-f]+|--- [ab/]|\+\+\+ [ab/]|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@|new file mode|deleted file mode|rename (?:from|to)|similarity index \d+|Binary files .* differ)/;
const PATCH_LINE = /^[ +\-\\]/;
const TRAILER = /^(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|suggested-by|reported-by|cc):/i;
const LOG_LINE = /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?(?:\s*\[[^\]]*\])?\s*[\[(]?(?:INFO|WARN(?:ING)?|ERROR|DEBUG|TRACE|FATAL|NOTICE|CRITICAL)\b|^\s*at\s+[\w.$<>/]+\([^()\s]*:\d+\)\s*$|^\s*File "[^"]+", line \d+/;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)/;
// 一行「像代码」的迹象：注释、关键字开头的语句、赋值、分号或花括号结尾、单行标签、JSON 字段、key=value 配置
const CODE_LINE = [
  /^(?:\/\/|\/\*+|<!--|-->$)/,
  /^(?:export\s|public\s|private\s|protected\s|static\s|final\s|async\s+(?:function|\w+\s*=>)|const\s|let\s|var\s|function\b|class\b|def\b|import\b|from\s+\S+\s+import\b|return\b|throw\b|package\b|using\b|namespace\b|#include\b|declare\b|interface\s+\w+|enum\s+\w+|struct\s+\w+|impl\b|fn\b|pub\s+fn\b)/,
  /^(?:if|for|while|switch|catch|try)\s*\(/,
  /console\.(?:log|error|warn|info)\b|System\.out\.print|printStackTrace|^printf\(|^print\(/,
  /^(?:SELECT\s[\w*,.\s]+\sFROM\s|INSERT\sINTO\s|UPDATE\s\w+\sSET\s|DELETE\sFROM\s|CREATE\sTABLE\s)/,
  /=>/,
  /^[\w.[\]"']+\s*=\s*\S.*;$/,
  /;$/,
  /[{}]$/,
  /^<[^>]+>\s*\/?>?$/,
  /^"[^"]*"\s*:\s*[\w"[{-]/,
  /^[\w-]+[._-][\w.-]+\s*[:=]\s*\S+$/,
  /^[\w.$]+\(\);?$/,
];
const isCodeLine = (line) => CODE_LINE.some((pattern) => pattern.test(line));
const CODE_FRAGMENT = [
  /^[\w.$[\]"']+\s*[:=]\s*\S/,
  /^[\w.$-]+\s*\([^)]*\)/,
  /[{};]/,
  /(?:=>|&&|\|\||\+\+|--|::|->)/,
  /^(?:const|let|var|import|export|return|throw|if|for|while)\b/,
];
const looksLikeCodeFragment = (line) => CODE_FRAGMENT.some((pattern) => pattern.test(line));

function sharedPrefixLength(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return index;
}

function looksLikeHeaderlessDiff(marked) {
  if (marked.length < 2 || !marked.some((info) => info.text.startsWith('+')) || !marked.some((info) => info.text.startsWith('-'))) return false;
  const additions = marked.filter((info) => info.text.startsWith('+')).map((info) => info.text.slice(1).trim());
  const removals = marked.filter((info) => info.text.startsWith('-')).map((info) => info.text.slice(1).trim());
  if (additions.some(looksLikeCodeFragment) || removals.some(looksLikeCodeFragment)) return true;
  return removals.some((oldLine) => additions.some((newLine) => sharedPrefixLength(oldLine, newLine) >= 3));
}

/**
 * 按行标记应当剔除的内容：围栏代码块、PEM 密钥块、补丁块、署名尾注、日志和栈帧；
 * 再按自然段判断——多数行像代码，或像不带表头的 diff，就整段剔除，否则只剔除其中的代码行。
 * 返回每行的 { text, drop, para }，para 是所属自然段。
 */
function stripSuspiciousLines(text) {
  const infos = [];
  let inFence = false;
  let inPem = false;
  let inPatch = false;
  let para = 0;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    // 补丁块里的行（含以空格开头的上下文行和空白上下文行）按原样判断，不能先 trim
    if (inPatch && (PATCH_LINE.test(raw) || PATCH_HEAD.test(line))) {
      infos.push({ text: line, drop: true, para });
      continue;
    }
    if (!line) { para += 1; inPatch = false; continue; } // 真正的空行结束补丁块
    let drop = false;
    if (inFence) {
      if (FENCE.test(line)) inFence = false;
      drop = true;
    } else if (FENCE.test(line)) {
      inFence = true;
      drop = true;
    } else if (inPem) {
      if (/^-----END /.test(line)) inPem = false;
      drop = true;
    } else if (PEM_BEGIN.test(line)) {
      inPem = true;
      drop = true;
    } else {
      inPatch = false; // 非补丁行或空行结束补丁块
      if (PATCH_HEAD.test(line)) { inPatch = true; drop = true; }
      else drop = TRAILER.test(line) || LOG_LINE.test(line);
    }
    infos.push({ text: line, drop, para });
  }

  const paragraphs = new Map();
  for (const info of infos) {
    if (info.drop) continue;
    if (!paragraphs.has(info.para)) paragraphs.set(info.para, []);
    paragraphs.get(info.para).push(info);
  }
  for (const lines of paragraphs.values()) {
    const code = lines.map((info) => isCodeLine(info.text));
    const marked = lines.filter((info) => /^[+-]/.test(info.text));
    const diffLike = looksLikeHeaderlessDiff(marked);
    const codeCount = code.filter(Boolean).length;
    if (diffLike || (codeCount && codeCount * 2 >= lines.length)) {
      for (const info of lines) info.drop = true;
    } else {
      lines.forEach((info, n) => { if (code[n]) info.drop = true; });
    }
  }
  return infos;
}

const URL_RE = /\b(?:https?|file):\/\/[^\s<>"'）】，。；、]+/gi;
const EMAIL_RE = /[\w.+\-]+@[\w\-]+(?:\.[\w\-]+)+/g;
const AUTH_RE = /\b(?:authorization\s*[:=]\s*(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|Bearer\s+[A-Za-z0-9._~+/=-]{8,})/gi;
const ASSIGN_RE = /\b([\w.\-]{1,64})(\s*[:=]\s*)(?:"[^"]{1,200}"|'[^']{1,200}'|[^\s,;，；、)）]{1,200})/g;
const SECRET_TOKEN_RE = /\b(?:eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})/g;
const QUOTED_PATH_RE = /(["'])(?:[A-Za-z]:[\\/]|\\\\|~?\/)(?:(?!\1).)*\1/g;
// 路径段允许内部空格，但在路径结束时保留后面的自然语言。
const PATH_WORD = String.raw`[^\s\\/:*?"<>|,;()\[\]{}\u3000-\u303f\uff00-\uffef]+`;
const PATH_DIR = String.raw`${PATH_WORD}(?:\s+${PATH_WORD})*`;
const PATH_FILE = String.raw`${PATH_WORD}(?:\.[A-Za-z0-9]{1,8})?`;
const WIN_PATH_RE = new RegExp(String.raw`\b[A-Za-z]:[\\/](?:${PATH_DIR}[\\/])+${PATH_FILE}`, 'g');
const UNC_PATH_RE = new RegExp(String.raw`\\\\(?:${PATH_DIR}\\)+${PATH_FILE}`, 'g');
const HOME_PATH_RE = new RegExp(String.raw`(?<![\w.:@/~])~\/${PATH_WORD}`, 'g');
const UNIX_PATH_RE = /(?<![\w.:@/~])\/(?:[\w.\-@+]+\/)*[\w.\-@+]+/g;
const LONG_TOKEN_RE = /[A-Za-z0-9+/_=-]{24,}/g;
// 7–40 位的十六进制串（git 哈希、校验和）；纯数字不算，版本号和日期要保留
const HEX_TOKEN_RE = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi;

const CREDENTIAL_WORDS = new Set(['password', 'passwd', 'pwd', 'secret', 'token', 'credential', 'credentials', 'apikey', 'authorization']);
// password、access_token、API_KEY、client-secret 这类键名含凭据字样；author、key 这类单词不算
function isCredentialKey(key) {
  const words = key.toLowerCase().split(/[_\-.]+/).filter(Boolean);
  return words.some((word) => CREDENTIAL_WORDS.has(word))
    || (words.length > 1 && words.some((word) => word === 'key' || word === 'auth'));
}

function containsSensitiveUrlData(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'file:' || url.username || url.password) return true;
    const fragmentParams = new URLSearchParams(url.hash.slice(1).split('&').filter((part) => part.includes('=')).join('&'));
    for (const key of [...url.searchParams.keys(), ...fragmentParams.keys()]) {
      if (/key|token|secret|passw|pwd|sig|auth|credential/i.test(key)) return true;
    }
    const decoded = decodeURIComponent(`${url.pathname}${url.search}${url.hash}`);
    return decoded.search(SECRET_TOKEN_RE) >= 0 || decoded.search(EMAIL_RE) >= 0 || decoded.search(HEX_TOKEN_RE) >= 0;
  } catch {
    return true;
  }
}

// 行内清理：移除邮箱、凭据、密钥样式的长串、哈希和绝对路径。普通 URL 先存起来，最后原样放回。
function redactLine(line) {
  const urls = [];
  let text = line.replace(URL_RE, (url) => {
    if (containsSensitiveUrlData(url)) return ' ';
    urls.push(url);
    return `\u0000${urls.length - 1}\u0000`;
  });
  text = text
    .replace(EMAIL_RE, ' ')
    .replace(AUTH_RE, ' ')
    .replace(ASSIGN_RE, (match, key) => (isCredentialKey(key) ? ' ' : match))
    .replace(SECRET_TOKEN_RE, ' ')
    .replace(QUOTED_PATH_RE, ' ')
    .replace(WIN_PATH_RE, ' ')
    .replace(UNC_PATH_RE, ' ')
    .replace(HOME_PATH_RE, ' ')
    .replace(UNIX_PATH_RE, ' ')
    .replace(LONG_TOKEN_RE, ' ')
    .replace(HEX_TOKEN_RE, ' ');
  return text
    .replace(/\u0000(\d+)\u0000/g, (_, index) => urls[Number(index)])
    .replace(/<\s*>/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * 清理一段可能含用户或仓库文本的自由文本：先剔除围栏代码、补丁、日志和像代码的自然段，
 * 再移除邮箱、凭据、哈希和绝对路径。原文和本地证据不受影响。返回清理后的文本，可能为空。
 */
export function cleanReportText(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const out = [];
  let lastPara = null;
  for (const info of stripSuspiciousLines(value)) {
    if (info.drop) continue;
    const text = redactLine(info.text);
    if (!text) continue;
    if (lastPara !== null && info.para !== lastPara) out.push('');
    out.push(text);
    lastPara = info.para;
  }
  return out.join('\n');
}

// ---------- 拼装 ----------

const payloadSize = (prepared) => JSON.stringify(prepared.payload).length;

// 按请求内仓库号分组：配置顺序在前，配置里没有的（已移除的历史项目）按出现顺序排在后面；
// 项目名清理后为空时用临时项目编号。空项目不会出现。
function groupByRepo(entries, repos) {
  const config = new Map((repos || []).map((repo, index) => [repo.id, { repo, index }]));
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.repoId)) groups.set(entry.repoId, []);
    groups.get(entry.repoId).push(entry);
  }
  const rank = (repoId) => {
    const known = config.get(repoId);
    return known ? known.index : config.size + [...groups.keys()].indexOf(repoId);
  };
  return [...groups.keys()].sort((a, b) => rank(a) - rank(b)).map((repoId, index) => {
    const name = cleanReportText(config.get(repoId)?.repo.name ?? '');
    return { id: index + 1, repoId, name: name || `项目${index + 1}`, entries: groups.get(repoId) };
  });
}

function renderDaily(date, entries, repos, withBody) {
  const payload = { date, repos: [] };
  const refs = new Map();
  const repoIds = new Map();
  for (const group of groupByRepo(entries, repos)) {
    repoIds.set(group.id, group.repoId);
    payload.repos.push({
      id: group.id,
      name: group.name,
      commits: group.entries.map(({ commit, subject, body }) => {
        const id = refs.size + 1;
        const excerpt = withBody ? body : '';
        refs.set(id, excerpt
          ? { repoId: group.repoId, commitId: commit.id, evidenceExcerpt: excerpt }
          : { repoId: group.repoId, commitId: commit.id });
        return { id, time: formatClock(commit.authoredAt), subject, ...(excerpt ? { body: excerpt } : {}) };
      }),
    });
  }
  return { payload, repoIds, refs };
}

/**
 * 日报输入。commits 是某天按时间升序的 Commit[]（collectCommits 的 byDate[date]）。
 * 标题清理后为空的提交跳过；只取最近的 150 个可发送提交；序列化超过 40000 字符时先去掉全部正文，
 * 仍超长再从最早的提交开始移除。未发送的提交计入 notice.unfedCommits。
 */
export function buildDailyInput(date, repos, commits) {
  const cleaned = [];
  let unfed = 0;
  for (const commit of commits || []) {
    const subject = clip(cleanReportText(commit.subject), DAILY_SUBJECT_MAX);
    if (!subject) { unfed += 1; continue; }
    cleaned.push({ commit, repoId: commit.repoId, subject, body: clip(cleanReportText(commit.body), DAILY_BODY_MAX) });
  }
  let kept = cleaned.slice(-DAILY_COMMITS_MAX);
  unfed += cleaned.length - kept.length;

  let built = renderDaily(date, kept, repos, true);
  if (payloadSize(built) > PAYLOAD_MAX) {
    built = renderDaily(date, kept, repos, false);
    while (kept.length && payloadSize(built) > PAYLOAD_MAX) {
      kept = kept.slice(1);
      built = renderDaily(date, kept, repos, false);
      unfed += 1;
    }
  }
  return { ...built, notice: { unfedCommits: unfed } };
}

function renderWeekly(range, entries, repos) {
  const payload = { week: { start: range.start, end: range.end }, days: [] };
  const refs = new Map();
  const repoIds = new Map();
  const table = new Map();
  for (const group of groupByRepo(entries, repos)) {
    repoIds.set(group.id, group.repoId);
    table.set(group.repoId, group);
  }
  const byDate = new Map();
  for (const entry of entries) {
    if (!byDate.has(entry.date)) byDate.set(entry.date, new Map());
    const byRepo = byDate.get(entry.date);
    if (!byRepo.has(entry.repoId)) byRepo.set(entry.repoId, []);
    byRepo.get(entry.repoId).push(entry);
  }
  for (const [date, byRepo] of byDate) {
    const day = { date, repos: [] };
    for (const [repoId, list] of byRepo) {
      const group = table.get(repoId);
      day.repos.push({
        id: group.id,
        name: group.name,
        items: list.map(({ item, text }) => {
          const id = refs.size + 1;
          refs.set(id, { repoId, date, itemId: item.id });
          return { id, text };
        }),
      });
    }
    payload.days.push(day);
  }
  return { payload, repoIds, refs };
}

/**
 * 周报输入。days 是本周的 DaySnapshot[]（date、commits、dailyItems）。
 * 只发送保存后的日报文字，且只给「至少一个来源能追到当天快照里同仓库提交」的条目编号；
 * 纯手动条目不参与，来源悬空或清理后为空的条目计入 notice.unfedDailyItems。超长时优先保留最新日期的条目。
 */
export function buildWeeklyInput(range, repos, days) {
  const config = new Map((repos || []).map((repo, index) => [repo.id, index]));
  const candidates = [];
  let unfed = 0;
  for (const day of [...(days || [])].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    (day.dailyItems || []).forEach((item, index) => {
      if (item.origin === 'manual' || !(Array.isArray(item.sources) ? item.sources : []).length) return;
      const grounded = groundedSources(day.commits, item).length > 0;
      const text = cleanReportText(item.text);
      if (!grounded || !text) { unfed += 1; return; }
      candidates.push({ date: day.date, item, repoId: item.repoId, text, repoRank: config.get(item.repoId) ?? config.size, index });
    });
  }
  candidates.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.repoRank - b.repoRank || a.index - b.index);

  let kept = candidates;
  let built = renderWeekly(range, kept, repos);
  while (kept.length && payloadSize(built) > PAYLOAD_MAX) {
    kept = kept.slice(1);
    built = renderWeekly(range, kept, repos);
    unfed += 1;
  }
  return { ...built, notice: { unfedDailyItems: unfed } };
}
