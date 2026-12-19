import test from 'node:test';
import assert from 'node:assert/strict';
import { TrackerCore, isExcluded } from '../src/main/logic/tracker-core.js';
import { appendActivity, buildBlocks, buildTimeline, pruneActivities } from '../src/main/logic/activity.js';
import { defaultSettings, defaultState } from '../src/main/store.js';
import { toDateStr } from '../src/shared/dates.js';

const settings = () => ({ ...defaultSettings(), excludedApps: ['AutoDailyWeekly', 'Notepad'], excludedTitleKeywords: ['私人邮箱'] });

const win = (name, title, extra = {}) => ({
  title,
  owner: { name, path: `C:\\Program Files\\${name}\\${name}.exe`, processId: extra.processId || 100 },
  ...extra,
});

test('isExcluded：应用名 / 完整路径 / 标题关键词', () => {
  const s = settings();
  assert.equal(isExcluded(win('Notepad', 'x'), s), true);
  assert.equal(isExcluded(win('NOTEPAD.EXE', 'x'), s), true);
  assert.equal(isExcluded(win('Code', 'x'), { ...s, excludedApps: ['C:\\Program Files\\Code\\Code.exe'] }), true);
  assert.equal(isExcluded(win('Chrome', '私人邮箱 - 收件箱'), s), true);
  assert.equal(isExcluded(win('Code', 'orderImport.ts'), s), false);
  assert.equal(isExcluded(null, s), true);
});

test('TrackerCore：连续同窗口合并为一段，切换窗口闭合上一段', () => {
  const core = new TrackerCore();
  const s = settings();
  const t0 = new Date(2026, 5, 11, 10, 0, 0).getTime();
  const out = [];
  const sample = (offsetSec, w) => out.push(...core.sample({ ts: t0 + offsetSec * 1000, win: w, idleSec: 0, settings: s }));

  sample(0, win('Code', 'orderImport.ts'));
  sample(5, win('Code', 'orderImport.ts'));
  sample(10, win('Code', 'orderImport.ts'));
  sample(15, win('Chrome', '订单系统 - 客户名单'));
  sample(20, win('Chrome', '订单系统 - 客户名单'));
  sample(25, win('Chrome', '订单系统 - 客户名单'));
  out.push(...core.flush());

  assert.equal(out.length, 2);
  assert.equal(out[0].app, 'Code');
  assert.equal(out[0].title, 'orderImport.ts');
  assert.equal(out[0].start, t0);
  assert.equal(out[0].end, t0 + 15000);
  assert.equal(out[1].app, 'Chrome');
  assert.equal(out[1].start, t0 + 15000);
  assert.equal(out[1].end, t0 + 25000);
  assert.equal(out[0].date, toDateStr(t0));
});

test('TrackerCore：空闲达到阈值后闭合片段，空闲时间不计入；暂停同样闭合', () => {
  const core = new TrackerCore();
  const s = settings();
  const t0 = new Date(2026, 5, 11, 10, 0, 0).getTime();
  const out = [];
  core.sample({ ts: t0, win: win('Code', 'a.ts'), idleSec: 0, settings: s });
  out.push(...core.sample({ ts: t0 + 5000, win: win('Code', 'a.ts'), idleSec: 0, settings: s }));
  out.push(...core.sample({ ts: t0 + 10000, win: win('Code', 'a.ts'), idleSec: 400, settings: s }));
  assert.equal(out.length, 1);
  assert.equal(out[0].end, t0 + 5000); // 空闲后的那次采样不计入
  assert.equal(core.current, null);

  core.sample({ ts: t0 + 20000, win: win('Code', 'a.ts'), idleSec: 0, settings: s });
  core.sample({ ts: t0 + 25000, win: win('Code', 'a.ts'), idleSec: 0, settings: s });
  const pausedOut = core.sample({ ts: t0 + 30000, win: win('Code', 'a.ts'), idleSec: 0, settings: { ...s, paused: true } });
  assert.equal(pausedOut.length, 1);
  assert.equal(pausedOut[0].start, t0 + 20000);
  assert.equal(pausedOut[0].end, t0 + 25000);
});

test('TrackerCore：排除的应用、自己的窗口不记录', () => {
  const core = new TrackerCore({ selfPid: 999 });
  const s = settings();
  const t0 = new Date(2026, 5, 11, 10, 0, 0).getTime();
  core.sample({ ts: t0, win: win('Code', 'a.ts'), idleSec: 0, settings: s });
  const a = core.sample({ ts: t0 + 5000, win: win('Notepad', 'note.txt'), idleSec: 0, settings: s });
  assert.equal(a.length, 1);
  const b = core.sample({ ts: t0 + 10000, win: win('AutoDailyWeekly', '今日进展', { processId: 999 }), idleSec: 0, settings: s });
  assert.equal(b.length, 0);
  assert.equal(core.current, null);
});

test('appendActivity 合并衔接片段，不合并有间隔的片段', () => {
  const state = defaultState();
  const t0 = new Date(2026, 5, 11, 10, 0, 0).getTime();
  const seg = (start, end, title = 'a.ts') => ({ date: '2026-06-11', start: t0 + start, end: t0 + end, app: 'Code', exe: 'code.exe', title, url: null });
  assert.equal(appendActivity(state, seg(0, 5000)), true);
  assert.equal(appendActivity(state, seg(5000, 10000)), false);
  assert.equal(state.activities.length, 1);
  assert.equal(state.activities[0].end, t0 + 10000);
  assert.equal(appendActivity(state, seg(20000, 25000)), true);
  assert.equal(state.activities.length, 2);
});

test('buildBlocks 按应用聚合连续时间块，buildTimeline 汇总时长', () => {
  const state = defaultState();
  const t0 = new Date(2026, 5, 11, 9, 0, 0).getTime();
  const push = (startMin, endMin, app, title) => {
    state.activities.push({
      date: '2026-06-11',
      start: t0 + startMin * 60000,
      end: t0 + endMin * 60000,
      app,
      exe: '',
      title,
      url: null,
    });
  };
  push(0, 10, 'Code', 'orderImport.ts');
  push(10, 20, 'Code', 'orderImport.ts');
  push(20, 30, 'Code', 'orderService.ts');
  push(40, 55, 'Chrome', '客户名单 - 订单系统');
  push(55, 60, 'Chrome', '客户名单 - 订单系统');

  const tl = buildTimeline(state, '2026-06-11');
  assert.equal(tl.totalSec, 50 * 60);
  assert.equal(tl.byApp.length, 2);
  assert.equal(tl.byApp[0].app, 'Code');
  assert.equal(tl.byApp[0].sec, 30 * 60);

  const blocks = buildBlocks(tl.segments);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].app, 'Code');
  assert.equal(blocks[0].sec, 30 * 60);
  assert.equal(blocks[0].titles[0].title, 'orderImport.ts');
  assert.equal(blocks[0].titles[0].sec, 20 * 60);
  assert.equal(blocks[1].app, 'Chrome');
  assert.equal(blocks[1].sec, 20 * 60);
});

test('pruneActivities 只保留最近 retentionDays 天', () => {
  const state = defaultState();
  state.settings.retentionDays = 3;
  const mk = (date) => ({ date, start: 0, end: 5000, app: 'Code', exe: '', title: 'x', url: null });
  state.activities = [mk('2026-06-07'), mk('2026-06-08'), mk('2026-06-09'), mk('2026-06-10')];
  const removed = pruneActivities(state, '2026-06-10');
  assert.equal(removed, 1);
  assert.deepEqual(state.activities.map((a) => a.date), ['2026-06-08', '2026-06-09', '2026-06-10']);
});
