/**
 * fab-ui.js — 悬浮圆钮 + 页内浮窗面板（ISOLATED world）
 *
 * 面板轻量化（v1.8.1）：
 *  - 浮层 overlay（position:fixed）：打开时网页宽度、滚动条、布局全不变，不触发 reflow
 *  - 默认无遮罩：可以一边播放一边挑清晰度，不压暗页面、不吞页面点击
 *  - 左缘 7px 热区可拖拽调宽（300–760px），宽度写 storage，下次沿用
 *  - 三态：关闭 / 贴边（露 8px，hover 自动展开）/ 打开
 *  - 紧凑模式：只留嗅探列表，隐藏批量采集与说明区
 *  - 圆钮角标：不打开面板也能看到当前页抓到几条
 *  - 打开面板时圆钮自动让位到面板左侧，永不压住内容
 *  - 关闭通道：圆钮二次点击 / Esc / Alt+S / iframe 内关闭按钮 / 贴边隐藏
 */
(() => {
  if (window.__omniFabInjected) return;
  window.__omniFabInjected = true;

  const DEFAULT_W = 420;
  const MIN_W = 300;
  const MAX_W = 760;
  const FAB_SIZE = 42;
  const EDGE = 16;
  const Z_FAB = 2147483647;
  const Z_POPUP = 2147483640;

  const ICON_LINK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

  let fabHost = null;
  let fabBtn = null;
  let badgeEl = null;
  let popupHost = null;
  let popupWrap = null;
  let popupIframe = null;
  let gripEl = null;
  let isOpen = false;
  let compact = false;
  let peek = false;
  let width = DEFAULT_W;
  let pos = null;
  let saveTimer = null;

  const mountRoot = () => document.body || document.documentElement;

  function currentWidth() {
    return Math.min(Math.max(MIN_W, MAX_W), Math.max(MIN_W, Math.min(window.innerWidth - 24, width)));
  }
  function clampW(w) {
    return Math.min(MAX_W, Math.max(MIN_W, Math.round(Number(w) || DEFAULT_W)));
  }

  function defaultPos() {
    return {
      left: Math.max(EDGE, window.innerWidth - FAB_SIZE - EDGE),
      top: Math.max(EDGE, window.innerHeight - FAB_SIZE - EDGE)
    };
  }

  function clampPos(p) {
    const maxL = Math.max(0, window.innerWidth - FAB_SIZE);
    const maxT = Math.max(0, window.innerHeight - FAB_SIZE);
    return {
      left: Math.min(Math.max(0, p.left), maxL),
      top: Math.min(Math.max(0, p.top), maxT)
    };
  }

  function applyPos() {
    if (!fabBtn) return;
    const p = clampPos(pos || defaultPos());
    fabBtn.style.left = p.left + 'px';
    fabBtn.style.top = p.top + 'px';
  }

  // 打开面板时，若圆钮落在面板覆盖区，临时让位到面板左侧（不改用户保存的位置）
  function positionFabForOpen() {
    if (!fabBtn) return;
    const p = clampPos(pos || defaultPos());
    const panelLeft = window.innerWidth - currentWidth();
    if (p.left + FAB_SIZE > panelLeft) {
      fabBtn.style.left = Math.max(EDGE, panelLeft - FAB_SIZE - 8) + 'px';
      fabBtn.style.top = Math.max(EDGE, p.top) + 'px';
    } else {
      applyPos();
    }
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        chrome.storage.local.set({
          fabPos: pos,
          panelWidth: width,
          panelCompact: compact,
          panelPeek: peek
        });
      } catch (e) {}
    }, 240);
  }

  // ---- 悬浮圆钮（可拖拽 + 角标） ----
  function ensureFab() {
    if (fabHost) return;
    fabHost = document.createElement('div');
    fabHost.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:' + Z_FAB + ';';
    const shadow = fabHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .fab {
        position: fixed;
        width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
        border-radius: 50%; border: none; padding: 0;
        cursor: grab; touch-action: none; user-select: none;
        display: flex; align-items: center; justify-content: center;
        background: linear-gradient(135deg, #6366f1, #06b6d4);
        color: #fff;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
        transition: box-shadow 0.15s, opacity 0.15s, left 0.18s ease-out, top 0.18s ease-out;
        opacity: 0.95;
        overflow: visible;
      }
      .fab:hover { box-shadow: 0 6px 22px rgba(99, 102, 241, 0.7); opacity: 1; }
      .fab.dragging { cursor: grabbing; transition: none; }
      .fab svg { width: 20px; height: 20px; pointer-events: none; }
      .badge {
        position: absolute; top: -4px; right: -4px;
        min-width: 17px; height: 17px; padding: 0 4px;
        border-radius: 9px; background: #ef4444; color: #fff;
        font: 700 10px/17px -apple-system, "Segoe UI", sans-serif;
        text-align: center; pointer-events: none;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
      }
      .badge[hidden] { display: none; }
    `;
    fabBtn = document.createElement('button');
    fabBtn.className = 'fab';
    fabBtn.title = 'OmniSnag（点击打开浮窗 / 可拖拽移动 / Alt+S）';
    fabBtn.innerHTML = ICON_LINK;
    badgeEl = document.createElement('span');
    badgeEl.className = 'badge';
    badgeEl.hidden = true;
    fabBtn.appendChild(badgeEl);
    attachDragAndClick(fabBtn);
    shadow.appendChild(style);
    shadow.appendChild(fabBtn);
    applyPos();
    mountRoot().appendChild(fabHost);
    window.addEventListener('resize', () => { applyPos(); applyWidth(); });
    requestAnimationFrame(applyPos);
  }

  function setBadge(n) {
    if (!badgeEl) return;
    const v = Number(n) || 0;
    if (v <= 0) { badgeEl.hidden = true; return; }
    badgeEl.hidden = false;
    badgeEl.textContent = v > 99 ? '99+' : String(v);
  }

  function attachDragAndClick(btn) {
    let dragging = false;
    let moved = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      moved = false;
      const p = clampPos(pos || defaultPos());
      startLeft = p.left; startTop = p.top;
      startX = e.clientX; startY = e.clientY;
      btn.classList.add('dragging');
      try { btn.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });

    btn.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      moved = true;
      pos = clampPos({ left: startLeft + dx, top: startTop + dy });
      btn.style.left = pos.left + 'px';
      btn.style.top = pos.top + 'px';
    });

    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      btn.classList.remove('dragging');
      try { btn.releasePointerCapture(e.pointerId); } catch (err) {}
      if (moved) scheduleSave();
      else toggle();
    };
    btn.addEventListener('pointerup', finish);
    btn.addEventListener('pointercancel', () => { dragging = false; btn.classList.remove('dragging'); });
  }

  // ---- 浮窗面板（iframe 承载扩展面板页） ----
  function ensurePopup() {
    if (popupHost) return;
    popupHost = document.createElement('div');
    popupHost.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:' + Z_POPUP + ';';
    const shadow = popupHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .wrap {
        position: fixed; top: 0; right: 0;
        height: 100vh; width: ${DEFAULT_W}px;
        background: #0b1120;
        border-left: 1px solid rgba(99, 102, 241, 0.35);
        box-shadow: -12px 0 40px rgba(0, 0, 0, 0.45);
        transform: translateX(105%);
        transition: transform 0.2s ease-out, width 0.12s ease-out, height 0.18s ease-out;
        pointer-events: none;
        display: flex;
      }
      .wrap.open { transform: translateX(0); pointer-events: auto; }
      /* 贴边：只露 8px，hover 自动展开，随时能收走又随时能拿回来 */
      .wrap.peek {
        transform: translateX(calc(100% - 8px));
        pointer-events: auto;
        transition: transform 0.22s ease-out;
      }
      .wrap.peek:hover { transform: translateX(0); }
      .wrap.peek::before {
        content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 8px;
        background: linear-gradient(180deg, #6366f1, #06b6d4); opacity: 0.9;
      }
      .wrap.compact { height: min(66vh, 640px); }
      iframe { width: 100%; height: 100%; border: none; display: block; background: #0b1120; }
      .grip {
        position: absolute; left: 0; top: 0; bottom: 0; width: 7px;
        cursor: col-resize; z-index: 5; touch-action: none;
        background: transparent;
      }
      .grip:hover, .grip.active { background: rgba(99, 102, 241, 0.55); }
    `;
    popupWrap = document.createElement('div');
    popupWrap.className = 'wrap';
    popupIframe = document.createElement('iframe');
    popupIframe.src = chrome.runtime.getURL('sidepanel/index.html');
    popupIframe.allow = 'clipboard-write';
    popupIframe.setAttribute('title', 'OmniSnag 面板');
    gripEl = document.createElement('div');
    gripEl.className = 'grip';
    gripEl.title = '拖动调整面板宽度';
    attachResize();
    popupIframe.addEventListener('load', () => {
      postToPanel({ __omniSnag: 'compact', on: compact });
    });
    popupWrap.appendChild(popupIframe);
    popupWrap.appendChild(gripEl);
    shadow.appendChild(style);
    shadow.appendChild(popupWrap);
    mountRoot().appendChild(popupHost);
    applyWidth();
  }

  function applyWidth() {
    if (!popupWrap) return;
    popupWrap.style.width = currentWidth() + 'px';
  }

  function attachResize() {
    let resizing = false;
    let startX = 0;
    let startW = 0;
    const move = (e) => {
      if (!resizing) return;
      width = clampW(startW + (startX - e.clientX));
      applyWidth();
      if (isOpen) positionFabForOpen();
    };
    const up = (e) => {
      if (!resizing) return;
      resizing = false;
      gripEl.classList.remove('active');
      try { gripEl.releasePointerCapture(e.pointerId); } catch (err) {}
      gripEl.removeEventListener('pointermove', move);
      gripEl.removeEventListener('pointerup', up);
      gripEl.removeEventListener('pointercancel', up);
      scheduleSave();
    };
    gripEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      resizing = true;
      startX = e.clientX;
      startW = currentWidth();
      gripEl.classList.add('active');
      try { gripEl.setPointerCapture(e.pointerId); } catch (err) {}
      gripEl.addEventListener('pointermove', move);
      gripEl.addEventListener('pointerup', up);
      gripEl.addEventListener('pointercancel', up);
    });
  }

  function postToPanel(payload) {
    try {
      if (popupIframe && popupIframe.contentWindow) {
        popupIframe.contentWindow.postMessage(payload, '*');
      }
    } catch (e) {}
  }

  function syncCompactClass() {
    if (!popupWrap) return;
    popupWrap.classList.toggle('compact', compact);
    postToPanel({ __omniSnag: 'compact', on: compact });
  }

  function updateFabIcon() {
    if (!fabBtn) return;
    fabBtn.innerHTML = isOpen ? ICON_CLOSE : ICON_LINK;
    if (badgeEl) fabBtn.appendChild(badgeEl);
    fabBtn.title = isOpen
      ? '关闭 OmniSnag 浮窗（Esc）'
      : 'OmniSnag（点击打开浮窗 / 可拖拽移动 / Alt+S）';
  }

  function toggle(force) {
    const wantOpen = typeof force === 'boolean' ? force : !isOpen;
    if (wantOpen) {
      ensureFab();
      ensurePopup();
      popupWrap.classList.remove('peek');
      requestAnimationFrame(() => {
        popupWrap.classList.add('open');
        applyWidth();
        positionFabForOpen();
        // 每次打开都同步一次形态：面板内部可能因刷新/重建错过首条消息
        postToPanel({ __omniSnag: 'compact', on: compact });
      });
      isOpen = true;
    } else {
      // 从未打开过面板就收到关闭指令时 popupWrap 还不存在，必须挡一下
      if (popupWrap) {
        popupWrap.classList.remove('open');
        if (peek) popupWrap.classList.add('peek');
        else popupWrap.classList.remove('peek');
      }
      isOpen = false;
      applyPos();
    }
    updateFabIcon();
  }

  // 关闭通道 1：iframe 内「关闭返回」按钮 / 紧凑模式切换
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.__omniSnag === 'closePopup') toggle(false);
    else if (d.__omniSnag === 'openPopup') toggle(true);
    else if (d.__omniSnag === 'toggleCompact') { compact = !compact; syncCompactClass(); scheduleSave(); }
    else if (d.__omniSnag === 'setCompact') { compact = !!d.on; syncCompactClass(); scheduleSave(); }
    else if (d.__omniSnag === 'count') setBadge(d.n);
    else if (d.__omniSnag === 'setPeek') { peek = !!d.on; if (!isOpen) toggle(false); scheduleSave(); }
  });

  // 关闭通道 2：Esc 收起面板；Alt+S 切换面板
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) { toggle(false); return; }
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 's' || e.key === 'S')) {
      const t = e.target;
      const tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      e.preventDefault();
      toggle();
    }
  }, true);

  // 关闭通道 3：工具栏图标 / 后台指令
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'TOGGLE_OVERLAY_PANEL') {
      toggle(typeof msg.open === 'boolean' ? msg.open : undefined);
      sendResponse({ ok: true, open: isOpen });
    } else if (msg.type === 'CLOSE_OVERLAY_PANEL') {
      toggle(false);
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_POPUP_STATE') {
      sendResponse({ ok: true, open: isOpen, compact: compact, width: currentWidth() });
    }
    return false;
  });

  // 关闭通道 4：点圆钮（见 attachDragAndClick）

  // ---- 状态恢复 ----
  function restore() {
    try {
      chrome.storage.local.get(['fabPos', 'panelWidth', 'panelCompact', 'panelPeek'], (res) => {
        if (!res) return;
        if (res.fabPos && typeof res.fabPos.left === 'number') { pos = res.fabPos; applyPos(); }
        if (typeof res.panelWidth === 'number') { width = clampW(res.panelWidth); applyWidth(); }
        compact = !!res.panelCompact;
        peek = !!res.panelPeek;
        if (popupWrap) syncCompactClass();
        if (peek && !isOpen) { ensurePopup(); popupWrap.classList.add('peek'); }
      });
    } catch (e) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { ensureFab(); restore(); });
  } else {
    ensureFab();
    restore();
  }
})();
