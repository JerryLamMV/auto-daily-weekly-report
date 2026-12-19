// 冒烟测试：用一份临时演示数据启动 Electron（隐藏窗口），逐页截图并检查渲染错误。
// 运行：npm run smoke   截图落在系统临时目录 adw-smoke-shots/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

function seed() {
  const state = defaultState();
  state.settings.paused = false;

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adw-smoke-data-'));
const shotDir = path.join(os.tmpdir(), 'adw-smoke-shots');
fs.rmSync(shotDir, { recursive: true, force: true });
fs.mkdirSync(shotDir, { recursive: true });

const store = new Store(path.join(dataDir, 'data.json'));
store.state = seed();
store.save();

const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const result = spawnSync(electronBin, [ROOT, '--smoke-test'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, ADW_DATA_DIR: dataDir, ADW_SMOKE_DIR: shotDir },
  timeout: 90000,
});

console.log('\n[smoke] exit code:', result.status, '| shots:', shotDir);
if (result.status !== 0) {
  console.error('[smoke] FAILED');
  process.exit(result.status || 1);
}
