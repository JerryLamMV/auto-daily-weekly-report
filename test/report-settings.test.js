import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { Store, defaultSettings, defaultState } from '../src/main/store.js';
import { mergeReportSettings, normalizeBaseUrl, publicSettings } from '../src/main/logic/report-settings.js';
import { requestSummary } from '../src/main/logic/model-client.js';

// ---------- 测试样本 ----------

const SECRET = 'sk-live-0123456789abcdef';
const V1 = 'https://a.test/v1';
const ALPHA = 'D:\\Proj\\Alpha';

// 已配置一个仓库、一个作者，且 Key 绑定到 V1 的设置
const savedSettings = () => mergeReportSettings(defaultSettings(), {
  reportRepos: [{ id: 'original', name: 'Alpha', path: ALPHA }],
  reportAuthors: ['Me@Example.com'],
  ai: { mode: 'llm', baseUrl: V1, model: 'm1', apiKey: SECRET, timeoutMs: 30000 },
});

// 每个用例一个临时数据目录，结束时清理
function dataFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adw-report-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'data.json');
  return { file, write: (data) => fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), 'utf8') };
}

test('地址绑定与设置往返', async (t) => {
  await t.test('默认值与首次安装：空仓库、空作者、rules、空地址/模型/Key/绑定、超时 60000', () => {
    const defaults = defaultSettings();
    assert.equal(defaults.ai.timeoutMs, 60000);
    assert.deepEqual(defaults.reportRepos, []);
    assert.deepEqual(defaults.reportAuthors, []);
    const { timeoutMs, ...ai } = defaults.ai;
    assert.deepEqual(ai, { mode: 'rules', baseUrl: '', model: '', apiKey: '', apiKeyBaseUrl: '' });

    const { file } = dataFile(t);
    const first = new Store(file).load(); // 没有数据文件
    assert.deepEqual(first.settings.reportRepos, []);
    assert.deepEqual(first.settings.reportAuthors, []);
    assert.equal(first.settings.ai.timeoutMs, 60000);
    assert.equal(first.settings.ai.apiKey, '');
  });

  await t.test('Store 往返：仓库顺序与 ID、作者、绑定到地址的 Key 原样保存', () => {
    const { file } = dataFile(t);
    const store = new Store(file);
    store.state = { ...defaultState(), settings: savedSettings() };
    store.save();
    const reloaded = new Store(file).load();
    assert.deepEqual(reloaded.settings.reportRepos, [{ id: 'original', name: 'Alpha', path: ALPHA }]);
    assert.deepEqual(reloaded.settings.reportAuthors, ['Me@Example.com']);
    assert.equal(reloaded.settings.ai.mode, 'llm');
    assert.equal(reloaded.settings.ai.baseUrl, V1);
    assert.equal(reloaded.settings.ai.model, 'm1');
    assert.equal(reloaded.settings.ai.apiKey, SECRET);
    assert.equal(reloaded.settings.ai.apiKeyBaseUrl, V1);
    assert.equal(reloaded.settings.ai.timeoutMs, 30000);
  });

  await t.test('旧版数据：只有 ai.mode 时补默认值，其他模块的数据保留，旧稿原样留存', () => {
    const { file, write } = dataFile(t);
    write({
      version: 1,
      settings: { pollIntervalMs: 3000, ai: { mode: 'rules' } },
      tasks: [{ id: 't1', title: '旧任务' }],
      captures: [{ id: 'c1' }],
      reportDrafts: { 'daily:2026-12-25': { key: 'daily:2026-12-25', type: 'daily', markdown: '# 旧稿' } },
    });
    const loaded = new Store(file).load();
    assert.equal(loaded.settings.pollIntervalMs, 3000);
    assert.deepEqual(loaded.settings.ai, defaultSettings().ai);
    assert.deepEqual(loaded.settings.reportRepos, []);
    assert.deepEqual(loaded.settings.reportAuthors, []);
    assert.equal(loaded.tasks.length, 1);
    assert.equal(loaded.captures.length, 1);
    // 缺 items 的旧稿不在这里删除，由读取入口视作缺失
    const legacyDraft = loaded.reportDrafts['daily:2026-12-25'];
    assert.equal(legacyDraft.type, 'daily');
    assert.equal('items' in legacyDraft, false);
  });

  await t.test('没有绑定的旧 Key、与地址不一致的绑定都不沿用；越界的超时夹回范围', () => {
    const { file, write } = dataFile(t);
    write({ settings: { ai: { mode: 'llm', baseUrl: V1, model: 'm1', apiKey: 'legacy-secret' } } });
    const unbound = new Store(file).load().settings.ai;
    assert.equal(unbound.apiKey, '');
    assert.equal(unbound.apiKeyBaseUrl, '');
    assert.equal(unbound.baseUrl, V1);

    write({ settings: { ai: { mode: 'llm', baseUrl: 'https://a.test/v2', model: 'm1', apiKey: 'legacy-secret', apiKeyBaseUrl: V1 } } });
    assert.equal(new Store(file).load().settings.ai.apiKey, '');

    // 地址不合法时 Key 无处绑定
    write({ settings: { ai: { mode: 'llm', baseUrl: 'http://api.example.com/v1', model: 'm1', apiKey: 'legacy-secret', apiKeyBaseUrl: 'http://api.example.com/v1' } } });
    assert.equal(new Store(file).load().settings.ai.apiKey, '');

    write({ settings: { ai: { timeoutMs: 1 } } });
    assert.equal(new Store(file).load().settings.ai.timeoutMs, 5000);
    write({ settings: { ai: { timeoutMs: 99999999 } } });
    assert.equal(new Store(file).load().settings.ai.timeoutMs, 180000);
    write({ settings: { ai: { timeoutMs: 'soon' } } });
    assert.equal(new Store(file).load().settings.ai.timeoutMs, 60000);
    // 非法模式回到 rules
    write({ settings: { ai: { mode: 'bogus' } } });
    assert.equal(new Store(file).load().settings.ai.mode, 'rules');
  });

  await t.test('Key 绑定：省略 Key 时同地址保留，换地址或换路径不跟随', () => {
    const saved = savedSettings();
    assert.equal(saved.ai.apiKeyBaseUrl, V1);
    assert.equal(mergeReportSettings(saved, { ai: { model: 'next' } }).ai.apiKey, SECRET);
    assert.equal(mergeReportSettings(saved, { ai: { model: 'next' } }).ai.apiKeyBaseUrl, V1);
    // 写法不同、规范化后相同（尾斜杠）仍是同一地址
    assert.equal(mergeReportSettings(saved, { ai: { baseUrl: 'https://a.test/v1/' } }).ai.apiKey, SECRET);
    // 同一主机、接口路径不同
    const moved = mergeReportSettings(saved, { ai: { baseUrl: 'https://a.test/v2' } });
    assert.equal(moved.ai.apiKey, '');
    assert.equal(moved.ai.apiKeyBaseUrl, '');
    assert.equal(moved.ai.baseUrl, 'https://a.test/v2');
    assert.equal(moved.ai.model, 'm1');
    // 路径大小写不同也是不同地址
    assert.equal(mergeReportSettings(saved, { ai: { baseUrl: 'https://a.test/V1' } }).ai.apiKey, '');

    // 提交空字符串 = 清除
    const cleared = mergeReportSettings(saved, { ai: { apiKey: '' } });
    assert.equal(cleared.ai.apiKey, '');
    assert.equal(cleared.ai.apiKeyBaseUrl, '');
    assert.equal(cleared.ai.baseUrl, V1);

    // 显式替换
    const replaced = mergeReportSettings(saved, { ai: { apiKey: '  newer-key  ' } });
    assert.equal(replaced.ai.apiKey, 'newer-key');
    assert.equal(replaced.ai.apiKeyBaseUrl, V1);

    // 换地址时，本次主动输入的 Key 绑定到新地址
    const rebind = mergeReportSettings(saved, { ai: { baseUrl: 'https://a.test/v2', apiKey: 'key-for-v2' } });
    assert.equal(rebind.ai.apiKey, 'key-for-v2');
    assert.equal(rebind.ai.apiKeyBaseUrl, 'https://a.test/v2');

    // 清空地址：Key 无处绑定，一并清除；没有地址时单独提交的 Key 不保存
    assert.equal(mergeReportSettings(saved, { ai: { baseUrl: '' } }).ai.apiKey, '');
    assert.equal(mergeReportSettings(defaultSettings(), { ai: { apiKey: 'orphan' } }).ai.apiKey, '');
  });

  await t.test('伪造绑定字段：渲染层传来的 apiKeyBaseUrl 被忽略', () => {
    const saved = savedSettings();
    const forged = mergeReportSettings(saved, { ai: { apiKeyBaseUrl: 'https://evil.test/v1' } });
    assert.equal(forged.ai.apiKeyBaseUrl, V1);
    assert.equal(forged.ai.apiKey, SECRET);
    // 改地址并伪造绑定：没有主动输入 Key 就不跟随
    const forgedMove = mergeReportSettings(saved, { ai: { baseUrl: 'https://evil.test/v1', apiKeyBaseUrl: 'https://evil.test/v1' } });
    assert.equal(forgedMove.ai.apiKey, '');
    assert.equal(forgedMove.ai.apiKeyBaseUrl, '');
    // 保存在磁盘里的伪造绑定读回后同样失效
    const { file, write } = dataFile(t);
    write({ settings: { ...savedSettings(), ai: { ...saved.ai, apiKeyBaseUrl: 'https://evil.test/v1' } } });
    assert.equal(new Store(file).load().settings.ai.apiKey, '');
  });

  await t.test('normalizeBaseUrl：规范化完整根地址，拒绝不许可的地址', () => {
    assert.equal(normalizeBaseUrl('http://[::1]:11434/v1/'), 'http://[::1]:11434/v1');
    assert.equal(normalizeBaseUrl('  https://a.test:8443/V1/  '), 'https://a.test:8443/V1'); // 保留路径大小写和非默认端口
    assert.equal(normalizeBaseUrl('HTTPS://A.TEST/api/paas/v4'), 'https://a.test/api/paas/v4');
    assert.equal(normalizeBaseUrl('http://localhost:11434'), 'http://localhost:11434');
    assert.equal(normalizeBaseUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
    assert.equal(normalizeBaseUrl('https://a.test'), 'https://a.test');

    for (const bad of [
      'http://localhost.other.test/v1', // 仅以 localhost 开头的主机名不是回环地址
      'http://api.example.com/v1', // 远程地址只允许 HTTPS
      'http://127.0.0.2:11434/v1',
      'https://user:pw@a.test/v1', // 内嵌凭据
      'https://a.test/v1?x=1', // 查询参数
      'https://a.test/v1#frag', // 片段
      'ftp://a.test/v1', 'file:///c:/repo', 'javascript:alert(1)', // 非许可协议
      'a.test/v1', '', '   ', 'not a url', null, 42,
    ]) {
      assert.throws(() => normalizeBaseUrl(bad), { name: 'SettingsError', code: 'invalid-base-url' }, String(bad));
    }
    // 错误消息固定，不回显输入
    try {
      normalizeBaseUrl('https://user:secret-pw@a.test/v1');
      assert.fail('应当抛错');
    } catch (err) {
      assert.equal(err.message.includes('secret-pw'), false);
    }
  });

  await t.test('仓库：改名保留 ID 与顺序，重复根目录只留首项，40 字可用、41 字拒绝', () => {
    const saved = savedSettings();
    // 已有仓库的路径以已存配置为准，只接受改名
    const renamed = mergeReportSettings(saved, { reportRepos: [{ id: 'original', name: '  Alpha 主仓  ', path: 'D:\\ignored\\elsewhere' }] });
    assert.deepEqual(renamed.reportRepos, [{ id: 'original', name: 'Alpha 主仓', path: ALPHA }]);

    const added = mergeReportSettings(renamed, { reportRepos: [...renamed.reportRepos, { id: 'r_beta', name: 'B'.repeat(40), path: 'D:\\Proj\\Beta' }] });
    assert.deepEqual(added.reportRepos.map(r => r.id), ['original', 'r_beta']);
    assert.deepEqual(mergeReportSettings(added, { reportRepos: added.reportRepos.slice(1) }).reportRepos.map(r => r.id), ['r_beta']);

    // 同一仓库根目录被再次选入（大小写、尾斜杠不同）：只统计一次，保留原项目 ID
    const duplicate = mergeReportSettings(added, { reportRepos: [...added.reportRepos, { id: 'r_dup', name: 'Alpha 副本', path: 'd:\\proj\\alpha\\' }] });
    assert.deepEqual(duplicate.reportRepos.map(r => r.id), ['original', 'r_beta']);

    // 校验失败时整份补丁都不生效，原设置不被改动
    const longName = '项'.repeat(41);
    assert.throws(() => mergeReportSettings(saved, { reportRepos: [{ id: 'original', name: longName, path: ALPHA }], ai: { model: 'should-not-land' } }), { code: 'invalid-repo-name' });
    assert.throws(() => mergeReportSettings(saved, { reportRepos: [{ id: 'original', name: '   ', path: ALPHA }] }), { code: 'invalid-repo-name' });
    assert.throws(() => mergeReportSettings(saved, { reportRepos: [{ id: 'r_x', name: 'X', path: '' }] }), { code: 'invalid-repo-path' });
    assert.equal(saved.reportRepos[0].name, 'Alpha');
    assert.equal(saved.ai.model, 'm1');

    // 重复选入的仓库保存后重新读取仍然只有一份
    const { file } = dataFile(t);
    const store = new Store(file);
    store.state = { ...defaultState(), settings: duplicate };
    store.save();
    const reloaded = new Store(file).load();
    assert.deepEqual(reloaded.settings.reportRepos.map(r => r.id), ['original', 'r_beta']);
    // 磁盘上重复或残缺的仓库条目在读取时清理，超长名称截到 40 字
    fs.writeFileSync(file, JSON.stringify({ settings: { reportRepos: [
      { id: 'a', name: '长'.repeat(45), path: 'D:\\Proj\\A' },
      { id: 'b', name: '重复', path: 'd:\\proj\\a' },
      { id: 'c', name: '残缺' },
      { name: '没有 ID', path: 'D:\\Proj\\D' },
      'junk',
    ] } }), 'utf8');
    const cleaned = new Store(file).load().settings.reportRepos;
    assert.deepEqual(cleaned, [{ id: 'a', name: '长'.repeat(40), path: 'D:\\Proj\\A' }]);
  });

  await t.test('作者邮箱：去空白、忽略大小写去重，空数组是显式允许值', () => {
    const saved = savedSettings();
    const merged = mergeReportSettings(saved, { reportAuthors: [' Me@Example.com ', 'me@example.com', '', 7, 'other@example.com'] });
    assert.deepEqual(merged.reportAuthors, ['Me@Example.com', 'other@example.com']);
    assert.deepEqual(mergeReportSettings(merged, { reportAuthors: [] }).reportAuthors, []);
    assert.deepEqual(mergeReportSettings(saved, {}).reportAuthors, ['Me@Example.com']); // 省略 = 不变
    assert.throws(() => mergeReportSettings(saved, { reportAuthors: 'me@example.com' }), { code: 'invalid-settings' });
    assert.throws(() => mergeReportSettings(saved, { reportRepos: 'nope' }), { code: 'invalid-settings' });
  });

  await t.test('模型设置：模式、超时边界 5000–180000 ms、非法地址拒绝', () => {
    const saved = savedSettings();
    assert.equal(mergeReportSettings(saved, { ai: { mode: 'bogus' } }).ai.mode, 'rules');
    assert.equal(mergeReportSettings({ ...saved, ai: { ...saved.ai, mode: 'rules' } }, { ai: { mode: 'llm' } }).ai.mode, 'llm');
    assert.equal(mergeReportSettings(saved, { ai: { model: '  glm-4.6  ' } }).ai.model, 'glm-4.6');
    assert.equal(mergeReportSettings(saved, { ai: { timeoutMs: 5000 } }).ai.timeoutMs, 5000);
    assert.equal(mergeReportSettings(saved, { ai: { timeoutMs: 180000 } }).ai.timeoutMs, 180000);
    for (const bad of [4999, 180001, 0, -1, 1.5, NaN, '60000', null]) {
      assert.throws(() => mergeReportSettings(saved, { ai: { timeoutMs: bad } }), { code: 'invalid-timeout' }, String(bad));
    }
    assert.throws(() => mergeReportSettings(saved, { ai: { baseUrl: 'http://api.example.com/v1', apiKey: 'k' } }), { code: 'invalid-base-url' });
    assert.equal(saved.ai.baseUrl, V1);
    assert.equal(saved.ai.apiKey, SECRET);
  });

  await t.test('publicSettings：移除 Key 和绑定，只给状态和掩码', () => {
    const saved = savedSettings();
    const exposed = publicSettings(saved);
    assert.equal(JSON.stringify(exposed).includes(SECRET), false);
    assert.equal('apiKey' in exposed.ai, false);
    assert.equal('apiKeyBaseUrl' in exposed.ai, false);
    assert.equal(exposed.ai.apiKeySet, true);
    assert.equal(exposed.ai.apiKeyHint, `****${SECRET.slice(-4)}`);
    const { apiKeySet, apiKeyHint, ...ai } = exposed.ai;
    assert.deepEqual(Object.keys(ai).sort(), ['baseUrl', 'mode', 'model', 'timeoutMs']);
    assert.deepEqual(ai, { mode: saved.ai.mode, baseUrl: saved.ai.baseUrl, model: saved.ai.model, timeoutMs: saved.ai.timeoutMs });
    assert.equal(exposed.ai.baseUrl, V1);
    assert.deepEqual(exposed.reportRepos, saved.reportRepos);
    assert.equal(exposed.paused, saved.paused);

    // 短 Key（长度不超过 4）只显示掩码
    const shortKeySettings = mergeReportSettings(saved, { ai: { apiKey: 'abcd' } });
    assert.equal(publicSettings(shortKeySettings).ai.apiKeyHint, '****');

    const empty = publicSettings(defaultSettings());
    assert.equal(empty.ai.apiKeySet, false);
    assert.equal(empty.ai.apiKeyHint, '');
    assert.equal(saved.ai.apiKey, SECRET); // 原对象不受影响
  });

  await t.test('Store 解析错误的日志不含数据原文', () => {
    const { file, write } = dataFile(t);
    const rawSecret = `RAW-SECRET-${'x'.repeat(24)}`;
    write(`{"settings":{"ai":{"apiKey":"${rawSecret}"}, broken`);
    const lines = [];
    const original = console.error;
    console.error = (...args) => lines.push(args.map(String).join(' '));
    try {
      assert.deepEqual(new Store(file).load(), defaultState());
    } finally {
      console.error = original;
    }
    assert.equal(lines.join('\n').includes(rawSecret), false);
    assert.equal(lines.join('\n').includes('读取数据失败'), true);
  });
});

// ---------- 服务商预置（渲染层 views.js 里定义，只填地址和模型） ----------

test('服务商预设的根地址合法，且不会被重复加上 /chat/completions', async () => {
  const providers = loadViews().AI_PROVIDERS;
  assert.equal(providers.length >= 6, true);
  // views.js 在 vm 沙箱里执行，数组和对象来自另一个 realm：拷到本侧再比较
  const list = Array.from(providers, (provider) => ({ ...provider }));
  assert.deepEqual(list.map((provider) => provider.id), ['zhipu', 'moonshot', 'deepseek', 'openai', 'ollama', 'custom']);
  for (const provider of list.slice(0, -1)) {
    const baseUrl = normalizeBaseUrl(provider.baseUrl); // 远程 HTTPS、本机回环 HTTP 才合法
    const { calls, fetchImpl } = recordedFetch([jsonResponse(200, { choices: [{ message: { content: '{"repos":[]}' } }] })]);
    const result = await requestSummary({ mode: 'llm', baseUrl, model: provider.model, apiKey: 'k', apiKeyBaseUrl: baseUrl, timeoutMs: 5000 }, 'sys', {}, fetchImpl);
    assert.equal(result.ok, true, provider.id);
    assert.equal(calls[0].url, `${baseUrl}/chat/completions`, provider.id); // 恰好一个 /chat/completions
    assert.equal(calls[0].url.includes('/chat/completions/chat/completions'), false, provider.id);
    assert.equal(provider.model.length > 0, true, provider.id);
  }
  assert.deepEqual(list.at(-1), { id: 'custom', name: '自定义', baseUrl: '', model: '' });
});

test('报告视图按整份审核状态显示模型标签，空周期显示中性状态', () => {
  const { ADW, elements } = loadViewsDom();
  const draft = {
    type: 'daily', periodStart: '2026-12-26', periodEnd: '2026-12-26', revision: 'd1',
    reviewedAt: null, repos: [{ id: 'r1', name: 'Alpha' }], commits: [],
  };
  const item = { id: 'i1', repoId: 'r1', origin: 'llm', text: '模型内容', sources: [] };
  ADW.renderReportItems({ draft, items: [item], loading: false });
  assert.match(elements.get('#report-items').innerHTML, /待核实/);

  draft.reviewedAt = 123;
  ADW.renderReportItems({ draft, items: [item], loading: false });
  assert.match(elements.get('#report-items').innerHTML, /模型总结/);
  assert.doesNotMatch(elements.get('#report-items').innerHTML, /待核实/);

  const weekly = {
    type: 'weekly', periodStart: '2026-12-21', periodEnd: '2026-12-27', revision: 'w1', reviewedAt: 456,
    repos: [{ id: 'r1', name: 'Alpha' }],
    days: [{ date: '2026-12-26', dailyRevision: 'd1', generatedBy: 'llm', collection: [],
      dailyItems: [{ id: 'd1', repoId: 'r1', origin: 'llm', text: '日报内容', sources: [] }], commits: [] }],
  };
  ADW.renderReportSources({ draft: weekly, items: [] });
  assert.match(elements.get('#report-sources').innerHTML, /模型总结/);
  weekly.reviewedAt = null;
  ADW.renderReportSources({ draft: weekly, items: [] });
  assert.match(elements.get('#report-sources').innerHTML, /待核实/);

  ADW.renderReportStatus({
    draft: { type: 'daily', periodStart: '2026-12-28', periodEnd: '2026-12-28', emptyReason: 'future', items: [] },
    items: [], changes: [], notes: [], dirty: false, saving: false, loading: false, progress: '', reportType: 'daily',
  });
  assert.equal(elements.get('#report-status').textContent, '暂无草稿');
});

// views.js 是挂在 window.ADW 上的浏览器脚本：给它一个最小的 window，在 Node 里原样执行
function loadViews() {
  const sandbox = { window: { ADW: { esc: (value) => String(value ?? ''), STATUS_LABELS: {}, STATUS_ORDER: [], ACTION_LABELS: {} } } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL('../src/renderer/views.js', import.meta.url), 'utf8'), sandbox, { filename: 'views.js' });
  return sandbox.window.ADW;
}

function loadViewsDom() {
  const elements = new Map();
  const element = () => ({
    innerHTML: '', textContent: '', hidden: false, className: '', disabled: false, title: '', dataset: {},
    setAttribute() {},
  });
  const sandbox = {
    window: {
      ADW: {
        esc: (value) => String(value ?? ''), STATUS_LABELS: {}, STATUS_ORDER: [], ACTION_LABELS: {},
        $: (selector) => {
          if (!elements.has(selector)) elements.set(selector, element());
          return elements.get(selector);
        },
        $$: (selector) => selector === '[data-report-type]' ? [] : [],
        fmtClock: () => '12:34',
        localToday: () => '2026-12-27',
        truncate: (value, max) => String(value).slice(0, max),
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL('../src/renderer/views.js', import.meta.url), 'utf8'), sandbox, { filename: 'views.js' });
  return { ADW: sandbox.window.ADW, elements };
}

function recordedFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return responses.shift();
  };
  return { calls, fetchImpl };
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}
