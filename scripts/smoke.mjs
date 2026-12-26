// 冒烟测试：用一份临时演示数据启动 Electron（隐藏窗口），逐页截图并检查渲染错误。
// 数据目录里带着两个临时 git 仓库，报告页按真实提交生成草稿（规则模式，不联网）。
// 运行：npm run smoke   截图默认随本次运行目录一起清理
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, defaultState } from '../src/main/store.js';
import { toDateStr, addDays } from '../src/shared/dates.js';
import { createTask, updateTask } from '../src/main/logic/tasks.js';
import { applyReview } from '../src/main/logic/review.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const today = toDateStr(new Date());
const yesterday = addDays(today, -1);
const dayMs = (date, h, m = 0) => {
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(y, mo - 1, d, h, m, 0, 0).getTime();
};
// git 接受的提交时间（UTC 的 ISO 写法，换算回来就是本地的 date h:m）
const gitDate = (date, h, m = 0) => new Date(dayMs(date, h, m)).toISOString();

function seed({ repoA, repoB }) {
  const state = defaultState();
  state.settings.paused = false;
  // 报告来源：两个临时仓库，只统计冒烟作者的提交
  state.settings.reportRepos = [
    { id: 'r_aaaaaaaaaaaa', name: '冒烟仓库 A', path: repoA },
    { id: 'r_bbbbbbbbbbbb', name: '冒烟仓库 B', path: repoB },
  ];
  state.settings.reportAuthors = ['smoke@example.com'];

  // 昨天的任务：核对客户名单 → 顺延到今天
  const carried = createTask(state, { title: '整理客户回访清单', date: yesterday, now: dayMs(yesterday, 9) }).task;
  applyReview(state, yesterday, [
    { taskId: carried.id, finalStatus: 'in_progress', action: 'defer', reason: '还有三家没联系上', nextStep: '上午打完剩下三家', followUpDate: today, evidence: [] },
    { taskId: 'no-such-id', finalStatus: 'done' }, // 应被忽略
  ], dayMs(yesterday, 18, 30));

  // 今天的任务
  const a = createTask(state, { title: '修复订单导入重复问题', date: today, now: dayMs(today, 9, 5) }).task;
  updateTask(state, a.id, { status: 'in_progress' }, dayMs(today, 10, 0));
  const b = createTask(state, { title: '核对客户名单', date: today, now: dayMs(today, 9, 10) }).task;
  updateTask(state, b.id, { status: 'in_progress' }, dayMs(today, 14, 5));
  const c = createTask(state, { title: '准备周会材料', date: today, now: dayMs(today, 9, 20) }).task;
  const d = createTask(state, { title: '回复客户邮件', date: today, now: dayMs(today, 9, 30) }).task;
  updateTask(state, d.id, { status: 'done' }, dayMs(today, 16, 20));
  createTask(state, { title: '更新发版说明', date: today, now: dayMs(today, 9, 40) });

  // 手动补记
  state.captures.push(
    { id: 'cap-1', ts: dayMs(today, 10, 12), text: '定位到重复导入的原因：批量任务重试时没有做幂等校验', kind: 'note', taskId: a.id },
    { id: 'cap-2', ts: dayMs(today, 11, 20), text: '已修复订单导入重复问题并提交，等待发布验证', kind: 'done', taskId: a.id },
    { id: 'cap-3', ts: dayMs(today, 15, 10), text: '和销售确认了客户名单的核对口径，剩下头部客户未核对', kind: 'note', taskId: null },
    { id: 'cap-4', ts: dayMs(today, 16, 22), text: '回复了华东区客户关于交付时间的邮件', kind: 'done', taskId: d.id },
  );

  // 窗口活动（今天）
  const seg = (startH, startM, endH, endM, app, title) => {
    state.activities.push({ date: today, start: dayMs(today, startH, startM), end: dayMs(today, endH, endM), app, exe: `C:\\Program Files\\${app}\\${app}.exe`, title, url: null });
  };
  seg(9, 0, 9, 25, 'WeChat', '微信');
  seg(9, 30, 10, 5, 'Code', 'AutoDailyWeekly - Visual Studio Code');
  seg(10, 5, 11, 35, 'Code', '订单导入重复修复 · orderImport.ts — AutoDailyWeekly');
  seg(11, 42, 12, 10, 'Teams', '周会 · 团队同步');
  seg(13, 30, 14, 0, 'Chrome', '飞书 - 消息');
  seg(14, 0, 15, 0, 'Chrome', '客户名单 - 订单系统 - Google Chrome');
  seg(15, 0, 15, 35, 'WeChat', '微信');
  seg(15, 40, 16, 10, 'Outlook', '收件箱 - 客户邮件');
  seg(16, 15, 16, 50, 'Code', '日报模板 · report.js — AutoDailyWeekly');
  // 昨天的活动（用于时间线日期切换）
  state.activities.push({ date: yesterday, start: dayMs(yesterday, 9, 0), end: dayMs(yesterday, 10, 30), app: 'Code', exe: '', title: 'orderService.ts — AutoDailyWeekly', url: null });
  state.activities.push({ date: yesterday, start: dayMs(yesterday, 14, 0), end: dayMs(yesterday, 15, 20), app: 'Chrome', exe: '', title: '客户回访图 - 飞书', url: null });

  return state;
}

