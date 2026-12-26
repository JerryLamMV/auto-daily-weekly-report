import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectCommits, globalGitEmail, inspectRepo } from '../src/main/git.js';
import { bucketCommits, parseGitLog } from '../src/main/logic/git-commits.js';

// ---------- 测试样本 ----------

const RANGE = { start: '2026-12-21', end: '2027-01-03' };
const ME = { name: '测试者', email: 'Me@Example.com' };
const OTHER = { name: '同事', email: 'colleague@example.com' };

const pad = (n) => String(n).padStart(2, '0');
// 不带时区的本地时间串：git 按本地时区解释，断言因此与机器时区无关
const local = (y, mo, d, h = 0, mi = 0) => `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:00`;
const ms = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

// ---------- 测试夹具 ----------

// 临时工作区（路径带中文、空格和 emoji）。创建提交的子进程看不到本机的全局 / 系统 Git 配置、签名和钩子。
function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adw-git-commits-工作区 🚀-'));
  const empty = path.join(dir, '_empty');
  fs.mkdirSync(empty);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(dir, '_gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: empty,
    GIT_CONFIG_KEY_2: 'init.templateDir', GIT_CONFIG_VALUE_2: empty,
  };
  const git = (args, cwd = dir, extra = {}) => execFileSync('git', args, {
    cwd, env: { ...env, ...extra }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  }).trim();
  return { dir, empty, git, messages: 0 };
}

const initRepo = (ws, name) => {
  const repo = path.join(ws.dir, name);
  ws.git(['init', '-q', '-b', 'main', repo]);
  return repo;
};

// 测试专用身份 + 显式日期，经环境变量传给 git
const ident = (by, at, committedAt = at) => ({
  GIT_AUTHOR_NAME: by.name, GIT_AUTHOR_EMAIL: by.email,
  GIT_COMMITTER_NAME: by.name, GIT_COMMITTER_EMAIL: by.email,
  GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: committedAt,
});

// 创建一个空提交；说明经文件传入，不依赖命令行编码
function commit(ws, repo, message, { at, committedAt = at, by = ME } = {}) {
  ws.messages += 1;
  const file = path.join(ws.dir, '_msgs', `${ws.messages}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${message}\n`);
  ws.git(['commit', '--allow-empty', '-q', '-F', file], repo, ident(by, at, committedAt));
}

async function* byteByByte(buffer) {
  for (const byte of buffer) yield Buffer.from([byte]);
}

// 乱序历史：作者时间与提交时间不一致，分支顶端的提交时间还早于它的祖先。
// 返回 { repo, 以提交标题为键的完整哈希 }。
function buildHistory(ws) {
  const repo = initRepo(ws, 'alpha');
  commit(ws, repo, '起点', { at: local(2026, 12, 15, 10) });
  const base = ws.git(['rev-parse', 'HEAD'], repo);
  // 目标一：作者日 26 日、提交日 21 日
  commit(ws, repo, '作者日 26 日、提交日 21 日', { at: local(2026, 12, 26, 9), committedAt: local(2026, 12, 21, 9) });
  commit(ws, repo, '标题 with "quotes" | #\n\n第一行 | #\n第二行 🚀', { at: local(2026, 12, 23, 10) });
  commit(ws, repo, '两个分支共享的提交', { at: local(2026, 12, 24, 10) });
  ws.git(['checkout', '-q', '-b', 'feature'], repo);
  commit(ws, repo, 'feature 分支的工作', { at: local(2026, 12, 25, 10) });
  ws.git(['checkout', '-q', 'main'], repo);
  commit(ws, repo, 'main 分支的工作', { at: local(2026, 12, 25, 15) });
  ws.git(['merge', '--no-ff', '-q', '-m', 'merge feature', 'feature'], repo, ident(ME, local(2026, 12, 26, 12)));
  commit(ws, repo, '同事的提交', { at: local(2026, 12, 26, 13), by: OTHER });
  // 只有远端引用指向的提交
  ws.git(['checkout', '-q', '-b', 'remote-only'], repo);
  commit(ws, repo, '只有远端引用指向的提交', { at: local(2026, 12, 26, 14) });
  ws.git(['update-ref', 'refs/remotes/origin/remote-only', 'HEAD'], repo);
  ws.git(['checkout', '-q', 'main'], repo);
  ws.git(['branch', '-q', '-D', 'remote-only'], repo);
  commit(ws, repo, '年末最后一刻', { at: local(2026, 12, 31, 23, 59) });
  commit(ws, repo, '新年第一刻', { at: local(2027, 1, 1, 0, 1) });
  // 目标二：26 日的提交是另一条分支的祖先，分支顶端的提交时间是 21 日
  ws.git(['checkout', '-q', '-b', 'cover', base], repo);
  commit(ws, repo, '被分支顶端遮住的祖先', { at: local(2026, 12, 26, 10) });
  commit(ws, repo, '提交时间 21 日的分支顶端', { at: local(2026, 12, 20, 11), committedAt: local(2026, 12, 21, 11) });
  ws.git(['checkout', '-q', 'main'], repo);

  const hashes = {};
  for (const line of ws.git(['log', '--all', '--format=%H %s'], repo).split('\n')) {
    if (line) hashes[line.slice(41)] = line.slice(0, 40);
  }
  return { repo, ...hashes };
}

