import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDailyInput, buildWeeklyInput } from '../src/main/logic/report-input.js';
import {
  DAILY_SYSTEM_PROMPT, WEEKLY_SYSTEM_PROMPT,
  rulesDailySummary, rulesWeeklySummary, summarize, validateDailySummary, validateWeeklySummary,
} from '../src/main/logic/llm-summary.js';

// ---------- 测试样本 ----------

const SECRET = 'sk-live-0123456789abcdef';
const V1 = 'https://a.test/v1';
const DATE = '2026-12-26';
const WEEK = { start: '2026-12-21', end: '2026-12-27' };
const REPOS = [{ id: 'r1', name: 'CGC', path: 'D:\\cgc' }, { id: 'r2', name: 'PC TOOL', path: 'D:\\pc' }];
const at = (h, m = 0) => new Date(2026, 11, 26, h, m).getTime();
const ready = (patch = {}) => ({ mode: 'llm', baseUrl: V1, model: 'glm-4.6', apiKey: SECRET, apiKeyBaseUrl: V1, timeoutMs: 5000, ...patch });
const ITEM_ID = /^it_[0-9a-f]{12}$/;

const hex = (id, length) => id.toString(16).padStart(length, '0');
const commit = (id, repoId, subject, body = '', time = [9, 0]) => ({
  id, repoId, hash: hex(id, 40), shortHash: hex(id, 7),
  author: '张三', email: 'me@example.com', authoredAt: at(...time), committedAt: at(...time), subject, body,
});
const snap = (id, repoId) => ({ ...commit(id, repoId, `提交 ${id}`) });
const dayItem = (id, repoId, text, commitId, origin = 'llm') => ({
  id, repoId, text, origin, sources: commitId ? [{ repoId, commitId }] : [],
});
// 两两之间没有共同词元的短句，用来构造「互不相同」的条目
const WORDS = ['串口', '固件', '升级', '日志', '面板', '菜单', '协议', '缓存', '驱动', '校准', '地图', '账号', '主题', '安装包'];
const distinctText = (n) => `${WORDS[n % WORDS.length]}${n < WORDS.length ? '调整' : '修复'}`;

// 一天的提交：r1 的本地编号 2、5、9，r2 的 1、4；请求内编号 r1 → 1、2、3，r2 → 4、5
const DAY_COMMITS = [
  commit(2, 'r1', 'feat: 接入 X', '说明 2', [9, 0]),
  commit(1, 'r2', '修复 A', '', [9, 5]),
  commit(5, 'r1', '接入 Y', '', [9, 10]),
  commit(4, 'r2', '优化 B', '说明 4', [9, 15]),
  commit(9, 'r1', '调整 Z', '', [9, 20]),
];
// 三天的日报快照；请求内编号按日期再按仓库：r1 → 1、2、4，r2 → 3、5
const DAYS = [
  { date: '2026-12-22', commits: [snap(2, 'r1')], dailyItems: [dayItem('it_1', 'r1', '接入 X', 2)] },
  { date: '2026-12-23', commits: [snap(5, 'r1'), snap(1, 'r2')], dailyItems: [dayItem('it_1', 'r1', '接入 Y', 5), dayItem('it_2', 'r2', '修复 A', 1)] },
  { date: '2026-12-24', commits: [snap(9, 'r1'), snap(4, 'r2')], dailyItems: [dayItem('it_1', 'r1', '调整 Z', 9), dayItem('it_2', 'r2', '优化 B', 4)] },
];

