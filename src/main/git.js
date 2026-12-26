// 执行 Git：校验仓库目录、读取全局邮箱、流式采集各仓库的提交。输出的解析、筛选与分桶在 logic/git-commits.js。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { bucketCommits, GIT_LOG_ARGS, matchesScope, parseGitLog } from './logic/git-commits.js';

const GIT_BIN = ['git'];
const GIT_TIMEOUT_MS = 15000;
const GIT_CONCURRENCY = 4;
// 单个仓库 git log 输出的上限；超过即视为读取失败，不采用已读到的部分
const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

// 对外的失败原因：code 稳定不变，供界面按原因展示；message 是本地预定义的中文消息，不含 git 的原始输出。
const ERROR_MESSAGES = {
  'path-missing': '目录不存在',
  'no-git': '找不到 git 命令',
  'not-repo': '不是 git 仓库',
  timeout: '读取超时',
  'git-failed': 'Git 读取失败',
};

class GitError extends Error {
  constructor(code) {
    super(ERROR_MESSAGES[code]);
    this.name = 'GitError';
    this.code = code;
  }
}

// 非预期的一律归为读取失败：原始异常不往外抛
const toGitError = (err) => (err instanceof GitError ? err : new GitError('git-failed'));

// 写进 repos[].error 的对象，形状与 GitError 相同，只有 code 和 message
const toPublicError = (err) => {
  const { code } = toGitError(err);
  return { code, message: ERROR_MESSAGES[code] };
};

const defaultOptions = () => ({
  gitBin: GIT_BIN,
  deadline: Date.now() + GIT_TIMEOUT_MS,
  maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
});

// 子进程环境：不弹终端提示，不触发部分克隆的按需拉取；输出编码固定为 UTF-8，
// 因为用户可能为了让控制台正常显示而把 i18n.logOutputEncoding 设成 GBK 之类的编码。
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  // 等价于命令行的 -c 选项；接在环境里已有的 GIT_CONFIG_* 之后，不覆盖它们
  const slot = Number(env.GIT_CONFIG_COUNT) || 0;
  env.GIT_CONFIG_COUNT = String(slot + 1);
  env[`GIT_CONFIG_KEY_${slot}`] = 'i18n.logOutputEncoding';
  env[`GIT_CONFIG_VALUE_${slot}`] = 'UTF-8';
  return env;
}

/**
 * 执行一次 git 命令，返回 { stdout, result }。
 * stdout 是输出块流（AsyncIterable<Buffer>）。result 在进程退出码为 0、输出没有超限、并在 deadline 前读完时 resolve，
 * 否则 reject 一个 GitError；超时和超限时进程会被终止。
 */
function runGit(args, { gitBin, deadline, maxOutputBytes }) {
  const [command, ...prefix] = gitBin;
  const child = spawn(command, [...prefix, ...args], {
    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(),
  });

  let settle;
  const result = new Promise((resolve, reject) => {
    settle = (err) => (err ? reject(err) : resolve());
  });
  result.catch(() => {}); // 结果由调用方读取；进程晚于调用方出错时，不要变成未处理的拒绝

  let outputBytes = 0;
  const fail = (code) => {
    child.kill();
    child.stdout.destroy();
    settle(new GitError(code));
  };
  const timer = setTimeout(() => fail('timeout'), Math.max(0, deadline - Date.now()));
  // stderr 只排空不保留：既不让 git 卡在写满的管道上，也不把原始输出带进结果或日志
  child.stderr.resume();
  child.on('error', (err) => {
    clearTimeout(timer);
    settle(new GitError(err.code === 'ENOENT' ? 'no-git' : 'git-failed'));
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    settle(code === 0 ? null : new GitError('git-failed'));
  });

  async function* stdout() {
    for await (const chunk of child.stdout) {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        fail('git-failed');
        return;
      }
      yield chunk;
    }
  }
  return { stdout: stdout(), result };
}

/**
 * 运行一次读取并等待进程结束。进程失败时以进程的失败原因为准（超时、输出超限、非零退出）；
 * 进程正常退出但读取出错（例如输出被截断）时抛出读取错误。
 */
async function finishRead(result, read) {
  let readError = null;
  try {
    await read();
  } catch (err) {
    readError = err;
  }
  await result;
  if (readError) throw readError;
}

// 读取输出的全部文本（用于输出很短的命令），成功时返回去掉首尾空白的文本
async function readGitText(args, options) {
  const { stdout, result } = runGit(args, options);
  const chunks = [];
  await finishRead(result, async () => {
    for await (const chunk of stdout) chunks.push(chunk);
  });
  return Buffer.concat(chunks).toString('utf8').trim();
}

