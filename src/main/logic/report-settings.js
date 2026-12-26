// 报告设置：规范化服务地址、合并设置补丁、生成不含密钥的公开设置。纯逻辑，不依赖 electron。
// 仓库路径的校验与归一到仓库根（git rev-parse）由主进程在调用 mergeReportSettings 之前完成。

import { randomUUID } from 'node:crypto';

export const AI_TIMEOUT_MIN_MS = 5000;
export const AI_TIMEOUT_MAX_MS = 180000;
export const AI_TIMEOUT_DEFAULT_MS = 60000;
const REPO_NAME_MAX = 40;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// 对外的配置错误：code 稳定不变，供界面按原因展示；message 是本地预定义的中文消息，不回显用户输入。
const SETTINGS_ERROR_MESSAGES = {
  'invalid-base-url': '服务地址不合法',
  'invalid-repo-name': '项目名需为 1–40 个字',
  'invalid-repo-path': '仓库路径不能为空',
  'invalid-timeout': '超时需在 5–180 秒之间',
  'invalid-settings': '设置格式不正确',
};

export class SettingsError extends Error {
  constructor(code) {
    super(SETTINGS_ERROR_MESSAGES[code]);
    this.name = 'SettingsError';
    this.code = code;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 规范化 OpenAI 兼容接口的根地址（不含 /chat/completions）：远程只允许 HTTPS，HTTP 只允许本机回环地址；
 * 拒绝内嵌凭据、查询参数和片段；保留路径大小写和非默认端口，去掉尾斜杠。不合法时抛 SettingsError。
 */
export function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new SettingsError('invalid-base-url');
  }
  const permitted = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!permitted || url.username || url.password || url.search || url.hash) throw new SettingsError('invalid-base-url');
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

export function defaultAi() {
  return { mode: 'rules', baseUrl: '', model: '', apiKey: '', apiKeyBaseUrl: '', timeoutMs: AI_TIMEOUT_DEFAULT_MS };
}

/**
 * 读取已保存的 ai 设置并补全字段。Key 只在绑定到当前地址时沿用：没有绑定的旧 Key、地址被改过的绑定、
 * 不合法的地址都视为未设置，需要重新输入。
 */
export function normalizeAi(ai) {
  const source = isObject(ai) ? ai : {};
  const rawBaseUrl = typeof source.baseUrl === 'string' ? source.baseUrl.trim() : '';
  let boundBaseUrl = '';
  if (rawBaseUrl) {
    try {
      boundBaseUrl = normalizeBaseUrl(rawBaseUrl);
    } catch {
      boundBaseUrl = ''; // 地址不合法时原样保留，留待用户改正
    }
  }
  const savedKey = typeof source.apiKey === 'string' ? source.apiKey.trim() : '';
  const apiKey = savedKey && boundBaseUrl && source.apiKeyBaseUrl === boundBaseUrl ? savedKey : '';
  const timeout = Number(source.timeoutMs);
  return {
    mode: source.mode === 'llm' ? 'llm' : 'rules',
    baseUrl: boundBaseUrl || rawBaseUrl,
    model: typeof source.model === 'string' ? source.model.trim() : '',
    apiKey,
    apiKeyBaseUrl: apiKey ? boundBaseUrl : '',
    timeoutMs: Number.isInteger(timeout)
      ? Math.min(AI_TIMEOUT_MAX_MS, Math.max(AI_TIMEOUT_MIN_MS, timeout))
      : AI_TIMEOUT_DEFAULT_MS,
  };
}

const rootKey = (repoPath) => repoPath.replace(/[\\/]+$/, '').toLowerCase();

const clipName = (name) => Array.from(name).slice(0, REPO_NAME_MAX).join('');

/** 读取已保存的仓库列表：丢掉残缺条目，同一仓库根目录（忽略 Windows 大小写）只留首项，保留顺序和 ID。 */
export function normalizeReportRepos(repos) {
  const roots = new Set();
  const result = [];
  for (const entry of Array.isArray(repos) ? repos : []) {
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id) continue;
    const repoPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!repoPath || roots.has(rootKey(repoPath))) continue;
    roots.add(rootKey(repoPath));
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    result.push({ id: entry.id, name: clipName(name) || '未命名项目', path: repoPath });
  }
  return result;
}

/** 作者邮箱列表：去空白，忽略大小写去重；空数组是显式允许值（= 不过滤作者）。 */
export function normalizeReportAuthors(authors) {
  const seen = new Set();
  const result = [];
  for (const author of Array.isArray(authors) ? authors : []) {
    if (typeof author !== 'string') continue;
    const email = author.trim();
    const key = email.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(email);
  }
  return result;
}

// 合并补丁时逐字段严格校验：任何一处不合法都抛错，整份补丁不生效
function strictName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  const length = Array.from(name).length;
  if (length < 1 || length > REPO_NAME_MAX) throw new SettingsError('invalid-repo-name');
  return name;
}

