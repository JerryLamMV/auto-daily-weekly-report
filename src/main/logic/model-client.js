// 模型请求：向 OpenAI 兼容接口发送报告输入并取回模型输出的原文。纯逻辑——网络通过注入的 fetchImpl 完成。
// 对外只返回固定原因，不转发服务端响应、请求内容或原始异常。

import { AI_TIMEOUT_DEFAULT_MS, normalizeBaseUrl } from './report-settings.js';

// 测试连接只发这一句固定提示，不带任何报告素材
const TEST_PROMPT = '请只回复 ok。';

const timeoutOf = (ai) => (Number.isFinite(ai?.timeoutMs) ? ai.timeoutMs : AI_TIMEOUT_DEFAULT_MS);
const count = (value) => (Number.isFinite(value) ? value : 0);

// 读出响应正文；桩可能只提供 json()
async function readText(response) {
  if (typeof response?.text === 'function') return response.text();
  if (typeof response?.json === 'function') return JSON.stringify(await response.json());
  return '';
}

/**
 * 发一次请求：禁止跟随重定向，超过 timeoutMs 中止。超时覆盖响应正文的读取——读完正文才清计时器。
 * 返回 { status, text } 或 { reason }（timeout / network）。
 */
async function send(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    const text = await readText(response);
    return { status: Number(response.status), text };
  } catch {
    return { reason: controller.signal.aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

const isHttpOk = (outcome) => outcome.status >= 200 && outcome.status < 300;

// 「模型可用」：已启用、模型名非空、服务地址合法、Key 绑定到该地址。返回不满足时的固定原因，可用时返回 ''。
export function modelUnavailableReason(ai) {
  if (!ai || ai.mode !== 'llm') return 'disabled';
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(ai.baseUrl);
  } catch {
    return 'invalid-config';
  }
  if (typeof ai.model !== 'string' || !ai.model.trim()) return 'invalid-config';
  if (!ai.apiKey || ai.apiKeyBaseUrl !== baseUrl) return 'no-key';
  return '';
}

function completionLimits(baseUrl, model, temperature, maxTokens) {
  // Kimi K3.1 Pro 官方接口固定采样温度，使用 max_completion_tokens 控制长度。
  if ((baseUrl === 'https://api.moonshot.cn/v1' || baseUrl === 'https://api.moonshot.ai/v1')
    && (model === 'kimi-k3.1-pro' || model === 'kimi-k3.1-pro-highspeed')) {
    return { max_completion_tokens: maxTokens };
  }
  return { temperature, max_tokens: maxTokens };
}

function echoesKey(key, body, content) {
  if (key.length >= 8) return body.includes(key) || content.includes(key);
  // 短占位值容易与普通内容重合，只识别单独回显或明确的 Bearer 凭据。
  return content.trim() === key
    || [...body.matchAll(/\bBearer[ \t]+([^\s"'\\]+)/gi)].some((match) => match[1] === key);
}

/**
 * 请求一次总结。system 是系统提示，payload 是 buildDailyInput / buildWeeklyInput 的 payload。
 * 成功返回 { ok: true, raw, usage }，raw 是模型消息文本；失败返回 { ok: false, reason }，reason 取
 * disabled / no-key / invalid-config / network / timeout / http-<状态码> / bad-output。
 * 服务端不支持 response_format（HTTP 400 且报文提到它）时，在同一地址去掉该字段重试一次。
 */
export async function requestSummary(ai, system, payload, fetchImpl) {
  const reason = modelUnavailableReason(ai);
  if (reason) return { ok: false, reason };
  const baseUrl = normalizeBaseUrl(ai.baseUrl);
  const url = `${baseUrl}/chat/completions`;
  const model = ai.model.trim();
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
  };
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify(payload) },
  ];
  const body = { model, ...completionLimits(baseUrl, model, 0.2, 2000), messages };
  const post = (data) => send(fetchImpl, url, { ...init, body: JSON.stringify(data) }, timeoutOf(ai));

  let outcome = await post({ ...body, response_format: { type: 'json_object' } });
  if (outcome.status === 400 && /response_format/.test(outcome.text)) outcome = await post(body);

  if (outcome.reason) return { ok: false, reason: outcome.reason };
  if (!isHttpOk(outcome)) return { ok: false, reason: `http-${outcome.status}` };
  let parsed;
  try {
    parsed = JSON.parse(outcome.text);
  } catch {
    return { ok: false, reason: 'bad-output' };
  }
  const content = parsed?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim() || echoesKey(ai.apiKey, outcome.text, content)) return { ok: false, reason: 'bad-output' };
  return {
    ok: true,
    raw: content,
    usage: { promptTokens: count(parsed?.usage?.prompt_tokens), completionTokens: count(parsed?.usage?.completion_tokens) },
  };
}

/**
 * 测试连接：向通过校验的地址发一次固定短提示，返回 { ok, latencyMs, reason? }。未启用模型时也可以测试。
 * Key 用本次表单输入的；只有省略 Key 且地址与已保存的绑定完全一致时才用已存的值。不保存任何凭据，
 * 不返回模型回复。
 */
export async function testConnection(savedAi, form, fetchImpl) {
  const started = Date.now();
  // 校验失败时没有发请求，延迟固定为 0；发过请求才按实际耗时计
  const reject = (reason, latencyMs = 0) => ({ ok: false, latencyMs, reason });
  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(form?.baseUrl);
  } catch {
    return reject('invalid-config');
  }
  const model = typeof form?.model === 'string' ? form.model.trim() : '';
  if (!model) return reject('invalid-config');
  const hasApiKeyField = form && Object.prototype.hasOwnProperty.call(form, 'apiKey') && form.apiKey !== undefined;
  const typedKey = typeof form?.apiKey === 'string' ? form.apiKey.trim() : '';
  const boundKey = !hasApiKeyField && savedAi?.apiKey && savedAi.apiKeyBaseUrl === baseUrl ? savedAi.apiKey : '';
  const apiKey = typedKey || boundKey;
  if (!apiKey) return reject('no-key');

  const outcome = await send(fetchImpl, `${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, ...completionLimits(baseUrl, model, 0, 16), messages: [{ role: 'user', content: TEST_PROMPT }] }),
  }, timeoutOf(savedAi));
  if (outcome.reason) return reject(outcome.reason, Date.now() - started);
  if (!isHttpOk(outcome)) return reject(`http-${outcome.status}`, Date.now() - started);
  return { ok: true, latencyMs: Date.now() - started };
}
