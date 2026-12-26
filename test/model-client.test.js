import test from 'node:test';
import assert from 'node:assert/strict';
import { requestSummary, testConnection } from '../src/main/logic/model-client.js';

// ---------- 测试样本 ----------

const SECRET = 'sk-live-0123456789abcdef';
const V1 = 'https://a.test/v1';
const SYSTEM = '你是报告助手，只输出 JSON。';
const PAYLOAD = { date: '2026-12-26', repos: [{ id: 1, name: 'CGC', commits: [{ id: 1, time: '09:00', subject: '接入 X' }] }] };
// 已启用、Key 绑定到 V1 的 ai 设置
const ready = (patch = {}) => ({ mode: 'llm', baseUrl: V1, model: 'glm-4.6', apiKey: SECRET, apiKeyBaseUrl: V1, timeoutMs: 5000, ...patch });
const form = (patch = {}) => ({ baseUrl: V1, model: 'kimi-k2', apiKey: 'typed-key-once', ...patch });

const jsonResponse = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const completion = (content, usage = { prompt_tokens: 120, completion_tokens: 45 }) => jsonResponse(200, { choices: [{ message: { content } }], usage });

// 可记录调用的 fetch 桩：按顺序给出响应；元素是 Response、Error（抛出）或函数（收到 options 后自行决定）
function stub(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(options) : next;
  };
  return { calls, fetchImpl };
}
// 收到请求头后正文一直挂起，直到 signal 中止
const hangingBody = (options) => ({
  status: 200, ok: true,
  text: () => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
});
const neverAnswers = (options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
const bodyOf = (call) => JSON.parse(call.options.body);

test('只向绑定地址发送并限制重试', async (t) => {
  await t.test('正式请求：POST 到绑定地址，不跟随重定向，字段按 §7.3', async () => {
    const { calls, fetchImpl } = stub([completion('{"repos":[]}')]);
    const result = await requestSummary(ready(), SYSTEM, PAYLOAD, fetchImpl);
    assert.deepEqual(result, { ok: true, raw: '{"repos":[]}', usage: { promptTokens: 120, completionTokens: 45 } });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://a.test/v1/chat/completions');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + SECRET);
    assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
    assert.ok(calls[0].options.signal instanceof AbortSignal);
    const body = bodyOf(calls[0]);
    assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'response_format', 'temperature']);
    assert.equal(body.model, 'glm-4.6');
    assert.equal(body.temperature, 0.2);
    assert.equal(body.max_tokens, 2000);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.deepEqual(body.messages[0], { role: 'system', content: SYSTEM });
    assert.equal(body.messages[1].role, 'user');
    assert.deepEqual(JSON.parse(body.messages[1].content), PAYLOAD); // user 内容是这个 JSON 的字符串
    assert.equal('apiKey' in body, false);
    assert.equal(JSON.stringify(body).includes(SECRET), false);
  });

  await t.test('只有 400 且提到 response_format 时，才在同一地址去掉该字段重试一次', async () => {
    const { calls, fetchImpl } = stub([
      jsonResponse(400, { error: { message: "unknown parameter: 'response_format'" } }),
      completion('{"repos":[]}'),
    ]);
    const result = await requestSummary(ready(), SYSTEM, PAYLOAD, fetchImpl);
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, calls[0].url);
    assert.equal(calls[1].options.headers.Authorization, 'Bearer ' + SECRET);
    assert.equal('response_format' in bodyOf(calls[1]), false);
    assert.equal(bodyOf(calls[1]).model, 'glm-4.6');

    // 重试后仍是 400：不再重试
    const again = stub([
      jsonResponse(400, { error: { message: 'response_format is not supported' } }),
      jsonResponse(400, { error: { message: 'response_format is not supported' } }),
    ]);
    assert.deepEqual(await requestSummary(ready(), SYSTEM, PAYLOAD, again.fetchImpl), { ok: false, reason: 'http-400' });
    assert.equal(again.calls.length, 2);

    // 400 但与 response_format 无关：不重试
    const unrelated = stub([jsonResponse(400, { error: { message: 'model not found' } })]);
    assert.deepEqual(await requestSummary(ready(), SYSTEM, PAYLOAD, unrelated.fetchImpl), { ok: false, reason: 'http-400' });
    assert.equal(unrelated.calls.length, 1);
  });

  await t.test('Kimi K3.1 Pro 官方接口的测试和总结均省略固定的温度参数', async () => {
    const baseUrl = 'https://api.moonshot.cn/v1';
    const model = 'kimi-k3.1-pro';
    const { calls, fetchImpl } = stub([completion('ok'), completion('{"repos":[]}')]);
    assert.equal((await testConnection({}, form({ baseUrl, model }), fetchImpl)).ok, true);
    assert.equal((await requestSummary(ready({ baseUrl, model, apiKeyBaseUrl: baseUrl }), SYSTEM, PAYLOAD, fetchImpl)).ok, true);
    assert.deepEqual(bodyOf(calls[0]), { model, max_completion_tokens: 16, messages: [{ role: 'user', content: '请只回复 ok。' }] });
    assert.deepEqual(Object.keys(bodyOf(calls[1])).sort(), ['max_completion_tokens', 'messages', 'model', 'response_format']);
    assert.equal(bodyOf(calls[1]).max_completion_tokens, 2000);
  });

  await t.test('HTTP 错误、重定向、网络异常映射为固定原因，不转发响应原文', async () => {
    for (const status of [401, 429, 500]) {
      const { calls, fetchImpl } = stub([new Response(`SERVER-BODY-${status}`, { status })]);
      assert.deepEqual(await requestSummary(ready(), SYSTEM, PAYLOAD, fetchImpl), { ok: false, reason: `http-${status}` }, String(status));
      assert.equal(calls.length, 1);
    }
    const redirected = stub([new Response(null, { status: 302, headers: { Location: 'https://evil.test/v1/chat/completions' } })]);
    assert.deepEqual(await requestSummary(ready(), SYSTEM, PAYLOAD, redirected.fetchImpl), { ok: false, reason: 'http-302' });
    assert.equal(redirected.calls.length, 1); // 不跟随重定向
    const offline = stub([new TypeError('fetch failed: ECONNREFUSED SECRET-IN-MESSAGE')]);
    const failed = await requestSummary(ready(), SYSTEM, PAYLOAD, offline.fetchImpl);
    assert.deepEqual(failed, { ok: false, reason: 'network' });
    assert.equal(JSON.stringify(failed).includes('SECRET-IN-MESSAGE'), false);
  });

  await t.test('超时覆盖响应读取：收到请求头后正文挂起也算超时', async () => {
    const beforeHeaders = stub([neverAnswers]);
    assert.deepEqual(await requestSummary(ready({ timeoutMs: 30 }), SYSTEM, PAYLOAD, beforeHeaders.fetchImpl), { ok: false, reason: 'timeout' });
    const duringBody = stub([hangingBody]);
    assert.deepEqual(await requestSummary(ready({ timeoutMs: 30 }), SYSTEM, PAYLOAD, duringBody.fetchImpl), { ok: false, reason: 'timeout' });
    // 没有超时的请求不受影响：计时器在请求结束后清掉
    const fine = stub([completion('{"repos":[]}')]);
    assert.equal((await requestSummary(ready({ timeoutMs: 60 }), SYSTEM, PAYLOAD, fine.fetchImpl)).ok, true);
  });

  await t.test('畸形成功体和回显 Key 的正文都算 bad-output', async () => {
    for (const response of [
      new Response('not json at all', { status: 200 }),
      jsonResponse(200, {}),
      jsonResponse(200, { choices: null }),
      jsonResponse(200, { choices: [{ message: { content: { repos: [] } } }] }), // content 不是字符串
      jsonResponse(200, { choices: [{ message: { content: '   ' } }] }), // 空输出
    ]) {
      const { fetchImpl } = stub([response]);
      assert.deepEqual(await requestSummary(ready(), SYSTEM, PAYLOAD, fetchImpl), { ok: false, reason: 'bad-output' });
    }
    const { fetchImpl } = stub([completion(`{"repos":[]} /* ${SECRET} */`)]);
    const echo = await requestSummary(ready(), SYSTEM, PAYLOAD, fetchImpl);
    assert.equal(echo.reason, 'bad-output');
    assert.equal(JSON.stringify(echo).includes(SECRET), false);
    // 回显在 choices 之外的字段里也一样
    const elsewhere = stub([jsonResponse(200, { choices: [{ message: { content: '{"repos":[]}' } }], debug: `key=${SECRET}` })]);
    assert.equal((await requestSummary(ready(), SYSTEM, PAYLOAD, elsewhere.fetchImpl)).reason, 'bad-output');
  });

  await t.test('短占位 Key 与正常响应重合时仍保留总结', async () => {
    const ai = ready({ apiKey: 'ok' });
    const raw = '{"repos":[{"id":1,"items":[{"text":"修复 webhook 再返回 ok","commits":[1]}]}]}';
    const normal = stub([completion(raw)]);
    assert.equal((await requestSummary(ai, SYSTEM, PAYLOAD, normal.fetchImpl)).raw, raw);
    const echo = stub([completion('{"repos":[]} /* Authorization: Bearer ok */')]);
    assert.deepEqual(await requestSummary(ai, SYSTEM, PAYLOAD, echo.fetchImpl), { ok: false, reason: 'bad-output' });
  });

  await t.test('模式、模型、地址、绑定不满足时不发请求', async () => {
    const cases = [
      [ready({ mode: 'rules' }), 'disabled'],
      [ready({ model: '' }), 'invalid-config'],
      [ready({ baseUrl: 'http://api.example.com/v1', apiKeyBaseUrl: 'http://api.example.com/v1' }), 'invalid-config'],
      [ready({ apiKey: '' }), 'no-key'],
      [ready({ apiKeyBaseUrl: '' }), 'no-key'], // 没有绑定的旧 Key
      [ready({ baseUrl: 'https://a.test/v2' }), 'no-key'], // 地址换了，Key 没跟随
      [undefined, 'disabled'],
    ];
    for (const [ai, reason] of cases) {
      const { calls, fetchImpl } = stub([completion('{"repos":[]}')]);
      assert.deepEqual(await requestSummary(ai, SYSTEM, PAYLOAD, fetchImpl), { ok: false, reason }, JSON.stringify(ai));
      assert.equal(calls.length, 0);
    }
  });

  await t.test('测试连接：用本次输入的 Key，只发固定提示，不返回模型回复', async () => {
    const { calls, fetchImpl } = stub([completion('MODEL-REPLY-TEXT-应保密')]);
    const probe = await testConnection(ready({ mode: 'rules' }), form({ reportRepos: PAYLOAD.repos, messages: [SYSTEM] }), fetchImpl);
    assert.deepEqual(Object.keys(probe).sort(), ['latencyMs', 'ok']);
    assert.equal(probe.ok, true);
    assert.ok(Number.isInteger(probe.latencyMs) && probe.latencyMs >= 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://a.test/v1/chat/completions');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer typed-key-once');
    assert.deepEqual(bodyOf(calls[0]), {
      model: 'kimi-k2',
      temperature: 0,
      max_tokens: 16,
      messages: [{ role: 'user', content: '请只回复 ok。' }],
    });
    assert.equal(JSON.stringify(probe).includes(SECRET), false);
    assert.equal(JSON.stringify(probe).includes('typed-key-once'), false);
    assert.equal(JSON.stringify(probe).includes('MODEL-REPLY-TEXT'), false);
  });

  await t.test('测试连接：省略 Key 时只有地址完全匹配才用已存的 Key', async () => {
    // 写法不同、规范化后相同
    const same = stub([completion('ok')]);
    assert.equal((await testConnection(ready(), form({ baseUrl: 'https://a.test/v1/', apiKey: undefined }), same.fetchImpl)).ok, true);
    assert.equal(same.calls[0].options.headers.Authorization, 'Bearer ' + SECRET);

    // 不同根路径、没有绑定的旧 Key：不发送
    const other = stub([completion('ok')]);
    assert.deepEqual(await testConnection(ready(), form({ baseUrl: 'https://a.test/v2', apiKey: undefined }), other.fetchImpl), { ok: false, latencyMs: 0, reason: 'no-key' });
    const unbound = stub([completion('ok')]);
    assert.deepEqual(await testConnection(ready({ apiKeyBaseUrl: '' }), form({ apiKey: undefined }), unbound.fetchImpl), { ok: false, latencyMs: 0, reason: 'no-key' });
    const rebound = stub([completion('ok')]);
    assert.deepEqual(await testConnection(ready({ apiKeyBaseUrl: 'https://a.test/v1' }), form({ baseUrl: 'https://a.test/V1', apiKey: undefined }), rebound.fetchImpl), { ok: false, latencyMs: 0, reason: 'no-key' });
    for (const key of ['', '   ', null, 0]) {
      const emptyKey = stub([completion('ok')]);
      assert.deepEqual(await testConnection(ready(), form({ apiKey: key }), emptyKey.fetchImpl), { ok: false, latencyMs: 0, reason: 'no-key' }, String(key));
      assert.equal(emptyKey.calls.length, 0, String(key));
    }
    const mismatchedCalls = [...other.calls, ...unbound.calls, ...rebound.calls];
    assert.equal(mismatchedCalls.length, 0);
    assert.equal('Authorization' in same.calls[0].options.headers, true);
  });

  await t.test('测试连接：重定向、非法地址、HTTP 与网络错误', async () => {
    const redirected = stub([new Response(null, { status: 302, headers: { Location: 'https://evil.test/v1/chat/completions' } })]);
    const followed = await testConnection(ready(), form(), redirected.fetchImpl);
    assert.equal(followed.ok, false);
    assert.equal(followed.reason, 'http-302');
    assert.equal(redirected.calls.length, 1); // Key 不会被带到重定向目标

    for (const bad of ['http://api.example.com/v1', 'https://user:pw@a.test/v1', 'a.test/v1']) {
      const { calls, fetchImpl } = stub([completion('ok')]);
      assert.deepEqual(await testConnection(ready(), form({ baseUrl: bad }), fetchImpl), { ok: false, latencyMs: 0, reason: 'invalid-config' }, bad);
      assert.equal(calls.length, 0);
    }
    const noModel = stub([completion('ok')]);
    assert.deepEqual(await testConnection(ready(), form({ model: '  ' }), noModel.fetchImpl), { ok: false, latencyMs: 0, reason: 'invalid-config' });
    assert.equal(noModel.calls.length, 0);

    // 校验失败时没有发请求，延迟固定为 0：不能依赖「两次读时钟恰好同一毫秒」
    const realNow = Date.now;
    let tick = 1000;
    Date.now = () => { tick += 7; return tick; };
    try {
      const { calls, fetchImpl } = stub([completion('ok')]);
      assert.deepEqual(await testConnection(ready(), form({ baseUrl: 'a.test/v1' }), fetchImpl), { ok: false, latencyMs: 0, reason: 'invalid-config' });
      assert.deepEqual(await testConnection(ready(), form({ baseUrl: 'https://a.test/v2', apiKey: undefined }), fetchImpl), { ok: false, latencyMs: 0, reason: 'no-key' });
      assert.equal(calls.length, 0);
    } finally {
      Date.now = realNow;
    }

    // 回环地址可以用 HTTP
    const local = stub([completion('ok')]);
    assert.equal((await testConnection(ready(), form({ baseUrl: 'http://127.0.0.1:11434/v1' }), local.fetchImpl)).ok, true);
    assert.equal(local.calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions');

    const unauthorized = stub([new Response('SERVER-BODY-401', { status: 401 })]);
    const denied = await testConnection(ready(), form(), unauthorized.fetchImpl);
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'http-401');
    assert.ok(denied.latencyMs >= 0);
    assert.equal(JSON.stringify(denied).includes('SERVER-BODY-401'), false);
    const offline = stub([new TypeError('fetch failed')]);
    assert.equal((await testConnection(ready(), form(), offline.fetchImpl)).reason, 'network');
    const slow = stub([neverAnswers]);
    assert.equal((await testConnection(ready({ timeoutMs: 30 }), form(), slow.fetchImpl)).reason, 'timeout');
  });

  await t.test('测试连接不改设置：临时 Key 只用一次', async () => {
    const saved = ready();
    const snapshot = structuredClone(saved);
    const typed = stub([completion('ok')]);
    await testConnection(saved, form(), typed.fetchImpl);
    assert.deepEqual(saved, snapshot);
    // 上一次测试输入的 Key 不会被下一次（省略 Key）沿用
    const next = stub([completion('ok')]);
    await testConnection(saved, form({ apiKey: undefined }), next.fetchImpl);
    assert.equal(next.calls[0].options.headers.Authorization, 'Bearer ' + SECRET);
  });
});
