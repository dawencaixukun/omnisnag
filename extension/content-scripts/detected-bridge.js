/**
 * detected-bridge.js — MAIN world Hook 与后台之间的桥接（ISOLATED world）
 *
 * 为什么需要它：main-world-hook.js 运行在页面的 MAIN world，拿不到 chrome.runtime，
 * 只能通过 DOM CustomEvent('__OMNI_SNAG_DETECTED__') 广播嗅探结果。
 * 本脚本在 ISOLATED world 监听同一事件并转交 service worker。
 *
 * 注意：删除本文件会让「Hook 拦截」这一路彻底失效（只剩 webRequest 单路），
 * 且 service-worker.js 的 MEDIA_DETECTED 分支会变成死代码。
 */
(() => {
  if (window.__OMNI_SNAG_BRIDGE__) return;
  window.__OMNI_SNAG_BRIDGE__ = true;

  window.addEventListener('__OMNI_SNAG_DETECTED__', (event) => {
    const detail = event && event.detail;
    if (!detail || typeof detail.url !== 'string' || !detail.url) return;
    try {
      chrome.runtime.sendMessage({
        type: 'MEDIA_DETECTED',
        data: {
          url: detail.url,
          method: detail.method || 'GET',
          initiator: detail.initiator || 'hook',
          headers: detail.headers || {},
          pageTitle: detail.pageTitle || '',
          pageUrl: detail.pageUrl || location.href
        }
      }, () => void chrome.runtime.lastError);
    } catch (e) {
      // 扩展被重载后旧页面里的 content script 会失去上下文，忽略即可
    }
  }, true);
})();
