(function () {
  'use strict';

  const parser = window.__geminiQuotaParser;
  const PREFS_KEY = 'gemini_quota_hud_prefs_v1';
  const LEGACY_CACHE_KEY = 'gemini_quota_hud_cache_v1';
  const CACHE_KEY_PREFIX = 'gemini_quota_hud_cache_v2:';

  const accountBadge = document.getElementById('accountBadge');
  const bucketsContainer = document.getElementById('bucketsContainer');
  const visibleToggle = document.getElementById('visibleToggle');
  const modeRemaining = document.getElementById('modeRemaining');
  const modeUsed = document.getElementById('modeUsed');
  const resetPosBtn = document.getElementById('resetPosBtn');
  const refreshBtn = document.getElementById('refreshBtn');
  const openUsageLink = document.getElementById('openUsageLink');
  const statusText = document.getElementById('statusText');

  let activeTabId = null;
  let currentMode = 'remaining';
  let lastState = null;

  function renderBuckets(buckets, displayMode, fallbackText) {
    bucketsContainer.textContent = '';
    const isRemaining = displayMode !== 'used';

    if (!buckets || !buckets.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-card';
      empty.textContent =
        fallbackText ||
        '请先打开或切换到 https://gemini.google.com 页面，插件会自动读取当前登录账户的剩余用量。';
      bucketsContainer.appendChild(empty);
      return;
    }

    buckets.forEach((b) => {
      const card = document.createElement('div');
      card.className = 'card';

      const top = document.createElement('div');
      top.className = 'card-top';
      const title = document.createElement('span');
      title.className = 'card-title';
      title.textContent = b.title;
      const cd = document.createElement('span');
      cd.className = 'card-cd';
      cd.textContent = b.resetEpochSec ? `${parser.formatCountdown(b.resetEpochSec)}后重置` : '动态窗口';
      top.appendChild(title);
      top.appendChild(cd);
      card.appendChild(top);

      const pct = isRemaining ? b.percentRemaining : b.percentUsed;
      const tone = parser.getHealthTone(b.percentRemaining);

      const nums = document.createElement('div');
      nums.className = 'card-nums';
      const big = document.createElement('span');
      big.className = 'card-big';
      big.setAttribute('data-tone', tone);
      big.textContent = `${pct}%`;

      const sub = document.createElement('span');
      sub.className = 'card-sub';
      sub.textContent = isRemaining ? `剩余（已用 ${b.percentUsed}%）` : `已用（剩余 ${b.percentRemaining}%）`;
      nums.appendChild(big);
      nums.appendChild(sub);
      card.appendChild(nums);

      const track = document.createElement('div');
      track.className = 'track';
      const fill = document.createElement('div');
      fill.className = 'fill';
      fill.setAttribute('data-tone', tone);
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      track.appendChild(fill);
      card.appendChild(track);

      bucketsContainer.appendChild(card);
    });
  }

  function applyModeButtons(mode) {
    currentMode = mode === 'used' ? 'used' : 'remaining';
    modeRemaining.classList.toggle('active', currentMode === 'remaining');
    modeUsed.classList.toggle('active', currentMode === 'used');
    modeRemaining.setAttribute('aria-pressed', String(currentMode === 'remaining'));
    modeUsed.setAttribute('aria-pressed', String(currentMode === 'used'));
  }

  function sendToTab(msg, cb) {
    if (activeTabId === null) {
      if (cb) cb(null);
      return;
    }
    chrome.tabs.sendMessage(activeTabId, msg, (resp) => {
      if (chrome.runtime.lastError) {
        if (cb) cb(null);
        return;
      }
      if (cb) cb(resp);
    });
  }

  function updateAccountBadge(tier, accountKey) {
    const parts = [];
    if (tier) parts.push(tier);
    if (accountKey && accountKey !== '/u/0') parts.push(accountKey);
    if (parts.length > 0) {
      accountBadge.textContent = parts.join(' · ');
      accountBadge.style.display = '';
    } else {
      accountBadge.textContent = '';
      accountBadge.style.display = 'none';
    }
  }

  function renderState(state, fallbackStatus) {
    if (!state) return;
    lastState = state;
    const key = state.accountKey || '/u/0';
    updateAccountBadge(state.tier, key);
    openUsageLink.href = `https://gemini.google.com${state.accountPrefix || ''}/usage`;
    if (state.prefs) {
      visibleToggle.checked = state.prefs.visible !== false;
      if (state.prefs.displayMode) applyModeButtons(state.prefs.displayMode);
    }
    renderBuckets(state.buckets || [], currentMode, state.errorMessage);
    refreshBtn.classList.toggle('spinning', Boolean(state.loading));
    if (fallbackStatus) {
      statusText.textContent = fallbackStatus;
    } else if (state.loading) {
      statusText.textContent = '正在查询用量…';
    } else if (state.errorMessage && (!state.buckets || !state.buckets.length)) {
      statusText.textContent = '刷新失败';
    } else if (state.errorMessage) {
      statusText.textContent = `刷新失败：${state.errorMessage}`;
    } else if (state.lastUpdatedAt) {
      statusText.textContent = `已连接 · 本页 ${state.sessionPrompts || 0} 次对话`;
    } else {
      statusText.textContent = '已连接当前 Gemini 标签页';
    }
  }

  function loadFromStorageFallback(reasonText) {
    chrome.storage.local.get(null, (res) => {
      const all = res || {};
      const prefs = all[PREFS_KEY] || {};
      visibleToggle.checked = prefs.visible !== false;
      applyModeButtons(prefs.displayMode || 'remaining');

      const mergedByAccount = Object.assign({}, all[LEGACY_CACHE_KEY] || {});
      Object.keys(all).forEach((k) => {
        if (!k.startsWith(CACHE_KEY_PREFIX)) return;
        const accKey = k.slice(CACHE_KEY_PREFIX.length) || '/u/0';
        const entry = all[k];
        if (!entry || typeof entry !== 'object') return;
        const prev = mergedByAccount[accKey];
        if (!prev || (entry.lastUpdatedAt || 0) >= (prev.lastUpdatedAt || 0)) {
          mergedByAccount[accKey] = entry;
        }
      });

      const keys = Object.keys(mergedByAccount);
      if (keys.length > 0) {
        const latestKey = keys.sort(
          (a, b) => (mergedByAccount[b].lastUpdatedAt || 0) - (mergedByAccount[a].lastUpdatedAt || 0)
        )[0];
        const entry = mergedByAccount[latestKey];
        const rawBuckets = entry.buckets || [];
        const cleaned = rawBuckets.filter((b) => b && b.kind !== 'unknown');
        const nextBuckets = cleaned.length > 0 ? cleaned : rawBuckets;
        lastState = {
          accountKey: latestKey,
          accountPrefix: latestKey === '/u/0' ? '' : latestKey,
          tier: entry.tier || null,
          buckets: nextBuckets,
          errorMessage: reasonText || ''
        };
        updateAccountBadge(entry.tier, latestKey);
        openUsageLink.href = `https://gemini.google.com${latestKey === '/u/0' ? '' : latestKey}/usage`;
        renderBuckets(nextBuckets, currentMode, reasonText);
        statusText.textContent = reasonText || '展示最近一次缓存';
      } else {
        lastState = { accountKey: '/u/0', accountPrefix: '', tier: null, buckets: [], errorMessage: reasonText || '' };
        updateAccountBadge(null, '/u/0');
        renderBuckets([], currentMode, reasonText);
        statusText.textContent = '未检测到 Gemini 页面';
      }
    });
  }

  function hydrate() {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.id || !tab.url || !tab.url.startsWith('https://gemini.google.com/')) {
        activeTabId = null;
        loadFromStorageFallback();
        return;
      }

      activeTabId = tab.id;
      sendToTab({ type: 'GET_HUD_STATE' }, (state) => {
        if (!state) {
          loadFromStorageFallback('请刷新当前 Gemini 页面以激活插件');
          return;
        }
        renderState(state);
      });
    });
  }

  function persistPrefPatch(patch, cb) {
    chrome.storage.local.get([PREFS_KEY], (res) => {
      const existing = (res && res[PREFS_KEY]) || {};
      const next = Object.assign({ visible: true, displayMode: 'remaining', refreshIntervalSec: 180 }, existing, patch);
      chrome.storage.local.set({ [PREFS_KEY]: next }, () => {
        if (cb) cb();
      });
    });
  }

  visibleToggle.addEventListener('change', () => {
    const visible = visibleToggle.checked;
    if (lastState && lastState.prefs) lastState.prefs.visible = visible;
    persistPrefPatch({ visible });
    sendToTab({ type: 'SET_VISIBLE', visible });
  });

  function switchDisplayMode(mode) {
    applyModeButtons(mode);
    if (lastState) {
      if (lastState.prefs) lastState.prefs.displayMode = currentMode;
      renderBuckets(lastState.buckets || [], currentMode, lastState.errorMessage);
    }
    persistPrefPatch({ displayMode: currentMode });
    sendToTab({ type: 'SET_DISPLAY_MODE', displayMode: currentMode });
  }

  modeRemaining.addEventListener('click', () => switchDisplayMode('remaining'));
  modeUsed.addEventListener('click', () => switchDisplayMode('used'));

  resetPosBtn.addEventListener('click', () => {
    persistPrefPatch({ position: null }, () => {
      statusText.textContent = '悬浮位置已重置';
    });
    sendToTab({ type: 'RESET_POSITION' });
  });

  refreshBtn.addEventListener('click', () => {
    if (activeTabId === null) {
      refreshBtn.classList.remove('spinning');
      statusText.textContent = '请先切换到 Gemini 标签页';
      return;
    }
    refreshBtn.classList.add('spinning');
    statusText.textContent = '正在刷新…';
    sendToTab({ type: 'TRIGGER_REFRESH' }, (resp) => {
      refreshBtn.classList.remove('spinning');
      if (!resp) {
        statusText.textContent = '刷新失败：请刷新 Gemini 页面后重试';
        return;
      }
      if (resp.state) {
        renderState(resp.state);
      } else {
        hydrate();
      }
    });
  });

  // Update popup live when prefs or any account quota cache changes.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[PREFS_KEY]) {
      const nextPrefs = changes[PREFS_KEY].newValue;
      if (nextPrefs && typeof nextPrefs === 'object') {
        visibleToggle.checked = nextPrefs.visible !== false;
        applyModeButtons(nextPrefs.displayMode || 'remaining');
        if (lastState) {
          lastState.prefs = Object.assign({}, lastState.prefs || {}, nextPrefs);
          renderBuckets(lastState.buckets || [], currentMode, lastState.errorMessage);
        }
      }
    }
    const cacheChanged = Object.keys(changes).some(
      (k) => k === LEGACY_CACHE_KEY || k.startsWith(CACHE_KEY_PREFIX)
    );
    if (cacheChanged) {
      hydrate();
    }
  });

  hydrate();
})();