const smokeRoot = process.env.ADW_SMOKE_TEMP_DIR || path.join(ROOT, '.scratch');
fs.mkdirSync(smokeRoot, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(smokeRoot, 'adw-smoke-data-'));
let result;
try {
const shotDir = path.join(dataDir, 'adw-smoke-shots');
fs.rmSync(shotDir, { recursive: true, force: true });
fs.mkdirSync(shotDir, { recursive: true });

// 临时 git 仓库：作者和提交时间都用环境变量指定，并隔离本机的 git 配置（签名、钩子、模板）。
// 每个提交的角色和 git 实际生成的哈希写进 smoke-fixture.json，主进程里的冒烟断言据此独立拼出预期
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dataDir, 'no-global-config') };
const manifest = [];
const pad2 = (n) => String(n).padStart(2, '0');
const gitTime = (day, h, m = 0) => new Date(dayMs(day, h, m)).toISOString();
function makeRepo(dir, key) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (args, env = {}) => execFileSync('git', args, {
    cwd: dir, env: { ...process.env, ...GIT_ENV, ...env }, stdio: 'pipe', windowsHide: true,
  }).toString('utf8').trim();
  git(['init', '-q', '-b', 'main']);
  const identity = (email, name, when) => ({
    GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_NAME: name,
    GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when,
  });
  const record = (subject, day, h, m, role) => {
    const hash = git(['rev-parse', 'HEAD']);
    manifest.push({ id: manifest.length + 1, repo: key, subject, day, time: `${pad2(h)}:${pad2(m)}`, role, hash });
    return hash;
  };
  return {
    path: dir,
    checkout: (name) => git(['checkout', '-q', name]),
    // 再挂一个分支名，让同一批提交从两个引用都能到达
    branch: (name) => git(['branch', name, 'main']),
    // authorDate / committerDate 可以分别指定，用来造时间反例
    commit(subject, { day, h, m = 0, role, email = 'smoke@example.com', name = 'Smoke Dev', branch, authorDate, committerDate }) {
      if (branch) git(['checkout', '-q', '-b', branch]);
      fs.appendFileSync(path.join(dir, 'work.txt'), `${subject}\n`);
      git(['add', '-A']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', subject], {
        ...identity(email, name, gitTime(day, h, m)),
        ...(authorDate ? { GIT_AUTHOR_DATE: gitTime(...authorDate) } : {}),
        ...(committerDate ? { GIT_COMMITTER_DATE: gitTime(...committerDate) } : {}),
      });
      return record(subject, day, h, m, role);
    },
    // 用 --no-ff 合并分支，造出一个真实的双亲合并提交
    merge(branch, subject, { day, h, m = 0, role }) {
      git(['checkout', '-q', 'main']);
      git(['-c', 'commit.gpgsign=false', 'merge', '--no-ff', '-q', '-m', subject, branch], identity('smoke@example.com', 'Smoke Dev', gitTime(day, h, m)));
      return record(subject, day, h, m, role);
    },
  };
}