// 校验 dir 是 git 工作树，返回 { root, name }：root 是规范化后的真实仓库根，name 是根目录名
async function resolveRoot(dir, options) {
  if (typeof dir !== 'string' || !dir.trim()) throw new GitError('path-missing');
  const stat = await fs.promises.stat(dir).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new GitError('path-missing');

  // 不是仓库时 git 以非零退出；bare 仓库和 .git 目录内输出 false
  let insideWorkTree;
  try {
    insideWorkTree = await readGitText(['-C', dir, 'rev-parse', '--is-inside-work-tree'], options);
  } catch (err) {
    throw err instanceof GitError && err.code === 'git-failed' ? new GitError('not-repo') : err;
  }
  if (insideWorkTree !== 'true') throw new GitError('not-repo');

  const toplevel = await readGitText(['-C', dir, 'rev-parse', '--show-toplevel'], options);
  const root = await fs.promises.realpath(toplevel);
  return { root, name: path.basename(root) };
}

// 流式读取一个仓库的全部提交，边读边丢掉区间外和作者不匹配的记录；读取或进程失败时抛出，已读到的记录随之作废
async function readRecords(root, authors, range, options) {
  const { stdout, result } = runGit(['-C', root, ...GIT_LOG_ARGS], options);
  const records = [];
  await finishRead(result, async () => {
    for await (const record of parseGitLog(stdout)) {
      if (matchesScope(record, authors, range)) records.push(record);
    }
  });
  return records;
}

/** 校验路径是 git 工作树并返回 { root, name }；失败时 reject 带 code 的 Error（code 见 ERROR_MESSAGES）。 */
export async function inspectRepo(repoPath) {
  try {
    return await resolveRoot(repoPath, defaultOptions());
  } catch (err) {
    throw toGitError(err);
  }
}

/** 全局配置里的 user.email；git 不可用、没有配置或读取失败都返回 null。 */
export async function globalGitEmail() {
  try {
    const email = await readGitText(['config', '--global', 'user.email'], defaultOptions());
    return email || null;
  } catch {
    return null;
  }
}

/**
 * 采集多个仓库在日期区间内的提交。
 * 返回 { repos, byDate }：repos 是各仓库的读取结果 [{ id, name, path, error }]，成功时 error 为 null，
 * 失败时是 { code, message }；重复选入的仓库不列出。byDate 按本地日期分桶，桶内提交已排序并从 1 编号。
 * 单个仓库失败不影响其他仓库。
 * options 供测试注入：gitBin 是 git 命令（可带前置参数），timeoutMs 是单个仓库的总时限，maxOutputBytes 是单个仓库的输出上限。
 */
export async function collectCommits(repos, authors, range, options = {}) {
  const { gitBin = GIT_BIN, timeoutMs = GIT_TIMEOUT_MS, maxOutputBytes = GIT_MAX_OUTPUT_BYTES } = options;
  const inputs = repos || [];
  const results = new Array(inputs.length);
  const logs = new Map();
  let next = 0;
  async function readRepos() {
    while (next < inputs.length) {
      const index = next++;
      const { id, name, path: repoPath } = inputs[index];
      const status = { id, name, path: repoPath, error: null };
      const runOptions = { gitBin, maxOutputBytes, deadline: Date.now() + timeoutMs };
      let root;
      let records = [];
      try {
        ({ root } = await resolveRoot(repoPath, runOptions));
        const key = root.toLowerCase();
        if (!logs.has(key)) logs.set(key, readRecords(root, authors, range, runOptions));
        records = await logs.get(key);
      } catch (err) {
        status.error = toPublicError(err);
      }
      results[index] = { root, status, records };
    }
  }
  await Promise.all(Array.from({ length: Math.min(inputs.length, GIT_CONCURRENCY) }, readRepos));

  // 按配置顺序合并，只保留同一真实根路径的第一个项目。
  const roots = new Set();
  const unique = results.filter(({ root }) => {
    if (!root) return true;
    const key = root.toLowerCase();
    if (roots.has(key)) return false;
    roots.add(key);
    return true;
  });
  const statuses = unique.map(({ status }) => status);
  const records = unique.flatMap(({ status, records }) => records.map((record) => ({ ...record, repoId: status.id })));
  return { repos: statuses, byDate: bucketCommits(records, statuses, authors, range) };
}
