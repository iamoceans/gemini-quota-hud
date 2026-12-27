/* ISOLATED-world content script: renders interactive Shadow DOM Quota HUD and syncs with page-bridge. */
(function () {
  'use strict';

  if (window.__geminiQuotaHudMounted) return;
  window.__geminiQuotaHudMounted = true;

  const parser = window.__geminiQuotaParser;
  if (!parser) return;

  const CHANNEL = 'GEMINI_QUOTA_HUD_V1';
  const ORIGIN = window.location.origin;
  const PREFS_KEY = 'gemini_quota_hud_prefs_v1';
  const LEGACY_CACHE_KEY = 'gemini_quota_hud_cache_v1';
  const CACHE_KEY_PREFIX = 'gemini_quota_hud_cache_v2:';

  const DEFAULT_PREFS = {
    visible: true,
    displayMode: 'remaining', // 'remaining' | 'used'
    refreshIntervalSec: 180,
    position: null // { left, top } in px when user drags; null means default bottom-right.
  };

  const REFRESH_INTERVAL_OPTIONS = [
    { value: 0, label: '仅手动/对话后刷新' },
    { value: 60, label: '每 1 分钟刷新' },
    { value: 180, label: '每 3 分钟刷新' },
    { value: 300, label: '每 5 分钟刷新' }
  ];

  const state = {
    prefs: Object.assign({}, DEFAULT_PREFS),
    accountKey: parser.getAccountKey(window.location.pathname),
    accountPrefix: parser.getAccountPrefix(window.location.pathname),
    tier: null,
    buckets: [],
    source: null, // 'graphql' | 'rpc' | 'intercept' | 'usage_page' | 'cache'
    rpcId: null, // 'UsagePageQuery' | 'jSf9Qc' | 'qpEbW' | null
    endpoint: '',
    rawSample: '',
    lastUpdatedAt: 0,
    loading: false,
    errorCode: null,
    errorMessage: '',
    panelOpen: false,
    intervalMenuOpen: false,
    sessionPrompts: 0
  };

  let refreshTimer = null;
  let postGenTimer = null;
  let countdownTimer = null;
  let loadingGuardTimer = null;
  let themeObserver = null;
  let requestSeq = 0;
  let activeRequestId = null;
  let lastPanelSignature = '';
  let contextDead = false;
  const pendingPopupRefreshCallbacks = [];
  const resetRetryState = new Map();

  function isExtensionContextValid() {
    if (contextDead) return false;
    try {
      return typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_err) {
      contextDead = true;
      return false;
    }
  }

  function cleanupRuntime() {
    contextDead = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    if (postGenTimer) {
      clearTimeout(postGenTimer);
      postGenTimer = null;
    }
    clearLoadingGuard();
    if (themeObserver) {
      themeObserver.disconnect();
    }
  }

  function safeStorageGet(keys, cb) {
    if (!isExtensionContextValid()) {
      cleanupRuntime();
      return;
    }
    try {
      chrome.storage.local.get(keys, (res) => {
        if (!isExtensionContextValid()) {
          cleanupRuntime();
          return;
        }
        if (cb) cb(res);
      });
    } catch (_err) {
      cleanupRuntime();
    }
  }

  function safeStorageSet(items, cb) {
    if (!isExtensionContextValid()) {
      cleanupRuntime();
      return;
    }
    try {
      chrome.storage.local.set(items, () => {
        if (!isExtensionContextValid()) {
          cleanupRuntime();
          return;
        }
        if (cb) cb();
      });
    } catch (_err) {
      cleanupRuntime();
    }
  }

  function accountCacheKey(accountKey) {
    return `${CACHE_KEY_PREFIX}${accountKey || '/u/0'}`;
  }

  function isHighPrecisionRpc(rpcId) {
    return rpcId === 'UsagePageQuery' || rpcId === 'jSf9Qc';
  }

  function inferRpcIdFromCache(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (typeof entry.rpcId === 'string' && entry.rpcId) return entry.rpcId;
    if (entry.source === 'graphql') return 'UsagePageQuery';
    return null;
  }

  function buildHudStateSnapshot() {
    return {
      accountKey: state.accountKey,
      accountPrefix: state.accountPrefix,
      tier: state.tier,
      buckets: state.buckets,
      source: state.source,
      rpcId: state.rpcId,
      lastUpdatedAt: state.lastUpdatedAt,
      loading: state.loading,
      errorCode: state.errorCode,
      errorMessage: state.errorMessage,
      sessionPrompts: state.sessionPrompts,
      prefs: state.prefs
    };
  }

  function flushPopupRefreshCallbacks() {
    if (!pendingPopupRefreshCallbacks.length) return;
    const payload = { ok: !state.errorCode, state: buildHudStateSnapshot() };
    const callbacks = pendingPopupRefreshCallbacks.splice(0, pendingPopupRefreshCallbacks.length);
    callbacks.forEach((cb) => {
      try {
        cb(payload);
      } catch (_err) {
        // Popup may have closed before refresh finished.
      }
    });
  }

  // Build Shadow DOM host.
  const host = document.createElement('div');
  host.id = 'gemini-quota-hud-root';
  const shadow = host.attachShadow({ mode: 'open' });

  const linkEl = document.createElement('link');
  linkEl.rel = 'stylesheet';
  linkEl.href = chrome.runtime.getURL('src/hud.css');
  shadow.appendChild(linkEl);

  const anchor = document.createElement('div');
  anchor.className = 'hud-anchor';
  shadow.appendChild(anchor);

  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.setAttribute('aria-label', 'Gemini 账户剩余用量详情');
  anchor.appendChild(panel);

  const intervalMenu = document.createElement('div');
  intervalMenu.className = 'interval-menu';
  intervalMenu.setAttribute('role', 'listbox');
  intervalMenu.setAttribute('aria-label', '自动刷新频率');
  anchor.appendChild(intervalMenu);

  const pill = document.createElement('div');
  pill.className = 'pill';
  pill.setAttribute('role', 'region');
  pill.setAttribute('aria-label', 'Gemini 账户用量悬浮条');
  anchor.appendChild(pill);

  function createSvg(pathD, size) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', pathD);
    svg.appendChild(path);
    return svg;
  }

  function createGripSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 12 16');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'currentColor');
    const coords = [
      [3, 3], [8, 3],
      [3, 8], [8, 8],
      [3, 13], [8, 13]
    ];
    coords.forEach(([cx, cy]) => {
      const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c.setAttribute('cx', String(cx));
      c.setAttribute('cy', String(cy));
      c.setAttribute('r', '1.2');
      svg.appendChild(c);
    });
    return svg;
  }

  const REFRESH_PATH = 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6';
  const CLOSE_PATH = 'M18 6 6 18M6 6l12 12';
  const CHEVRON_DOWN_PATH = 'M6 9l6 6 6-6';
  const CHECK_PATH = 'M20 6 9 17l-5-5';

  function getIntervalLabel(value) {
    const found = REFRESH_INTERVAL_OPTIONS.find((opt) => opt.value === value);
    return found ? found.label : REFRESH_INTERVAL_OPTIONS[0].label;
  }

  function closeIntervalMenu(restoreFocus) {
    if (!state.intervalMenuOpen) return;
    state.intervalMenuOpen = false;
    intervalMenu.classList.remove('open');
    const triggerEl = panel.querySelector('.interval-trigger');
    if (triggerEl) {
      triggerEl.setAttribute('aria-expanded', 'false');
      if (restoreFocus && typeof triggerEl.focus === 'function') {
        triggerEl.focus();
      }
    }
  }

  function positionIntervalMenu() {
    if (!state.intervalMenuOpen || !state.panelOpen || !state.prefs.visible) return;
    const triggerEl = panel.querySelector('.interval-trigger');
    if (!triggerEl) return;
    const MARGIN = 12;
    const GAP = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tRect = triggerEl.getBoundingClientRect();
    const mRect = intervalMenu.getBoundingClientRect();
    const menuW = mRect.width || 164;
    const menuH = mRect.height || 148;

    const spaceBelow = vh - tRect.bottom - MARGIN;
    const spaceAbove = tRect.top - MARGIN;
    let top;
    if (spaceBelow >= menuH + GAP || spaceBelow >= spaceAbove) {
      top = tRect.bottom + GAP;
    } else {
      top = tRect.top - GAP - menuH;
    }
    top = Math.min(Math.max(MARGIN, top), Math.max(MARGIN, vh - menuH - MARGIN));

    // Align menu right edge with trigger right edge and clamp inside viewport.
    let left = tRect.right - menuW;
    left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, vw - menuW - MARGIN));

    intervalMenu.style.left = `${Math.round(left)}px`;
    intervalMenu.style.top = `${Math.round(top)}px`;
  }

  function selectInterval(value) {
    closeIntervalMenu(true);
    updatePrefs({ refreshIntervalSec: value });
    scheduleAutoRefresh();
  }

  function focusSelectedIntervalOption() {
    const selected =
      intervalMenu.querySelector('.interval-option[aria-selected="true"]') ||
      intervalMenu.querySelector('.interval-option');
    if (selected && typeof selected.focus === 'function') {
      selected.focus();
    }
  }

  function renderIntervalMenu() {
    intervalMenu.classList.toggle('open', state.intervalMenuOpen && state.panelOpen && state.prefs.visible);
    if (!state.intervalMenuOpen) return;

    intervalMenu.textContent = '';
    REFRESH_INTERVAL_OPTIONS.forEach((opt) => {
      const isSelected = state.prefs.refreshIntervalSec === opt.value;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'interval-option';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(isSelected));
      item.setAttribute('data-value', String(opt.value));

      const label = document.createElement('span');
      label.textContent = opt.label;
      item.appendChild(label);

      const checkWrap = document.createElement('span');
      checkWrap.className = 'interval-check';
      if (isSelected) {
        checkWrap.appendChild(createSvg(CHECK_PATH, 13));
      }
      item.appendChild(checkWrap);

      item.addEventListener('click', () => selectInterval(opt.value));
      intervalMenu.appendChild(item);
    });
  }

  intervalMenu.addEventListener('keydown', (e) => {
    if (!state.intervalMenuOpen) return;
    const items = Array.from(intervalMenu.querySelectorAll('.interval-option'));
    if (!items.length) return;
    const idx = items.indexOf(shadow.activeElement);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const target = idx >= 0 ? items[idx] : items[0];
      const val = Number(target.getAttribute('data-value')) || 0;
      selectInterval(val);
    } else if (e.key === 'Tab') {
      closeIntervalMenu(false);
    }
  });

  function readOpaqueBgLuminance(el) {
    if (!el) return null;
    try {
      const bg = window.getComputedStyle(el).backgroundColor;
      const match = bg && bg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/);
      if (!match) return null;
      if (match[4] !== undefined && Number(match[4]) === 0) return null;
      return 0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3]);
    } catch (_err) {
      return null;
    }
  }

  function detectDarkTheme() {
    const body = document.body;
    const html = document.documentElement;
    if (body && (body.classList.contains('dark-theme') || body.classList.contains('dark'))) {
      return true;
    }
    if (html && (html.classList.contains('dark-theme') || html.getAttribute('data-theme') === 'dark')) {
      return true;
    }
    const bodyLum = readOpaqueBgLuminance(body);
    if (bodyLum !== null) return bodyLum < 128;
    const htmlLum = readOpaqueBgLuminance(html);
    if (htmlLum !== null) return htmlLum < 128;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function syncTheme() {
    host.setAttribute('data-theme', detectDarkTheme() ? 'dark' : 'light');
  }

  function clampPosition(pos) {
    const pad = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = pill.getBoundingClientRect();
    const pillW = Math.max(rect.width || 200, 120);
    const pillH = Math.max(rect.height || 36, 32);

    const left = Math.min(Math.max(pad, pos.left), Math.max(pad, vw - pillW - pad));
    const top = Math.min(Math.max(pad, pos.top), Math.max(pad, vh - pillH - pad));
    return { left: Math.round(left), top: Math.round(top) };
  }

  function applyAnchorPosition() {
    anchor.classList.toggle('hidden', !state.prefs.visible);
    if (state.prefs.position && typeof state.prefs.position.left === 'number') {
      const clamped = clampPosition(state.prefs.position);
      pill.style.left = `${clamped.left}px`;
      pill.style.top = `${clamped.top}px`;
      pill.style.right = 'auto';
      pill.style.bottom = 'auto';
    } else {
      pill.style.left = 'auto';
      pill.style.top = 'auto';
      pill.style.right = '20px';
      pill.style.bottom = '20px';
    }
    positionPanel();
  }

  function positionPanel() {
    if (!state.panelOpen || !state.prefs.visible) return;
    const MARGIN = 12;
    const GAP = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pillRect = pill.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const panelW = panelRect.width || Math.min(352, vw - MARGIN * 2);
    const panelH = panelRect.height || 340;

    // Open toward whichever vertical direction has more room (prefer upward when near bottom).
    const spaceAbove = pillRect.top - MARGIN;
    const spaceBelow = vh - pillRect.bottom - MARGIN;
    let top;
    if (spaceAbove >= panelH + GAP || spaceAbove >= spaceBelow) {
      top = pillRect.top - GAP - panelH;
    } else {
      top = pillRect.bottom + GAP;
    }
    top = Math.min(Math.max(MARGIN, top), Math.max(MARGIN, vh - panelH - MARGIN));

    // Align right edge when pill is on the right half so panel expands leftward into viewport.
    const pillCenterX = pillRect.left + pillRect.width / 2;
    let left = pillCenterX >= vw / 2 ? pillRect.right - panelW : pillRect.left;
    left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, vw - panelW - MARGIN));

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function getLowestRemainingTone() {
    if (!state.buckets.length) return 'neutral';
    const minRem = state.buckets.reduce(
      (min, b) => Math.min(min, typeof b.percentRemaining === 'number' ? b.percentRemaining : 100),
      100
    );
    return parser.getHealthTone(minRem);
  }

  function formatSyncAge(ts) {
    if (!ts) return '尚未同步';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 10) return '刚刚同步';
    if (diffSec < 60) return `${diffSec} 秒前`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins} 分钟前`;
    const hrs = Math.floor(mins / 60);
    return `${hrs} 小时前`;
  }

  function sourceLabel(src) {
    switch (src) {
      case 'graphql':
        return 'UsagePageQuery (GraphQL)';
      case 'rpc':
        return '主动 RPC (qpEbW / jSf9Qc)';
      case 'intercept':
        return '页面实时监听';
      case 'usage_page':
        return '官方用量页同步';
      case 'cache':
        return '本地缓存';
      default:
        return '无数据';
    }
  }

  function renderPill() {
    pill.textContent = '';

    const grip = document.createElement('span');
    grip.className = 'drag-grip';
    grip.title = '拖动调整悬浮位置';
    grip.appendChild(createGripSvg());
    pill.appendChild(grip);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'pill-trigger';
    trigger.setAttribute('aria-expanded', String(state.panelOpen));
    trigger.setAttribute('aria-label', '展开或收起 Gemini 账户用量面板');
    trigger.addEventListener('click', (e) => {
      // Pointer clicks are toggled in pointerup after distinguishing drag from click.
      if (e.detail === 0) {
        state.panelOpen = !state.panelOpen;
        if (!state.panelOpen) closeIntervalMenu(false);
        renderAll();
      }
    });

    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.setAttribute('data-tone', getLowestRemainingTone());
    trigger.appendChild(dot);

    const metrics = document.createElement('div');
    metrics.className = 'pill-metrics';

    if (state.buckets.length > 0) {
      const shownBuckets = state.buckets.slice(0, 2);
      const isRemainingMode = state.prefs.displayMode !== 'used';

      shownBuckets.forEach((bucket, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'pill-sep';
          metrics.appendChild(sep);
        }
        const item = document.createElement('span');
        item.className = 'pill-item';

        const lbl = document.createElement('span');
        lbl.className = 'pill-label';
        lbl.textContent = `${bucket.shortTitle}${isRemainingMode ? '剩' : '用'}`;
        item.appendChild(lbl);

        const pct = isRemainingMode ? bucket.percentRemaining : bucket.percentUsed;
        const tone = parser.getHealthTone(bucket.percentRemaining);

        const val = document.createElement('span');
        val.className = 'pill-val';
        val.setAttribute('data-tone', tone);
        val.textContent = `${pct}%`;
        item.appendChild(val);

        const track = document.createElement('span');
        track.className = 'mini-track';
        const fill = document.createElement('span');
        fill.className = 'mini-fill';
        fill.setAttribute('data-tone', tone);
        fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        track.appendChild(fill);
        item.appendChild(track);

        metrics.appendChild(item);
      });

      const primary = state.buckets[0];
      if (primary && primary.resetEpochSec) {
        const resetBadge = document.createElement('span');
        resetBadge.className = 'pill-reset';
        resetBadge.setAttribute('data-countdown-for', 'pill');
        resetBadge.textContent = parser.formatCountdown(primary.resetEpochSec);
        metrics.appendChild(resetBadge);
      }
    } else {
      const emptyText = document.createElement('span');
      emptyText.className = 'pill-empty-text';
      emptyText.textContent = state.loading
        ? '正在读取用量…'
        : state.errorCode
          ? '用量暂不可用（点击查看）'
          : `用量 · 本次 ${state.sessionPrompts} 次对话`;
      metrics.appendChild(emptyText);
    }

    trigger.appendChild(metrics);
    pill.appendChild(trigger);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = `icon-btn${state.loading ? ' spinning' : ''}`;
    refreshBtn.setAttribute('data-role', 'refresh');
    refreshBtn.title = '立即刷新用量';
    refreshBtn.setAttribute('aria-label', '立即刷新用量');
    refreshBtn.appendChild(createSvg(REFRESH_PATH, 13));
    refreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      requestQuotaRefresh('manual');
    });
    pill.appendChild(refreshBtn);
  }

  function syncLoadingState() {
    shadow.querySelectorAll('[data-role="refresh"]').forEach((btn) => {
      btn.classList.toggle('spinning', state.loading);
    });
    if (!state.buckets.length) {
      const pillEmpty = pill.querySelector('.pill-empty-text');
      if (pillEmpty) {
        pillEmpty.textContent = state.loading
          ? '正在读取用量…'
          : state.errorCode
            ? '用量暂不可用（点击查看）'
            : `用量 · 本次 ${state.sessionPrompts} 次对话`;
      }
      if (state.panelOpen) {
        const noticeTitle = panel.querySelector('.notice-title');
        if (noticeTitle) {
          noticeTitle.textContent = state.loading
            ? '正在向 Gemini 查询当前账户额度…'
            : '暂未获取到结构化剩余额度';
        }
      }
    }
  }

  function buildPanelSignature() {
    return JSON.stringify({
      tier: state.tier,
      accountKey: state.accountKey,
      accountPrefix: state.accountPrefix,
      displayMode: state.prefs.displayMode,
      refreshIntervalSec: state.prefs.refreshIntervalSec,
      errorCode: state.errorCode,
      errorMessage: state.errorMessage,
      sessionPrompts: state.sessionPrompts,
      source: state.source,
      rpcId: state.rpcId,
      endpoint: state.endpoint,
      rawSample: state.rawSample,
      buckets: state.buckets
    });
  }

  function renderPanel() {
    panel.classList.toggle('open', state.panelOpen);
    if (!state.panelOpen) {
      closeIntervalMenu(false);
      lastPanelSignature = '';
      return;
    }

    const nextSig = buildPanelSignature();
    if (nextSig === lastPanelSignature && panel.childNodes.length > 0) {
      syncLoadingState();
      const syncEl = panel.querySelector('[data-sync-age="1"]');
      if (syncEl) {
        syncEl.textContent = `同步：${formatSyncAge(state.lastUpdatedAt)}`;
      }
      return;
    }
    lastPanelSignature = nextSig;

    const prevDiagOpen = Boolean(panel.querySelector('details.diag')?.open);
    const prevScrollTop = panel.querySelector('.panel-body')?.scrollTop || 0;

    panel.textContent = '';

    // Header
    const header = document.createElement('div');
    header.className = 'panel-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'panel-title-wrap';
    const title = document.createElement('span');
    title.className = 'panel-title';
    title.textContent = 'Gemini 账户用量';
    titleWrap.appendChild(title);

    const badgeParts = [];
    if (state.tier) badgeParts.push(state.tier);
    if (state.accountKey && state.accountKey !== '/u/0') badgeParts.push(state.accountKey);
    if (badgeParts.length > 0) {
      const accBadge = document.createElement('span');
      accBadge.className = 'account-badge';
      accBadge.textContent = badgeParts.join(' · ');
      titleWrap.appendChild(accBadge);
    }
    header.appendChild(titleWrap);

    const actions = document.createElement('div');
    actions.className = 'header-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = `icon-btn${state.loading ? ' spinning' : ''}`;
    refreshBtn.setAttribute('data-role', 'refresh');
    refreshBtn.title = '刷新用量';
    refreshBtn.setAttribute('aria-label', '刷新用量');
    refreshBtn.appendChild(createSvg(REFRESH_PATH, 14));
    refreshBtn.addEventListener('click', () => requestQuotaRefresh('manual'));
    actions.appendChild(refreshBtn);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.title = '收起面板';
    closeBtn.setAttribute('aria-label', '收起面板');
    closeBtn.appendChild(createSvg(CLOSE_PATH, 14));
    closeBtn.addEventListener('click', () => {
      closeIntervalMenu(false);
      state.panelOpen = false;
      renderAll();
    });
    actions.appendChild(closeBtn);
    header.appendChild(actions);
    panel.appendChild(header);

    // Body
    const body = document.createElement('div');
    body.className = 'panel-body';
    body.addEventListener('scroll', () => {
      if (state.intervalMenuOpen) closeIntervalMenu(false);
    }, { passive: true });

    const isRemainingMode = state.prefs.displayMode !== 'used';

    if (state.buckets.length > 0) {
      if (state.errorMessage) {
        const warn = document.createElement('div');
        warn.className = 'notice-card';
        const wDesc = document.createElement('div');
        wDesc.className = 'notice-desc';
        wDesc.textContent = `最近一次刷新失败（${state.errorMessage}），当前显示为上次缓存数据。`;
        warn.appendChild(wDesc);
        body.appendChild(warn);
      }
      state.buckets.forEach((bucket, idx) => {
        const card = document.createElement('div');
        card.className = 'bucket-card';

        const top = document.createElement('div');
        top.className = 'bucket-top';
        const name = document.createElement('span');
        name.className = 'bucket-name';
        name.textContent = bucket.title;
        top.appendChild(name);

        const cd = document.createElement('span');
        cd.className = 'bucket-countdown';
        cd.setAttribute('data-countdown-idx', String(idx));
        cd.textContent = bucket.resetEpochSec
          ? `${parser.formatCountdown(bucket.resetEpochSec)}后重置`
          : '动态窗口';
        top.appendChild(cd);
        card.appendChild(top);

        const nums = document.createElement('div');
        nums.className = 'bucket-numbers';

        const primaryPct = isRemainingMode ? bucket.percentRemaining : bucket.percentUsed;
        const secondaryLabel = isRemainingMode
          ? `已用 ${bucket.percentUsed}%`
          : `剩余 ${bucket.percentRemaining}%`;
        const tone = parser.getHealthTone(bucket.percentRemaining);

        const bigWrap = document.createElement('div');
        const big = document.createElement('span');
        big.className = 'bucket-big';
        big.setAttribute('data-tone', tone);
        big.textContent = `${primaryPct}%`;
        bigWrap.appendChild(big);

        const unit = document.createElement('span');
        unit.className = 'bucket-unit';
        unit.textContent = isRemainingMode ? '剩余' : '已用';
        bigWrap.appendChild(unit);
        nums.appendChild(bigWrap);

        const sub = document.createElement('div');
        sub.className = 'bucket-sub';
        if (bucket.remaining !== null && bucket.limit !== null) {
          sub.textContent = `${secondaryLabel} · 剩 ${bucket.remaining} / ${bucket.limit}`;
        } else {
          sub.textContent = secondaryLabel;
        }
        nums.appendChild(sub);
        card.appendChild(nums);

        const track = document.createElement('div');
        track.className = 'bar-track';
        const fill = document.createElement('div');
        fill.className = 'bar-fill';
        fill.setAttribute('data-tone', tone);
        fill.style.width = `${Math.max(0, Math.min(100, primaryPct))}%`;
        track.appendChild(fill);
        card.appendChild(track);

        const foot = document.createElement('div');
        foot.className = 'bucket-foot';
        const resetClock = document.createElement('span');
        resetClock.setAttribute('data-reset-clock-idx', String(idx));
        resetClock.textContent = bucket.resetEpochSec
          ? `预计重置：${parser.formatResetClock(bucket.resetEpochSec)}`
          : '重置时间由 Google 动态调度';
        foot.appendChild(resetClock);

        const statusText = document.createElement('span');
        statusText.textContent =
          tone === 'danger' ? '额度偏低' : tone === 'warn' ? '适中' : '充裕';
        foot.appendChild(statusText);
        card.appendChild(foot);

        body.appendChild(card);
      });
    } else {
      const notice = document.createElement('div');
      notice.className = 'notice-card';

      const nTitle = document.createElement('div');
      nTitle.className = 'notice-title';
      nTitle.textContent = state.loading
        ? '正在向 Gemini 查询当前账户额度…'
        : '暂未获取到结构化剩余额度';
      notice.appendChild(nTitle);

      const nDesc = document.createElement('div');
      nDesc.className = 'notice-desc';
      if (state.errorMessage) {
        nDesc.textContent = state.errorMessage;
      } else {
        nDesc.textContent =
          '可能原因：当前是 Workspace/企业账号未开放个人用量配额接口，或页面尚未触发用量查询。你可以点击重试，或前往官方用量页同步。';
      }
      notice.appendChild(nDesc);

      const nActions = document.createElement('div');
      nActions.className = 'notice-actions';

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-primary';
      retryBtn.textContent = '重试读取';
      retryBtn.addEventListener('click', () => requestQuotaRefresh('manual'));
      nActions.appendChild(retryBtn);

      const usageLink = document.createElement('a');
      usageLink.className = 'btn';
      usageLink.href = `${ORIGIN}${state.accountPrefix}/usage`;
      usageLink.target = '_blank';
      usageLink.rel = 'noopener noreferrer';
      usageLink.textContent = '打开官方用量页 ↗';
      nActions.appendChild(usageLink);

      notice.appendChild(nActions);
      body.appendChild(notice);
    }

    // Session prompt counter
    const sessionRow = document.createElement('div');
    sessionRow.className = 'session-row';
    const sLeft = document.createElement('span');
    sLeft.textContent = '当前标签页已发送对话';
    const sRight = document.createElement('span');
    sRight.className = 'session-count';
    sRight.textContent = `${state.sessionPrompts} 次`;
    sessionRow.appendChild(sLeft);
    sessionRow.appendChild(sRight);
    body.appendChild(sessionRow);

    // Controls: Remaining vs Used + auto-refresh interval
    const controls = document.createElement('div');
    controls.className = 'controls-row';

    const seg = document.createElement('div');
    seg.className = 'segmented';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '展示口径切换');

    const remBtn = document.createElement('button');
    remBtn.type = 'button';
    remBtn.className = `seg-btn${isRemainingMode ? ' active' : ''}`;
    remBtn.setAttribute('aria-pressed', String(isRemainingMode));
    remBtn.textContent = '看剩余 %';
    remBtn.addEventListener('click', () => updatePrefs({ displayMode: 'remaining' }));
    seg.appendChild(remBtn);

    const usedBtn = document.createElement('button');
    usedBtn.type = 'button';
    usedBtn.className = `seg-btn${!isRemainingMode ? ' active' : ''}`;
    usedBtn.setAttribute('aria-pressed', String(!isRemainingMode));
    usedBtn.textContent = '看已用 %';
    usedBtn.addEventListener('click', () => updatePrefs({ displayMode: 'used' }));
    seg.appendChild(usedBtn);
    controls.appendChild(seg);

    const intervalTrigger = document.createElement('button');
    intervalTrigger.type = 'button';
    intervalTrigger.className = 'interval-trigger';
    intervalTrigger.setAttribute('aria-haspopup', 'listbox');
    intervalTrigger.setAttribute('aria-expanded', String(state.intervalMenuOpen));
    intervalTrigger.setAttribute('aria-label', '自动刷新频率');

    const intervalLabel = document.createElement('span');
    intervalLabel.className = 'interval-trigger-label';
    intervalLabel.textContent = getIntervalLabel(state.prefs.refreshIntervalSec);
    intervalTrigger.appendChild(intervalLabel);

    const intervalChevron = document.createElement('span');
    intervalChevron.className = 'interval-trigger-chevron';
    intervalChevron.appendChild(createSvg(CHEVRON_DOWN_PATH, 12));
    intervalTrigger.appendChild(intervalChevron);

    function openIntervalMenu(focusOption) {
      state.intervalMenuOpen = true;
      intervalTrigger.setAttribute('aria-expanded', 'true');
      renderIntervalMenu();
      positionIntervalMenu();
      requestAnimationFrame(() => {
        positionIntervalMenu();
        if (focusOption) focusSelectedIntervalOption();
      });
    }

    intervalTrigger.addEventListener('click', (e) => {
      if (state.intervalMenuOpen) {
        closeIntervalMenu(false);
      } else {
        openIntervalMenu(e.detail === 0);
      }
    });
    intervalTrigger.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        openIntervalMenu(true);
      }
    });
    controls.appendChild(intervalTrigger);
    body.appendChild(controls);

    // Diagnostics disclosure
    const diag = document.createElement('details');
    diag.className = 'diag';
    diag.open = prevDiagOpen;
    const summary = document.createElement('summary');
    const summaryLabel = document.createElement('span');
    summaryLabel.textContent = '诊断与原始响应';
    summary.appendChild(summaryLabel);
    const diagChevron = document.createElement('span');
    diagChevron.className = 'diag-chevron';
    diagChevron.appendChild(createSvg(CHEVRON_DOWN_PATH, 12));
    summary.appendChild(diagChevron);
    diag.appendChild(summary);

    const diagBody = document.createElement('div');
    diagBody.className = 'diag-body';

    const meta = document.createElement('div');
    meta.className = 'diag-meta';
    const lines = [
      `来源: ${sourceLabel(state.source)}`,
      `端点: ${state.endpoint || '未记录'}`,
      `错误码: ${state.errorCode || '无'}`
    ];
    lines.forEach((t) => {
      const row = document.createElement('div');
      row.textContent = t;
      meta.appendChild(row);
    });
    diagBody.appendChild(meta);

    if (state.rawSample) {
      const pre = document.createElement('pre');
      pre.className = 'diag-pre';
      pre.textContent = state.rawSample;
      diagBody.appendChild(pre);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn';
      copyBtn.textContent = '复制原始响应片段';
      copyBtn.addEventListener('click', () => {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          copyBtn.textContent = '当前环境不支持复制';
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = '复制原始响应片段';
          }, 1500);
          return;
        }
        navigator.clipboard
          .writeText(state.rawSample)
          .then(() => {
            copyBtn.textContent = '已复制';
            setTimeout(() => {
              if (copyBtn.isConnected) copyBtn.textContent = '复制原始响应片段';
            }, 1500);
          })
          .catch(() => {
            copyBtn.textContent = '复制失败';
            setTimeout(() => {
              if (copyBtn.isConnected) copyBtn.textContent = '复制原始响应片段';
            }, 1500);
          });
      });
      diagBody.appendChild(copyBtn);
    }

    const resetPosBtn = document.createElement('button');
    resetPosBtn.type = 'button';
    resetPosBtn.className = 'btn';
    resetPosBtn.textContent = '重置悬浮球位置';
    resetPosBtn.addEventListener('click', () => updatePrefs({ position: null }));
    diagBody.appendChild(resetPosBtn);

    diag.appendChild(diagBody);
    diag.addEventListener('toggle', () => {
      requestAnimationFrame(positionPanel);
    });
    body.appendChild(diag);
    panel.appendChild(body);

    // Footer
    const footer = document.createElement('div');
    footer.className = 'panel-footer';
    const syncSpan = document.createElement('span');
    syncSpan.setAttribute('data-sync-age', '1');
    syncSpan.textContent = `同步：${formatSyncAge(state.lastUpdatedAt)}`;
    footer.appendChild(syncSpan);

    const officialLink = document.createElement('a');
    officialLink.className = 'footer-link';
    officialLink.href = `${ORIGIN}${state.accountPrefix}/usage`;
    officialLink.target = '_blank';
    officialLink.rel = 'noopener noreferrer';
    officialLink.textContent = '官方用量页 ↗';
    footer.appendChild(officialLink);
    panel.appendChild(footer);
    if (prevScrollTop > 0) {
      body.scrollTop = prevScrollTop;
    }
  }

  function renderAll() {
    applyAnchorPosition();
    renderPill();
    renderPanel();
    if (state.panelOpen) {
      positionPanel();
      requestAnimationFrame(positionPanel);
      if (state.intervalMenuOpen) {
        renderIntervalMenu();
        positionIntervalMenu();
        requestAnimationFrame(positionIntervalMenu);
      }
    } else {
      closeIntervalMenu(false);
    }
  }

  function tickCountdowns() {
    if (!isExtensionContextValid()) {
      cleanupRuntime();
      return;
    }
    if (document.visibilityState === 'hidden') return;
    if (!state.buckets.length) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const pillCd = shadow.querySelector('[data-countdown-for="pill"]');
    if (pillCd && state.buckets[0] && state.buckets[0].resetEpochSec) {
      pillCd.textContent = parser.formatCountdown(state.buckets[0].resetEpochSec, nowSec);
    }

    const activeKeys = new Set();
    state.buckets.forEach((bucket, idx) => {
      if (!bucket.resetEpochSec) return;
      const triggerKey = `${bucket.kind}:${bucket.resetEpochSec}`;
      activeKeys.add(triggerKey);

      if (state.panelOpen) {
        const el = shadow.querySelector(`[data-countdown-idx="${idx}"]`);
        if (el) {
          el.textContent = `${parser.formatCountdown(bucket.resetEpochSec, nowSec)}后重置`;
        }
        const clockEl = shadow.querySelector(`[data-reset-clock-idx="${idx}"]`);
        if (clockEl) {
          clockEl.textContent = `预计重置：${parser.formatResetClock(bucket.resetEpochSec, nowSec * 1000)}`;
        }
      }

      if (state.source !== 'cache' && !state.loading && nowSec >= bucket.resetEpochSec) {
        const retry = resetRetryState.get(triggerKey) || { count: 0, lastAt: 0 };
        // Retry up to 3 times spaced 15s apart in case Google's backend rolls over slightly late.
        if (retry.count < 3 && nowSec - retry.lastAt >= 15) {
          resetRetryState.set(triggerKey, { count: retry.count + 1, lastAt: nowSec });
          requestQuotaRefresh('reset_crossed');
        }
      }
    });

    if (resetRetryState.size > 16) {
      for (const k of resetRetryState.keys()) {
        if (!activeKeys.has(k)) resetRetryState.delete(k);
      }
    }

    if (state.panelOpen) {
      const syncEl = shadow.querySelector('[data-sync-age="1"]');
      if (syncEl) {
        syncEl.textContent = `同步：${formatSyncAge(state.lastUpdatedAt)}`;
      }
    }
  }

  function persistPrefs() {
    safeStorageSet({ [PREFS_KEY]: state.prefs });
  }

  function persistQuotaCache() {
    if (!state.buckets.length) return;
    const key = accountCacheKey(state.accountKey);
    const snapshotUpdatedAt = state.lastUpdatedAt || Date.now();
    const record = {
      accountKey: state.accountKey,
      tier: state.tier,
      buckets: state.buckets,
      source: state.source,
      rpcId: state.rpcId,
      endpoint: state.endpoint,
      rawSample: state.rawSample,
      lastUpdatedAt: snapshotUpdatedAt
    };
    safeStorageGet([key], (res) => {
      const existing = res && res[key];
      if (existing && (existing.lastUpdatedAt || 0) > snapshotUpdatedAt) return;
      safeStorageSet({ [key]: record });
    });
  }

  function updatePrefs(patch) {
    state.prefs = Object.assign({}, state.prefs, patch);
    persistPrefs();
    renderAll();
  }

  function clearLoadingGuard() {
    if (loadingGuardTimer) {
      clearTimeout(loadingGuardTimer);
      loadingGuardTimer = null;
    }
  }

  function requestQuotaRefresh(reason) {
    const requestId = `${reason}_${Date.now()}_${++requestSeq}`;
    activeRequestId = requestId;
    state.loading = true;
    clearLoadingGuard();
    // Guard against dropped bridge replies so auto-refresh cannot deadlock.
    loadingGuardTimer = setTimeout(() => {
      if (activeRequestId !== requestId) return;
      activeRequestId = null;
      state.loading = false;
      syncLoadingState();
      flushPopupRefreshCallbacks();
    }, 15000);
    syncLoadingState();
    window.postMessage(
      {
        channel: CHANNEL,
        type: reason === 'init' ? 'REQUEST_INIT' : 'REQUEST_QUOTA_FETCH',
        requestId
      },
      ORIGIN
    );
  }

  function scheduleAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const sec = state.prefs.refreshIntervalSec;
    if (typeof sec === 'number' && sec >= 30) {
      refreshTimer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          requestQuotaRefresh('interval');
        }
      }, sec * 1000);
    }
  }

  // Fallback scraper when user visits official gemini.google.com/usage page directly.
  function tryScrapeOfficialUsagePage() {
    if (!/\/usage(?:\/|$)/.test(window.location.pathname)) return;
    const text = (document.body && document.body.innerText) || '';
    if (!text) return;

    const inferredBuckets = [];
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    lines.forEach((line, i) => {
      const pctMatch = line.match(/(\d{1,3}(?:\.\d)?)\s*%/);
      if (!pctMatch) return;
      const pct = Number(pctMatch[1]);
      if (pct < 0 || pct > 100) return;

      const context = `${lines[i - 1] || ''} ${line} ${lines[i + 1] || ''}`.toLowerCase();
      const isWeekly = /week|7\s*day|每周|本周/.test(context);
      const isFiveHour = /5\s*hour|5h|session|5\s*小时/.test(context);
      const kind = isWeekly ? 'weekly' : isFiveHour ? 'five_hour' : 'unknown';
      if (kind === 'unknown') return;

      // Prefer a semantic word right next to a percentage on the same line to avoid flipping used vs remaining.
      const usedNear = line.match(/(?:used|已用)\s*[:：]?\s*(\d{1,3}(?:\.\d)?)\s*%|(\d{1,3}(?:\.\d)?)\s*%\s*(?:used|已用)/i);
      const remNear = line.match(/(?:remain(?:ing)?|left|剩余)\s*[:：]?\s*(\d{1,3}(?:\.\d)?)\s*%|(\d{1,3}(?:\.\d)?)\s*%\s*(?:remain(?:ing)?|left|剩余)/i);
      let used;
      if (remNear) {
        const remVal = Number(remNear[1] || remNear[2]);
        if (remVal < 0 || remVal > 100) return;
        used = Math.round((100 - remVal) * 10) / 10;
      } else if (usedNear) {
        const usedVal = Number(usedNear[1] || usedNear[2]);
        if (usedVal < 0 || usedVal > 100) return;
        used = usedVal;
      } else {
        const isRemaining = /remain|left|剩余/.test(context) && !/used|已用/.test(context);
        used = isRemaining ? Math.round((100 - pct) * 10) / 10 : pct;
      }
      const remaining = Math.round((100 - used) * 10) / 10;

      if (!inferredBuckets.some((b) => b.kind === kind)) {
        inferredBuckets.push({
          id: `usage_${kind}_${inferredBuckets.length}`,
          kind,
          title: kind === 'five_hour' ? '5 小时窗口' : '每周总额度',
          shortTitle: kind === 'five_hour' ? '5h' : '周',
          percentUsed: used,
          percentRemaining: remaining,
          remaining: null,
          limit: null,
          resetEpochSec: null
        });
      }
    });

    if (inferredBuckets.length > 0 && state.buckets.length === 0) {
      state.buckets = inferredBuckets;
      state.source = 'usage_page';
      state.rpcId = null;
      state.lastUpdatedAt = Date.now();
      state.errorCode = null;
      state.errorMessage = '';
      persistQuotaCache();
      renderAll();
    }
  }

  // Handle messages from MAIN-world page-bridge.
  window.addEventListener('message', function (event) {
    if (event.source !== window || event.origin !== ORIGIN) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL) return;

    if (msg.type === 'QUOTA_RAW') {
      const isIntercept = msg.source === 'intercept';
      if (!isIntercept && msg.requestId !== activeRequestId) return;

      if (!isIntercept) {
        activeRequestId = null;
        state.loading = false;
        clearLoadingGuard();
      }

      const safePrefix = parser.getAccountPrefix(msg.accountPrefix) || parser.getAccountPrefix(window.location.pathname);
      const nextAccountKey = safePrefix || '/u/0';
      const accountChanged = nextAccountKey !== state.accountKey;
      state.accountPrefix = safePrefix;
      state.accountKey = nextAccountKey;
      if (accountChanged) {
        state.buckets = [];
        state.tier = null;
        state.rpcId = null;
        state.source = null;
        state.lastUpdatedAt = 0;
        resetRetryState.clear();
      }
      state.endpoint = msg.endpoint || state.endpoint;

      const batchTexts = Array.isArray(msg.batchTexts)
        ? msg.batchTexts
        : typeof msg.rawText === 'string' && msg.rawText
          ? [msg.rawText]
          : [];
      const parsed = parser.parseCombinedQuota({
        graphqlText: typeof msg.graphqlText === 'string' ? msg.graphqlText : '',
        batchTexts
      });

      if (parsed.tier) state.tier = parsed.tier;

      if (parsed.ok && parsed.buckets.length > 0) {
        const eventTs = msg.timestamp || Date.now();
        // Passive intercepts may only carry one window; never let coarse qpEbW overwrite high-precision data.
        if (isIntercept && state.buckets.length > 0 && !accountChanged) {
          const isCoarseQp = parsed.rpcId === 'qpEbW' && isHighPrecisionRpc(state.rpcId);
          const merged = new Map(state.buckets.map((b) => [b.kind, b]));
          let mergedChanged = false;
          parsed.buckets.forEach((b) => {
            if (!isCoarseQp || !merged.has(b.kind)) {
              const prev = merged.get(b.kind);
              if (
                !prev ||
                prev.percentUsed !== b.percentUsed ||
                prev.resetEpochSec !== b.resetEpochSec
              ) {
                mergedChanged = true;
              }
              merged.set(b.kind, b);
            }
          });
          const rank = { five_hour: 0, daily: 1, weekly: 2, unknown: 3 };
          state.buckets = [...merged.values()].sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9));
          if (!isCoarseQp) {
            state.source = msg.source;
            state.rpcId = parsed.rpcId || state.rpcId;
            state.rawSample = parsed.rawSample || state.rawSample;
            state.lastUpdatedAt = eventTs;
          } else if (mergedChanged) {
            state.lastUpdatedAt = eventTs;
          }
        } else {
          state.buckets = parsed.buckets;
          state.source = msg.source || 'rpc';
          state.rpcId = parsed.rpcId || null;
          state.rawSample = parsed.rawSample || '';
          state.lastUpdatedAt = eventTs;
        }
        state.errorCode = null;
        state.errorMessage = '';
        persistQuotaCache();
      } else {
        const fallbackRaw = (msg.graphqlText || batchTexts[0] || '').slice(0, 1200);
        state.rawSample = parsed.rawSample || fallbackRaw;
        if (!state.buckets.length) {
          state.errorCode = 'EMPTY_QUOTA_PAYLOAD';
          state.errorMessage =
            '已收到 Gemini 接口返回，但未解析出配额条目（可能是账号类型暂未展示用量，或字段格式有更新，可在下方“诊断与原始响应”查看）。';
        }
      }
      renderAll();
      if (!isIntercept) flushPopupRefreshCallbacks();
    } else if (msg.type === 'QUOTA_ERROR') {
      if (msg.requestId !== activeRequestId) return;
      activeRequestId = null;
      state.loading = false;
      clearLoadingGuard();
      state.errorCode = msg.code || 'UNKNOWN';
      state.errorMessage = msg.message || '查询失败';
      renderAll();
      flushPopupRefreshCallbacks();
    } else if (msg.type === 'GENERATION_DONE') {
      state.sessionPrompts += 1;
      renderPill();
      if (state.panelOpen) renderPanel();
      // Refresh quota slightly after Gemini finishes streaming a reply.
      if (postGenTimer) clearTimeout(postGenTimer);
      postGenTimer = setTimeout(() => {
        requestQuotaRefresh('post_generation');
      }, 2500);
    }
  });

  // Handle messages from toolbar popup.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'GET_HUD_STATE') {
      sendResponse(buildHudStateSnapshot());
      return true;
    }
    if (msg.type === 'TRIGGER_REFRESH') {
      pendingPopupRefreshCallbacks.push(sendResponse);
      requestQuotaRefresh('popup');
      return true;
    }
    if (msg.type === 'SET_VISIBLE') {
      updatePrefs({ visible: Boolean(msg.visible) });
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'RESET_POSITION') {
      updatePrefs({ position: null });
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'SET_DISPLAY_MODE') {
      updatePrefs({ displayMode: msg.displayMode === 'used' ? 'used' : 'remaining' });
      sendResponse({ ok: true });
      return true;
    }
  });

  // Dragging + Click toggle on the pill.
  let dragState = null;
  pill.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target && e.target.closest && e.target.closest('button.icon-btn')) return;
    const rect = pill.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
      moved: false
    };
    pill.setPointerCapture(e.pointerId);
  });

  pill.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) < 6) return;

    dragState.moved = true;
    closeIntervalMenu(false);
    pill.classList.add('dragging');
    const nextPos = clampPosition({
      left: dragState.originLeft + dx,
      top: dragState.originTop + dy
    });
    state.prefs.position = nextPos;
    applyAnchorPosition();
  });

  pill.addEventListener('pointerup', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const wasMoved = dragState.moved;
    dragState = null;
    pill.classList.remove('dragging');
    try {
      pill.releasePointerCapture(e.pointerId);
    } catch (_err) {
      // Ignore if capture already lost.
    }
    if (wasMoved) {
      persistPrefs();
    } else {
      state.panelOpen = !state.panelOpen;
      if (!state.panelOpen) closeIntervalMenu(false);
      renderAll();
    }
  });

  pill.addEventListener('pointercancel', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const wasMoved = dragState.moved;
    dragState = null;
    pill.classList.remove('dragging');
    if (wasMoved) persistPrefs();
  });

  // Close interval menu first on Escape, otherwise close panel and restore trigger focus.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.intervalMenuOpen) {
      e.stopPropagation();
      closeIntervalMenu(true);
      return;
    }
    if (state.panelOpen) {
      state.panelOpen = false;
      renderAll();
      const triggerEl = pill.querySelector('.pill-trigger');
      if (triggerEl && typeof triggerEl.focus === 'function') {
        triggerEl.focus();
      }
    }
  });

  // Close menu or panel when clicking outside.
  document.addEventListener('mousedown', (e) => {
    if (!state.panelOpen && !state.intervalMenuOpen) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (!path.includes(host)) {
      closeIntervalMenu(false);
      state.panelOpen = false;
      renderAll();
      return;
    }
    if (state.intervalMenuOpen) {
      const triggerEl = panel.querySelector('.interval-trigger');
      const insideMenu = path.includes(intervalMenu);
      const insideTrigger = triggerEl ? path.includes(triggerEl) : false;
      if (!insideMenu && !insideTrigger) {
        closeIntervalMenu(false);
      }
    }
  });

  window.addEventListener('resize', () => {
    applyAnchorPosition();
    if (state.intervalMenuOpen) positionIntervalMenu();
  }, { passive: true });

  // Sync theme changes from Gemini DOM or OS.
  themeObserver = new MutationObserver(() => syncTheme());
  if (document.documentElement) {
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
  }
  if (document.body) {
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
  }
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTheme);
  }

  function applyCachedEntry(cached, fallbackSource) {
    if (!cached || !Array.isArray(cached.buckets) || cached.buckets.length === 0) return false;
    const cleanedBuckets = cached.buckets.filter((b) => b && b.kind !== 'unknown');
    state.tier = cached.tier || state.tier;
    state.buckets = cleanedBuckets.length > 0 ? cleanedBuckets : cached.buckets;
    state.source = cached.source || fallbackSource || 'cache';
    state.rpcId = inferRpcIdFromCache(cached) || state.rpcId;
    state.endpoint = cached.endpoint || state.endpoint;
    state.rawSample = cached.rawSample || state.rawSample;
    state.lastUpdatedAt = cached.lastUpdatedAt || state.lastUpdatedAt;
    state.errorCode = null;
    state.errorMessage = '';
    return true;
  }

  // Sync preference and quota cache updates made in popup or other Gemini tabs.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (!isExtensionContextValid()) {
      cleanupRuntime();
      return;
    }
    let shouldRender = false;

    if (changes[PREFS_KEY]) {
      const nextPrefs = changes[PREFS_KEY].newValue;
      if (nextPrefs && typeof nextPrefs === 'object') {
        const prevInterval = state.prefs.refreshIntervalSec;
        state.prefs = Object.assign({}, DEFAULT_PREFS, nextPrefs);
        if (state.prefs.refreshIntervalSec !== prevInterval) {
          scheduleAutoRefresh();
        }
        shouldRender = true;
      }
    }

    const v2Key = accountCacheKey(state.accountKey);
    const v2Cached = changes[v2Key] && changes[v2Key].newValue;
    const legacyCached =
      changes[LEGACY_CACHE_KEY] &&
      changes[LEGACY_CACHE_KEY].newValue &&
      changes[LEGACY_CACHE_KEY].newValue[state.accountKey];
    const cached = v2Cached || legacyCached;
    if (cached && (cached.lastUpdatedAt || 0) > state.lastUpdatedAt) {
      if (applyCachedEntry(cached, 'cache')) shouldRender = true;
    }

    if (shouldRender) renderAll();
  });

  // Refresh immediately when returning to a tab whose quota snapshot is older than the interval.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    tickCountdowns();
    if (state.loading) return;
    const sec = state.prefs.refreshIntervalSec;
    if (typeof sec === 'number' && sec >= 30 && Date.now() - state.lastUpdatedAt >= sec * 1000) {
      requestQuotaRefresh('visibility');
    }
  });

  // Mount and hydrate from storage.
  document.documentElement.appendChild(host);
  syncTheme();

  const initCacheKey = accountCacheKey(state.accountKey);
  safeStorageGet([PREFS_KEY, initCacheKey, LEGACY_CACHE_KEY], (res) => {
    const savedPrefs = res && res[PREFS_KEY];
    if (savedPrefs && typeof savedPrefs === 'object') {
      state.prefs = Object.assign({}, DEFAULT_PREFS, savedPrefs);
    }
    const v2Entry = res && res[initCacheKey];
    const legacyByAccount = (res && res[LEGACY_CACHE_KEY]) || {};
    const cached = v2Entry || legacyByAccount[state.accountKey];
    if (cached) {
      applyCachedEntry(cached, 'cache');
      state.source = 'cache';
    }

    renderAll();
    scheduleAutoRefresh();
    countdownTimer = setInterval(tickCountdowns, 1000);

    // Wait briefly for WIZ_global_data to settle, then request init/quota.
    setTimeout(() => requestQuotaRefresh('init'), 900);
    if (/\/usage(?:\/|$)/.test(window.location.pathname)) {
      setTimeout(tryScrapeOfficialUsagePage, 2000);
    }
  });
})();