const repoA = makeRepo(path.join(dataDir, 'repos', 'a'), 'a');
const repoB = makeRepo(path.join(dataDir, 'repos', 'b'), 'b');
const OLD = addDays(today, -10); // 报告期之前的某一天，用来造提交时间倒退的反例
// 今天：最早的一条会被改写、第二条会被删除；另有一个别的作者的提交（按作者过滤排除）
repoA.commit('feat: 接入订单校验', { day: today, h: 9, m: 30, role: 'today-edited' });
repoA.commit('fix: 修正金额展示', { day: today, h: 11, m: 5, role: 'today-removed' });
repoA.commit('chore: 别人的提交', { day: today, h: 10, m: 0, role: 'excluded-other-author', email: 'other@example.com', name: 'Other Dev' });
// 时间反例一：作者日期在今天，提交日期却在报告期前十天 —— 必须按作者日期出现在今天
repoA.commit('refactor: 提前写好的缓存层', { day: today, h: 13, m: 0, role: 'today-counter-author-date', committerDate: [OLD, 9, 0] });
repoA.commit('docs: 补充接口说明 [特殊字符 & <标签>]', { day: today, h: 14, m: 28, role: 'today' });
// 时间反例二：本地分支的顶端提交时间更早（十天前），它的祖先作者日期却在今天 —— 祖先必须出现在今天，顶端不能
repoA.commit('feat: 日志轮转开关', { day: today, h: 15, m: 0, role: 'today-counter-old-tip', branch: 'feature-tricky' });
repoA.commit('chore: 老的分支顶端', { day: OLD, h: 20, m: 0, role: 'excluded-old-tip', authorDate: [OLD, 20, 0], committerDate: [OLD, 20, 0] });
repoA.checkout('main');
// 默认分支之外、没有合并回来的本地分支上的提交
repoA.commit('feat: 导出向导页面', { day: today, h: 16, m: 0, role: 'today-open-branch', branch: 'feature-open' });
repoA.checkout('main');
// 昨天：两个提交＋ 分支上的一个提交及其合并（真实的双亲合并提交要被排除）
repoA.commit('feat: 昨天的功能', { day: yesterday, h: 10, m: 0, role: 'yesterday' });
repoA.commit('fix: 昨天的修复', { day: yesterday, h: 15, m: 0, role: 'yesterday' });
repoA.commit('feat: 分支上的功能', { day: yesterday, h: 16, m: 0, role: 'yesterday', branch: 'feature' });
repoA.merge('feature', "Merge branch 'feature'", { day: yesterday, h: 17, m: 0, role: 'excluded-merge' });
// 同一批提交再挂一个分支名：重复可达只应出现一次
repoA.branch('alias-main');
repoB.commit('feat: B 仓库的功能', { day: today, h: 10, m: 30, role: 'today' });
repoB.commit('fix: 修正导出编码', { day: yesterday, h: 11, m: 0, role: 'yesterday' });
fs.writeFileSync(path.join(dataDir, 'smoke-fixture.json'), JSON.stringify({
  today, yesterday,
  repos: { a: { name: '冒烟仓库 A', path: repoA.path }, b: { name: '冒烟仓库 B', path: repoB.path } },
  commits: manifest,
}, null, 2));

const store = new Store(path.join(dataDir, 'data.json'));
store.state = seed({ repoA: repoA.path, repoB: repoB.path });
store.save();

const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
result = spawnSync(electronBin, ['--no-sandbox', `--user-data-dir=${path.join(dataDir, 'userData')}`, ROOT, '--smoke-test'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, ADW_DATA_DIR: dataDir, ADW_SMOKE_DIR: shotDir },
  timeout: 90000,
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
console.log('\n[smoke] exit code:', result.status, '| shots:', shotDir);
if (result.status !== 0) {
  console.error('[smoke] FAILED');
  throw new Error(`[smoke] Electron exited with ${result.status || 1}`);
}
} finally {
  if (process.env.ADW_KEEP_SMOKE_ARTIFACTS !== '1') {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