function strictPath(value) {
  const repoPath = typeof value === 'string' ? value.trim() : '';
  if (!repoPath) throw new SettingsError('invalid-repo-path');
  return repoPath;
}

function strictTimeout(value) {
  if (!Number.isInteger(value) || value < AI_TIMEOUT_MIN_MS || value > AI_TIMEOUT_MAX_MS) throw new SettingsError('invalid-timeout');
  return value;
}

// 补丁是渲染层提交的完整列表。已有仓库的路径和 ID 以已存配置为准，只接受改名和删除；
// 新仓库的路径已由主进程归一到仓库根；同一仓库重复选入时只留先出现的项目 ID。
function mergeRepos(current, incoming) {
  if (!Array.isArray(incoming)) throw new SettingsError('invalid-settings');
  const stored = new Map(current.map((repo) => [repo.id, repo]));
  const usedIds = new Set();
  const roots = new Set();
  const repos = [];
  for (const entry of incoming) {
    if (!isObject(entry)) throw new SettingsError('invalid-settings');
    const existing = stored.get(entry.id);
    const id = existing ? existing.id
      : typeof entry.id === 'string' && entry.id ? entry.id : `r_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const repoPath = existing ? existing.path : strictPath(entry.path);
    if (usedIds.has(id)) throw new SettingsError('invalid-settings');
    if (roots.has(rootKey(repoPath))) continue;
    usedIds.add(id);
    roots.add(rootKey(repoPath));
    repos.push({ id, name: strictName(entry.name), path: repoPath });
  }
  return repos;
}

function mergeAuthors(incoming) {
  if (!Array.isArray(incoming)) throw new SettingsError('invalid-settings');
  return normalizeReportAuthors(incoming);
}

// 补丁里的 ai 字段按白名单合并。绑定 apiKeyBaseUrl 只在这里根据地址和 Key 写入，渲染层传来的同名字段被忽略。
function mergeAi(current, patch) {
  if (!isObject(patch)) throw new SettingsError('invalid-settings');
  const next = { ...current };
  if ('mode' in patch) next.mode = patch.mode === 'llm' ? 'llm' : 'rules';
  if ('baseUrl' in patch) {
    const value = typeof patch.baseUrl === 'string' ? patch.baseUrl.trim() : '';
    next.baseUrl = value ? normalizeBaseUrl(value) : '';
  }
  if ('model' in patch) next.model = typeof patch.model === 'string' ? patch.model.trim() : '';
  if ('timeoutMs' in patch) next.timeoutMs = strictTimeout(patch.timeoutMs);

  // 省略 Key：只有地址没变（规范化后比较）且原 Key 有绑定才保留；换地址、换路径、无绑定的旧 Key 都清除。
  // 提交 Key：空字符串清除，非空值绑定到当前地址；没有地址时 Key 无处绑定，不保存。
  const boundKey = current.apiKey && current.apiKeyBaseUrl === next.baseUrl ? current.apiKey : '';
  const givenKey = 'apiKey' in patch && typeof patch.apiKey === 'string' ? patch.apiKey.trim() : '';
  next.apiKey = 'apiKey' in patch ? (givenKey && next.baseUrl ? givenKey : '') : boundKey;
  next.apiKeyBaseUrl = next.apiKey ? next.baseUrl : '';
  return next;
}

/**
 * 把渲染层提交的设置补丁合并到当前设置，返回新的完整 settings（不改动 current）。
 * 补丁可含 reportRepos（完整列表）、reportAuthors、ai（部分字段）；省略的部分保持不变。
 * 校验不通过时抛 SettingsError，调用方不应保存任何字段。
 */
export function mergeReportSettings(current, patch) {
  if (!isObject(patch)) throw new SettingsError('invalid-settings');
  const base = { ...current };
  if (!isObject(base.ai)) base.ai = defaultAi();
  const ai = normalizeAi(base.ai);
  const repos = normalizeReportRepos(base.reportRepos);
  return {
    ...base,
    reportRepos: 'reportRepos' in patch ? mergeRepos(repos, patch.reportRepos) : repos,
    reportAuthors: 'reportAuthors' in patch ? mergeAuthors(patch.reportAuthors) : normalizeReportAuthors(base.reportAuthors),
    ai: mergeAi(ai, 'ai' in patch ? patch.ai : {}),
  };
}

/** 发给渲染层的设置：移除 Key 和绑定地址，只附上是否已设置和掩码（长度大于 4 才显示末四位）。 */
export function publicSettings(settings) {
  const { apiKey, apiKeyBaseUrl, ...ai } = normalizeAi(settings.ai);
  return {
    ...settings,
    reportRepos: normalizeReportRepos(settings.reportRepos).map((repo) => ({ ...repo })),
    reportAuthors: normalizeReportAuthors(settings.reportAuthors),
    ai: {
      ...ai,
      apiKeySet: Boolean(apiKey),
      apiKeyHint: apiKey ? (apiKey.length > 4 ? `****${apiKey.slice(-4)}` : '****') : '',
    },
  };
}