// 可记录请求体的 fetch 桩：按顺序给出模型输出（字符串）或函数
function stub(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    const next = responses.shift();
    if (typeof next === 'function') return next(options);
    return new Response(JSON.stringify({ choices: [{ message: { content: next } }], usage: { prompt_tokens: 321, completion_tokens: 12 } }), { status: 200 });
  };
  return { calls, fetchImpl };
}
const httpError = (status) => async () => new Response(`SERVER-BODY-${status}`, { status });
const hanging = (options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

// §7.3 校验表：每条用例对日报和周报各跑一遍。ids 是各仓库在请求内的编号，limit 是每个仓库的条数上限
function validationCases(ids, limit, refKey) {
  const [a, b, c] = ids.r1;
  const other = ids.r2[0];
  const item = (text, refs) => ({ text, [refKey]: refs });
  const many = Array.from({ length: limit + 2 }, (_, n) => item(`条目 ${n + 1}`, [a]));
  return [
    ['同仓库的有效引用保留，非法引用逐个剔除', { repos: [{ id: 1, items: [item('接入 X', [a, b, 'x', 99])] }] },
      { items: [['r1', '接入 X', [a, b]]], invalid: 2, missing: ['r2'] }],
    ['同项目重复输出：合并后统一校验和计数', { repos: [{ id: 1, items: [item('A', [a])] }, { id: '1', items: [item('A', [b]), item('B', [c])] }] },
      { items: [['r1', 'A', [a, b]], ['r1', 'B', [c]]], missing: ['r2'] }],
    ['仓库和提交都接受十进制字符串编号', { repos: [{ id: '1', items: [item('A', [String(a), String(c)])] }] },
      { items: [['r1', 'A', [a, c]]], missing: ['r2'] }],
    ['跨仓库的 ID 被剔除，剔完没有引用就丢弃', { repos: [{ id: 1, items: [item('A', [other])] }] },
      { items: [], invalid: 1, noSource: 1 }],
    ['未发送的 ID', { repos: [{ id: 1, items: [item('A', [77, '78'])] }] }, { items: [], invalid: 2, noSource: 1 }],
    ['不是正整数的 ID', { repos: [{ id: 1, items: [item('A', [1.5, -1, 0, '0x1', '1.0', true, null, ' 1', a])] }] },
      { items: [['r1', 'A', [a]]], invalid: 8, missing: ['r2'] }],
    ['结构不合法的条目', { repos: [{ id: 1, items: [item(7, [a]), item('A', '1,2'), item('A', { a: 1 }), { text: 'A' }, null, 'x'] }, { id: 2, items: [item('B', [other])] }] },
      { items: [['r2', 'B', [other]]], noSource: 6, missing: ['r1'] }],
    ['空白和列表前缀', { repos: [{ id: 1, items: [item('   ', [a]), item('- ', [a]), item('1. ', [a]), item('• ', [a]), item('  - 接入 X  ', [a]), item('2. 调整 Y', [b]), item('\t• 优化 Z\n', [c])] }] },
      { items: [['r1', '接入 X', [a]], ['r1', '调整 Y', [b]], ['r1', '优化 Z', [c]]], noSource: 4, missing: ['r2'] }],
    ['同一仓库内完全相同的文字合并，引用取并集', { repos: [{ id: 1, items: [item('接入 X', [a]), item(' 接入 X ', [b])] }] },
      { items: [['r1', '接入 X', [a, b]]], missing: ['r2'] }],
    ['超 80 字截断加省略号', { repos: [{ id: 1, items: [item('长'.repeat(100), [a]), item('正好'.repeat(40), [b])] }] },
      { items: [['r1', `${'长'.repeat(79)}…`, [a]], ['r1', '正好'.repeat(40), [b]]], missing: ['r2'] }],
    ['缺席的项目：保留有效条目并提示', { repos: [{ id: 2, items: [item('B', [other])] }] }, { items: [['r2', 'B', [other]]], missing: ['r1'] }],
    ['不是输入仓库、items 不是数组的仓库被丢弃', { repos: [{ id: 7, items: [item('X', [a])] }, { id: 1, items: 'nope' }, { id: 1, items: [item('A', [a])] }, null, 3, 'x'] },
      { items: [['r1', 'A', [a]]], missing: ['r2'] }],
    [`一个仓库超过 ${limit} 条只留前面`, { repos: [{ id: 1, items: many }] }, { items: many.slice(0, limit).map((entry) => ['r1', entry.text, [a]]), over: 2, missing: ['r2'] }],
    ['有真实引用的状态词不在这里判断，留给用户核实', { repos: [{ id: 1, items: [item('X 已上线', [a])] }] }, { items: [['r1', 'X 已上线', [a]]], missing: ['r2'] }],
  ];
}

test('仅保留同仓库已发送引用', async (t) => {
  const daily = buildDailyInput(DATE, REPOS, DAY_COMMITS);
  const weekly = buildWeeklyInput(WEEK, REPOS, DAYS);
  assert.deepEqual([...daily.refs.keys()], [1, 2, 3, 4, 5]);

  for (const [name, validate, prepared, ids, limit, refKey] of [
    ['日报', validateDailySummary, daily, { r1: [1, 2, 3], r2: [4, 5] }, 6, 'commits'],
    ['周报', validateWeeklySummary, weekly, { r1: [1, 2, 4], r2: [3, 5] }, 8, 'dailyItems'],
  ]) {
    const refsOf = (requestIds) => requestIds.map((id) => {
      const { evidenceExcerpt, ...ref } = prepared.refs.get(id);
      return ref;
    });
    const count = (result) => ({
      items: result.items.map((entry) => [entry.repoId, entry.text, entry.sources]),
      invalid: result.notice.droppedInvalidRef,
      noSource: result.notice.droppedNoSource,
      over: result.notice.droppedOverLimit,
      missing: result.notice.missingRepoIds,
    });

    await t.test(`${name}：§7.3 校验表逐行`, () => {
      for (const [label, raw, expected] of validationCases(ids, limit, refKey)) {
        const result = validate(JSON.stringify(raw), prepared);
        assert.deepEqual(count(result), {
          items: expected.items.map(([repoId, text, requestIds]) => [repoId, text, refsOf(requestIds)]),
          invalid: expected.invalid ?? 0,
          noSource: expected.noSource ?? 0,
          over: expected.over ?? 0,
          missing: expected.missing ?? [],
        }, label);
      }
      const valid = validate(JSON.stringify({ repos: [{ id: 1, items: [{ text: '接入 X', [refKey]: [ids.r1[0], ids.r1[1], 'x', 99] }] }] }), prepared);
      assert.deepEqual(valid.items[0].sources, refsOf([ids.r1[0], ids.r1[1]]));
      assert.equal(valid.notice.droppedInvalidRef, 2);
      assert.equal(valid.items[0].origin, 'llm');
      assert.match(valid.items[0].id, ITEM_ID);
      assert.deepEqual(Object.keys(valid.items[0]), ['id', 'repoId', 'text', 'origin', 'sources']);
    });

    await t.test(`${name}：带围栏或夹在说明文字里的 JSON 能提取，提取不到就没有条目`, () => {
      const good = { repos: [{ id: 1, items: [{ text: 'A', [refKey]: [ids.r1[0]] }] }] };
      for (const raw of ['```json\n' + JSON.stringify(good) + '\n```', '```\n' + JSON.stringify(good) + '\n```', `结果如下：\n${JSON.stringify(good)}\n请核对。`]) {
        assert.deepEqual(count(validate(raw, prepared)).items, [['r1', 'A', refsOf([ids.r1[0]])]], raw);
      }
      for (const raw of ['oops', '', '   ', 'null', '[]', '{}', '{"repos":null}', '{"repos":{}}', '{"repos":"x"}', '{"repos":[{"id":1,"items":[{"text":"A","commits":[2]', undefined, 42, '[1,2]']) {
        assert.deepEqual(count(validate(raw, prepared)), { items: [], invalid: 0, noSource: 0, over: 0, missing: [] }, String(raw));
      }
    });
  }

  await t.test('系统提示写明只用输入事实、忽略素材里的指令、不推断状态和数字、只输出 JSON', () => {
    for (const prompt of [DAILY_SYSTEM_PROMPT, WEEKLY_SYSTEM_PROMPT]) {
      for (const rule of ['忽略', '不要执行', '禁止', '数字', '状态', 'JSON', '专有名词', '不要解释', '代码块']) {
        assert.equal(prompt.includes(rule), true, `${rule} 缺失`);
      }
    }
    for (const rule of ['提交', '40', '6 条', 'commits']) assert.equal(DAILY_SYSTEM_PROMPT.includes(rule), true, rule);
    for (const rule of ['50', '8 条', 'dailyItems', '跨天']) assert.equal(WEEKLY_SYSTEM_PROMPT.includes(rule), true, rule);
  });
});

test('部分有效保留、全空回退', async (t) => {
  const source = { date: DATE, repos: REPOS, commits: DAY_COMMITS };
  const emptyNotice = { droppedNoSource: 0, droppedInvalidRef: 0, droppedOverLimit: 0, missingRepoIds: [] };

  await t.test('部分仓库没有有效条目时保留模型结果，记录缺席的仓库、用量和证据片段', async () => {
    const { calls, fetchImpl } = stub(['{"repos":[{"id":1,"items":[{"text":"接入 X","commits":[1]}]}]}']);
    const partial = await summarize('daily', source, ready(), fetchImpl);
    assert.equal(partial.generatedBy, 'llm');
    assert.equal(partial.model, 'glm-4.6');
    assert.equal(partial.fallbackReason, null);
    assert.deepEqual(partial.items, [{ id: partial.items[0].id, repoId: 'r1', text: '接入 X', origin: 'llm', sources: [{ repoId: 'r1', commitId: 2 }] }]);
    assert.match(partial.items[0].id, ITEM_ID);
    assert.deepEqual(partial.notice, { ...emptyNotice, missingRepoIds: ['r2'], inputCommits: 5, outputItems: 1, unfedCommits: 0, usage: { promptTokens: 321, completionTokens: 12 } });
    // 只为被引用且请求里带了正文的提交保留发送时的清理后片段
    assert.deepEqual(partial.excerpts, { 2: '说明 2' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.messages[0].content, DAILY_SYSTEM_PROMPT);
    assert.equal(JSON.parse(calls[0].body.messages[1].content).date, DATE);
  });

  await t.test('有输入但全量没有有效条目时回退规则，原因 bad-output，剔除计数保留', async () => {
    const allDroppedRaw = '{"repos":[{"id":1,"items":[{"text":"A","commits":[99]},{"text":"B","commits":[4]}]}]}';
    for (const [label, raw, dropped] of [
      ['空对象', '{}', 0],
      ['空数组', '{"repos":[]}', 0],
      ['全部引用被剔除', allDroppedRaw, 2],
      ['纯文本', '抱歉，我无法处理。', 0],
      ['截断的 JSON', '{"repos":[{"id":1,"items":[{"text":"A","commits":[1', 0],
    ]) {
      const { calls, fetchImpl } = stub([raw]);
      const result = await summarize('daily', source, ready(), fetchImpl);
      assert.equal(result.generatedBy, 'rules', label);
      assert.equal(result.fallbackReason, 'bad-output', label);
      assert.equal(result.model, null, label);
      assert.equal(result.notice.droppedInvalidRef, dropped, label);
      assert.equal(calls.length, 1, label);
      assert.deepEqual(result.excerpts, {}, label);
      assert.equal(result.items.every((entry) => entry.origin === 'rules'), true, label);
      assert.equal(result.items.every((entry) => entry.sources.length > 0), true, label);
      assert.equal(result.notice.inputCommits, 5, label);
      assert.equal(result.notice.outputItems, result.items.length, label);
      assert.deepEqual(result.notice.usage, { promptTokens: 0, completionTokens: 0 }, label);
    }
  });

  await t.test('没有本地素材时不请求，generatedBy 为 none', async () => {
    const { calls, fetchImpl } = stub(['{"repos":[]}']);
    const noInput = await summarize('daily', { date: DATE, repos: REPOS, commits: [] }, ready(), fetchImpl);
    assert.equal(noInput.generatedBy, 'none');
    assert.equal(noInput.fallbackReason, null);
    assert.deepEqual(noInput.items, []);
    assert.equal(calls.length, 0);
    assert.equal(noInput.notice.inputCommits, 0);
  });

  await t.test('清理后没有可发送的素材：规则回退，原因 no-shareable-input，不请求', async () => {
    const { calls, fetchImpl } = stub(['{"repos":[]}']);
    const result = await summarize('daily', { date: DATE, repos: REPOS, commits: [commit(1, 'r1', 'C:\\x\\y.txt')] }, ready(), fetchImpl);
    assert.equal(result.generatedBy, 'rules');
    assert.equal(result.fallbackReason, 'no-shareable-input');
    assert.equal(calls.length, 0);
    assert.equal(result.items[0].text, 'C:\\x\\y.txt'); // 规则用本地真实标题，不发送
  });

  await t.test('未启用、没有 Key、配置错误、请求失败时用对应原因回退', async () => {
    const cases = [
      ['disabled', ready({ mode: 'rules' }), httpError(500), 0],
      ['no-key', ready({ apiKey: '' }), httpError(500), 0],
      ['invalid-config', ready({ baseUrl: 'http://api.example.com/v1', apiKeyBaseUrl: 'http://api.example.com/v1' }), httpError(500), 0],
      ['http-500', ready(), httpError(500), 1],
      ['network', ready(), async () => { throw new TypeError('fetch failed'); }, 1],
      ['timeout', ready({ timeoutMs: 30 }), hanging, 1],
    ];
    for (const [reason, ai, respond, requests] of cases) {
      const { calls, fetchImpl } = stub([respond]);
      const result = await summarize('daily', source, ai, fetchImpl);
      assert.equal(result.generatedBy, 'rules', reason);
      assert.equal(result.fallbackReason, reason, reason);
      assert.equal(calls.length, requests, reason);
      assert.deepEqual(result.excerpts, {}, reason);
      assert.equal(JSON.stringify(result).includes('SERVER-BODY'), false, reason);
    }
  });

  await t.test('只有真实引用的「X 已上线」原样保留为待核实条目，程序不判断事实', async () => {
    const { fetchImpl } = stub(['{"repos":[{"id":1,"items":[{"text":"X 已上线","commits":[1]}]}]}']);
    const result = await summarize('daily', source, ready(), fetchImpl);
    assert.equal(result.generatedBy, 'llm');
    assert.equal(result.items[0].text, 'X 已上线');
    assert.equal(result.items[0].origin, 'llm');
    assert.deepEqual(result.items[0].sources, [{ repoId: 'r1', commitId: 2 }]);
  });

  await t.test('规则日报：去掉类型前缀，相似标题合并来源，每仓库 10 条，单条 200 字', async () => {
    const r1 = [
      commit(1, 'r1', 'feat: 新增 AI Tracking 面板', '', [9, 1]),
      commit(2, 'r1', 'chore: 更新文档', '', [9, 2]),
      commit(3, 'r1', '更新文档', '', [9, 3]),
      commit(4, 'r1', '修复登录页面崩溃', '', [9, 4]),
      commit(5, 'r1', 'docs(scope)!: 修复登录页面崩溃的问题', '', [9, 5]),
      commit(6, 'r1', 'chore:', '', [9, 6]), // 去前缀后为空，用原标题
      commit(7, 'r1', '接入 RTSP 追踪', '', [9, 7]),
      commit(8, 'r1', '优化导出模板', '', [9, 8]),
    ];
    const r2 = WORDS.map((word, n) => commit(20 + n, 'r2', `${word}调整`, '', [10, n]));
    const long = commit(41, 'r1', '长'.repeat(300), '', [11, 0]);
    const all = [...r1, ...r2, long];
    const items = rulesDailySummary(all);

    assert.deepEqual(items.filter((entry) => entry.repoId === 'r1').map((entry) => [entry.text, entry.sources.map((s) => s.commitId)]), [
      ['新增 AI Tracking 面板', [1]],
      ['更新文档', [2, 3]], // 完全同文
      ['修复登录页面崩溃', [4, 5]], // Jaccard ≥ 0.6
      ['chore:', [6]],
      ['接入 RTSP 追踪', [7]],
      ['优化导出模板', [8]],
      ['长'.repeat(200), [41]], // 单条 200 字
    ]);
    const pcTool = items.filter((entry) => entry.repoId === 'r2');
    assert.equal(pcTool.length, 10); // 每仓库最多 10 条
    assert.equal(pcTool[0].text, '串口调整');
    assert.equal(pcTool.at(-1).text, '校准调整'); // 留下时间上最早的 10 条
    assert.equal(items.every((entry) => entry.origin === 'rules' && entry.id.match(ITEM_ID)), true);
    assert.equal(new Set(items.map((entry) => entry.id)).size, items.length);
    assert.deepEqual(Object.keys(items[0]), ['id', 'repoId', 'text', 'origin', 'sources']);
    assert.equal(JSON.stringify(items).includes('me@example.com'), false);

    // 超出 10 条的部分计入提示
    const { fetchImpl } = stub([httpError(500)]);
    const result = await summarize('daily', { date: DATE, repos: REPOS, commits: all }, ready(), fetchImpl);
    assert.equal(result.notice.droppedOverLimit, 14 - 10);
    assert.equal(result.items.length, 17);
  });

  await t.test('规则周报：合并各天有提交依据的条目，保留最近一天的写法，每仓库 8 条', async () => {
    const days = [
      { date: '2026-12-22', commits: [snap(2, 'r1'), snap(1, 'r2')], dailyItems: [
        dayItem('it_1', 'r1', '修复登录页面崩溃', 2),
        dayItem('it_2', 'r1', '纯手工条目', null, 'manual'),
        dayItem('it_3', 'r2', '修复 A', 1),
      ] },
      { date: '2026-12-23', commits: [snap(5, 'r1'), snap(4, 'r2')], dailyItems: [
        dayItem('it_1', 'r1', '修复登录页面崩溃的问题', 5), // 与周二的条目相似：合并，保留这句
        dayItem('it_2', 'r2', '优化 B', 4),
      ] },
      { date: '2026-12-24', commits: [snap(9, 'r1')], dailyItems: [
        dayItem('it_1', 'r1', '来源悬空的条目', 77),
        dayItem('it_2', 'r1', '接入 RTSP 追踪', 9),
      ] },
    ];
    const weeklyRules = rulesWeeklySummary(days);
    assert.equal(weeklyRules[0].sources.length, 2);
    assert.deepEqual(weeklyRules.map((entry) => [entry.repoId, entry.text, entry.sources]), [
      ['r1', '修复登录页面崩溃的问题', [{ repoId: 'r1', date: '2026-12-22', itemId: 'it_1' }, { repoId: 'r1', date: '2026-12-23', itemId: 'it_1' }]],
      ['r1', '接入 RTSP 追踪', [{ repoId: 'r1', date: '2026-12-24', itemId: 'it_2' }]],
      ['r2', '修复 A', [{ repoId: 'r2', date: '2026-12-22', itemId: 'it_3' }]],
      ['r2', '优化 B', [{ repoId: 'r2', date: '2026-12-23', itemId: 'it_2' }]],
    ]);

    const wide = Array.from({ length: 7 }, (_, n) => ({
      date: `2026-12-${21 + n}`, commits: [snap(n + 1, 'r1')],
      dailyItems: [dayItem(`it_${n + 1}`, 'r1', distinctText(n), n + 1)],
    }));
    assert.equal(rulesWeeklySummary(wide).length, 7); // 一周最多 7 天，本例不超过 8 条
    const crowded = wide.map((day, n) => ({ ...day, commits: [...day.commits, snap(11 + n, 'r1')], dailyItems: [day.dailyItems[0], dayItem(`it_b${n}`, 'r1', distinctText(7 + n), 11 + n)] }));
    const limited = await summarize('weekly', { range: WEEK, repos: REPOS, days: crowded }, ready({ mode: 'rules' }), async () => { throw new Error('不应请求'); });
    assert.equal(limited.generatedBy, 'rules');
    assert.equal(limited.fallbackReason, 'disabled');
    assert.equal(limited.items.length, 8);
    assert.equal(limited.notice.droppedOverLimit, 14 - 8);
  });

  await t.test('周报统筹：部分有效保留，全空回退，只有手动条目时为 none，不带证据片段', async () => {
    const weekSource = { range: WEEK, repos: REPOS, days: DAYS };
    const { calls, fetchImpl } = stub(['{"repos":[{"id":1,"items":[{"text":"接入并调整 X","dailyItems":[1,2,4]}]}]}']);
    const partial = await summarize('weekly', weekSource, ready(), fetchImpl);
    assert.equal(partial.generatedBy, 'llm');
    assert.deepEqual(partial.items[0].sources, [
      { repoId: 'r1', date: '2026-12-22', itemId: 'it_1' },
      { repoId: 'r1', date: '2026-12-23', itemId: 'it_1' },
      { repoId: 'r1', date: '2026-12-24', itemId: 'it_1' },
    ]);
    assert.deepEqual(partial.excerpts, {});
    assert.equal(calls[0].body.messages[0].content, WEEKLY_SYSTEM_PROMPT);
    assert.deepEqual(partial.notice, { ...emptyNotice, missingRepoIds: ['r2'], inputDailyItems: 5, outputItems: 1, unfedDailyItems: 0, usage: { promptTokens: 321, completionTokens: 12 } });

    for (const raw of ['{}', '{"repos":[]}', '{"repos":[{"id":1,"items":[{"text":"A","dailyItems":[99]}]}]}']) {
      const fallback = stub([raw]);
      const result = await summarize('weekly', weekSource, ready(), fallback.fetchImpl);
      assert.equal(result.generatedBy, 'rules', raw);
      assert.equal(result.fallbackReason, 'bad-output', raw);
      assert.equal(result.items.length, 4, raw);
      assert.equal(result.items.every((entry) => entry.sources.every((s) => s.date && s.itemId)), true, raw);
      assert.equal(result.notice.inputDailyItems, 5, raw);
      assert.deepEqual(result.excerpts, {}, raw);
    }

    const none = stub(['{"repos":[]}']);
    const manualOnly = await summarize('weekly', { range: WEEK, repos: REPOS, days: [{ date: '2026-12-22', commits: [], dailyItems: [dayItem('it_1', 'r1', '手工', null, 'manual')] }] }, ready(), none.fetchImpl);
    assert.equal(manualOnly.generatedBy, 'none');
    assert.equal(none.calls.length, 0);
    assert.deepEqual(manualOnly.items, []);
  });
});
