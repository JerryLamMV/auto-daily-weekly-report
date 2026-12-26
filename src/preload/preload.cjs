// 预加载脚本：只暴露白名单内的 IPC 调用与事件订阅，渲染进程不直接接触 Node。
const { contextBridge, ipcRenderer } = require('electron');

// 主进程 registerIpc 登记的通道，渲染层只能调用这张表里的
const INVOKE = new Set([
  'adw:bootstrap',
  'adw:review:draft',
  'adw:review:confirm',
  'adw:task:add',
  'adw:task:update',
  'adw:task:delete',
  'adw:capture:options',
  'adw:capture:add',
  'adw:capture:open',
  'adw:tracker:set-paused',
  'adw:app:open-data-dir',
  'adw:settings:update',
  'adw:repo:pick',
  'adw:ai:test',
  'adw:clipboard:write',
  'adw:report:regenerate',
  'adw:report:export',
  'adw:report-draft:get',
  'adw:report-draft:changes',
  'adw:report-draft:generate',
  'adw:report-draft:save',
  'adw:report-draft:review',
  'adw:report-draft:copy',
  'adw:report-draft:export',
]);
// 主进程发给渲染层的事件：adw:capture:open 由补记页监听，每次唤出时重置表单
const ON = new Set(['adw:data-changed', 'adw:tracker-changed', 'adw:report-progress', 'adw:capture:open']);

contextBridge.exposeInMainWorld('adw', {
  invoke(channel, payload) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`不允许的通道：${channel}`));
    return ipcRenderer.invoke(channel, payload);
  },
  on(channel, callback) {
    if (!ON.has(channel) || typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
