/**
 * fab-ui.js — 悬浮圆钮 + 页内浮窗面板（ISOLATED world）
 *
 * 页内浮窗（v1.8.2：跟随圆钮定位）：
 *  - 浮层 overlay（position:fixed）：打开时网页宽度、滚动条、布局全不变，不触发 reflow
 *  - 默认无遮罩：可以一边播放一边挑清晰度，不压暗页面、不吞页面点击
 *  - 左缘 7px 热区可拖拽调宽（300–760px），宽度写 storage，下次沿用
 *  - 三态：关闭 / 贴边（露 8px，hover 自动展开）/ 打开
 *  - 打开位置跟随圆钮：右 → 左 → 下 → 上择优，间距 10px，四周留白 12px，绝不飘到屏幕另一端
 *  - 紧凑模式：只留嗅探列表，隐藏批量采集与说明区
 *  - 圆钮角标：不打开面板也能看到当前页抓到几条
 *  - 面板不再贴死右边：以圆钮为锚点在旁边展开（右侧→左侧→下方→上方），
 *    哪边放得下就往哪边长；四周都不够时选空间最大的一边并夹进视口，
 *    与圆钮始终只隔 GAP，圆钮原地不动兼作关闭按钮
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
  const GAP = 10;        // 面板与圆钮之间的呼吸距离
  const MARGIN = 12;     // 面板与视口边缘的最小留白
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
  let lastPlacementSide = null;   // 上次自动择优的展开方向（右/左/下/上）
  let dragLockSide = null;        // 拖动圆钮期间锁定方向，面板不跳边
  let panelPos = null;            // 用户手动拖动后的面板位置（null = 跟随圆钮自动摆放）
  let panelDragOrigin = null;     // 面板拖动起点 { panelLeft, panelTop, fabLeft, fabTop }
  let panelDragLast = { dx: 0, dy: 0 }; // 面板拖动最近一次位移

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

  // 拖动预览统一走合成层 transform：不触发每帧布局，圆钮与面板用同一位移完全同步
  function setFabVisualOffset(dx, dy) {
    if (!fabBtn) return;
    fabBtn.style.transform = (dx || dy) ? `translate3d(${dx}px, ${dy}px, 0)` : '';
  }
  function setPanelVisualOffset(dx, dy) {
    if (!popupWrap) return;
    popupWrap.style.transform = (dx || dy) ? `translate3d(${dx}px, ${dy}px, 0)` : '';
  }

  function fabRect() {
    const p = clampPos(pos || defaultPos());
    return { left: p.left, top: p.top, right: p.left + FAB_SIZE, bottom: p.top + FAB_SIZE };
  }

  // 面板尺寸：宽度沿用用户拖拽结果，高度按视口给足但不铺满，四周留 MARGIN
  function panelMetrics() {
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    const w = Math.min(currentWidth(), Math.max(MIN_W, iw - MARGIN * 2));
    const want = compact ? Math.min(ih * 0.56, 520) : Math.min(ih * 0.72, 660);
    const h = Math.min(want, Math.max(240, ih - MARGIN * 2));
    return { w: w, h: h };
  }

  function clampPanelPos(left, top, w, h) {
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    return {
      left: Math.min(Math.max(MARGIN, left), Math.max(MARGIN, iw - MARGIN - w)),
      top: Math.min(Math.max(MARGIN, top), Math.max(MARGIN, ih - MARGIN - h))
    };
  }

  function applyPopupBox(left, top, m, side) {
    const iw = window.innerWidth;
    popupWrap.style.width = m.w + 'px';
    popupWrap.style.height = m.h + 'px';
    popupWrap.style.left = left + 'px';
    popupWrap.style.top = top + 'px';
    // 展开动画从贴近圆钮的那个角开始，视觉上像从按钮里长出来
    const originX = side === 'left' ? 'right' : side === 'right' ? 'left' : 'center';
    const originY = side === 'top' ? 'bottom' : side === 'bottom' ? 'top' : 'center';
    popupWrap.style.transformOrigin = originX + ' ' + originY;
    // 贴边收起时朝离视口更近的一侧缩，只露 8px
    const slideRight = left + m.w / 2 > iw / 2;
    popupWrap.style.setProperty('--peek-x', slideRight ? 'calc(100% - 8px)' : 'calc(-100% + 8px)');
    popupWrap.classList.toggle('peek-left', !slideRight);
  }

  // 以圆钮为锚点：优先右侧 → 左侧 → 下方 → 上方，哪边放得下整块就放哪边；
  // 都放不下时选空间最大的一边，再把面板夹进视口，保证整块可见。
  // 无论怎么夹，都紧贴圆钮（间隔 GAP），不会飘到屏幕另一头。
  function placePopup(preferSide) {
    if (!popupWrap) return null;
    const m = panelMetrics();
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    // 用户手动拖过面板：按手动位置摆放，只做视口夹取，圆钮移动不再抢回位置
    if (panelPos) {
      const p = clampPanelPos(panelPos.left, panelPos.top, m.w, m.h);
      panelPos = p;
      const side = lastPlacementSide || 'right';
      applyPopupBox(p.left, p.top, m, side);
      return side;
    }
    const f = fabRect();
    const space = {
      right: iw - MARGIN - (f.right + GAP),
      left: (f.left - GAP) - MARGIN,
      bottom: ih - MARGIN - (f.bottom + GAP),
      top: (f.top - GAP) - MARGIN
    };
    let side;
    // 拖动圆钮时锁定当前方向：面板只随圆钮平移，不会在右侧/左侧之间来回跳
    if (preferSide && Object.prototype.hasOwnProperty.call(space, preferSide)) side = preferSide;
    else if (space.right >= m.w) side = 'right';
    else if (space.left >= m.w) side = 'left';
    else if (space.bottom >= m.h) side = 'bottom';
    else if (space.top >= m.h) side = 'top';
    else side = Object.keys(space).sort((a, b) => space[b] - space[a])[0];
    lastPlacementSide = side;

    let left = side === 'right' ? f.right + GAP
      : side === 'left' ? f.left - GAP - m.w
      : f.left;
    let top = side === 'bottom' ? f.bottom + GAP
      : side === 'top' ? f.top - GAP - m.h
      : f.top;

    left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, iw - MARGIN - m.w));
    top = Math.min(Math.max(MARGIN, top), Math.max(MARGIN, ih - MARGIN - m.h));

    applyPopupBox(left, top, m, side);
    return side;
  }

  // ---- 面板拖动：按住 iframe 顶部标题栏移动整组（面板 + 圆钮一起走） ----
  function startPanelDrag() {
    if (!popupWrap) return;
    const r = popupWrap.getBoundingClientRect();
    const f = clampPos(pos || defaultPos());
    panelDragOrigin = { panelLeft: r.left, panelTop: r.top, fabLeft: f.left, fabTop: f.top };
    panelDragLast = { dx: 0, dy: 0 };
    popupWrap.classList.add('dragging');
    if (fabBtn) fabBtn.classList.add('dragging');
  }

  function movePanelDrag(dx, dy) {
    if (!popupWrap || !panelDragOrigin) return;
    const ox = Number(dx) || 0;
    const oy = Number(dy) || 0;
    panelDragLast = { dx: ox, dy: oy };
    setPanelVisualOffset(ox, oy);
    setFabVisualOffset(ox, oy);
  }

  function endPanelDrag() {
    if (!popupWrap || !panelDragOrigin) return;
    const origin = panelDragOrigin;
    const delta = panelDragLast;
    panelDragOrigin = null;
    panelDragLast = { dx: 0, dy: 0 };
    const m = panelMetrics();
    // 面板与圆钮保持相对位置整体平移
    const p = clampPanelPos(origin.panelLeft + delta.dx, origin.panelTop + delta.dy, m.w, m.h);
    panelPos = { left: p.left, top: p.top };
    pos = clampPos({ left: origin.fabLeft + delta.dx, top: origin.fabTop + delta.dy });
    // 先落最终 left/top（dragging 类仍禁用过渡），再清掉位移预览
    applyPos();
    placePopup();
    popupWrap.style.transform = '';
    if (fabBtn) fabBtn.style.transform = '';
    popupWrap.classList.remove('dragging');
    if (fabBtn) fabBtn.classList.remove('dragging');
    scheduleSave();
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        chrome.storage.local.set({
          fabPos: pos,
          panelWidth: width,
          panelCompact: compact,
          panelPeek: peek,
          panelPos: panelPos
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
        will-change: transform;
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
    window.addEventListener('resize', () => { applyPos(); placePopup(); });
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
    let dragStartPanelPos = null;
    let lastDx = 0, lastDy = 0;

    const clearVisual = () => {
      btn.style.transform = '';
      if (popupWrap) {
        popupWrap.style.transform = '';
        popupWrap.classList.remove('dragging');
      }
      btn.classList.remove('dragging');
      dragLockSide = null;
      dragStartPanelPos = null;
      lastDx = 0; lastDy = 0;
    };

    const commitDrag = () => {
      // 落最终 left/top（dragging 类仍禁用过渡），再清掉位移预览
      pos = clampPos({ left: startLeft + lastDx, top: startTop + lastDy });
      btn.style.left = pos.left + 'px';
      btn.style.top = pos.top + 'px';
      if (isOpen && popupWrap) {
        if (dragStartPanelPos) {
          panelPos = {
            left: dragStartPanelPos.left + lastDx,
            top: dragStartPanelPos.top + lastDy
          };
        }
        placePopup();
      }
      clearVisual();
      scheduleSave();
    };

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      moved = false;
      lastDx = 0; lastDy = 0;
      const p = clampPos(pos || defaultPos());
      startLeft = p.left; startTop = p.top;
      startX = e.clientX; startY = e.clientY;
      btn.classList.add('dragging');
      // 面板已展开时：锁定方向并禁用过渡，圆钮与面板同一位移一起走
      if (isOpen && popupWrap) {
        dragLockSide = lastPlacementSide || placePopup();
        dragStartPanelPos = panelPos ? { left: panelPos.left, top: panelPos.top } : null;
        popupWrap.classList.add('dragging');
      } else {
        dragLockSide = null;
        dragStartPanelPos = null;
      }
      try { btn.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });

    btn.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      moved = true;
      lastDx = dx; lastDy = dy;
      // 纯位移预览：圆钮与面板同一帧走同一 transform，零布局重算、完全同步
      btn.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      if (isOpen && popupWrap) setPanelVisualOffset(dx, dy);
    });

    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      try { btn.releasePointerCapture(e.pointerId); } catch (err) {}
      if (!moved) {
        clearVisual();
        toggle();
        return;
      }
      commitDrag();
    };
    btn.addEventListener('pointerup', finish);
    btn.addEventListener('pointercancel', (e) => {
      if (!dragging) return;
      dragging = false;
      try { btn.releasePointerCapture(e.pointerId); } catch (err) {}
      if (!moved) { clearVisual(); return; }
      commitDrag();
    });
  }

  // ---- 浮窗面板（iframe 承载扩展面板页） ----
  function ensurePopup() {
    if (popupHost) return;
    popupHost = document.createElement('div');
    popupHost.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:' + Z_POPUP + ';';
    const shadow = popupHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      /* 浮层卡片：位置与尺寸由 JS 按圆钮和视口算好，不再贴右边固定 */
      .wrap {
        position: fixed; top: 0; left: 0;
        width: ${DEFAULT_W}px; height: 620px;
        background: #0b1120;
        border: 1px solid rgba(99, 102, 241, 0.35);
        border-radius: 14px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.5);
        transform: scale(0.94);
        opacity: 0;
        transform-origin: left top;   /* JS 按圆钮相对方向改写 */
        transition: transform 0.18s ease-out, opacity 0.16s ease-out,
                    width 0.12s ease-out, height 0.12s ease-out,
                    left 0.18s ease-out, top 0.18s ease-out;
        pointer-events: none;
        display: flex;
        overflow: hidden;
        will-change: transform;
      }
      .wrap.open { transform: none; opacity: 1; pointer-events: auto; }
      /* 跟随圆钮拖动中：禁用过渡，逐帧同步不拖尾 */
      .wrap.dragging { transition: none; }
      /* 贴边收起：朝离视口更近的一侧缩，只露 8px，hover 自动展开 */
      .wrap.peek {
        transform: translateX(var(--peek-x, calc(100% - 8px)));
        opacity: 0.97;
        pointer-events: auto;
        transition: transform 0.22s ease-out, opacity 0.2s ease-out;
      }
      .wrap.peek:hover { transform: none; opacity: 1; }
      .wrap.peek::before {
        content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 8px;
        background: linear-gradient(180deg, #6366f1, #06b6d4); opacity: 0.9;
        z-index: 6;
      }
      .wrap.peek.peek-left::before { left: auto; right: 0; }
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
    placePopup();
  }

  function attachResize() {
    let resizing = false;
    let startX = 0;
    let startW = 0;
    const move = (e) => {
      if (!resizing) return;
      width = clampW(startW + (startX - e.clientX));
      placePopup();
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
    placePopup();   // 紧凑/完整两态高度不同，重新算一次位置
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
      placePopup();   // 先落位再展开，动画从圆钮那一侧开始
      requestAnimationFrame(() => {
        popupWrap.classList.add('open');
        placePopup();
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
    else if (d.__omniSnag === 'panelDragStart') startPanelDrag();
    else if (d.__omniSnag === 'panelDragMove') movePanelDrag(d.dx, d.dy);
    else if (d.__omniSnag === 'panelDragEnd') endPanelDrag();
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
      chrome.storage.local.get(['fabPos', 'panelWidth', 'panelCompact', 'panelPeek', 'panelPos'], (res) => {
        if (!res) return;
        if (res.fabPos && typeof res.fabPos.left === 'number') { pos = res.fabPos; applyPos(); }
        if (typeof res.panelWidth === 'number') { width = clampW(res.panelWidth); applyWidth(); }
        if (res.panelPos && typeof res.panelPos.left === 'number' && typeof res.panelPos.top === 'number') {
          panelPos = { left: res.panelPos.left, top: res.panelPos.top };
        }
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
