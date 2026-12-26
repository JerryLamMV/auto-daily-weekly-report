import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// preload 的白名单、主进程的处理器和广播、渲染层的调用与监听必须对得上。
// 这里都是静态文本对照：preload 无法在 Node 里执行，漏掉一个通道只会在真实窗口里静默失效。

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const rendererFiles = ['app.js', 'capture.js', 'views.js', 'util.js'].map((name) => `src/renderer/${name}`);

function whitelists() {
  const source = read('src/preload/preload.cjs');
  const list = (name) => {
    const match = source.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
    assert.ok(match, `preload 里找不到 ${name}`);
    return new Set([...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]));
  };
  return { invoke: list('INVOKE'), on: list('ON') };
}

const collect = (files, pattern) => new Set(files.flatMap((file) => [...read(file).matchAll(pattern)].map((match) => match[1])));
const missing = (needed, allowed) => [...needed].filter((channel) => !allowed.has(channel));

test('invoke 白名单 = 主进程登记的处理器 ⊇ 渲染层的调用', () => {
  const { invoke } = whitelists();
  const handlers = collect(['src/main/ipc.js'], /\bhandle\('(adw:[a-z0-9:-]+)'/g);
  assert.deepEqual(missing(handlers, invoke), [], '有处理器不在 preload 的 invoke 白名单里');
  assert.deepEqual(missing(invoke, handlers), [], 'invoke 白名单里有通道没有处理器');
  const called = collect(rendererFiles, /\binvoke\('(adw:[a-z0-9:-]+)'/g);
  assert.deepEqual(missing(called, invoke), [], '渲染层调用了白名单之外的通道');
});

test('事件白名单 = 主进程发出的通道 ⊇ 渲染层的监听', () => {
  const { on } = whitelists();
  const sent = collect(['src/main/ipc.js', 'src/main/main.js'], /\b(?:send|broadcast)\('(adw:[a-z0-9:-]+)'/g);
  assert.deepEqual(missing(sent, on), [], '主进程发出的通道不在 preload 的事件白名单里');
  assert.deepEqual(missing(on, sent), [], '事件白名单里有通道主进程从不发送');
  const heard = collect(rendererFiles, /\bon\('(adw:[a-z0-9:-]+)'/g);
  assert.deepEqual(missing(heard, on), [], '渲染层监听了白名单之外的事件');
});

test('补记小窗只调用补记通道：渲染层与主进程的限制一致', () => {
  assert.deepEqual([...collect(['src/renderer/capture.js'], /\binvoke\('(adw:[a-z0-9:-]+)'/g)].sort(), ['adw:capture:add', 'adw:capture:options']);
  const source = read('src/main/ipc.js');
  const match = source.match(/const CAPTURE_CHANNELS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(match);
  assert.deepEqual([...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]).sort(), ['adw:capture:add', 'adw:capture:options']);
});