// 假的 git 命令：对 target 仓库执行 log 时只输出第一条完整记录，然后以非零退出（fail）、去掉记录终止符后正常退出
// （truncate）或一直挂起（hang）；其他命令原样转交真实 git。返回 collectCommits 的 gitBin。
function fakeGit(ws, mode, target, extra = {}) {
  const file = path.join(ws.dir, `_fake-git-${mode}.mjs`);
  const ending = { fail: 1, truncate: 0, hang: 1 }[mode];
  const tail = {
    fail: ["fs.writeSync(2, 'fatal: simulated failure');", 'process.exit(128);'],
    truncate: ['process.exit(0);'],
    // 给了心跳文件就每 100 ms 追加一字节：进程被终止后文件不再增长
    hang: [extra.heartbeat
      ? `setInterval(() => fs.appendFileSync(${JSON.stringify(extra.heartbeat)}, 'x'), 100);`
      : 'setInterval(() => {}, 100);'],
  }[mode];
  const lines = [
    "import { spawnSync } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const run = () => spawnSync('git', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });",
    'const first = run();',
    "process.stderr.write(first.stderr ?? '');",
    `if (args[2] !== 'log' || args[1].toLowerCase() !== ${JSON.stringify(target.toLowerCase())}) {`,
    "  process.stdout.write(first.stdout ?? '');",
    '  process.exit(first.status ?? 1);',
    '}',
    '// 第一条完整记录以第 8 个 NUL（记录终止符）结尾',
    'const full = first.stdout ?? Buffer.alloc(0);',
    'let end = -1;',
    'for (let n = 0; n < 8; n += 1) end = full.indexOf(0, end + 1);',
    `fs.writeSync(1, full.subarray(0, end + ${ending}));`,
    ...tail,
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return [process.execPath, file];
}

const restoreEnv = (key, value) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

// ---------- 测试 ----------

test('各仓库并行读取，按配置顺序合并结果', async (t) => {
  const ws = workspace(t);
  const paths = ['one', 'two'].map((name) => path.join(ws.dir, name));
  for (const repo of paths) fs.mkdirSync(repo);
  const script = path.join(ws.dir, 'parallel-git.mjs');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import path from 'node:path';
    const [, , , repo, command, arg] = process.argv;
    if (command === 'rev-parse') {
      console.log(arg === '--show-toplevel' ? repo : 'true');
    } else if (command === 'log') {
      fs.writeFileSync(path.join(repo, 'started'), '');
      const peer = path.basename(repo) === 'one' ? 'two' : 'one';
      while (!fs.existsSync(path.join(repo, '..', peer, 'started'))) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  `);
  const repos = paths.map((repo, index) => ({ id: String(index), name: path.basename(repo), path: repo }));
  const result = await collectCommits(repos, [], RANGE, { gitBin: [process.execPath, script], timeoutMs: 3000 });
  assert.deepEqual(result.repos, repos.map((repo) => ({ ...repo, error: null })));
  assert.deepEqual(result.byDate, {});
});

test('按作者日遍历乱序历史', async (t) => {
  const ws = workspace(t);
  const h = buildHistory(ws);
  const earlyCommit = h['作者日 26 日、提交日 21 日'];
  const hiddenAncestor = h['被分支顶端遮住的祖先'];
  const broken = path.join(ws.dir, 'no-such-dir');

  const result = await collectCommits([
    { id: 'alpha', name: 'Alpha', path: h.repo },
    { id: 'broken', name: 'Broken', path: broken },
  ], ['me@example.com'], RANGE);

  // 归日按作者时间：merge、其他作者、仅远端引用和区间外的提交都不在内，每个提交只出现一次
  assert.deepEqual(
    Object.fromEntries(Object.entries(result.byDate).map(([day, list]) => [day, list.map(c => c.hash)])),
    {
      '2026-12-23': [h['标题 with "quotes" | #']],
      '2026-12-24': [h['两个分支共享的提交']],
      '2026-12-25': [h['feature 分支的工作'], h['main 分支的工作']],
      '2026-12-26': [earlyCommit, hiddenAncestor],
      '2026-12-31': [h['年末最后一刻']],
      '2027-01-01': [h['新年第一刻']],
    },
  );
  assert.deepEqual(result.byDate['2026-12-26'].map(c => c.hash), [earlyCommit, hiddenAncestor]);
  assert.deepEqual(result.byDate['2026-12-26'][0], {
    id: 1, repoId: 'alpha', hash: earlyCommit, shortHash: earlyCommit.slice(0, 7),
    author: ME.name, email: ME.email, authoredAt: ms(2026, 12, 26, 9), committedAt: ms(2026, 12, 21, 9),
    subject: '作者日 26 日、提交日 21 日', body: '',
  });
  // 引号、竖线、换行、中文和 emoji 经真实 git 输出后原样保留
  assert.equal(result.byDate['2026-12-23'][0].subject, '标题 with "quotes" | #');
  assert.equal(result.byDate['2026-12-23'][0].body, '第一行 | #\n第二行 🚀\n');

  // 坏路径只影响自己：该仓库标记 error，其余仓库照常
  assert.ok(result.repos.find(r => r.id === 'broken').error);
  assert.deepEqual(result.repos, [
    { id: 'alpha', name: 'Alpha', path: h.repo, error: null },
    { id: 'broken', name: 'Broken', path: broken, error: { code: 'path-missing', message: '目录不存在' } },
  ]);

  // 邮箱列表为空 = 不过滤
  const all = await collectCommits([{ id: 'alpha', name: 'Alpha', path: h.repo }], [], RANGE);
  assert.deepEqual(all.byDate['2026-12-26'].map(c => c.hash), [earlyCommit, hiddenAncestor, h['同事的提交']]);
});

test('分块与失败隔离', async (t) => {
  const ws = workspace(t);
  const h = buildHistory(ws);
  const broken = initRepo(ws, 'broken');
  commit(ws, broken, '坏仓库里 26 日的提交\n\n带正文', { at: local(2026, 12, 26, 9) });
  const alpha = { id: 'alpha', name: 'Alpha', path: h.repo };
  const bad = { id: 'broken', name: 'Broken', path: broken };
  const collect = (repos, options) => collectCommits(repos, ['me@example.com'], RANGE, options);

  // 解析器逐字节读入：引号、竖线、换行、中文和 emoji 被块边界切断后原样复原，空正文保留
  const at = String(ms(2026, 12, 26, 9) / 1000);
  const record = (subject, body) => ['a'.repeat(40), 'aaaaaaa', '张三 "Zhang"', 'ZS@Example.com', at, at, subject, body].join('\0') + '\0';
  const bytes = Buffer.from(record('标题 with "quotes" | # \\', '第一行 | #\n第二行 🚀\n') + record('只有标题', ''), 'utf8');
  const parsed = [];
  for await (const parsedRecord of parseGitLog(byteByByte(bytes))) parsed.push(parsedRecord);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].body, '第一行 | #\n第二行 🚀\n');
  assert.equal(parsed[0].subject, '标题 with "quotes" | # \\');
  assert.deepEqual(parsed[1], {
    hash: 'a'.repeat(40), shortHash: 'aaaaaaa', author: '张三 "Zhang"', email: 'ZS@Example.com',
    authoredAt: ms(2026, 12, 26, 9), committedAt: ms(2026, 12, 26, 9), subject: '只有标题', body: '',
  });
  // 结尾不完整的流（字段不足或缺记录终止符）不能当作完整结果
  for (const tail of [Buffer.from('a\0b'), bytes.subarray(0, bytes.length - 1)]) {
    await assert.rejects(async () => { for await (const parsedRecord of parseGitLog([tail])) void parsedRecord; });
  }

  // 进程输出一条完整记录后失败：已读到的部分丢弃，其他仓库照常
  const interrupted = await collect([alpha, bad], { gitBin: fakeGit(ws, 'fail', broken) });
  assert.equal(interrupted.byDate['2026-12-26'].some(c => c.repoId === 'broken'), false);
  assert.deepEqual(interrupted.repos.find(r => r.id === 'broken').error, { code: 'git-failed', message: 'Git 读取失败' });
  assert.deepEqual(interrupted.byDate['2026-12-26'].map(c => [c.id, c.repoId]), [[1, 'alpha'], [2, 'alpha']]);

  // 退出码为 0 但记录不完整，同样按失败处理
  const truncated = await collect([bad], { gitBin: fakeGit(ws, 'truncate', broken) });
  assert.equal(truncated.repos[0].error.code, 'git-failed');
  assert.deepEqual(truncated.byDate, {});

  // 超时：进程被终止，仓库标记 timeout
  const heartbeat = path.join(ws.dir, '_heartbeat');
  const hanging = { gitBin: fakeGit(ws, 'hang', broken, { heartbeat }) };
  const timedOut = await collect([bad], { ...hanging, timeoutMs: 1500 });
  assert.equal(timedOut.repos[0].error.code, 'timeout');
  assert.deepEqual(timedOut.byDate, {});
  const beats = () => (fs.existsSync(heartbeat) ? fs.statSync(heartbeat).size : 0);
  const before = beats();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(beats(), before);

  // 输出超过上限
  const overflow = await collect([bad], { ...hanging, timeoutMs: 8000, maxOutputBytes: 50 });
  assert.equal(overflow.repos[0].error.code, 'git-failed');
  assert.deepEqual(overflow.byDate, {});

  // 找不到 git 命令
  const noGit = await collect([alpha], { gitBin: ['adw-no-such-git'] });
  assert.deepEqual(noGit.repos[0].error, { code: 'no-git', message: '找不到 git 命令' });
});

test('bucketCommits：按作者时间、仓库顺序、哈希排序后每日从 1 编号，仓库内按完整哈希去重', () => {
  const record = (repoId, hash, authoredAt, email = 'Me@Example.com') => ({
    repoId, hash, shortHash: hash.slice(0, 7), author: '张三', email, authoredAt, committedAt: authoredAt, subject: '标题', body: '',
  });
  const repos = [{ id: 'beta', name: 'B', path: 'b' }, { id: 'alpha', name: 'A', path: 'a' }];
  const nine = ms(2026, 12, 26, 9);
  const byDate = bucketCommits([
    record('alpha', 'c'.repeat(40), nine),                       // 同一时刻：配置顺序里 beta 在前
    record('beta', 'f'.repeat(40), nine),
    record('beta', 'e'.repeat(40), nine),                        // 同一仓库同一时刻：按完整哈希
    record('beta', 'e'.repeat(40), nine),                        // 仓库内重复的哈希只保留一条
    record('alpha', 'e'.repeat(40), nine),                       // 另一个仓库里的同一哈希照常保留
    record('beta', 'd'.repeat(40), nine, 'someone@else.com'),    // 其他作者
    record('beta', 'a'.repeat(40), ms(2026, 12, 21)),            // 闭区间起点
    record('beta', 'b'.repeat(40), ms(2027, 1, 3, 23, 59, 59)),  // 闭区间终点
    record('beta', '9'.repeat(40), ms(2026, 12, 20, 23, 59, 59)),  // 区间外
    record('beta', '8'.repeat(40), ms(2027, 1, 4)),              // 区间外
    record('beta', '7'.repeat(40), ms(2026, 12, 26, 10)),
  ], repos, ['me@example.com'], RANGE);

  assert.deepEqual(Object.keys(byDate), ['2026-12-21', '2026-12-26', '2027-01-03']);
  assert.deepEqual(byDate['2026-12-26'].map(c => [c.id, c.repoId, c.shortHash]), [
    [1, 'beta', 'eeeeeee'], [2, 'beta', 'fffffff'], [3, 'alpha', 'ccccccc'], [4, 'alpha', 'eeeeeee'], [5, 'beta', '7777777'],
  ]);
  assert.deepEqual(byDate['2026-12-21'].map(c => c.hash), ['a'.repeat(40)]);
  assert.deepEqual(byDate['2027-01-03'].map(c => c.hash), ['b'.repeat(40)]);
  assert.deepEqual(Object.keys(byDate['2026-12-26'][0]), [
    'id', 'repoId', 'hash', 'shortHash', 'author', 'email', 'authoredAt', 'committedAt', 'subject', 'body',
  ]);

  // 邮箱列表为空 = 不过滤
  const everyone = bucketCommits([record('beta', 'd'.repeat(40), nine, 'someone@else.com')], repos, [], RANGE);
  assert.deepEqual(everyone['2026-12-26'].map(c => c.hash), ['d'.repeat(40)]);
});

test('inspectRepo：归一到仓库根，失效路径给出固定错误码', async (t) => {
  const ws = workspace(t);
  const rootDir = initRepo(ws, 'alpha');
  commit(ws, rootDir, '根仓库的提交', { at: local(2026, 12, 26, 9) });
  const childDir = path.join(rootDir, 'packages', 'core');
  fs.mkdirSync(childDir, { recursive: true });

  assert.deepEqual(await inspectRepo(rootDir), { root: await fs.promises.realpath(rootDir), name: 'alpha' });
  assert.equal((await inspectRepo(childDir)).root, (await inspectRepo(rootDir)).root);

  await assert.rejects(inspectRepo(path.join(ws.dir, 'no-such-dir')), { code: 'path-missing', message: '目录不存在' });
  await assert.rejects(inspectRepo(path.join(ws.dir, '_msgs', '1.txt')), { code: 'path-missing' }); // 是文件，不是目录
  await assert.rejects(inspectRepo(''), { code: 'path-missing' });
  const bare = path.join(ws.dir, 'bare.git');
  ws.git(['init', '-q', '--bare', '-b', 'main', bare]);
  await assert.rejects(inspectRepo(bare), { code: 'not-repo', message: '不是 git 仓库' });
  await assert.rejects(inspectRepo(path.join(rootDir, '.git')), { code: 'not-repo' });
  // 普通目录。临时目录自身若落在某个工作树里（例如用户把主目录做成了仓库），这一条无法构造
  const plain = path.join(ws.dir, 'plain');
  fs.mkdirSync(plain);
  let insideWorkTree = true;
  try {
    ws.git(['-C', plain, 'rev-parse', '--is-inside-work-tree']);
  } catch {
    insideWorkTree = false;
  }
  if (!insideWorkTree) await assert.rejects(inspectRepo(plain), { code: 'not-repo' });

  // 找不到 git 命令：把 PATH 指到一个空目录
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = ws.empty;
    await assert.rejects(inspectRepo(rootDir), { code: 'no-git', message: '找不到 git 命令' });
  } finally {
    restoreEnv('PATH', savedPath);
  }

  // 根目录与子目录被重复选入时只统计一次，保留第一个项目 ID
  const first = { id: 'r1', name: 'Alpha', path: rootDir };
  const duplicateRoots = await collectCommits([first, { id: 'r2', name: 'Alpha 的子目录', path: childDir }], [], RANGE);
  assert.equal(duplicateRoots.repos.length, 1);
  assert.equal(duplicateRoots.repos[0].id, 'r1');
  assert.deepEqual(duplicateRoots.byDate['2026-12-26'].map(c => c.repoId), ['r1']);
  if (process.platform === 'win32') {
    // Windows 路径不区分大小写
    const cased = await collectCommits([first, { ...first, id: 'r2', path: rootDir.toUpperCase() }], [], RANGE);
    assert.equal(cased.repos.length, 1);
    assert.equal(cased.repos[0].id, 'r1');
  }
});

test('globalGitEmail 取不到返回 null；无提交的仓库结果为空', async (t) => {
  const ws = workspace(t);
  // 让 globalGitEmail 看不到本机真实的全局配置
  const saved = [process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_NOSYSTEM];
  t.after(() => {
    restoreEnv('GIT_CONFIG_GLOBAL', saved[0]);
    restoreEnv('GIT_CONFIG_NOSYSTEM', saved[1]);
  });
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = path.join(ws.dir, '_gitconfig');
  assert.equal(await globalGitEmail(), null);
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\temail = Someone@Example.com\n');
  assert.equal(await globalGitEmail(), 'Someone@Example.com');

  const empty = initRepo(ws, 'empty');
  assert.deepEqual(await collectCommits([{ id: 'empty', name: 'Empty', path: empty }], [], RANGE), {
    repos: [{ id: 'empty', name: 'Empty', path: empty, error: null }],
    byDate: {},
  });
});

test('全局配置把 git 输出编码设成 GBK 时，提交文字仍按 UTF-8 正确读取', async (t) => {
  const ws = workspace(t);
  const repo = initRepo(ws, 'alpha');
  commit(ws, repo, '中文提交标题', { at: local(2026, 12, 26, 9) });
  // 模拟用户为了让控制台正常显示而做的全局配置；采集用的 git 子进程继承 process.env
  const saved = [process.env.GIT_CONFIG_NOSYSTEM, process.env.GIT_CONFIG_GLOBAL];
  t.after(() => {
    restoreEnv('GIT_CONFIG_NOSYSTEM', saved[0]);
    restoreEnv('GIT_CONFIG_GLOBAL', saved[1]);
  });
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = path.join(ws.dir, '_gitconfig');
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[i18n]\n\tlogOutputEncoding = GBK\n');

  const result = await collectCommits([{ id: 'alpha', name: 'Alpha', path: repo }], [], RANGE);
  assert.equal(result.repos[0].error, null);
  assert.equal(result.byDate['2026-12-26'][0].subject, '中文提交标题');
});
