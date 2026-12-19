// 预加载脚本：只暴露白名单前缀的 IPC 调用与事件订阅，渲染进程不直接接触 Node。
const { contextBridge, ipcRenderer } = require('electron');

function isAllowed(channel) {
  return typeof channel === 'string' && channel.startsWith('adw:');
}

contextBridge.exposeInMainWorld('adw', {
  invoke(channel, payload) {
    if (!isAllowed(channel)) return Promise.reject(new Error(`不允许的通道：${channel}`));
    return ipcRenderer.invoke(channel, payload);
  },
  on(channel, callback) {
    if (!isAllowed(channel) || typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
