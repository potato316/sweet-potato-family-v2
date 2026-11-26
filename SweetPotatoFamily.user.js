// ==UserScript==
// @name         番薯大家族 2.0
// @namespace    hans-ro-survivors-tools-beta2
// @version      2.0.0
// @description  番薯大家族 2.0：技能、寶箱及遠征整合。
// @match        https://ro.hans-webgametw.com/*
// @run-at       document-start
// @sandbox      raw
// @updateURL    https://raw.githubusercontent.com/potato316/sweet-potato-family-v2/main/SweetPotatoFamily.user.js
// @downloadURL  https://raw.githubusercontent.com/potato316/sweet-potato-family-v2/main/SweetPotatoFamily.user.js
// @grant        none
// ==/UserScript==

let spfPaused = false;
let spfEpoch = 0;

/* ===== 肉塊／磁鐵自動吸取（精簡保留版） ===== */
(() => {
  'use strict';

  const VERSION = '2.0.0';
  const PICKUP_KINDS = new Set(['magnet', 'meat', 'chest', 'loot', 'card', 'egg']);
  const pickupArrays = new Set();
  const settings = { enabled: true, utility: true, chest: true, rewards: true };

  let panel = null;
  let statusEl = null;
  let toggleEl = null;
  let lastSeenCount = 0;
  let lastStatus = '';
  let gameCache = null;
  const pickupOwners = new WeakMap();
  let captureMode = '等待遊戲建立';

  // The Vite game module keeps its Game instance private. At document-start,
  // observe the one-time initialization of its `pickups` property. Its
  // transpiled class-field helper uses Object.defineProperty when a property
  // already exists on the prototype, otherwise direct assignment.
  function installGameCapture() {
    const originalDefine = Object.defineProperty;
    const oldDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, 'pickups');
    function record(owner, arr) {
      if (!owner || typeof owner !== 'object' || !Array.isArray(arr)) return;
      // Game has already initialized these adjacent fields when pickups is set.
      if (!Object.prototype.hasOwnProperty.call(owner, 'enemies') ||
          !Object.prototype.hasOwnProperty.call(owner, 'projectiles')) return;
      pickupOwners.set(arr, owner);
      gameCache = owner;
      captureMode = '已擷取遊戲實例';
    }
    // Do not overwrite a pre-existing prototype descriptor from another tool.
    if (!oldDescriptor) {
      originalDefine(Object.prototype, 'pickups', {
        configurable: true, enumerable: false,
        get() { return undefined; },
        set(value) {
          originalDefine(this, 'pickups', {
            value, writable: true, configurable: true, enumerable: true
          });
          record(this, value);
        }
      });
    }
    Object.defineProperty = function(target, key, descriptor) {
      const result = Reflect.apply(originalDefine, Object, [target, key, descriptor]);
      if (key === 'pickups' && descriptor && 'value' in descriptor)
        record(target, descriptor.value);
      return result;
    };
    // Keep the capture observer active across stage transitions. The game may
    // construct a NEW Game instance after returning to town; removing this
    // hook after the first capture leaves remote chest opening bound to the
    // previous run. Each new pickups array is mapped to its actual owner.
    // The descriptor remains configurable and writes an own property on first
    // assignment, so it does not keep intercepting subsequent reads/writes.

  }
  installGameCapture();

  function findGame(arr) {
    const candidate = pickupOwners.get(arr);
    if (candidate && candidate.pickups === arr && candidate.player &&
        Number.isFinite(candidate.player.x) && Number.isFinite(candidate.player.y))
      return candidate;
    // updatePickups() removes dead drops using this.pickups = this.pickups.filter(...).
    // This replaces the array without triggering push or the one-time property
    // initialization capture. Rebind the new array to its live Game owner.
    if (gameCache && gameCache.pickups === arr && gameCache.player &&
        Number.isFinite(gameCache.player.x) && Number.isFinite(gameCache.player.y)) {
      pickupOwners.set(arr, gameCache);
      return gameCache;
    }
    return null;
  }
  let lastRemoteChestAttempt = 0;
  let remoteChestError = '';
  function openChestRemotely(chest, game) {
    if (!settings.enabled || !settings.chest || !game || chest.dead || game.state !== 'playing') return;
    // In co-op the chest take/open path is synchronized by the host.
    // Do not bypass the network flow on either host or replica.
    if (game.coop || inPartyMode()) return;
    if (!Array.isArray(game.pickups) || !game.pickups.includes(chest)) return;
    if (!game.player || game.player.dead || game.openingChest) return;
    if (typeof game.tryOpenChest !== 'function' || typeof game.chestCost !== 'function') return;
    const cost = game.chestCost();
    if (!Number.isFinite(cost) || !Number.isFinite(game.zeny) || game.zeny < cost) return;
    // One attempt per interval, not per chest; tryOpenChest changes the game
    // state to levelup synchronously when a chest reward picker opens.
    const now = Date.now();
    if (now - lastRemoteChestAttempt < 400) return;
    lastRemoteChestAttempt = now;
    try {
      game.tryOpenChest(chest);
      remoteChestError = '';
    } catch (error) {
      remoteChestError = String(error?.message || error).slice(0, 120);
      console.warn('[HANS remote chest]', error);
    }
  }

  function isPickup(value) {
    try {
      return !!value && typeof value === 'object' &&
        PICKUP_KINDS.has(value.kind) &&
        Number.isFinite(value.x) && Number.isFinite(value.y) &&
        !!value.view && typeof value.update === 'function';
    } catch (_) {
      return false;
    }
  }

  // Capture only arrays receiving the game's meat/magnet pickup objects.
  function installPickupArrayObserver() {
    const proto = Array.prototype;
    const originalPush = proto.push;
    if (originalPush && originalPush.__hansUtilityLootHook) return;

    function observedPush(...items) {
      const result = Reflect.apply(originalPush, this, items);
      try {
        if (Array.isArray(this) && items.some(isPickup)) pickupArrays.add(this);
      } catch (_) {
        // Never interrupt the game's own array operation.
      }
      return result;
    }

    Object.defineProperty(observedPush, '__hansUtilityLootHook', { value: true });
    Object.defineProperty(proto, 'push', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: observedPush
    });
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      el.getClientRects().length > 0;
  }

  function inPartyMode() {
    const party = document.getElementById('run-party');
    return !!party && isVisible(party);
  }

  function applyMagnet(pickup) {
    if (!settings.enabled || !isPickup(pickup) || pickup.dead) return;
    if (pickup.kind === 'chest') return;
    const enabled = pickup.kind === 'meat' || pickup.kind === 'magnet'
      ? settings.utility
      : settings.rewards && (pickup.kind === 'loot' || pickup.kind === 'card' || pickup.kind === 'egg');
    if (!enabled) return;
    // In party replica mode collection is server-mediated; leave it to the game.
    if (inPartyMode()) return;
    try {
      pickup.magnet = true;
      pickup.vacuum = true;
    } catch (_) {
      // Some future game builds may seal pickup objects; simply skip those.
    }
  }

  function updateStatus(message, count = 0) {
    if (!statusEl) return;
    const extra = count ? ` · 監測 ${count}` : '';
    const next = `${message}${extra}`;
    if (next !== lastStatus) {
      statusEl.textContent = next;
      lastStatus = next;
    }
  }

  function collectUtilityPickups() {
    if (spfPaused) return;
    // When disabled, do not traverse pickup arrays at all.
    if (!settings.enabled || (!settings.utility && !settings.chest && !settings.rewards)) {
      updateStatus('所有自動吸取目前已停用。');
      return;
    }
    // Game replaces its pickups array whenever a dead drop is cleaned up.
    // Keep tracking the current array, even when no new drop was pushed yet.
    if (gameCache && Array.isArray(gameCache.pickups)) {
      pickupOwners.set(gameCache.pickups, gameCache);
      pickupArrays.add(gameCache.pickups);
    }
    if (!pickupArrays.size) {
      updateStatus('尚未偵測到肉塊／磁鐵／寶箱／裝備／卡片／寵物蛋資料；請進入冒險並等待掉落。');
      return;
    }

    let total = 0;
    const liveArrays = [];
    for (const arr of pickupArrays) {
      if (!Array.isArray(arr)) continue;
      liveArrays.push(arr);
      for (const pickup of arr) {
        if (!isPickup(pickup) || pickup.dead) continue;
        total++;
        if (pickup.kind === 'chest') openChestRemotely(pickup, findGame(arr));
        else applyMagnet(pickup);
      }
    }
    lastSeenCount = total;

    for (const arr of [...pickupArrays]) {
      if (!Array.isArray(arr) || (arr.length === 0 && liveArrays.length > 1) ||
          (gameCache && arr !== gameCache.pickups && pickupOwners.has(arr))) pickupArrays.delete(arr);
    }

    if (inPartyMode() && settings.enabled && (settings.utility || settings.rewards)) {
      updateStatus(`已偵測 ${total} 個肉塊／磁鐵／寶箱／獎勵；隊伍模式暫停自動吸取，避免同步問題。`, total);
    } else if (!settings.enabled || (!settings.utility && !settings.chest && !settings.rewards)) {
      updateStatus('所有自動吸取目前已停用。', total);
    } else {
      updateStatus(`偵測 ${total} 個掉落物；寶箱角色定位${gameCache?.player ? "成功" : "待確認"}（${captureMode}）${remoteChestError ? "；遠距開箱錯誤：" + remoteChestError : ""}。`, total);
    }
  }

  function setEnabled(value) {
    settings.enabled = !!value;
    if (toggleEl) {
      toggleEl.textContent = settings.enabled ? '已啟用' : '已暫停';
      toggleEl.classList.toggle('off', !settings.enabled);
    }
    if (!settings.enabled) updateStatus('自動吸取已暫停。', lastSeenCount);
  }

  function createPanel() {
    if (panel || !document.body) return;
    panel = document.createElement('section');
    panel.id = 'hans-auto-loot-panel'; // Shared mount point used by the other retained modules.
    panel.innerHTML = `
      <header class="hal-head">
        <strong>番薯大家族 <small>v${VERSION}</small></strong>
        <button type="button" class="hal-collapse" title="收合">−</button>
      </header>
      <div class="hal-body">
        <button type="button" class="hal-toggle">已啟用</button>
        <label><input type="checkbox" data-setting="utility" checked> 肉塊／磁鐵</label>
        <label><input type="checkbox" data-setting="chest" checked> 遠距自動開啟寶箱（單人）</label>
        <label><input type="checkbox" data-setting="rewards" checked> 自動吸取裝備／卡片／寵物蛋</label>
        <p class="hal-note">三種吸取項目及總開關皆預設啟用；寶箱使用原生開箱流程，不移動寶箱，Zeny 不足時不開啟。多人模式停用遠距開箱。F8 可快速暫停／啟用。</p>
        <div class="hal-status">等待肉塊／磁鐵／寶箱／裝備／卡片／寵物蛋資料…</div>
      </div>`;

    const style = document.createElement('style');
    style.textContent = `
      #hans-auto-loot-panel{position:fixed;right:16px;bottom:18px;z-index:2147483000;width:278px;max-height:85vh;overflow:auto;color:#f6edda;background:rgba(24,27,35,.96);border:1px solid rgba(231,190,112,.7);border-radius:10px;box-shadow:0 5px 22px rgba(0,0,0,.42);font:13px/1.45 system-ui,"Microsoft JhengHei",sans-serif;user-select:none}
      #hans-auto-loot-panel *{box-sizing:border-box}
      #hans-auto-loot-panel .hal-head{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:rgba(160,112,48,.24);border-radius:10px 10px 0 0;cursor:move}
      #hans-auto-loot-panel .hal-head strong{font-size:13px}#hans-auto-loot-panel .hal-head small{font-size:10px;color:#d7c6a6;font-weight:400}
      #hans-auto-loot-panel button{font:inherit;cursor:pointer;border:0;border-radius:6px;padding:5px 9px;color:#fff;background:#347b50}
      #hans-auto-loot-panel button.off{background:#8b4646}#hans-auto-loot-panel .hal-collapse{padding:1px 8px;background:transparent;font-size:18px}
      #hans-auto-loot-panel .hal-body{padding:9px 11px 10px;display:grid;gap:7px}
      #hans-auto-loot-panel .hal-body>label{display:flex;align-items:center;gap:7px;cursor:pointer}
      #hans-auto-loot-panel input{accent-color:#d6a74f;margin:0}
      #hans-auto-loot-panel .hal-toggle{width:100%;font-weight:700}
      #hans-auto-loot-panel .hal-note{margin:0;color:#cbb995;font-size:11px}
      #hans-auto-loot-panel .hal-status{padding:6px 7px;background:rgba(255,255,255,.07);border-radius:6px;color:#e5d6ba;font-size:11px;min-height:30px}
      #hans-auto-loot-panel.collapsed .hal-body{display:none}
    `;
    (document.head || document.documentElement).appendChild(style);
    document.body.appendChild(panel);

    statusEl = panel.querySelector('.hal-status');
    toggleEl = panel.querySelector('.hal-toggle');
    toggleEl.addEventListener('click', () => setEnabled(!settings.enabled));
    panel.querySelectorAll('input[data-setting]').forEach(input => {
      input.addEventListener('change', () => {
        settings[input.dataset.setting] = input.checked;
        collectUtilityPickups();
      });
    });
    panel.querySelector('.hal-collapse').addEventListener('click', () => {
      panel.classList.toggle('collapsed');
      panel.querySelector('.hal-collapse').textContent = panel.classList.contains('collapsed') ? '+' : '−';
    });

    // Draggable header. Panel interaction does not affect game controls.
    const head = panel.querySelector('.hal-head');
    let drag = null;
    head.addEventListener('pointerdown', event => {
      if (event.target.closest('button')) return;
      drag = {
        x: event.clientX,
        y: event.clientY,
        right: window.innerWidth - panel.getBoundingClientRect().right,
        bottom: window.innerHeight - panel.getBoundingClientRect().bottom
      };
      head.setPointerCapture?.(event.pointerId);
    });
    head.addEventListener('pointermove', event => {
      if (!drag) return;
      panel.style.right = `${Math.max(0, drag.right - (event.clientX - drag.x))}px`;
      panel.style.bottom = `${Math.max(0, drag.bottom - (event.clientY - drag.y))}px`;
    });
    head.addEventListener('pointerup', () => { drag = null; });
    head.addEventListener('pointercancel', () => { drag = null; });
  }

  function installInputGuard() {
    document.addEventListener('keydown', event => {
      if (spfPaused || !event.isTrusted) return;
      if (event.key.toLowerCase() === 'f8' &&
          !(event.target instanceof HTMLInputElement) &&
          !(event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault();
        setEnabled(!settings.enabled);
      }
    }, true);
  }

  installPickupArrayObserver();
  installInputGuard();

  function bootPanel() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', bootPanel, { once: true });
      return;
    }
    createPanel();
    collectUtilityPickups();
    window.setInterval(collectUtilityPickups, 500);
  }
  bootPanel();
})();

/* ===== 翻牌相關次數不限模組（全部刷新／單張重抽／專注／放逐；整合版 v0.8.3） ===== */
(() => {
  'use strict';

  const GLOBAL_KEY = '__HANS_REROLL_UNLIMITED_V083__';
  if (window[GLOBAL_KEY]) return;

  const nativeDefineProperty = Object.defineProperty;
  const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const nativeHasOwn = Object.prototype.hasOwnProperty;

  // These four counters back the full-deck reroll, single-card reroll,
  // Focus, and Banish actions in both level-up and chest pickers.
  const UNLIMITED_KEYS = new Set(['reroll', 'reroll_card', 'focus', 'banish']);

  const state = {
    enabled: true,
    installedAt: Date.now(),
    hookedRuns: 0,
    hookedMaxObjects: 0,
    counterCalls: { reroll: 0, reroll_card: 0, focus: 0, banish: 0 },
    lastHookAt: 0,
    hookReady: false,
    panel: null,
    note: '等待遊戲建立冒險物件…'
  };

  const leftProxySet = new WeakSet();
  const maxProxySet = new WeakSet();

  function wrapLeft(value) {
    if (!value || typeof value !== 'object') return value;
    if (leftProxySet.has(value)) return value;

    const proxy = new Proxy(value, {
      get(target, key, receiver) {
        if (UNLIMITED_KEYS.has(key) && state.enabled && !spfPaused) return 999999;
        return Reflect.get(target, key, receiver);
      },
      set(target, key, next, receiver) {
        if (UNLIMITED_KEYS.has(key) && state.enabled && !spfPaused) {
          // The game's actions use post-decrement (counter--). Keep the real
          // underlying counter consistent, while the UI reads the unlimited value.
          const before = Number(Reflect.get(target, key, target)) || 0;
          Reflect.set(target, key, Math.max(0, before - 1), target);
          state.counterCalls[key] = (state.counterCalls[key] || 0) + 1;
          updatePanel();
          return true;
        }
        return Reflect.set(target, key, next, receiver);
      }
    });

    leftProxySet.add(proxy);
    state.hookedRuns += 1;
    state.lastHookAt = Date.now();
    state.hookReady = true;
    state.note = '已接管刷新次數';
    updatePanel();
    return proxy;
  }

  function wrapMax(value) {
    if (!value || typeof value !== 'object') return value;
    if (maxProxySet.has(value)) return value;

    const proxy = new Proxy(value, {
      get(target, key, receiver) {
        if (UNLIMITED_KEYS.has(key) && state.enabled && !spfPaused) {
          const current = Number(Reflect.get(target, key, receiver)) || 0;
          // The game hides an action when its max entitlement is zero. Keep
          // each unlimited action visible as well as keeping its remaining count high.
          return Math.max(1, current);
        }
        return Reflect.get(target, key, receiver);
      }
    });

    maxProxySet.add(proxy);
    state.hookedMaxObjects += 1;
    updatePanel();
    return proxy;
  }

  function installMarker(name) {
    const existing = nativeGetOwnPropertyDescriptor(Object.prototype, name);
    if (existing && !existing.configurable) {
      throw new Error(`Object.prototype.${name} 已存在且不可設定`);
    }
    if (!existing) {
      // The game bundle's field helper checks `key in instance` before defining
      // the field. This marker routes only these two fields through defineProperty.
      nativeDefineProperty(Object.prototype, name, {
        configurable: true,
        enumerable: false,
        value: undefined,
        writable: true
      });
    }
  }

  try {
    installMarker('perksLeft');
    installMarker('perksMax');

    // The current game bundle captures Object.defineProperty at module evaluation
    // and uses it for fields found on the prototype chain. Intercepting that
    // definition lets us wrap the private run object's counters without needing
    // a window.game export or changing the website's server files.
    Object.defineProperty = function (target, key, descriptor) {
      if (key === 'perksLeft' && descriptor && nativeHasOwn.call(descriptor, 'value')) {
        let current = wrapLeft(descriptor.value);
        return nativeDefineProperty(target, key, {
          configurable: true,
          enumerable: descriptor.enumerable !== false,
          get() { return current; },
          set(next) { current = wrapLeft(next); }
        });
      }

      if (key === 'perksMax' && descriptor && nativeHasOwn.call(descriptor, 'value')) {
        let current = wrapMax(descriptor.value);
        return nativeDefineProperty(target, key, {
          configurable: true,
          enumerable: descriptor.enumerable !== false,
          get() { return current; },
          set(next) { current = wrapMax(next); }
        });
      }

      return nativeDefineProperty(target, key, descriptor);
    };

    state.note = '攔截器已就緒，等待遊戲物件';
  } catch (error) {
    state.note = `安裝失敗：${error && error.message ? error.message : String(error)}`;
    console.error('[HANS Integrated Tools] reroll hook install failed:', error);
  }

  nativeDefineProperty(window, GLOBAL_KEY, {
    configurable: false,
    enumerable: false,
    writable: false,
    value: state
  });

  function ensurePanel() {
    if (!document.documentElement || state.panel) return;

    // Attach reroll controls to the existing Auto-Loot panel, so the user installs
    // and operates only one userscript and sees only one consolidated panel.
    const host = document.querySelector('#hans-auto-loot-panel .hal-body');
    if (!host) return;

    const section = document.createElement('section');
    section.id = 'hans-reroll-unlimited-panel';
    section.className = 'hru-section';
    section.innerHTML = `
      <div class="hru-title">翻牌刷新（技能／寶箱）</div>
      <div class="hru-status">狀態：<span class="hru-note"></span></div>
      <div class="hru-info">已接管遊戲物件：<b class="hru-hooked">0</b></div>
      <div class="hru-info">本次冒險已使用：</div>
      <div class="hru-info hru-count">全部刷新 0 · 單張重抽 0 · 專注 0 · 放逐 0</div>
      <button type="button" class="hru-toggle">無限次數：啟用</button>
      <div class="hru-foot">支援：全部刷新／單張重抽／專注／放逐（技能與寶箱）</div>`;

    const style = document.createElement('style');
    style.textContent = `
      #hans-auto-loot-panel .hru-section{margin-top:2px;padding-top:8px;border-top:1px solid rgba(255,255,255,.15);display:grid;gap:5px}
      #hans-auto-loot-panel .hru-title{font-size:12px;font-weight:700;color:#f2d9a8}
      #hans-auto-loot-panel .hru-status{color:#c7d6f5;font-size:11px;overflow-wrap:anywhere}
      #hans-auto-loot-panel .hru-info{margin:0;color:#d7deee;font-size:11px}
      #hans-auto-loot-panel .hru-count{font-size:10px;line-height:1.45;overflow-wrap:anywhere;color:#f0d9ac}
      #hans-auto-loot-panel .hru-toggle{width:100%;font-weight:700;background:#216b4b}
      #hans-auto-loot-panel .hru-foot{color:#cbb995;font-size:10px}`;

    (document.head || document.documentElement).appendChild(style);
    host.appendChild(section);
    state.panel = section;
    section.querySelector('.hru-toggle').addEventListener('click', () => {
      state.enabled = !state.enabled;
      updatePanel();
    });
    updatePanel();
  }

  function updatePanel() {
    const panel = state.panel;
    if (!panel) return;
    const note = panel.querySelector('.hru-note');
    const hooked = panel.querySelector('.hru-hooked');
    const count = panel.querySelector('.hru-count');
    const toggle = panel.querySelector('.hru-toggle');
    if (note) note.textContent = state.note;
    if (hooked) hooked.textContent = String(state.hookedRuns);
    if (count) {
      const c = state.counterCalls;
      count.textContent = `全部刷新 ${c.reroll} · 單張重抽 ${c.reroll_card} · 專注 ${c.focus} · 放逐 ${c.banish}`;
    }
    if (toggle) {
      toggle.textContent = `無限次數：${state.enabled ? '啟用' : '停用'}`;
      toggle.style.background = state.enabled ? '#216b4b' : '#6b4550';
    }
  }

  const panelTimer = setInterval(() => {
    ensurePanel();
    if (Date.now() - state.installedAt > 12000 && !state.hookReady && state.note === '攔截器已就緒，等待遊戲物件') {
      state.note = '尚未攔截到遊戲物件；可能是注入時機不符';
      updatePanel();
    }
  }, 250);

  window.addEventListener('beforeunload', () => clearInterval(panelTimer), { once: true });
})();


/* ===== 技能／寶箱偏好自動選擇＋Keyword 自動放逐（整合版 v0.8.3） ===== */
(() => {
  'use strict';

  const GLOBAL_KEY = '__HANS_AUTO_CHOICE_V083__';
  if (window[GLOBAL_KEY]) return;

  const STORAGE_KEY = 'hans-ro-toolkit-auto-choice-v070_BETA2';
  const defaults = {
    skillEnabled: false,
    stopFlipEnabled: false,
    stopFlipLevel: 300,
    chestEnabled: false,
    skillPriority: '',
    chestPriority: '',
    chestAutoReroll: false,
    firstFallback: false,
    banishEnabled: false,
    banishKeywords: '',
    specialEnabled: false,
    specialSkills: ['', '', '', '', '', ''],
    specialCounts: [1, 1, 1, 1, 1, 1]
  };
  const state = {
    ...defaults,
    panel: null,
    statusEl: null,
    lastSignature: '',
    busy: false,
    lastDecision: '',
    choiceRetrySignature: '',
    choiceRetryCount: 0,
    choiceLastAt: 0,
    chestRerollCount: 0,
    chestRerollLastAt: 0,
    banishedLabels: new Set(),
    specialStages: new Map(),
    specialPending: null,
    specialPendingAt: 0,
    stopFlipLastClickAt: 0,
    stopFlipHandled: false,
    lastObservedLevel: 0,
    lastOpenAt: 0
  };

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      for (const key of Object.keys(defaults)) {
        if (key === 'specialSkills' && Array.isArray(saved[key])) {
          state[key] = Array.from({length: 6}, (_, i) => typeof saved[key][i] === 'string' ? saved[key][i] : '');
        } else if (key === 'specialCounts') {
          state[key] = Array.from({length: 6}, (_, i) => Math.min(999, Math.max(1, Math.floor(Number(saved[key]?.[i]) || 1))));
        } else if (typeof saved[key] === typeof defaults[key]) state[key] = saved[key];
      }
    } catch (_) { /* Use defaults when storage is unavailable or invalid. */ }
  }

  function saveSettings() {
    try {
      const saved = {};
      for (const key of Object.keys(defaults)) saved[key] = state[key];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch (_) {
      setStatus('設定無法寫入瀏覽器儲存空間；本次頁面仍可使用。');
    }
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      !el.classList.contains('hidden') && el.getClientRects().length > 0;
  }

  function normalize(value) {
    return String(value || '')
      .normalize('NFKC')
      .toLocaleLowerCase()
      .replace(/[\s\u3000·・,，、;；:：+＋()[\]{}「」『』]/g, '');
  }

  function parsePriority(value) {
    return String(value || '')
      .split(/[\n\r,，、;；]+/)
      .map(x => x.trim())
      .filter(Boolean);
  }

  function getPicker() {
    const picker = document.getElementById('picker');
    if (!visible(picker) || picker.classList.contains('closing')) return null;
    const cardsRoot = document.getElementById('pk-cards');
    if (!cardsRoot) return null;
    const cards = [...cardsRoot.querySelectorAll('.pk-card')];
    return cards.length ? { picker, cards, cardsRoot } : null;
  }

  function classifyPicker(picker) {
    const title = document.getElementById('pk-title')?.textContent || '';
    const subtitle = document.getElementById('pk-sub')?.textContent || '';
    const gain = document.getElementById('pk-gain');
    const sockets = document.getElementById('lu-sockets');
    const combined = `${title} ${subtitle}`;

    // Classify chest first: its picker exposes the equipment socket panel and a
    // chest title / Zeny price. This also avoids mistaking other reward pickers.
    if (visible(sockets) &&
        (/(cofre|treasure\s*chest|chest|寶箱|宝箱|開箱|开箱)/i.test(combined) ||
         /(?:zeny|[-−]\s*[\d,]+)/i.test(subtitle))) {
      return 'chest';
    }

    // The game localizes the title. Prefer the visible gain line, but also
    // recognize localized level-up titles if CSS/layout temporarily hides it.
    const gainText = String(gain?.textContent || '').trim();
    const hasGain = !!gainText; // The game writes this only for the level-up picker.
    const levelTitle = /(level\s*up|subiste\s*de\s*nivel|升[級级]|升等|提升等級)/i.test(combined);
    if (hasGain || levelTitle) return 'skill';

    return null;
  }

  function cardLabel(card) {
    const name = card.querySelector('.pk-name');
    const sub = card.querySelector('.pk-sub');
    const badge = card.querySelector('.pk-badge');
    const text = [name?.textContent, sub?.textContent, badge?.textContent, card.innerText, card.textContent]
      .filter(Boolean).join(' ');
    return text.trim();
  }

  function chooseKeywordIndex(cards, keywords) {
    if (!keywords.length) return -1;
    const labels = cards.map(card => normalize(cardLabel(card)));
    // Continue to the next matching card after a previous banish in this picker.
    for (const keyword of keywords) {
      const needle = normalize(keyword);
      if (!needle) continue;
      const found = labels.findIndex((label, index) =>
        label.includes(needle) &&
        !isProtectedSpecial(cards[index]) &&
        !state.banishedLabels.has(normalize(
          (cards[index].querySelector('.pk-name')?.textContent || cardLabel(cards[index])).trim()
        ))
      );
      if (found >= 0) return found;
    }
    return -1;
  }

  // The game's Banish button is rendered BELOW the card as a sibling control
  // inside the card slot. Search the slot/parent, not only descendants of .pk-card.
  // Never click the card itself: that would select the skill/item instead.
  function findBanishControl(card) {
    const slot = card.closest('.pk-slot');
    const scopes = [...new Set([
      slot,
      card.parentElement,
      card.closest('#pk-cards')
    ].filter(Boolean))];
    const selector = 'button,[role="button"],[data-action],.pk-banish,[aria-label],[title]';
    const candidates = scopes.flatMap(scope => [...scope.querySelectorAll(selector)]);
    const words = /(banish|exile|放逐|除外|移除)/i;
    return candidates.find(el => {
      if (!visible(el) || el === card || el.classList.contains('pk-card')) return false;
      // The correct control sits outside the card, normally directly below it.
      if (el.closest('.pk-card')) return false;
      if (slot && !slot.contains(el)) return false;
      const description = [
        el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'),
        el.getAttribute('data-action'), el.className
      ].filter(Boolean).join(' ');
      return words.test(description);
    }) || null;
  }

  function chooseIndex(cards, priorities) {
    if (!priorities.length) return -1;
    const labels = cards.map(card => normalize(cardLabel(card)));
    for (const preferred of priorities) {
      const needle = normalize(preferred);
      if (!needle) continue;
      const found = labels.findIndex(label => label.includes(needle));
      if (found >= 0) return found;
    }
    return -1;
  }

  function setStatus(message) {
    if (state.statusEl && state.statusEl.textContent !== message) state.statusEl.textContent = message;
  }

  function wait(ms) {
    return new Promise(resolve => window.setTimeout(resolve, ms));
  }

  async function performBanish(kind, index, signature, label) {
    if (state.busy) return;
    state.busy = true;
    state.lastDecision = signature;
    const epoch = spfEpoch;
    try {
      await wait(420 + document.querySelectorAll('#pk-cards .pk-card').length * 120 + 180);
      if (spfPaused || epoch !== spfEpoch) return;
      const current = getPicker();
      if (!current || state.lastDecision !== signature || index >= current.cards.length ||
          classifyPicker(current.picker) !== kind) {
        setStatus('放逐畫面已變更；本次自動放逐取消，請手動處理。');
        return;
      }
      const target = current.cards[index];
      if (!target || !target.isConnected) {
        setStatus('目標卡片已更新；本次自動放逐取消。');
        return;
      }
      if ((target.querySelector('.pk-name')?.textContent||'').trim() !== label) return;
      const control = findBanishControl(target);
      if (!control) {
        setStatus(`命中放逐關鍵字「${label}」，但卡片下方找不到可辨識的放逐按鈕；為避免誤選，已停止自動操作。`);
        return;
      }
      control.click();
      state.banishedLabels.add(normalize(label));
      setStatus(`已對「${label}」送出放逐操作；等待遊戲更新選單…`);
      // Let the game finish the banish animation and rebuild the picker.
      await wait(700);
      const latest = getPicker();
      if (!latest) {
        setStatus(`已放逐「${label}」；等待下一個選擇畫面。`);
      } else {
        setStatus(`已處理「${label}」；重新檢查剩餘技能並接續自動選擇。`);
      }
    } catch (error) {
      console.warn('[HANS Auto Banish] operation failed:', error);
      setStatus('自動放逐沒有完成，請手動放逐。');
    } finally {
      state.busy = false;
      // A MutationObserver may have fired while busy and been intentionally ignored.
      // Clear the old decision and inspect the latest picker after the action settles.
      state.lastSignature = '';
      state.lastDecision = '';
      window.setTimeout(() => inspectPicker(), 120);
    }
  }

  // Only use the game's own full-deck reroll button. Do not simulate a card click.
  // Continue rerolling until a preferred item appears or the game disables reroll.
  async function performChestReroll(signature) {
    if (state.busy) return;
    const bar = document.getElementById('pk-bar');
    // A picker can have multiple bar actions; identify the full-deck reroll.
    const reroll = [...(bar?.querySelectorAll('.pk-act[data-act^="bar:"]:not([disabled])') || [])]
      .find(el => /重抽整組|全部刷新|整組重抽|reroll deck|reroll all|refresh all|刷新整組/i.test(
        `${el.textContent || ''} ${el.title || ''}`));
    if (!reroll) {
      setStatus('寶箱沒有符合偏好道具，但「重抽整組」按鈕不可用；等待手動選擇。');
      return;
    }
    state.busy = true;
    state.lastDecision = signature;
    const epoch = spfEpoch;
    try {
      // Wait for the game's card entrance lock before pressing its real control.
      await wait(420 + document.querySelectorAll('#pk-cards .pk-card').length * 120 + 180);
      if (spfPaused || epoch !== spfEpoch) return;
      const current = getPicker();
      if (!current || classifyPicker(current.picker) !== 'chest' ||
          !state.chestEnabled || !state.chestAutoReroll ||
          state.lastDecision !== signature || !reroll.isConnected || reroll.disabled) return;
      reroll.click();
      state.chestRerollCount++;
      state.chestRerollLastAt = Date.now();
      setStatus(`寶箱無符合偏好道具，已按「重抽整組」第 ${state.chestRerollCount} 次；等待新道具…`);
      await wait(750);
    } catch (error) {
      console.warn('[HANS chest reroll]', error);
      setStatus('寶箱自動重抽失敗，請手動處理。');
    } finally {
      state.busy = false;
      state.lastDecision = '';
      state.lastSignature = '';
      window.setTimeout(inspectPicker, 150);
    }
  }

  async function performChoice(kind, index, signature, label) {
    if (state.busy) return;
    state.busy = true;
    state.lastDecision = signature;
    const epoch = spfEpoch;
    try {
      // The game's own picker refuses selections for 380 + 120 ms per card.
      // Wait beyond that animation/lock period before invoking its actual click handler.
      await wait(420 + document.querySelectorAll('#pk-cards .pk-card').length * 120 + 180);
      if (spfPaused || epoch !== spfEpoch) return;
      const current = getPicker();
      if (!current || state.lastDecision !== signature || index >= current.cards.length) {
        setStatus('選擇視窗已變更；本次自動選擇取消，請手動選擇。');
        return;
      }
      const currentKind = classifyPicker(current.picker);
      if (currentKind !== kind) {
        setStatus(`已偵測到選單，但類型判斷改變（${currentKind || '未辨識'}）；請手動選擇。`);
        return;
      }
      const target = current.cards[index];
      if (!target || !target.isConnected) {
        setStatus('技能／道具卡片已更新；本次自動選擇取消。');
        return;
      }
      // Record the actual click time. A failed game-side click must not lock
      // the same visible picker forever; inspectPicker can retry cautiously.
      state.choiceLastAt = Date.now();
      state.choiceRetrySignature = signature;
      state.choiceRetryCount += 1;
      const learning=kind==='skill'&&!!target.querySelector('.pk-ribbon');
      const beforeSlots=new Set([...document.querySelectorAll('#lu-sockets .skill-slot[data-skill],#skillbar .skill-slot[data-skill]')].map(e=>e.dataset.skill));
      if((target.querySelector('.pk-name')?.textContent||'').trim()!==label)return;
      target.click();
      if(kind==='chest'){
        await wait(260);
        const after=getPicker();
        if(!after || classifyPicker(after.picker)!=='chest') chestCollected.add(chestName(label));
      }
      if(learning){
        await wait(260);
        const afterSlots=[...document.querySelectorAll('#lu-sockets .skill-slot[data-skill],#skillbar .skill-slot[data-skill]')];
        if(afterSlots.some(e=>!beforeSlots.has(e.dataset.skill)))learnedNames.add(skillKey(label));
      }
      setStatus(`已送出自動選擇（第 ${state.choiceRetryCount} 次）：${kind === 'skill' ? '技能' : '寶箱道具'}「${label}」`);

      // If the chosen chest item replaces an equipped item, the game opens a
      // second confirmation face. Confirm only that exact preference-selected card.
      await wait(260);
      if (spfPaused || epoch !== spfEpoch) return;
      const latest = getPicker();
      if (!latest || state.lastDecision !== signature) return;
      const slot = latest.picker.querySelectorAll('#pk-cards .pk-slot')[index];
      if (slot && slot.classList.contains('asking')) {
        const yes = slot.querySelector('[data-yes]');
        if (yes && visible(yes)) {
          yes.click();
          setStatus(`已確認替換並選擇：${label}`);
        }
      }
    } catch (error) {
      console.warn('[HANS Auto Choice] selection failed:', error);
      setStatus('自動選擇沒有完成，請手動點選。');
    } finally {
      state.busy = false;
    }
  }

  // Each configured skill has its own one-time select -> banish -> done lifecycle.
  // Exact normalized name matching avoids accidental substring matches.
  function isProtectedSpecial(card) {
    const name = normalize(card.querySelector('.pk-name')?.textContent || '');
    return state.specialEnabled && !!name && state.specialSkills.some(value => normalize(value) === name);
  }

  function specialMatch(cards) {
    if (!state.specialEnabled) return null;
    const configured = state.specialSkills.map((name, slot) => ({name: normalize(name), slot})).filter(x => x.name);
    for (const {name, slot} of configured) {
      if (configured.some(x => x.name === name && x.slot < slot)) continue;
      if (state.specialStages.get(slot) === -1) continue;
      const index = cards.findIndex(card => normalize(card.querySelector('.pk-name')?.textContent || '') === name);
      if (index >= 0) return {index, slot, name};
    }
    return null;
  }

  async function performSpecial(kind, match, signature, label) {
    if (state.busy || !['skill', 'chest'].includes(kind)) return;
    state.busy = true;
    state.lastDecision = signature;
    const stage = state.specialStages.get(match.slot) || 0;
    try {
      await wait(420 + document.querySelectorAll('#pk-cards .pk-card').length * 120 + 180);
      const current = getPicker();
      if (!current || classifyPicker(current.picker) !== kind ||
          state.lastDecision !== signature ||
          normalize(current.cards[match.index]?.querySelector('.pk-name')?.textContent || '') !== match.name) {
        setStatus('指定技能／寶箱道具選單已變更，這次不操作。');
        return;
      }
      if (stage < state.specialCounts[match.slot]) {
        current.cards[match.index].click();
        // Do not count a selection merely because the click handler was invoked.
        // A closed picker indicates the game accepted the selection.
        await wait(260);
        if (kind === 'chest') {
          const latest = getPicker();
          const slot = latest?.picker.querySelectorAll('#pk-cards .pk-slot')[match.index];
          if (latest && classifyPicker(latest.picker) === kind &&
              normalize(latest.cards[match.index]?.querySelector('.pk-name')?.textContent || '') === match.name &&
              slot?.classList.contains('asking')) {
            const yes = slot.querySelector('[data-yes]');
            if (!yes || !visible(yes)) { setStatus('指定寶箱道具等待手動確認替換，未累計。'); return; }
            yes.click();
          }
        }
        await wait(420);
        const afterClick = getPicker();
        const afterSignature = afterClick ? `${classifyPicker(afterClick.picker)}|${document.getElementById('pk-title')?.textContent || ''}|${afterClick.cards.map(cardLabel).join('|')}` : '';
        if (!afterClick || afterSignature !== signature) {
          // The game may open the next level-up picker without an observable closed frame.
          state.specialStages.set(match.slot, stage + 1);
          state.specialPending = null;
          setStatus(`指定技能／寶箱道具「${label}」已選擇 ${stage + 1}/${state.specialCounts[match.slot]} 次；達標後下次出現時放逐。`);
        } else {
          // Keep the first-click confirmation pending, but do not freeze automation forever.
          state.specialPending = {slot: match.slot, name: match.name, signature};
          state.specialPendingAt = Date.now();
          setStatus(`已點選「${label}」，等待選單更新後累計選擇次數。`);
        }
      } else {
        const control = findBanishControl(current.cards[match.index]);
        if (!control) {
          setStatus(`指定技能／寶箱道具「${label}」找不到卡片下方放逐按鈕，未執行放逐。`);
          return;
        }
        control.click();
        state.specialStages.set(match.slot, -1);
        state.banishedLabels.add(normalize(label));
        setStatus(`指定技能／寶箱道具「${label}」達指定次數後已送出放逐；此欄位本局不再執行。`);
        await wait(700);
      }
    } catch (error) {
      console.warn('[HANS special skill]', error);
      setStatus('指定技能／寶箱道具操作失敗，請手動處理。');
    } finally {
      state.busy = false;
      state.lastSignature = '';
      state.lastDecision = '';
      window.setTimeout(inspectPicker, 120);
    }
  }

  // The updated game stores a level-up card until the player clicks 開啟（B）.
  // Reuse the existing stopFlipEnabled/stopFlipLevel preference as the cap.
  function readPickerLevel(current) {
    const gain = document.getElementById('pk-gain')?.textContent || '';
    const sub = document.getElementById('pk-sub')?.textContent || '';
    const text = `${gain} ${sub} ${current?.picker?.textContent || ''}`;
    const match = `${gain} ${sub}`.match(/(?:\bLv\.?|等級|等级)\s*[:：]?\s*(\d{1,5})/i)
      || text.match(/(?:▲|\bLv\.?)\s*(\d{1,5})\s*[:：]?\s*(?:傷害|伤害|HP)/i);
    if (match) state.lastObservedLevel = Number(match[1]);
    return state.lastObservedLevel;
  }

  function handleSavedLevelCard() {
    if (!activeSkillProfile?.().some(x => String(x || "").trim())) return;
    if (getPicker()) return;
    // Avoid unrelated '開啟' controls; require the nearby saved-card indicator.
    const candidates = [...document.querySelectorAll('button,[role="button"]')]
      .filter(el => visible(el) && !el.disabled && /^(?:開啟|开启)\s*[（(]\s*B\s*[）)]\s*$/i.test((el.textContent || '').trim()));
    if (candidates.length !== 1) return;
    const button = candidates[0];
    const context = button.parentElement?.parentElement?.textContent || '';
    if (!/(?:已保存|已儲存|已储存)\s*[:：]?\s*卡片\s*\d+/i.test(context)) return;
    if (Date.now() - state.lastOpenAt < 1800) return;
    state.lastOpenAt = Date.now();
    setStatus('自動開啟已保存技能卡片。');
    button.click();
  }

  function effectOrder(v){return String(v||'目標、急速、傷害、範圍').split('、').map(x=>({'目標數':'目標','傷害量':'傷害','冷卻時間':'急速','作用範圍':'範圍'}[x]||x));}
  let activeFullProfile = null;
  let activeChestProfile = null;
  let activeSkillProfile = null;
  function chestName(value) {
    return String(value || '').normalize('NFKC').trim().replace(/\s*\+\s*\d+\s*$/, '').replace(/\s+/g, '').toLowerCase();
  }
  const chestCollected = new Set();
  let chestFull = false;
  function chestRank(cards, items, picker) {
    const wanted = items.map(chestName).filter(Boolean);
    const matches = [];
    const sockets = picker?.querySelector('#lu-sockets') || document.getElementById('lu-sockets');
    const count = (sockets?.textContent || '').match(/(?:道具|寶箱)\s*(\d+)\s*\/\s*(\d+)/);
    if (count && +count[2] > 0 && +count[1] >= +count[2]) chestFull = true;
    cards.forEach((card, index) => {
      const raw = card.querySelector('.pk-name')?.textContent || '';
      const name = chestName(raw);
      if (!name) return;
      const slot = items.findIndex(item => chestName(item) === name);
      if (slot < 0) return;
      const owned = /[+＋]\s*[1-9]\d*\s*$/.test(raw.normalize('NFKC'));
      if (owned) chestCollected.add(name);
      matches.push({index, slot, owned});
    });
    const complete = chestFull || wanted.every(name => chestCollected.has(name));
    const eligible = complete ? matches : matches.filter(c => !c.owned && !chestCollected.has(chestName(items[c.slot])));
    eligible.sort((a,b) => b.slot-a.slot);
    return eligible[0]?.index ?? -1;
  }
  document.addEventListener('spf-resume-work',()=>{
    state.lastSignature='';state.lastDecision='';state.choiceRetrySignature='';state.choiceRetryCount=0;state.choiceLastAt=0;state.chestRerollLastAt=0;state.lastOpenAt=0;
    inspectPicker();
  });
  const learnedNames = new Set();
  const skillKey = n => /^普通攻擊|^攻擊\s*[:：]/.test(String(n||'')) ? '普通攻擊' : normalize(n||'');
  let learningComplete = false;
  function allSkillsLearned(){
    if(learningComplete)return true;
    const names=(activeFullProfile?.()?.skills||[]).filter(Boolean);
    const sockets=document.getElementById('lu-sockets');
    const current=getPicker();
    if(current&&classifyPicker(current.picker)==='skill'&&visible(sockets)){
      const count=(sockets.querySelector('span')?.textContent||'').match(/(\d+)\s*\/\s*(\d+)/);
      if(count&&Number(count[2])>0&&Number(count[1])>=Number(count[2]))learningComplete=true;
      const slots=[...sockets.querySelectorAll('.skill-slot:not(.basic)[data-skill]')];
      if(slots.length&& !sockets.querySelector('.skill-slot.empty') && count&&slots.length>=Number(count[2]))learningComplete=true;
    }
    if(document.querySelector('#lu-sockets .skill-slot.basic[data-skill],#skillbar .skill-slot.basic[data-skill]')) learnedNames.add('普通攻擊');
    if(names.length&&names.every(n=>learnedNames.has(skillKey(n))))learningComplete=true;
    return learningComplete;
  }
  let nativeAuto=false, nativePending=0;
  function nativeAutoCheck(current){
    if(nativeAuto)return true;
    const mode=activeFullProfile?.()?.auto;
    if(!mode||mode==='不啟用')return false;
    const compact=t=>String(t||'').replace(/\s+/g,'');
    const confirm=[...document.querySelectorAll('button,[role="button"]')].find(e=>visible(e)&&compact(e.textContent)==='確定，自動選');
    if(nativePending){
      if(confirm&&compact(confirm.parentElement?.parentElement?.textContent).includes('本局不能取消')){confirm.click();nativeAuto=true;nativePending=0;return true;}
      if(Date.now()-nativePending<2500)return true;
      nativePending=0;return false;
    }
    if(!current)return false;
    if(mode==='技能欄滿'&&!allSkillsLearned())return false;
    const text=current.picker.innerText||'';
    const full=(re)=>{const m=text.match(re);return !!m&&+m[2]>0&&+m[1]>=+m[2];};
    const sk=full(/技能\s*(\d+)\s*\/\s*(\d+)/), ch=full(/(?:寶箱|道具)\s*(\d+)\s*\/\s*(\d+)/);
    const ok=mode==='技能欄滿'?sk:mode==='寶箱欄滿'?ch:false;
    if(!ok)return false;
    const el=[...current.picker.querySelectorAll('label,button,[role="checkbox"],span')].find(e=>visible(e)&&compact(e.textContent)==='我很強，自動選');
    if(!el)return false;
    nativePending=Date.now();el.click();window.setTimeout(inspectPicker,150);return true;
  }
  function inspectPicker() {
    if (spfPaused) return;
    const current = getPicker();
    if (state.busy) return;
    if(nativeAutoCheck(current))return;
    if (state.specialPending) {
      if (!current) {
        state.specialStages.set(state.specialPending.slot, (state.specialStages.get(state.specialPending.slot) || 0) + 1);
        state.specialPending = null;
      } else {
        const pendingSignature = `${classifyPicker(current.picker)}|${document.getElementById('pk-title')?.textContent || ''}|${current.cards.map(cardLabel).join('|')}`;
        if (pendingSignature !== state.specialPending.signature) {
          state.specialStages.set(state.specialPending.slot, (state.specialStages.get(state.specialPending.slot) || 0) + 1);
          state.specialPending = null;
          state.lastSignature = '';
        } else if (Date.now() - state.specialPendingAt > 2500) {
          // Same cards still visible: do not assume the click was accepted.
          // Release the lock and retry the first selection only when cards change.
          state.specialPending = null;
          state.lastSignature = pendingSignature;
          setStatus('指定技能／寶箱道具點擊後選單未變更；暫停重複點擊，請確認遊戲是否接受選擇。');
        } else return;
      }
    }
    if (!current) {
      handleSavedLevelCard();
      state.lastSignature = '';
      state.lastDecision = '';
      state.choiceRetrySignature = '';
      state.choiceRetryCount = 0;
      state.choiceLastAt = 0;
      state.banishedLabels.clear();
      state.chestRerollCount = 0;
      return;
    }

    const kind = classifyPicker(current.picker);
    if (!kind) return;
    if (kind === 'skill') readPickerLevel(current);

    const labels = current.cards.map(cardLabel);
    const signature = `${kind}|${document.getElementById('pk-title')?.textContent || ''}|${labels.join('|')}`;
    // Only retry ordinary card selection when the same picker is still
    // visible after a reasonable confirmation window. Do not automatically
    // retry banishment, rerolls or special-skill actions.
    if (signature === state.choiceRetrySignature && state.choiceRetryCount > 0) {
      const elapsed = Date.now() - state.choiceLastAt;
      if (elapsed < 3000) return;
      if (state.choiceRetryCount >= 3) {
        setStatus('自動選擇已重試 3 次，畫面仍未更新；為避免誤點已停止重試，請手動處理。');
        return;
      }
      state.lastSignature = '';
      state.lastDecision = '';
      setStatus(`技能／道具選單仍未更新，準備重新確認並重試（${state.choiceRetryCount}/3）。`);
    } else if (signature !== state.choiceRetrySignature) {
      state.choiceRetrySignature = '';
      state.choiceRetryCount = 0;
      state.choiceLastAt = 0;
    }
    if (signature === state.lastSignature || signature === state.lastDecision) return;

    if (kind === 'chest' && activeChestProfile) {
      const items = activeChestProfile();
      if (!items.some(x => chestName(x))) return;
      state.chestEnabled = true;
      state.chestAutoReroll = true;
      state.lastSignature = signature;
      const index = chestRank(current.cards, items, current.picker);
      if (index >= 0) {
        performChoice(kind, index, signature, current.cards[index].querySelector('.pk-name').textContent.trim());
      } else {
        performChestReroll(signature);
      }
      return;
    }
    if(kind==='skill' && activeFullProfile){
      const p=activeFullProfile(); const names=p.skills||[];
      if(!names.some(Boolean))return;
      const candidates=current.cards.map((card,index)=>{
        const name=(card.querySelector('.pk-name')?.textContent||'').trim();
        const slot=names.findIndex(n=>n&&(normalize(n)===normalize(name)||(/^普通攻擊/.test(n)&&/^(普通攻擊|攻擊\s*[:：])/.test(name))));
        const txt=(card.innerText||card.textContent||'').normalize('NFKC');
        const sub=card.querySelector('.pk-sub')?.textContent||'';
        const level=sub.match(/(?:Lv\.?|Nv\.?|等級)\s*(\d+)/i)||sub.match(/(\d+)\s*(?:→|->)\s*\d+/);
        const fresh=!!card.querySelector('.pk-ribbon')||/新技能|學習技能|NEW/i.test(txt);
        if(slot>=0&&!fresh&&level&&Number(level[1])>=1)learnedNames.add(skillKey(names[slot]));
        const order=effectOrder(p.mode==='共用強化優先'?p.common:p.effects?.[slot]);
        const values=order.map((e,i)=>{const m=e!=='不指定'&&txt.match(new RegExp(e+'\\s*[:：]?\\s*[+＋]\\s*(\\d+(?:\\.\\d+)?)'));return m?{rank:i,value:Number(m[1])}:null;}).filter(Boolean);
        const best=values[0]||{rank:99,value:0};
        const cap=Number(p.levels?.[slot]);
        return {index,name,slot,fresh,rank:best.rank,value:best.value,capped:!fresh&&!!level&&cap>0&&Number(level[1])>=cap};
      });
      const eligible=candidates.filter(c=>c.slot>=0&&!c.capped);
      if(!allSkillsLearned()){
        const fresh=eligible.filter(c=>c.fresh&&!learnedNames.has(skillKey(names[c.slot]))).sort((a,b)=>a.slot-b.slot)[0];
        if(fresh){state.lastSignature=signature;performChoice(kind,fresh.index,signature,fresh.name);return;}
        // No upgrade or banishment before all configured skills are acquired.
        const reroll=[...current.picker.querySelectorAll('#pk-bar .pk-act:not([disabled])')].find(e=>/重抽整組|全部重抽|Reroll deck/i.test(e.textContent||''));
        if(reroll&&visible(reroll)){
          state.busy=true;state.lastSignature=signature;const epoch=spfEpoch;
          wait(420+current.cards.length*120+180).then(()=>{
            if(!spfPaused&&epoch===spfEpoch&&!allSkillsLearned()&&reroll.isConnected&&!reroll.disabled&&getPicker()?.picker===current.picker)reroll.click();
            return wait(750);
          }).finally(()=>{state.busy=false;state.lastSignature='';state.lastDecision='';window.setTimeout(inspectPicker,150);});
        }
        return;
      }
      eligible.sort((a,b)=>Number(b.fresh)-Number(a.fresh)||(a.fresh&&b.fresh?a.slot-b.slot:p.mode==='共用強化優先'?a.rank-b.rank||a.slot-b.slot||b.value-a.value:a.slot-b.slot||a.rank-b.rank||b.value-a.value));
      state.lastSignature=signature;
      const preferred=eligible.find(c=>c.fresh||c.rank<99);
      if(preferred){performChoice(kind,preferred.index,signature,preferred.name);return;}
      const unwanted=candidates.find(c=>c.name&&(c.slot<0||c.capped)&&!state.banishedLabels.has(normalize(c.name))&&findBanishControl(current.cards[c.index]));
      if(unwanted){performBanish(kind,unwanted.index,signature,unwanted.name);return;}
      if(eligible.length){const c=eligible[0];performChoice(kind,c.index,signature,c.name);return;}
      // Avoid destructive guesses when names or level are not readable.
      setStatus('沒有可確認的指定技能；等待手動選擇。');return;
    }
    // Special skills have absolute priority over ordinary selection and keyword banish.
    {
      const match = specialMatch(current.cards);
      if (match) {
        const label = current.cards[match.index].querySelector('.pk-name')?.textContent?.trim() || labels[match.index];
        state.lastSignature = signature;
        performSpecial(kind, match, signature, label);
        return;
      }
    }

    // Keyword banish is checked first and applies to both skill and chest pickers.
    if (state.banishEnabled) {
      const banishIndex = chooseKeywordIndex(current.cards, parsePriority(state.banishKeywords));
      if (banishIndex >= 0) {
        const banishLabel = (current.cards[banishIndex].querySelector('.pk-name')?.textContent || labels[banishIndex]).trim();
        // Do not repeat the same banish forever if the game keeps the card visible.
        if (!state.banishedLabels.has(normalize(banishLabel))) {
          state.lastSignature = signature;
          performBanish(kind, banishIndex, signature, banishLabel);
          return;
        }
      }
    }

    const enabled = kind === 'skill' ? state.skillEnabled : state.chestEnabled;
    if (!enabled) return;

    const priorities = parsePriority(kind === 'skill' ? state.skillPriority : state.chestPriority);
    state.lastSignature = signature;
    let index = chooseIndex(current.cards, priorities);
    if (index < 0 && kind === 'chest' && state.chestAutoReroll && priorities.length) {
      state.lastSignature = signature;
      performChestReroll(signature);
      return;
    }
    if (index < 0 && state.firstFallback) index = 0;
    if (index < 0) {
      const typeName = kind === 'skill' ? '技能' : '寶箱道具';
      const shown = labels.map((value, i) => `${i + 1}.${(current.cards[i].querySelector('.pk-name')?.textContent || value).trim()}`)
        .join('／').slice(0, 150);
      setStatus(`${typeName}畫面已偵測；沒有符合偏好，保留手動。當前選項：${shown || '讀取不到名稱'}`);
      return;
    }

    const label = (current.cards[index].querySelector('.pk-name')?.textContent || labels[index] || `第 ${index + 1} 張`).trim();
    performChoice(kind, index, signature, label);
  }

  function mountPanel() {
    const host = document.querySelector('#hans-auto-loot-panel .hal-body');
    if (!host || state.panel) return;
    const section = document.createElement('div');
    section.className='hac-section'; section.id='hans-auto-choice-settings';
    const key='spf-beta2-layout';
    let cfg={}; try {cfg=JSON.parse(localStorage.getItem(key)||'{}')} catch(_){}
    const jobs=['初心者','劍士','魔法師','弓箭手','服事','盜賊','商人','跆拳','忍者','神槍手','騎士','十字軍','巫師','賢者','獵人','詩人','祭司','武僧','刺客','流氓','鐵匠','鍊金術師'];
    cfg.job=cfg.job||jobs[0]; cfg.profiles=cfg.profiles||{};
    const profile=()=>cfg.profiles[cfg.job]||(cfg.profiles[cfg.job]={skills:Array(7).fill(''),levels:Array(7).fill('滿級'),items:Array(5).fill(''),mode:'技能順位優先',effects:Array(7).fill('目標、急速、傷害、範圍'),common:'目標、急速、傷害、範圍',auto:'不啟用'});
    activeFullProfile=profile;
    activeSkillProfile=()=>Array.from({length:7},(_,i)=>String(profile().skills?.[i]||''));
    activeChestProfile=()=>Array.from({length:5},(_,i)=>String(profile().items?.[i]||''));
    const save=()=>{try{localStorage.setItem(key,JSON.stringify(cfg))}catch(_){} state.lastSignature='';};
    section.innerHTML=`<label>職業 <span class="job">尚未讀取</span></label>
    <label>選擇模式 <select class="mode"><option>技能順位優先</option><option>共用強化優先</option></select></label>
    <details class="common"><summary>⚙ 共用強化設定</summary><small class="common-hint"></small><div class="common-options"></div></details>
    <details><summary>⚔ 指定技能（7欄）</summary><small>先學新技能 › 依模式強化 › 放逐</small><div class="skills"></div></details>
    <details><summary>🎁 指定寶箱（5欄）</summary><small>先收集齊 › 5→1 升級 › 不符重抽</small><div class="items"></div></details>
    <label class="spf-auto">⚡ 我很強，自動選 <select class="auto"><option>不啟用</option><option>技能欄滿</option><option>寶箱欄滿</option></select></label>
    <div class="hac-status">Beta 9：技能選牌測試；放逐及自動選待驗證。</div>`;
    const style=document.createElement('style');style.textContent=`#hans-auto-loot-panel{width:320px} #hans-auto-choice-settings{display:grid;gap:7px;border-top:1px solid #ffffff22;padding-top:7px} #hans-auto-choice-settings label{display:flex;align-items:center;gap:5px;justify-content:space-between} #hans-auto-choice-settings select,#hans-auto-choice-settings input{min-width:0;background:#171b24;color:#fff;border:1px solid #596174;border-radius:5px;padding:5px;font:inherit} #hans-auto-choice-settings summary{color:#f2d9a8;cursor:pointer;padding:5px 0} #hans-auto-choice-settings small{display:block;color:#cbb995;font-size:10px;margin:3px 0} #hans-auto-choice-settings .line{display:flex;align-items:center;gap:4px;margin:5px 0} #hans-auto-choice-settings .name{flex:1;width:0} #hans-auto-choice-settings .level{width:64px;flex:none} #hans-auto-choice-settings .gear{padding:4px;background:#4a453b} #hans-auto-choice-settings .effect{width:100%} #hans-auto-choice-settings .hac-status{font-size:11px;color:#e8c995}`;
    (document.head||document.documentElement).appendChild(style);host.appendChild(section);state.panel=section;state.statusEl=section.querySelector('.hac-status');
    // Keep legacy skill selection disabled; chest profile uses its own routing.
    state.skillEnabled=false;state.chestEnabled=false;state.specialEnabled=false;state.banishEnabled=false;state.stopFlipEnabled=false;saveSettings();
    const q=x=>section.querySelector(x);const job=q('.job');job.textContent=cfg.job||'尚未讀取';
    const skillCatalog={"劍士": ["狂擊", "怒爆", "劍刃之舞", "盾擊", "挑釁", "恐嚇吶喊", "霸體", "快速恢復"], "魔法師": ["火箭術", "冰箭術", "雷擊術", "聖靈召喚", "心靈爆破", "火焰之壁", "冰凍術", "火狩", "雷爆術"], "弓箭手": ["二連矢", "箭雨", "驟雨箭", "衝鋒箭", "撤退", "祕法射擊", "火矢", "心神凝聚"], "服事": ["治癒術", "神聖之光", "光獵", "緩速術", "天使之光", "天使之淚", "天使之賜福", "聖擊"], "盜賊": ["施毒", "噴砂", "隱匿", "投擲石頭", "毒彈", "影步", "刀扇", "鐵蒺藜"], "商人": ["金錢攻擊", "手推車攻擊", "撒錢術", "手推車突進", "露天商店", "大聲吶喊", "負重量上升"], "跆拳少年": ["迴旋踢", "砸踢", "轉身踢", "還擊踢", "跑步"], "忍者": ["投擲飛鏢", "投擲飛刀", "投擲風魔飛鏢", "火炎花", "雷擊斬"], "神槍手": ["三連攻擊", "五連擊", "火力全開", "亡命之徒", "四面埋伏", "百步穿楊"], "騎士": ["騎乘攻擊", "衝鋒攻擊", "連刺攻擊", "投擲長矛攻擊", "反擊", "怪物互擊", "狂擊", "怒爆", "劍刃之舞", "盾擊", "挑釁", "恐嚇吶喊", "霸體", "快速恢復"], "十字軍": ["長矛加速術", "盾擊", "聖十字攻擊", "聖十字審判", "迴旋盾擊", "自動防禦", "狂擊", "怒爆", "劍刃之舞", "挑釁", "恐嚇吶喊", "霸體", "快速恢復"], "巫師": ["隕石術", "火柱攻擊", "霜凍之術", "暴風雪", "雷鳴術", "怒雷強擊", "火箭術", "冰箭術", "雷擊術", "聖靈召喚", "心靈爆破", "火焰之壁", "冰凍術", "火狩", "雷爆術"], "賢者": ["火元素領域", "水元素領域", "地震術", "Heaven", "自動念咒", "隨機技能", "火箭術", "冰箭術", "雷擊術", "聖靈召喚", "心靈爆破", "火焰之壁", "冰凍術", "火狩", "雷爆術"], "獵人": ["閃電衝擊", "獵鷹尋敵", "爆散陷阱", "睡魔陷阱", "動物猛擊", "幻影箭", "二連矢", "箭雨", "驟雨箭", "衝鋒箭", "撤退", "祕法射擊", "火矢", "心神凝聚"], "吟遊詩人": ["奧義箭亂舞", "不諧和音", "搖籃曲", "Loki", "戰鼓震天", "不死神齊格弗里德", "二連矢", "箭雨", "驟雨箭", "衝鋒箭", "撤退", "祕法射擊", "火矢", "心神凝聚"], "祭司": ["光耀之堂", "暗之障壁", "聖之祈福", "十字驅魔攻擊", "神威祈福", "聖母之頌歌", "治癒術", "神聖之光", "光獵", "緩速術", "天使之光", "天使之淚", "天使之賜福", "聖擊"], "武道家": ["蓄氣", "彈指神通", "連環全身掌", "猛龍誇強", "爆氣", "阿修羅霸凰拳", "治癒術", "神聖之光", "光獵", "緩速術", "天使之光", "天使之淚", "天使之賜福", "聖擊"], "刺客": ["音速投擲", "無影之牙", "塗毒", "病毒散撥", "偽裝", "毒刃", "施毒", "噴砂", "隱匿", "投擲石頭", "毒彈", "影步", "刀扇", "鐵蒺藜"], "流氓": ["背刺", "潛擊", "卸除武器", "恐嚇", "偷錢", "塗鴉", "施毒", "噴砂", "隱匿", "投擲石頭", "毒彈", "影步", "刀扇", "鐵蒺藜"], "鐵匠": ["戰斧颶風", "迴旋斧", "無視體型攻擊", "衝擊撼動", "貪婪", "尋找礦石", "金錢攻擊", "手推車攻擊", "撒錢術", "手推車突進", "露天商店", "大聲吶喊", "負重量上升"], "鍊金術師": ["強酸攻擊", "火煙瓶投擲", "生命體召喚", "生物調撥", "藥水投擲", "化學保護", "金錢攻擊", "手推車攻擊", "撒錢術", "手推車突進", "露天商店", "大聲吶喊", "負重量上升"], "拳聖": ["太陽的溫暖", "太陽爆炸", "滿月腳", "朔月腳", "流星殞落", "太陽和月亮和星星的融合", "迴旋踢", "砸踢", "轉身踢", "還擊踢", "跑步"], "悟靈士": ["艾斯麻", "艾斯提", "艾斯敦", "凱易哲", "凱阿希", "凱誣僕", "迴旋踢", "砸踢", "轉身踢", "還擊踢", "跑步"], "大主教": ["讚頌", "讚美詩", "審判之光", "神聖祈禱", "聖樹降臨", "至高治癒", "光耀之堂", "暗之障壁", "聖之祈福", "十字驅魔攻擊", "神威祈福", "聖母之頌歌", "治癒術", "神聖之光", "光獵", "緩速術", "天使之光", "天使之淚", "天使之賜福", "聖擊"], "基因學者": ["推車砲", "推車龍捲風", "Hell", "曼陀羅之嚎", "孢子爆炸", "強酸火煙瓶", "強酸攻擊", "火煙瓶投擲", "生命體召喚", "生物調撥", "藥水投擲", "化學保護", "金錢攻擊", "手推車攻擊", "撒錢術", "手推車突進", "露天商店", "大聲吶喊", "負重量上升"], "十字斬首者": ["迴旋斬", "十字撕裂斬", "十字衝擊", "暗黑之爪", "毒霧", "幻覺步", "音速投擲", "無影之牙", "塗毒", "病毒散撥", "偽裝", "毒刃", "施毒", "噴砂", "隱匿", "投擲石頭", "毒彈", "影步", "刀扇", "鐵蒺藜"], "影狼": ["風魔花亂", "符咒・炎天", "爆裂苦無", "八方苦無", "十字斬", "影武者", "投擲飛鏢", "投擲飛刀", "投擲風魔飛鏢", "火炎花", "雷擊斬"], "機械工匠": ["臂砲", "冷凍彈", "火焰噴射器", "中立屏障", "自走砲台：銀色狙擊手", "機關砲臂", "戰斧颶風", "迴旋斧", "無視體型攻擊", "衝擊撼動", "貪婪", "尋找礦石", "金錢攻擊", "手推車攻擊", "撒錢術", "手推車突進", "露天商店", "大聲吶喊", "負重量上升"], "宮廷樂師": ["嚴酷暴雨", "風車衝鋒之歌", "大回聲", "Frigg", "回響", "金屬之音", "奧義箭亂舞", "不諧和音", "搖籃曲", "Loki", "戰鼓震天", "不死神齊格弗里德", "二連矢", "箭雨", "驟雨箭", "衝鋒箭", "撤退", "祕法射擊", "火矢", "心神凝聚"], "遊俠": ["萬箭齊發", "恐懼之風", "集束炸彈", "電擊陷阱", "座狼突襲", "瞄準射擊", "閃電衝擊", "獵鷹尋敵", "爆散陷阱", "睡魔陷阱", "動物猛擊", "幻影箭", "二連矢", "箭雨", "驟雨箭", "衝鋒箭", "撤退", "祕法射擊", "火矢", "心神凝聚"], "叛亂者": ["烈火之舞", "往返射擊", "緋紅標記", "龍尾", "神之雷鎚", "嚎叫地雷", "三連攻擊", "五連擊", "火力全開", "亡命之徒", "四面埋伏", "百步穿楊"], "皇家禁衛隊": ["加農矛", "激勵", "盾壓", "威望", "大地衝擊", "創世之光", "長矛加速術", "盾擊", "聖十字攻擊", "聖十字審判", "迴旋盾擊", "自動防禦", "狂擊", "怒爆", "劍刃之舞", "挑釁", "恐嚇吶喊", "霸體", "快速恢復"], "盧恩騎士": ["點火爆破", "巨人成長符文", "龍息", "龍之咆哮", "百槍刺", "風之刃", "騎乘攻擊", "衝鋒攻擊", "連刺攻擊", "投擲長矛攻擊", "反擊", "怪物互擊", "狂擊", "怒爆", "劍刃之舞", "盾擊", "挑釁", "恐嚇吶喊", "霸體", "快速恢復"], "魅影追蹤者": ["三角射擊", "假面詛咒", "致命威脅", "假爆彈", "複製", "自動魅影念咒", "背刺", "潛擊", "卸除武器", "恐嚇", "偷錢", "塗鴉", "施毒", "噴砂", "隱匿", "投擲石頭", "毒彈", "影步", "刀扇", "鐵蒺藜"], "元素使": ["元素精靈", "瓦雷特之矛", "念力波", "真空極限", "火焰步道", "鑽石星塵", "火元素領域", "水元素領域", "地震術", "Heaven", "自動念咒", "隨機技能", "火箭術", "冰箭術", "雷擊術", "聖靈召喚", "心靈爆破", "火焰之壁", "冰凍術", "火狩", "雷爆術"], "獵靈士": ["艾斯帕", "艾斯乎", "靈魂詛咒", "詛咒爆炸", "靈魂收集", "靈魂爆炸", "艾斯麻", "艾斯提", "艾斯敦", "凱易哲", "凱阿希", "凱誣僕", "迴旋踢", "砸踢", "轉身踢", "還擊踢", "跑步"], "拳皇": ["日珥踢", "宇宙架式", "星帝降臨", "重力控制", "閃光踢", "新星爆炸", "太陽的溫暖", "太陽爆炸", "滿月腳", "朔月腳", "流星殞落", "太陽和月亮和星星的融合", "迴旋踢", "砸踢", "轉身踢", "還擊踢", "跑步"], "修羅": ["天羅地網", "升龍", "狂暴爆破", "獅子吼", "虎砲", "拳之箭", "蓄氣", "彈指神通", "連環全身掌", "猛龍誇強", "爆氣", "阿修羅霸凰拳", "治癒術", "神聖之光", "光獵", "緩速術", "天使之光", "天使之淚", "天使之賜福", "聖擊"], "咒術士": ["彗星術", "赤紅岩石", "元素法球", "四重漩渦", "傑克冰霜", "冰霜之霧", "隕石術", "火柱攻擊", "霜凍之術", "暴風雪", "雷鳴術", "怒雷強擊", "火箭術", "冰箭術", "雷擊術", "聖靈召喚", "心靈爆破", "火焰之壁", "冰凍術", "火狩", "雷爆術"]};
    const itemCatalog=[["範圍藥水", "恢復藥水", "冷卻藥水", "生命藥水", "護甲藥水", "廣域藥水", "傷害藥水", "採集藥水", "貪欲藥水", "速度藥水", "詠唱藥水", "怒火藥水", "敏捷藥水", "菠色克藥水"], ["爆擊靈藥", "傷害靈藥", "生命靈藥", "爆擊傷害藥劑", "護甲靈藥", "驚奇靈藥", "Flee（迴避） 秘藥", "詠唱靈藥", "廣域靈藥", "持續傷害藥劑"], ["範圍祝福", "傷害祝福", "恢復祝福", "冷卻祝福", "雙倍投擲祝福", "豐收祝福", "睿智祝福", "詠唱祝福", "廣域祝福", "月亮的加護", "星星的加護"], ["STR（力量） 料理", "AGI（敏捷） 料理", "VIT（體力） 料理", "INT（智力） 料理", "DEX（靈巧） 料理", "LUK（幸運） 料理"], []];
    function makeChoice(values,current,placeholder,change){const el=document.createElement("select");el.className="name";el.add(new Option(placeholder,""));for(const v of new Set([...values,current].filter(Boolean)))el.add(new Option(v,v));el.value=current||"";el.onchange=()=>change(el.value);return el;}
    function render(){const p=profile();q('.mode').value=p.mode;q('.common').hidden=p.mode!=='共用強化優先';q('.common-options').replaceChildren();const effects=['目標','急速','傷害','範圍','冰凍機率','緩速','個數','持續時長','穿透機率','速率','近戰距離','效用','不指定'];const order=effectOrder(p.common);for(let i=0;i<4;i++){const row=document.createElement('label');row.textContent='優先 '+(i+1);const sel=document.createElement('select');effects.forEach(e=>sel.add(new Option(e,e)));sel.value=order[i]||effects[i];sel.onchange=()=>{order[i]=sel.value;p.common=order.join('、');save();render()};row.append(sel);q('.common-options').append(row);}q('.common-hint').textContent=order.join(' › ');if(!['不啟用','技能欄滿','寶箱欄滿'].includes(p.auto)){p.auto='不啟用';save();}q('.auto').value=p.auto;
      q('.skills').replaceChildren();q('.items').replaceChildren();
      for(let i=0;i<7;i++){const row=document.createElement('div');row.className='line';const num=document.createElement('span');num.textContent=i+1;const name=makeChoice(['普通攻擊',...(skillCatalog[cfg.job]||[])].filter(v=>v===p.skills[i]||!p.skills.includes(v)),p.skills[i],'請選擇技能',v=>{p.skills[i]=v;save();render()});const level=document.createElement('select');level.className='level';level.add(new Option('滿級','滿級'));for(let n=1;n<=999;n++)level.add(new Option(n,n));level.value=p.levels[i];level.onchange=()=>{p.levels[i]=level.value;save()};const gear=document.createElement('button');gear.className='gear';gear.textContent='⚙';const effect=document.createElement('div');effect.className='effect';effect.hidden=true;const own=effectOrder(p.effects[i]);for(let j=0;j<4;j++){const line=document.createElement('label');line.textContent='優先 '+(j+1);const sel=document.createElement('select');for(const e of new Set([...effects,own[j]].filter(Boolean)))sel.add(new Option(e,e));sel.value=own[j]||'不指定';sel.onchange=()=>{own[j]=sel.value;p.effects[i]=own.join('、');save()};line.append(sel);effect.append(line);}gear.onclick=()=>{effect.hidden=!effect.hidden};row.append(num,name,level,gear);q('.skills').append(row,effect);}
      ['藥水','靈藥','卷軸','料理','神祇'].forEach((cat,i)=>{const row=document.createElement('label');row.className='line';const label=document.createElement('span');label.textContent=`${i+1} ${cat}`;const choices=i===4?['貪欲之神','戰神','行刑之神','剛力之神','冥思之神','回憶之神','堅壁之神','風之神','生機之神','睿智之神','禁錮之神','詐術之神',...p.skills.filter(Boolean).map(v=>v+' Deity')]:itemCatalog[i];const input=makeChoice([...choices,'自訂…'],p.items[i],'請選擇道具',v=>{if(v==='自訂…'){const custom=prompt('輸入遊戲道具名稱',p.items[i]||'');if(custom!==null)p.items[i]=custom.trim();}else p.items[i]=v;save();render()});row.append(label,input);q('.items').append(row)});
    }
    const syncJob=()=>{const selected=document.querySelector('[data-auto=characterName]')?.selectedOptions[0];const next=selected?.dataset.job;if(!next){job.textContent='尚未讀取';return;}job.textContent=next;if(cfg.job!==next){cfg.job=next;save();render();}};document.addEventListener('change',e=>{if(e.target.matches('[data-auto=characterName]'))syncJob()});document.addEventListener('spf-character-data',syncJob);setInterval(syncJob,1000);q('.mode').onchange=()=>{profile().mode=q('.mode').value;save();render()};q('.auto').onchange=()=>{profile().auto=q('.auto').value;save()};render();
  }

  // A new expedition starts a fresh select-once -> banish-once lifecycle.
  // Reset on the actual result-screen "返回角色" click (manual or automatic).
  // Do not reset on picker closure: it closes many times within one run.
  function resetRunChoiceState() {
    nativeAuto=false;nativePending=0;learnedNames.clear();learningComplete=false;chestCollected.clear();chestFull=false;
    state.specialStages.clear();
    state.specialPending = null;
    state.specialPendingAt = 0;
    state.banishedLabels.clear();
    state.lastSignature = '';
    state.lastDecision = '';
    state.choiceRetrySignature = '';
    state.choiceRetryCount = 0;
    state.choiceLastAt = 0;
    state.busy = false;
    state.chestRerollCount = 0;
    state.chestRerollLastAt = 0;
    state.stopFlipLastClickAt = 0;
    state.stopFlipHandled = false;
    state.lastObservedLevel = 0;
    state.lastOpenAt = 0;
    setStatus('本局指定技能／寶箱道具／放逐進度已重置；偏好設定保留。');
  }
  // A fresh expedition is a new run even when the prior result-screen
  // button was missed (e.g. navigation/reload). Reset only on the actual
  // departure action, not on skill-picker closure.
  document.addEventListener('click', event => {
    const button = event.target?.closest?.('button,[role="button"]');
    if (!button || !/^出發$/.test((button.textContent || '').replace(/\s+/g, ''))) return;
    const visible = button.getClientRects().length &&
      getComputedStyle(button).visibility !== 'hidden';
    if (!visible || button.disabled) return;
    resetRunChoiceState();
    setStatus('按下出發：本局技能／放逐進度重新開始。');
  }, true);
  document.addEventListener('click', event => {
    const button = event.target?.closest?.('button,[role="button"]');
    if (!button || !/(?:返回角色|回到角色)/.test((button.textContent || '').replace(/\s+/g, ''))) return;
    // Ensure this is a result screen, not a similarly named navigation button.
    const screenText = (document.body?.innerText || '');
    if (!/你死了|你活下來了|你活下來了！|你陣亡了|戰鬥結算|結算/.test(screenText)) return;
    resetRunChoiceState();
  }, true);

  loadSettings();
  Object.defineProperty(window, GLOBAL_KEY, {
    configurable: false, enumerable: false, writable: false,
    value: { inspectPicker, state }
  });

  let observerQueued = false;
  const observer = new MutationObserver(() => {
    if (observerQueued) return;
    observerQueued = true;
    window.setTimeout(() => {
      observerQueued = false;
      mountPanel();
      inspectPicker();
    }, 100);
  });
  const start = () => {
    if (!document.documentElement) return;
    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style']
    });
    mountPanel();
    window.setInterval(() => { mountPanel(); inspectPicker(); }, 250);
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();


/* ===== v0.8.4 自動選關／難度／結算循環（獨立折疊；預設關閉） ===== */
(() => {
  'use strict';
  const KEY = 'HANS_AUTO_STAGE_V084_BETA2';
  const defaults = { enabled:false, loginEnabled:false, stage:'夢羅克金字塔', cycle:1, loop:true,
    mob:100, damage:100, hp:100, speed:100, events:100, level:1, characterName:'', characterNames:[], discardUnfinished:true, autoClear:false, sharedExpedition:false, farmCycle:1, farmStage:'夢羅克金字塔', clearCycle:1, clearStage:'普隆德拉原野' };
  let cfg = {...defaults};
  try { const old=JSON.parse(localStorage.getItem(KEY)||'{}');
    for(const k of Object.keys(defaults)) if(typeof old[k]===typeof defaults[k]) cfg[k]=old[k];
  } catch (_) {}
  // Keep the user-selected automation state across game reloads.
  // On first install defaults.enabled remains false; user can pause manually.
  // Character login follows the same persisted cfg.enabled switch.
  // Expedition stage names: base labels are shared by all six cycles.
  // Cycle 2 displays ・改; cycle 3 displays ・改²; later suffixes are inferred.
  // Exclude Prontera City story stage from all cycles.
  const BASE_STAGES = ['普隆德拉原野','普隆德拉地下水道','失事輪','柏伊亞嵐島',
    '斐揚森林','斐揚洞穴','獸人村','夢羅克金字塔','迷宮森林','聖誕節','元宵燈會'];
  const CHAPTER2_STAGES=['吉芬地下迷宮','時計塔地下','深淵之湖','克雷斯特漢姆修道院','尼芙菲姆原野'];
  const chapterOf=cycle=>cycle>6?2:1;
  const roundOf=cycle=>(cycle-1)%6+1;
  const stagesFor=cycle=>chapterOf(cycle)===2?CHAPTER2_STAGES:BASE_STAGES;
  const stageForCycle=(base,cycle)=>{const round=roundOf(cycle);return base+(stagesFor(cycle).includes(base)&&round>1?'・改'+(round===2?'':round===3?'²':round===4?'³':round===5?'⁴':'⁵'):'');};
  const stripCycle=t=>String(t||'').replace(/[\s　]*[・·]\s*改(?:[²³⁴⁵]|[2-5]|\^[2-5])?\s*$/,'').trim();
  // Normalize previously saved suffixed names, so a cycle change doesn't
  // accidentally carry an old cycle's suffix into stage matching.
  cfg.stage=stripCycle(cfg.stage);
  // Preserve existing saved stage selections after the game renamed 元宵節.
  if(cfg.stage==='元宵節') cfg.stage='元宵燈會';
  if(/普隆德拉城/.test(cfg.stage))cfg.stage=BASE_STAGES[0];
  if(cfg.cycle<1||cfg.cycle>12)cfg.cycle=1;
  // Keep the saved first-chapter stage; switch to a valid stage when moving chapters.
  if(!stagesFor(cfg.cycle).includes(cfg.stage) && (BASE_STAGES.includes(cfg.stage)||CHAPTER2_STAGES.includes(cfg.stage)))cfg.stage=stagesFor(cfg.cycle)[0];
  // Independent presets: the active cycle/stage are used by the existing game automation.
  // The farm and clearance selections are saved separately and never overwrite each other.
  const savedRaw=(()=>{try{return JSON.parse(localStorage.getItem(KEY)||'{}')}catch(_){return {}}})();
  if(!Object.prototype.hasOwnProperty.call(savedRaw,'farmCycle')){
    cfg.farmCycle=cfg.autoClear?1:cfg.cycle;
    cfg.farmStage=cfg.autoClear?'夢羅克金字塔':cfg.stage;
  }
  if(!Object.prototype.hasOwnProperty.call(savedRaw,'clearCycle')){
    cfg.clearCycle=cfg.autoClear?cfg.cycle:1;
    cfg.clearStage=cfg.autoClear?cfg.stage:'普隆德拉原野';
  }
  const validCycle=n=>Number.isInteger(Number(n))&&Number(n)>=1&&Number(n)<=12?Number(n):1;
  const normalizedStage=(name,cycle)=>{
    let stage=stripCycle(name);
    if(stage==='元宵節')stage='元宵燈會';
    return stagesFor(cycle).includes(stage)?stage:stagesFor(cycle)[0];
  };
  cfg.farmCycle=validCycle(cfg.farmCycle);
  cfg.clearCycle=validCycle(cfg.clearCycle);
  cfg.farmStage=normalizedStage(cfg.farmStage,cfg.farmCycle);
  cfg.clearStage=normalizedStage(cfg.clearStage,cfg.clearCycle);
  cfg.cycle=cfg.autoClear?cfg.clearCycle:cfg.farmCycle;
  cfg.stage=cfg.autoClear?cfg.clearStage:cfg.farmStage;
  function saveActiveSelection(){
    cfg.clearCycle=cfg.farmCycle=cfg.cycle;
    cfg.clearStage=cfg.farmStage=cfg.stage;
  }
  if(!savedRaw.sharedExpedition){cfg.enabled=false;cfg.sharedExpedition=true;}
  saveActiveSelection();
  function switchMode(toClear){
    cfg.autoClear=!!toClear;
    saveActiveSelection();
    expeditionSince=0;awaitingResult=false;pendingClearStage='';
    tick._cycleClicked=0;tick._cycleClickedAt=0;
    tick._selectedStage='';tick._selectedAt=0;tick._scrollTarget='';tick._scrollCount=0;
    save();syncClearUI();
  }
  // Sequential clearance: preserve the chapter/round order and existing stage list.
  const CLEAR_TIMEOUT=30000;
  let expeditionSince=0;
  let awaitingResult=false;
  let pendingClearStage='';
  const clearIndex=()=>stagesFor(cfg.cycle).indexOf(cfg.stage);
  const clearStatus=()=>cfg.autoClear?'自動通關中：'+(chapterOf(cfg.cycle)===1?'第一章':'第二章')+roundOf(cfg.cycle)+'周目 '+cfg.stage:'自動通關已關閉';
  // When a clearance stage cannot launch, farm the immediately preceding
  // stage instead. Cross a chapter/round boundary when needed.
  function previousClearTarget(cycle,stage){
    const stages=stagesFor(cycle);
    const index=stages.indexOf(stage);
    if(index>0)return {cycle,stage:stages[index-1]};
    if(index===0&&cycle>1){
      const previousCycle=cycle-1;
      const previousStages=stagesFor(previousCycle);
      return {cycle:previousCycle,stage:previousStages[previousStages.length-1]};
    }
    // No preceding stage exists (first stage of the first round).
    return {cycle,stage};
  }
  function stopClear(reason,farmPrevious=false){
    saveActiveSelection();
    if(farmPrevious){
      const target=previousClearTarget(cfg.clearCycle,cfg.clearStage);
      cfg.farmCycle=target.cycle;
      cfg.farmStage=target.stage;
      cfg.loop=true; // fallback must continuously farm the chosen stage
    }
    cfg.autoClear=false;cfg.enabled=true;awaitingResult=false;pendingClearStage='';expeditionSince=0;
    cfg.cycle=cfg.farmCycle;cfg.stage=cfg.farmStage;saveActiveSelection();
    tick._cycleClicked=0;tick._cycleClickedAt=0;
    tick._selectedStage='';tick._selectedAt=0;tick._scrollTarget='';tick._scrollCount=0;
    save();syncClearUI();
    setInfo(reason+'；已切換循環刷關：'+(chapterOf(cfg.cycle)===1?'第一章':'第二章')+roundOf(cfg.cycle)+'周目 '+cfg.stage);
  }
  function advanceClear(){
    let i=clearIndex();
    if(i<0){stopClear('指定關卡不在目前章節清單');return;}
    const stages=stagesFor(cfg.cycle);
    if(i+1<stages.length)cfg.stage=stages[i+1];
    else if(cfg.cycle<12){cfg.cycle++;cfg.stage=stagesFor(cfg.cycle)[0];}
    else{stopClear('第一章至第二章六周目全部完成');return;}
    saveActiveSelection();save();expeditionSince=0;tick._cycleClicked=0;tick._cycleClickedAt=0;
    tick._selectedStage='';tick._selectedAt=0;tick._scrollTarget='';tick._scrollCount=0;
    syncClearUI();setInfo('通關成功，下一關：'+clearStatus());
  }
  let syncClearUI=()=>{};
  const save=()=>{try{localStorage.setItem(KEY,JSON.stringify(cfg));}catch(_){}};
  let section, info, busyUntil=0, lastStep='', entered=false, returnedAt=0;
  const labels=['敵人數量','敵人傷害','敵人 HP','敵人速度','事件數量','刷關等級'];
  const keys=['mob','damage','hp','speed','events','level'];
  const shown=e=>{if(!e||!e.isConnected)return false;const st=getComputedStyle(e);return st.display!=='none'&&st.visibility!=='hidden'&&e.getClientRects().length>0&& !e.closest('#hans-auto-loot-panel');};
  const norm=t=>String(t||'').replace(/\s+/g,'').trim();
  const text=e=>norm(e?.innerText||e?.textContent||'');
  const buttons=()=>[...document.querySelectorAll('button,[role="button"],input[type="button"]')].filter(shown);
  function btn(re,scope=document){return buttons().find(e=>scope.contains(e)&&re.test(text(e)||e.value||'')&&!e.disabled);}
  function press(e,step){if(!e||Date.now()<busyUntil)return false;busyUntil=Date.now()+1100;lastStep=step;e.click();setInfo('已執行：'+step);return true;}
  function setInfo(msg){if(info)info.textContent=msg;}
  function modalFor(re){return [...document.querySelectorAll('[role="dialog"],.modal,.overlay,.dialog,[class*="modal"],[class*="dialog"]')].filter(shown).find(e=>re.test(text(e).slice(0,250)));}
  function parentPanel(e){return e?.closest('[role="dialog"],.modal,.dialog,[class*="modal"],[class*="dialog"]')||e?.parentElement?.parentElement?.parentElement||document;}
  function setRange(el,target){
    const min=Number(el.min||0),max=Number(el.max||100),step=Number(el.step||1);
    if(!Number.isFinite(min)||!Number.isFinite(max)||max<=min)return false;
    // Game's five difficulty sliders normally store 1..20; UI shows 100%..2000%.
    let val=(max<=30 && target>30)?target/100:target;
    val=Math.min(max,Math.max(min,Math.round((val-min)/step)*step+min));
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
    if(setter)setter.call(el,String(val));else el.value=String(val);
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  }
  function applyDifficulty(root){
    const ranges=[...root.querySelectorAll('input[type="range"]')].filter(shown);
    if(ranges.length<6){setInfo('偵測到難度畫面，但找不到完整的六個滑桿，已暫停自動出發');return false;}
    // Use their on-screen order, matching the six sliders in the user's game UI.
    for(let i=0;i<6;i++)if(!setRange(ranges[i],cfg[keys[i]]))return false;
    return true;
  }
  function chooseCycle(root){
    const chapter=chapterOf(cfg.cycle),round=roundOf(cfg.cycle);
    const chapterLabel=chapter===1?'第一章':'第二章';
    const candidates=[...root.querySelectorAll('button,[role="button"]')].filter(shown);
    const chapterButton=candidates.find(e=>text(e)===chapterLabel);
    if(!chapterButton){setInfo('找不到「'+chapterLabel+'」頁籤，等待遠征畫面更新');return false;}
    // Chapter tabs precede cycle tabs. Detect which chapter is currently
    // rendered from its stage names, rather than trusting button CSS alone.
    const visibleNames=[...root.querySelectorAll('button,[role="button"],div,span')].filter(shown).map(text);
    const currentStages=stagesFor(cfg.cycle),otherStages=chapter===1?CHAPTER2_STAGES:BASE_STAGES;
    const stageVisible=visibleNames.some(t=>currentStages.some(n=>t.startsWith(n)&&t.length<n.length+65));
    const otherVisible=visibleNames.some(t=>otherStages.some(n=>t.startsWith(n)&&t.length<n.length+65));
    const chapterSelected=chapterButton.getAttribute('aria-selected')==='true'||chapterButton.getAttribute('aria-pressed')==='true'||/(?:^|\s)(?:active|selected|current)(?:\s|$)/i.test(String(chapterButton.className||''));
    if((otherVisible&&!stageVisible)||(!stageVisible&&!chapterSelected)){
      if(press(chapterButton,'切換至'+chapterLabel)){
        tick._cycleClicked=0;tick._cycleClickedAt=0;
        tick._selectedStage='';tick._selectedAt=0;
      }
      return false;
    }
    const desired=['','一周目','二周目','三周目','四周目','五周目','六周目'][round];
    const tabs=candidates.filter(e=>/^[一二三四五六]周目$/.test(text(e)));
    const match=tabs.find(e=>text(e)===desired);
    // Chapter 2 currently only exposes chapter tabs in the supplied screenshot.
    // Its first cycle is selectable without separate cycle tabs.
    if(!match){
      if(round===1&&tabs.length===0)return true;
      setInfo(chapterLabel+'尚未顯示「'+desired+'」頁籤，請確認該周目已解鎖');return false;
    }
    const selected=match.getAttribute('aria-selected')==='true'||match.getAttribute('aria-pressed')==='true'||
      /(?:^|\s)(?:active|selected|current)(?:\s|$)/i.test(String(match.className||''));
    if(selected){tick._cycleClicked=cfg.cycle;return true;}
    const now=Date.now();
    if(tick._cycleClicked===cfg.cycle&&now-(tick._cycleClickedAt||0)<12000)return true;
    if(press(match,'切換至'+chapterLabel+desired)){
      tick._cycleClicked=cfg.cycle;tick._cycleClickedAt=now;
      tick._selectedStage='';tick._selectedAt=0;
    }
    return false;
  }
  // Exact game structure verified in the game's own client script:
  // #slots > .slot; each occupied slot contains .slot-name and uses
  // onclick to select, ondblclick to enter. Never use visual grid indices.
  function characterCards(){
    const root=document.querySelector('#charselect');
    if(!root||!shown(root))return [];
    return [...root.querySelectorAll('#slots > .slot:not(.empty)')]
      .filter(shown).map(el=>({el,name:(el.querySelector('.slot-name')?.textContent||'').trim(),job:(el.querySelector('.slot-job')?.textContent||'').split(/Base\s*Lv/i)[0].trim()}))
      .filter(c=>c.name);
  }
  let loginPhase='',loginAt=0;
  function loginTick(now){
    if(!cfg.loginEnabled)return false;
    const offline=buttons().find(e=>!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&text(e)==='離線玩');
    if(offline){
      for(let root=offline.parentElement;root&&root!==document.body;root=root.parentElement){
        if(text(root).includes('選擇大廳')){press(offline,'選擇大廳：離線玩');return true;}
      }
    }
    const cards=characterCards();
    if(cards.length){
      if(!cfg.characterName){setInfo('自動登入：請先讀取並選擇角色姓名');return true;}
      const matches=cards.filter(c=>c.name===cfg.characterName);
      if(matches.length!==1){setInfo('自動登入已停止：角色「'+cfg.characterName+'」符合 '+matches.length+' 張卡片');return true;}
      const card=matches[0].el;
      // Click the actual #slots > .slot element (not an ancestor).
      // The game handler selects the character and rebuilds #slots.
      if(!card.classList.contains('selected')){
        card.click();loginPhase='select';loginAt=now;busyUntil=now+950;
        setInfo('已點選角色「'+cfg.characterName+'」，等待遊戲確認選取');return true;
      }
      // Recheck after the game rerendered its slot elements.
      if(loginPhase!=='selected'){loginPhase='selected';loginAt=now;busyUntil=now+700;setInfo('已確認選中「'+cfg.characterName+'」，準備進入');return true;}
      if(now-loginAt<700)return true;
      // Game's native ondblclick on .slot invokes enter-selected-character.
      card.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,view:window}));
      loginPhase='enter';loginAt=now;busyUntil=now+3000;
      setInfo('已對「'+cfg.characterName+'」的原生角色卡觸發雙擊');return true;
    }
    loginPhase='';
    const splash=document.querySelector('#splash');
    if(splash&&shown(splash)){
      const start=[...splash.querySelectorAll('button,[role="button"],input[type="button"]')].find(e=>shown(e)&&!e.disabled&&/^(?:進入遊戲[!！]?|開始遊戲[!！]?)$/.test(text(e)||norm(e.value)));
      if(start){press(start,'登入入口：進入遊戲');return true;}
    }
    return false;
  }
  function unfinishedTick(){
    if(!cfg.enabled)return false;
    const unfinished=[...document.querySelectorAll('h1,h2,h3,h4,div,span')].find(e=>shown(e)&&/^(?:未完成的一局|尚未結束的一局)$/.test(text(e)));
    if(unfinished){
      const action=cfg.discardUnfinished?'捨棄':'繼續';
      const titleRect=unfinished.getBoundingClientRect();
      const candidates=buttons().filter(e=>!e.disabled&&text(e)===action);
      const chosen=candidates.find(e=>{
        const r=e.getBoundingClientRect();
        return r.top>=titleRect.top && r.top-titleRect.top<360 &&
          Math.abs(r.left-titleRect.left)<Math.max(520,window.innerWidth*.8);
      });
      if(chosen){press(chosen,'未完成的一局：'+action);return true;}
      setInfo('未完成的一局：等待「'+action+'」按鈕');
      return true;
    }
    return false;
  }
  function tick(){
    if (spfPaused) return;
    if(!section)return;
    const now=Date.now();if(now<busyUntil)return;
    if(loginTick(now))return;
    if(!cfg.enabled)return;
    if(unfinishedTick())return;
    const b=buttons();
    // Final-stage story prompt appears BEFORE the result screen. Only accept
    // when its unique title and body belong to the same visible container.
    const storyTitle=[...document.querySelectorAll('h1,h2,h3,h4,header,div,span,strong')]
      .find(e=>shown(e)&&text(e)==='未完待續……'&&e.getBoundingClientRect().width<600);
    if(storyTitle){
      const accept=b.find(e=>/^(?:✓|✔|\u2713)?接受$/.test(text(e)));
      if(accept){
        let ancestor=accept.parentElement, matched=false;
        for(let depth=0;ancestor&&depth<9&&ancestor!==document.body;depth++,ancestor=ancestor.parentElement){
          if(ancestor.contains(storyTitle)&&text(ancestor).includes('未完待續')&&text(ancestor).length<1800){matched=true;break;}
        }
        if(matched){press(accept,'最終關劇情提示：接受');return;}
      }
      setInfo('偵測到最終關劇情提示，但尚未定位「接受」按鈕');
      return;
    }
    // Both modes use the SAME result-screen return flow. Only auto-clear
    // changes the next target after a confirmed successful expedition.
    const back=b.find(e=>/(?:返回角色|回到角色)/.test(text(e)));
    if(back){
      let advanceAfterReturn=false;
      if(cfg.autoClear){
        const resultRoot=parentPanel(back);
        // The game's actual result screen may say "你活下來了！" rather
        // than the generic "勝利/通關成功" labels.
        const resultText=text(resultRoot).slice(0,4000);
        const won=/(?:你活下來了|通關成功|挑戰成功|勝利|通關完成|關卡完成|遠征成功|VICTORY|STAGE\s*CLEAR)/i.test(resultText);
        const lost=/(?:你死了|你陣亡了|挑戰失敗|通關失敗|戰敗|死亡|陣亡|GAME\s*OVER|DEFEAT)/i.test(resultText);
        if(won&&!lost){advanceAfterReturn=true;setInfo('本關已完成，返回角色後將前往下一關');}
        else if(lost){setInfo('本關失敗，返回角色後重試原關卡');}
        else{setInfo('結算結果尚未辨識；先返回角色，不跳過目前關卡');}
      }
      if(!cfg.loop&&!cfg.autoClear&&entered){cfg.enabled=false;save();setInfo('單次模式：本場結束，已停止');return;}
      if(press(back,'結算返回角色')){
        returnedAt=now;entered=false;busyUntil=now+3500;
        if(cfg.autoClear&&advanceAfterReturn)advanceClear();
      }
      return;
    }
    // Select the renamed offline lobby button; never join an online lobby.
    const offline=b.find(e=>/^離線玩$/.test(text(e)));
    if(offline){press(offline,'選擇離線玩');busyUntil=now+2800;return;}
    // Handle the high-difficulty warning by anchoring on its visible title.
    // The footer button may be outside the title's inner panel, and the
    // label can include a checkmark or non-breaking spaces.
    const warningTitles=[...document.querySelectorAll('h1,h2,h3,h4,header,div,span,strong')]
      .filter(e=>shown(e)&&text(e)==='高難度提醒'&&e.getBoundingClientRect().width<650);
    if(warningTitles.length){
      // Use the smallest visible title node so nested containers do not
      // confuse the dialog position. Keep checking until it actually closes.
      const title=warningTitles.sort((a,b)=>a.getBoundingClientRect().width-b.getBoundingClientRect().width)[0];
      const titleRect=title.getBoundingClientRect();
      const matched=b.filter(e=>{
        if(e.disabled || !/(?:^|[✓✔√])入場$/.test(text(e)))return false;
        const r=e.getBoundingClientRect();
        return r.top>=titleRect.top && r.top-titleRect.top<550 &&
          Math.abs(r.left-titleRect.left)<Math.max(600,window.innerWidth*.8);
      }).sort((x,y)=>Math.abs(x.getBoundingClientRect().top-titleRect.bottom)-Math.abs(y.getBoundingClientRect().top-titleRect.bottom));
      if(matched.length){
        if(press(matched[0],'高難度提醒：確認入場（若視窗未關閉將重試）')){
          // Do not mark the stage entered until the warning disappears.
          busyUntil=Date.now()+1600;
        }
      }else{
        setInfo('高難度提醒仍在畫面上：等待可點擊的「入場」按鈕');
      }
      return;
    }
    // Difficulty window: set sliders first, only then depart.
    const go=b.find(e=>/前往野外/.test(text(e)));
    if(go){const root=parentPanel(go);if(!applyDifficulty(root))return;
      if(press(go,'設定六項難度並前往野外')){entered=true;expeditionSince=0;busyUntil=now+650;}return;}
    // Expedition: select the actual left-hand stage row, scrolling the list if needed.
    const depart=b.find(e=>/^出發$/.test(text(e)));
    if(depart){
      if(cfg.autoClear){if(!expeditionSince)expeditionSince=now; if(now-expeditionSince>=CLEAR_TIMEOUT){stopClear('遠征畫面停留超過30秒，可能尚未解鎖或無法進入',true);return;}}
      const target=norm(stageForCycle(cfg.stage,cfg.cycle));
      if(!target){setInfo('請先選擇指定關卡');return;}
      let root=depart.parentElement;
      for(let i=0;i<9 && root?.parentElement;i++){
        if(text(root).includes('遠征') && root.getBoundingClientRect().width>500)break;
        root=root.parentElement;
      }
      root=root||document;
      if(!chooseCycle(root))return;
      // Reject another round's suffix even when the base name is a prefix.
      const matchesTarget=t=>{
        if(!t.startsWith(target))return false;
        const rest=t.slice(target.length);
        return !/^(?:[・·]改|[²³⁴⁵]|\^[2-5]|[2-5])/.test(rest);
      };
      const rr=root.getBoundingClientRect();
      const split=rr.left+rr.width*.43;
      // The right-hand banner often wraps the stage name with MVP/level text.
      // Match a small leaf element, not the entire expedition dialog.
      const titleNodes=[...root.querySelectorAll('div,span,b,strong,h1,h2,h3,h4,p')].filter(e=>{
        if(!shown(e))return false;
        const t=text(e), r=e.getBoundingClientRect();
        return (t===target || (matchesTarget(t)&&t.length<target.length+65)) &&
          r.width>0 && r.width<Math.max(470,rr.width*.65) && r.height<160;
      });
      const rightSelected=titleNodes.some(e=>{
        const r=e.getBoundingClientRect();
        return r.left>=split && r.right<=rr.right+5;
      });
      const leftTitle=[...root.querySelectorAll('div,span,b,strong,button')].filter(shown).find(e=>{
        const r=e.getBoundingClientRect(),t=text(e);
        return r.left<split && r.width>0 && r.width<350 && r.height<85 &&
          (t===target || (matchesTarget(t)&&t.length<target.length+12));
      });
      // When we have just clicked this exact stage, let React render the
      // selected right-hand banner before clicking Depart. If the banner text
      // is canvas-rendered, fall back to the last clicked stage after 1.4s.
      const recentSelection=tick._selectedStage===target &&
        now-(tick._selectedAt||0)>1400 && now-(tick._selectedAt||0)<30000;
      // Seasonal / special stages can render the title in a different
      // element than regular stages. Verify the left row's selected state
      // and its exact label instead of requiring the banner text layout.
      const stageRows=[...root.querySelectorAll('button,[role="button"],div,li')].filter(e=>{
        if(!shown(e))return false;
        const r=e.getBoundingClientRect();
        return r.left<split && r.width>=130 && r.width<rr.width*.55 &&
          r.height>=40 && r.height<190 && matchesTarget(text(e));
      });
      const selectedRow=stageRows.some(e=>{
        const r=e.getBoundingClientRect();
        if(text(e).length>target.length+90)return false;
        return e.getAttribute('aria-selected')==='true' ||
          e.getAttribute('aria-current')==='true' ||
          /(?:^|\s)(?:selected|active|current)(?:\s|$)/i.test(String(e.className||''));
      });
      // A special-event stage can show its selected title in a large banner
      // instead of a small leaf node. Match the banner's displayed stage name
      // and require its position to be on the right half of the dialog.
      const rightBanner=[...root.querySelectorAll('div,span,strong,b')].some(e=>{
        if(!shown(e))return false;
        const r=e.getBoundingClientRect(),t=text(e);
        if(r.left<split||r.right>rr.right+8||r.width<40||r.width>rr.width*.68)return false;
        return t===target || (matchesTarget(t) && t.length<target.length+140);
      });
      // Do not click Depart on a guessed selection: the game must display
      // the desired stage on the right, or we must have just clicked its row.
      if(rightSelected || rightBanner || recentSelection || selectedRow){
        if(press(depart,'已確認關卡 '+stageForCycle(cfg.stage,cfg.cycle)+'，點擊出發')){
          tick._selectedAt=0;
          tick._selectedStage='';
        }
        return;
      }
      if(leftTitle){
        let row=leftTitle;
        for(let i=0;i<6 && row.parentElement;i++){
          const p=row.parentElement, r=p.getBoundingClientRect();
          if(r.width>140 && r.width<rr.width*.55 && r.height>=45 && r.height<180){row=p;break;}
          row=p;
        }
        if(press(row,'點選左側關卡：'+cfg.stage)){
          tick._selectedStage=target;
          tick._selectedAt=now;
          return;
        }
      }
      // Scroll the LEFT stage list, never the right-hand details or the entire page.
      const scrollers=[...root.querySelectorAll('*')].filter(e=>{
        const r=e.getBoundingClientRect();
        if(r.left>=split||r.width<170||r.width>rr.width*.53||r.height<160)return false;
        return e.scrollHeight>e.clientHeight+30 && getComputedStyle(e).overflowY!=='hidden';
      }).sort((x,y)=>x.getBoundingClientRect().width-y.getBoundingClientRect().width);
      const sc=scrollers[0];
      if(sc){
        const key=target;
        if(tick._scrollTarget!==key){tick._scrollTarget=key;tick._scrollCount=0;sc.scrollTop=0;}
        else if((tick._scrollCount||0)>0){sc.scrollTop+=Math.max(100,sc.clientHeight*.65);}
        tick._scrollCount=(tick._scrollCount||0)+1;
        busyUntil=now+650;
        if(tick._scrollCount>25){setInfo('已搜尋關卡清單仍找不到「'+cfg.stage+'」，請確認是否解鎖');return;}
        setInfo('正在捲動左側關卡清單尋找：'+cfg.stage+'（'+tick._scrollCount+'）');
        return;
      }
      setInfo('出發等待確認：指定「'+target+'」；右側辨識='+(rightBanner?'是':'否')+'，左側辨識='+(leftTitle?'是':'否')+'，周目='+cfg.cycle+'。請回報此文字');
      return;
    }
    if(cfg.autoClear)expeditionSince=0;
    // Main city: only use Space when the renamed ship captain prompt is visible.
    if(now-returnedAt<3000)return;
    const prompt=[...document.querySelectorAll('button,span,div')].filter(shown).find(e=>{
      const t=text(e);return t.length<90&&/與船長交談|和船長說話|跟船長說話|船長/.test(t);
    });
    if(prompt){
      // Synthetic keyboard events may be rejected by game code; do not spam.
      busyUntil=now+2500;
      for(const type of ['keydown','keyup'])document.dispatchEvent(new KeyboardEvent(type,{key:' ',code:'Space',keyCode:32,which:32,bubbles:true,cancelable:true}));
      setInfo('嘗試與船長交談（Space）；若無反應需改用遊戲內部互動接口');
      return;
    }
    setInfo('等待主城船長提示／關卡視窗／結算畫面…');
  }
  function mount(){
    const host=document.querySelector('#hans-auto-loot-panel .hal-body');if(!host||section)return;
    section=document.createElement('details');section.className='hac-group';section.id='hans-auto-stage-v084';
    section.innerHTML=`<summary>自動選關與通關設定</summary><div class="has-body">
      <div class="has-subtitle">自動登入角色</div>
      <label><input type="checkbox" data-auto="loginEnabled"> 自動登入</label>
      <label>指定登入角色<select data-auto="characterName"><option value="">請先讀取角色姓名</option></select></label>
      <button type="button" data-read-characters>重新讀取角色姓名</button>
      <details class="has-mode-fold" id="has-farm-fold"><summary>🗺️ 循環刷關（固定關卡循環）</summary><div class="has-mode-body">
      <button type="button" class="has-stage-toggle off" data-stage-toggle aria-pressed="false">已暫停</button>
      <label>刷關章節／周目<select data-auto="cycle"><option value="1">第一章一周目</option><option value="2">第一章二周目</option><option value="3">第一章三周目</option><option value="4">第一章四周目</option><option value="5">第一章五周目</option><option value="6">第一章六周目</option><option value="7">第二章一周目</option><option value="8">第二章二周目</option><option value="9">第二章三周目</option><option value="10">第二章四周目</option><option value="11">第二章五周目</option><option value="12">第二章六周目</option></select></label>
      <label>刷關指定關卡<select data-auto="stage"></select></label>
      <label data-custom-stage-wrap style="display:none">自訂關卡名稱<input data-custom-stage type="text" placeholder="輸入該周目的完整關卡名稱"></label>
      <label><input type="checkbox" data-auto="loop"> 死亡／通關後持續循環</label>
      </div></details>
      <details class="has-mode-fold" id="has-clear-fold"><summary>🏁 自動通關（逐關推進）</summary><div class="has-mode-body">
      <button type="button" class="has-stage-toggle off" data-clear-toggle aria-pressed="false">已暫停</button>
      <label>通關起始章節／周目<select data-clear-cycle></select></label>
      <label>通關起始指定關卡<select data-clear-stage></select></label>
      <p class="hal-note">從指定關卡開始依序通關至第二章六周目；遠征畫面停留30秒無法繼續時，自動關閉通關並切換到上一關循環刷關。兩種模式不會同時執行。</p>
      </div></details>
      <label><input type="checkbox" id="hans-auto-battle-2x"> 進入關卡自動切換 2x 速度</label>
      <div class="has-subtitle">六項難度（100%～2000%，等級 1～20）</div>
      ${keys.map((k,i)=>`<label>${labels[i]}<input type="range" data-auto="${k}" min="${i===5?1:100}" max="${i===5?20:2000}" step="${i===5?1:5}"></label>`).join('')}
      <div class="has-actions"><button type="button" data-preset="min">全部最低</button><button type="button" data-preset="max">全部最高</button></div>
      <div class="has-status">未啟用；等待設定。</div>
      <p class="hal-note">只在畫面符合時操作；離線玩為唯一自動大廳選項。若找不到關卡或滑桿，會停止該步驟，避免誤點。此功能需遊戲內測試。</p>
      <label><input type="checkbox" data-auto="discardUnfinished"> 未完成的一局：勾選「捨棄」，未勾選「繼續」</label>
    </div>`;
    const css=document.createElement('style');css.textContent=`
      #hans-auto-stage-v084{border-top:1px solid rgba(255,255,255,.18);padding-top:8px}
      #hans-auto-stage-v084>summary{cursor:pointer;font-size:12px;font-weight:700;color:#f2d9a8}
      #hans-auto-stage-v084 .has-body{display:grid;gap:8px;padding-top:8px}
      #hans-auto-stage-v084 .has-mode-fold{border:1px solid rgba(255,255,255,.18);border-radius:6px;padding:7px;background:rgba(255,255,255,.035)}
      #hans-auto-stage-v084 .has-mode-fold>summary{cursor:pointer;font-size:12px;font-weight:700;color:#f2d9a8;list-style:revert}
      #hans-auto-stage-v084 .has-mode-body{display:grid;gap:8px;padding-top:9px}
      #hans-auto-stage-v084 .has-mode-body>label{display:grid;gap:3px;font-size:11px}
      #hans-auto-stage-v084 .has-mode-body>label:has(input[type=checkbox]){display:flex;align-items:center;gap:6px}
      #hans-auto-stage-v084 .has-stage-toggle{width:100%;background:#8b4646;color:#fff;font-weight:700;padding:7px 9px}
      #hans-auto-stage-v084 .has-stage-toggle:not(.off){background:#347b50}
      #hans-auto-stage-v084 .has-body>label{display:grid;gap:3px;font-size:11px}
      #hans-auto-stage-v084 .has-body>label:has(input[type=checkbox]){display:flex;align-items:center;gap:6px}
      #hans-auto-stage-v084 input:not([type=checkbox]),#hans-auto-stage-v084 select{width:100%;background:#171b24;color:#fff;border:1px solid #596174;border-radius:5px;padding:5px;font:12px system-ui;user-select:text}
      #hans-auto-stage-v084 .has-subtitle{font-weight:700;font-size:11px;color:#e5d6ba}
      #hans-auto-stage-v084 .has-actions{display:flex;gap:5px}
      #hans-auto-stage-v084 .has-actions button{flex:1;background:#475a78;font-size:11px}
      #hans-auto-stage-v084 .has-status{background:rgba(255,255,255,.07);border-radius:5px;padding:6px;font-size:11px;color:#d7e5ff;overflow-wrap:anywhere}`;
    (document.head||document.documentElement).appendChild(css);host.appendChild(section);
    info=section.querySelector('.has-status');
    const characterSelect=section.querySelector('[data-auto="characterName"]');
    function readCharacterNames(){
      const cards=characterCards(),names=[...new Set(cards.map(c=>c.name))];
      // Cache discovered names across page reloads and between character screens.
      // Do not clear the cache merely because the character screen is hidden.
      if(names.length){cfg.characterNames=names;cfg.characterJobs=cfg.characterJobs||{};for(const c of cards)if(c.job)cfg.characterJobs[c.name]=c.job;save();}
      const displayNames=names.length?names:(Array.isArray(cfg.characterNames)?cfg.characterNames:[]);
      characterSelect.replaceChildren();
      const blank=document.createElement('option');blank.value='';blank.textContent='請選擇角色';characterSelect.appendChild(blank);
      for(const name of displayNames){const opt=document.createElement('option');opt.value=name;opt.textContent=name;opt.dataset.job=cfg.characterJobs?.[name]||'';characterSelect.appendChild(opt);}
      if(cfg.characterName&&!displayNames.includes(cfg.characterName)){const opt=document.createElement('option');opt.value=cfg.characterName;opt.textContent=cfg.characterName+'（目前未顯示）';characterSelect.appendChild(opt);}
      characterSelect.value=cfg.characterName;document.dispatchEvent(new Event('spf-character-data'));
      setInfo(names.length?'已讀取並記憶角色：'+names.join('、'):(displayNames.length?'已載入已記憶角色：'+displayNames.join('、'):'未偵測到角色卡，請先進入角色選擇畫面'));
    }
    section.querySelector('[data-read-characters]').addEventListener('click',readCharacterNames);
    const stageSelect=section.querySelector('[data-auto="stage"]');
    const cycleSelect=section.querySelector('[data-auto="cycle"]');
    const customWrap=section.querySelector('[data-custom-stage-wrap]');
    const customInput=section.querySelector('[data-custom-stage]');
    const clearCycleSelect=section.querySelector('[data-clear-cycle]');
    const clearStageSelect=section.querySelector('[data-clear-stage]');
    const stageToggle=section.querySelector('[data-stage-toggle]');
    const clearToggle=section.querySelector('[data-clear-toggle]');
    const cycles=[...cycleSelect.options].map(o=>({value:o.value,label:o.textContent}));
    for(const entry of cycles){const o=document.createElement('option');o.value=entry.value;o.textContent=entry.label;clearCycleSelect.appendChild(o);}
    function fillStages(select,cycle,selected,allowCustom){
      select.replaceChildren();
      for(const base of stagesFor(cycle)){
        const opt=document.createElement('option');opt.value=base;
        opt.textContent=stageForCycle(base,cycle);select.appendChild(opt);
      }
      if(allowCustom){const other=document.createElement('option');other.value='__custom__';other.textContent='其他關卡（手動輸入）';select.appendChild(other);}
      select.value=allowCustom&&!stagesFor(cycle).includes(selected)?'__custom__':selected;
    }
    const farm=section.querySelector('#has-farm-fold');
    const shared=document.createElement('div');shared.className='spf-exp-controls';
    shared.innerHTML='<div class="spf-exp-row"><label class="spf-exp-check"><input type="checkbox"> 自動遠征</label><span class="spf-exp-status"></span></div><div class="spf-exp-row"><span>遠征模式</span><button type="button" role="switch" class="spf-switch spf-exp-mode"></button></div>';
    farm.querySelector('.has-mode-body').prepend(shared);
    const enabledBox=shared.querySelector('input'), modeButton=shared.querySelector('button'), status=shared.querySelector('.spf-exp-status');
    const loopLabel=section.querySelector('[data-auto="loop"]').closest('label');
    stageToggle.hidden=true;clearToggle.hidden=true;
    cycleSelect.closest('label').firstChild.textContent='指定章節／周目';
    stageSelect.closest('label').firstChild.textContent='指定關卡';
    function syncStageSelection(){
      fillStages(stageSelect,cfg.cycle,cfg.stage,true);
      const custom=!stagesFor(cfg.cycle).includes(cfg.stage);
      customWrap.style.display=custom?'grid':'none';customInput.value=custom?cfg.stage:'';
      cycleSelect.value=String(cfg.cycle);
    }
    function updateStageToggle(){
      enabledBox.checked=cfg.enabled;
      modeButton.textContent=cfg.autoClear?'自動通關':'循環刷關';
      modeButton.classList.toggle('resume',cfg.autoClear);
      modeButton.setAttribute('aria-checked',String(cfg.autoClear));
      loopLabel.hidden=cfg.autoClear;
      section.querySelector('[data-auto="loop"]').checked=cfg.loop;
      status.textContent=cfg.enabled&&!spfPaused?(cfg.autoClear?'自動通關運作中':'循環刷關運作中'):'已暫停';
      status.style.color=cfg.enabled&&!spfPaused?'#8ed4a0':'#cf8989';
    }
    syncClearUI=()=>{syncStageSelection();updateStageToggle();};
    syncClearUI();save();readCharacterNames();
    setInterval(updateStageToggle,500);
    let lastCharacterSignature='';setInterval(()=>{const cards=characterCards();if(!cards.length){lastCharacterSignature='';return;}const signature=JSON.stringify(cards.map(c=>[c.name,c.job]));if(signature!==lastCharacterSignature){lastCharacterSignature=signature;readCharacterNames();}},1000);
    function resetAfterChange(){busyUntil=0;expeditionSince=0;tick._cycleClicked=0;tick._cycleClickedAt=0;tick._selectedStage='';tick._selectedAt=0;tick._scrollTarget='';tick._scrollCount=0;}
    enabledBox.addEventListener('change',()=>{cfg.enabled=enabledBox.checked;awaitingResult=false;pendingClearStage='';resetAfterChange();save();syncClearUI();});
    modeButton.addEventListener('click',()=>{switchMode(!cfg.autoClear);resetAfterChange();});
    cycleSelect.addEventListener('change',()=>{cfg.cycle=Number(cycleSelect.value);cfg.stage=normalizedStage(cfg.stage,cfg.cycle);saveActiveSelection();save();resetAfterChange();syncClearUI();});
    stageSelect.addEventListener('change',()=>{if(stageSelect.value==='__custom__'){customWrap.style.display='grid';customInput.focus();return;}cfg.stage=stageSelect.value;saveActiveSelection();save();resetAfterChange();syncClearUI();});
    customInput.addEventListener('change',()=>{if(!customInput.value.trim())return;cfg.stage=customInput.value.trim();saveActiveSelection();save();resetAfterChange();syncClearUI();});
    section.querySelectorAll('[data-auto]').forEach(el=>{
      const k=el.dataset.auto;
      if(k==='cycle'||k==='stage')return;
      if(el.type==='checkbox')el.checked=cfg[k];else el.value=cfg[k];
      el.addEventListener('change',()=>{
        cfg[k]=el.type==='checkbox'?el.checked:(typeof defaults[k]==='number'?Number(el.value):el.value);
        save();resetAfterChange();setInfo('設定已儲存');
      });
    });
    section.querySelectorAll('[data-preset]').forEach(el=>el.addEventListener('click',()=>{
      const max=el.dataset.preset==='max';keys.forEach((k,i)=>{cfg[k]=max?(i===5?20:2000):(i===5?1:100);section.querySelector(`[data-auto="${k}"]`).value=cfg[k];});save();setInfo(max?'六項難度已設為最大':'六項難度已設為最低');}));
  }
  document.addEventListener('spf-resume-work',()=>{busyUntil=0;expeditionSince=0;try{tick()}catch(e){console.warn(e)}});
  setInterval(()=>{mount();try{tick();}catch(e){setInfo('自動選關例外：'+String(e.message||e).slice(0,90));}},500);
})();


/* ===== 戰鬥 HUD 倍速按鈕：每場自動由 1x 點擊一次 ===== */
(() => {
  'use strict';
  const SPEED_KEY = 'HANS_AUTO_BATTLE_2X_ENABLED_BETA2';
  let speedEnabled = localStorage.getItem(SPEED_KEY) === 'true';
  let clickedThisBattle = false;
  setInterval(() => {
    const toggle = document.getElementById('hans-auto-battle-2x');
    if (!toggle || toggle.dataset.boundSpeedToggle) return;
    toggle.dataset.boundSpeedToggle = '1';
    toggle.checked = speedEnabled;
    toggle.addEventListener('change', () => {
      speedEnabled = toggle.checked;
      try { localStorage.setItem(SPEED_KEY, String(speedEnabled)); } catch (_) {}
    });
  }, 500);
  let missingTicks = 0;
  let lastClick = 0;
  setInterval(() => {
    const candidates = [...document.querySelectorAll('button,[role="button"]')].filter(el => {
      if (!el.isConnected || !el.getClientRects().length) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || el.disabled) return false;
      return /^1\s*[x×]$/i.test((el.innerText || el.textContent || '').trim());
    });
    // Reset only after the battle HUD has disappeared for a while.
    if (!candidates.length) {
      if (++missingTicks >= 8) clickedThisBattle = false;
      return;
    }
    missingTicks = 0;
    if (spfPaused || !speedEnabled || clickedThisBattle || Date.now() - lastClick < 1500) return;
    const btn = candidates.find(el => {
      const r = el.getBoundingClientRect();
      // The 1x control is beside the timer at the top of the battle HUD.
      const nearTop = r.top < Math.min(window.innerHeight * .30, 180);
      const nearTimer = [...document.querySelectorAll('div,span')].some(t => {
        if (!t.getClientRects().length) return false;
        const text = (t.innerText || '').trim();
        if (!/^\d{1,2}:\d{2}$/.test(text)) return false;
        const tr = t.getBoundingClientRect();
        return Math.abs(tr.top-r.top) < 35 && tr.left < r.left && r.left-tr.right < 160;
      });
      return nearTop && nearTimer;
    });
    if (!btn) return;
    clickedThisBattle = true;
    lastClick = Date.now();
    btn.click();
  }, 500);
})();
/* ===== v0.8.5 介面整理層：僅搬移既有控制項，不更動自動化邏輯 ===== */
(() => {
  'use strict';
  function organize() {
    const panel = document.getElementById('hans-auto-loot-panel');
    const host = panel?.querySelector('.hal-body');
    if (!host || host.dataset.uiV085 === 'ready') return;
    // 等待所有原版模組掛載，避免模組在初始化時找不到既有節點。
    const choice = host.querySelector('#hans-auto-choice-settings');
    const stage = host.querySelector('#hans-auto-stage-v084');
    const reroll = host.querySelector('#hans-reroll-unlimited-panel');
    if (!choice || !stage || !reroll) return;
    // Start with the entire panel collapsed; users can expand it manually.
    // All five category groups are also initially collapsed when expanded.
    panel.classList.add('collapsed');
    const collapseButton = panel.querySelector('.hal-collapse');
    if (collapseButton) collapseButton.textContent = '+';
    const top=document.createElement('div'); top.style.cssText='display:flex;gap:8px;flex-wrap:wrap;align-items:center';
    const loot=document.createElement('label'); loot.innerHTML='<input type="checkbox" checked> 自動吸取';
    const original=host.querySelector(':scope > .hal-toggle');
    const sync=()=>{loot.firstChild.checked=!original.classList.contains('off');};
    loot.firstChild.addEventListener('change',()=>{if(loot.firstChild.checked===original.classList.contains('off'))original.click();sync();});
    new MutationObserver(sync).observe(original,{attributes:true,attributeFilter:['class']});
    top.append(loot); original.hidden=true;
    for(const el of host.querySelectorAll(':scope > label:has([data-setting]), :scope > .hal-note, :scope > .hal-status'))el.hidden=true;
    for(const sel of ['[data-auto="loginEnabled"]','#hans-auto-battle-2x']){const el=stage.querySelector(sel);if(el)top.append(el.closest('label'));}
    const speed=top.querySelector('#hans-auto-battle-2x');if(speed){speed.closest('label').lastChild.textContent=' 2倍速';}
    const unlimited=document.createElement('label');unlimited.innerHTML='<input type="checkbox"> 無限翻牌';const oldToggle=reroll.querySelector('.hru-toggle');const syncUnlimited=()=>{unlimited.firstChild.checked=oldToggle.textContent.includes('啟用')};syncUnlimited();unlimited.firstChild.onchange=()=>{oldToggle.click();syncUnlimited()};new MutationObserver(syncUnlimited).observe(oldToggle,{childList:true,subtree:true,characterData:true});top.append(unlimited);reroll.hidden=true;
    const discard=stage.querySelector('[data-auto="discardUnfinished"]');const resumeRow=document.createElement('div');resumeRow.className='spf-resume';resumeRow.innerHTML='<span>未完成的一局</span><button type="button" role="switch" class="spf-switch"></button>';const sw=resumeRow.lastChild;const syncResume=()=>{sw.textContent=discard.checked?'捨棄':'繼續';sw.classList.toggle('resume',!discard.checked);sw.setAttribute('aria-checked',String(!discard.checked))};sw.onclick=()=>{discard.checked=!discard.checked;discard.dispatchEvent(new Event('change',{bubbles:true}));syncResume()};syncResume();discard.closest('label').hidden=true;
    const master=document.createElement('div');master.className='spf-resume';master.innerHTML='<span>全部功能</span><button type="button" role="switch" class="spf-switch resume">運作</button>';const masterBtn=master.lastChild;masterBtn.onclick=()=>{spfPaused=!spfPaused;spfEpoch++;masterBtn.textContent=spfPaused?'停止':'運作';masterBtn.classList.toggle('resume',!spfPaused);masterBtn.setAttribute('aria-checked',String(!spfPaused));if(!spfPaused)document.dispatchEvent(new Event('spf-resume-work'));};
    host.prepend(master,top,resumeRow);const roleSelect=stage.querySelector('[data-auto="characterName"]');const roleLabel=roleSelect.closest('label');roleLabel.firstChild.textContent='登入角色';choice.prepend(roleLabel);const read=stage.querySelector('[data-read-characters]');roleLabel.append(read);read.textContent='讀取';
    const body=stage.querySelector('.has-body');
    const params=document.createElement('details');params.className='hal-v085-group';params.innerHTML='<summary>⚙ 關卡參數</summary><div class="hal-v085-inner"></div>';
    for(const k of ['mob','damage','hp','speed','events','level']){const el=body.querySelector(`[data-auto="${k}"]`);if(el)params.lastChild.append(el.closest('label'));}
    const actions=body.querySelector('.has-actions');if(actions)params.lastChild.append(actions);
    const fields=['mob','damage','hp','speed','events','level'].map(k=>params.querySelector(`[data-auto="${k}"]`));
    const outputs=fields.map((el,i)=>{const out=document.createElement('span');out.className='spf-range-value';el.closest('label').append(out);el.closest('label').classList.add('spf-range-row');return out;});
    const result=document.createElement('div');result.className='spf-calc';params.lastChild.append(result);
    function updateCalc(){const a=fields.map(el=>Number(el.value));outputs.forEach((out,i)=>out.textContent=i===5?'Lv '+a[i]:a[i]+'%');const limits=[3,1.5,2,1.5,2];const v=a.map((n,i)=>i===5?n:n/100);const base=1+limits.reduce((sum,l,i)=>sum+.2*(Math.min(v[i],l)-1)/(l-1),0);const extra=limits.reduce((prod,l,i)=>prod*Math.max(1,v[i]/l),v[5]);const drop=Math.min(20,base*Math.pow(extra,.37));const g=Math.pow(v.reduce((p,n)=>p*n,1),1/6);const boss=g<=5?drop:Math.max(drop,g<=10?20+30*Math.log2(g/5):50+25*Math.log2(g/10));result.innerHTML=`<div>綜合難度 <b>${g.toFixed(3)}</b></div><div>一般掉寶倍率 <b>×${drop.toFixed(2)}</b></div><div>王卡倍率 <b>×${boss.toFixed(2)}</b></div><div>王卡預估掉落率 <b>${(boss*.1).toFixed(3)}%</b></div><small>基礎機率暫以 0.1% 估算</small>`;}
    fields.forEach(el=>{el.addEventListener('input',updateCalc);el.addEventListener('change',updateCalc)});actions?.addEventListener('click',()=>queueMicrotask(updateCalc));updateCalc();
    const clear=body.querySelector('#has-clear-fold'), farm=body.querySelector('#has-farm-fold');
    // Keep controls inside stage so existing module queries and listeners remain valid.
    body.append(clear,farm);
    clear.hidden=true;farm.querySelector('summary').textContent='⚔️ 自動遠征';
    const paramTitle=document.createElement('div');paramTitle.className='spf-param-title';paramTitle.textContent='⚙ 關卡參數';
    const farmBody=farm.querySelector('.has-mode-body');farmBody.append(paramTitle,...Array.from(params.lastChild.children));
    for(const el of [...body.children])if(![clear,farm].includes(el)){const extra=body.querySelector('.spf-extra')||document.createElement('details');if(!extra.parentNode){extra.className='spf-extra';extra.innerHTML='<summary>其他遠征設定</summary><div class="spf-extra-body"></div>';body.append(extra);}if(el!==extra)extra.lastChild.append(el);}
    const extra=body.querySelector('.spf-extra');if(extra)extra.hidden=true;
    stage.querySelector('summary').hidden=true;stage.open=true;

    top.className='spf-top';
    host.querySelectorAll('details').forEach(el=>{if(el!==stage)el.open=false;});
    host.dataset.uiV085 = 'ready';
  }
  const css = document.createElement('style');
  css.textContent = `
    #hans-auto-loot-panel{width:320px;max-width:calc(100vw - 24px);max-height:min(78vh, 760px);display:flex;flex-direction:column;overflow:hidden}
    #hans-auto-loot-panel .hal-body{gap:2px;padding:7px 10px 10px;min-height:0;flex:1 1 auto;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#b99a5c #252a35}
    #hans-auto-loot-panel .hal-v085-group{border-top:1px solid rgba(255,255,255,.16);padding:7px 0 3px}
    #hans-auto-loot-panel .hal-v085-group>summary{cursor:pointer;font-weight:700;color:#f2d9a8;font-size:12px}
    #hans-auto-loot-panel .hal-v085-inner{display:grid;gap:7px;padding:8px 0 3px}
    #hans-auto-loot-panel .hal-v085-inner>label{display:flex;align-items:center;gap:7px;font-size:12px}
    #hans-auto-loot-panel details:not([open])>div{display:none}
    #hans-auto-loot-panel textarea{max-height:90px}
    #hans-auto-loot-panel .hal-note{font-size:10px;line-height:1.4}
    #hans-auto-loot-panel .hac-content,#hans-auto-loot-panel .has-body{gap:6px}
    #hans-auto-loot-panel .hru-section{border-top:0;margin:0;padding:0}
    #hans-auto-loot-panel .hac-section{border-top:0;padding-top:0;margin:0}
    #hans-auto-loot-panel #hans-auto-stage-v084{margin-top:2px}

    #hans-auto-loot-panel{width:320px;background:#171b22;border:1px solid #a98b50;border-radius:9px;color:#e6e8ed;font:13px/1.5 system-ui,"Microsoft JhengHei",sans-serif;box-shadow:0 6px 20px #0006}
    #hans-auto-loot-panel .hal-head{background:none;border-radius:0;margin:0 9px;padding:10px 2px;border-bottom:1px solid #494439;color:#e9bf70}
    #hans-auto-loot-panel .hal-head strong{font-size:15px;font-weight:500} #hans-auto-loot-panel .hal-head strong:before{content:'🍠 ';} #hans-auto-loot-panel .hal-head small{font-size:9px}
    #hans-auto-loot-panel .hal-body{padding:10px 8px;gap:8px} #hans-auto-loot-panel.collapsed .hal-body{display:none}
    #hans-auto-loot-panel .spf-top{display:grid!important;grid-template-columns:1fr 1fr;justify-content:space-between;flex-wrap:nowrap!important;padding:4px 0;font-size:12px} #hans-auto-loot-panel .spf-top label{display:flex;align-items:center;gap:5px;white-space:nowrap}
    #hans-auto-loot-panel .spf-top input{appearance:none;width:20px;height:20px;border:1px solid #777;border-radius:50%;background:#272b33;display:grid;place-items:center} #hans-auto-loot-panel .spf-top input:checked{background:#eee;color:#222} #hans-auto-loot-panel .spf-top input:checked:after{content:'✓';font-weight:900;font-size:15px}
    #hans-auto-loot-panel #hans-auto-choice-settings{gap:8px;border:0;padding:0} #hans-auto-loot-panel #hans-auto-choice-settings>label{min-height:28px}
    #hans-auto-loot-panel #hans-auto-choice-settings select{border-radius:16px;background:#242830;border-color:#484c54;padding:4px 9px} #hans-auto-loot-panel #hans-auto-choice-settings .mode{flex:1}
    #hans-auto-loot-panel #hans-auto-choice-settings>details,#hans-auto-loot-panel #hans-auto-stage-v084 .has-mode-fold,#hans-auto-loot-panel .hal-v085-group,#hans-auto-loot-panel .spf-extra{background:#302f2a;border:0;border-radius:7px;padding:9px;margin:0}
    #hans-auto-loot-panel details>summary{list-style:none!important;display:flex;align-items:center;justify-content:space-between;color:#efc16e!important;font-weight:500!important;font-size:13px!important;padding:0!important;cursor:pointer} #hans-auto-loot-panel summary::-webkit-details-marker{display:none} #hans-auto-loot-panel details>summary:after{content:'⌄';color:#e1e1e1} #hans-auto-loot-panel details[open]>summary:after{content:'⌃'}
    #hans-auto-loot-panel #hans-auto-choice-settings small,#hans-auto-loot-panel .spf-hint{display:block;font-size:12px;color:#cbd0da;margin:5px 0 0} #hans-auto-loot-panel #hans-auto-choice-settings .spf-auto{display:grid;gap:5px;background:#242830;border-radius:7px;padding:9px;color:#efc16e} #hans-auto-loot-panel .spf-auto select{width:100%}
    #hans-auto-loot-panel #hans-auto-stage-v084{border:0;padding:0;margin:0} #hans-auto-loot-panel #hans-auto-stage-v084>summary{display:none} #hans-auto-loot-panel #hans-auto-stage-v084 .has-body{padding:0;gap:8px} #hans-auto-loot-panel .spf-extra-body{display:grid;gap:7px;padding-top:8px} #hans-auto-loot-panel .spf-extra-body label{display:grid;gap:4px} #hans-auto-loot-panel [hidden]{display:none!important}
    #hans-auto-loot-panel .hac-status,#hans-auto-loot-panel .spf-extra{display:none!important}
    #hans-auto-loot-panel #hans-auto-choice-settings .spf-auto{display:flex;align-items:center;justify-content:space-between;gap:5px}
    #hans-auto-loot-panel #hans-auto-choice-settings .spf-auto select{width:0;flex:1;min-width:0}
    #hans-auto-loot-panel .spf-exp-controls{display:grid;gap:8px}
    #hans-auto-loot-panel .spf-exp-row{display:flex;align-items:center;justify-content:space-between;gap:5px}
    #hans-auto-loot-panel .spf-exp-check{display:flex;align-items:center;gap:5px}
    #hans-auto-loot-panel .spf-exp-check input{appearance:none;width:20px;height:20px;border:1px solid #777;border-radius:50%;background:#272b33;display:grid;place-items:center}
    #hans-auto-loot-panel .spf-exp-check input:checked{background:#eee;color:#222}
    #hans-auto-loot-panel .spf-exp-check input:checked:after{content:'✓';font-weight:900;font-size:15px}
    #hans-auto-loot-panel .spf-exp-mode.spf-switch{width:112px;background:#486c9e;color:white}
    #hans-auto-loot-panel .spf-exp-mode.spf-switch.resume{background:#32865c}
    #hans-auto-loot-panel .spf-param-title{border-top:1px solid #66583b;padding-top:8px;color:#efc16e}
    #hans-auto-loot-panel .spf-range-row{display:grid!important;grid-template-columns:70px minmax(0,1fr) 48px;align-items:center;gap:5px;white-space:nowrap}
    #hans-auto-loot-panel .spf-range-row input{width:100%!important;min-width:0;accent-color:#b99a5c;padding:0!important}
    #hans-auto-loot-panel .spf-range-value{text-align:right;color:#e9c77d;font-variant-numeric:tabular-nums}
    #hans-auto-loot-panel .spf-calc{background:#1b2028;border-radius:6px;padding:8px;font-size:12px}
    #hans-auto-loot-panel .spf-calc div{display:flex;justify-content:space-between;margin:4px 0} #hans-auto-loot-panel .spf-calc b{color:#e9c77d} #hans-auto-loot-panel .spf-calc div:last-of-type b{color:#8ed4a0}
  `;
  if (document.head || document.documentElement) (document.head || document.documentElement).appendChild(css);
  else document.addEventListener("DOMContentLoaded",()=> (document.head || document.documentElement).appendChild(css),{once:true});
  // Keep mouse-wheel scrolling inside the settings panel instead of letting
  // the game canvas / document consume the wheel input.
  function protectPanelWheel() {
    const panel = document.getElementById('hans-auto-loot-panel');
    if (!panel || panel.dataset.wheelV085Fixed) return;
    panel.dataset.wheelV085Fixed = '1';
    panel.addEventListener('wheel', event => {
      if (panel.classList.contains('collapsed')) return;
      const body = panel.querySelector('.hal-body');
      if (!body || body.scrollHeight <= body.clientHeight) return;
      const target = event.target;
      if (target instanceof Element && target.closest('select')) return;
      const factor = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? body.clientHeight : 1;
      body.scrollTop += event.deltaY * factor;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, {capture:true, passive:false});
  }
  protectPanelWheel();
  const wheelTimer = setInterval(protectPanelWheel, 700);
  setTimeout(() => clearInterval(wheelTimer), 120000);
  const timer = setInterval(organize, 600);
  setTimeout(() => clearInterval(timer), 120000);
})();

/* ===== v0.8.5.3 遊戲新版本提示：自動點擊「重新整理」 ===== */
(() => {
  'use strict';
  let lastClickAt = 0;
  function checkGameUpdate() {
    if (spfPaused) return;
    const now = Date.now();
    if (now - lastClickAt < 15000) return;
    const visible = el => {
      if (!el || !el.isConnected || el.closest('#hans-auto-loot-panel')) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
    };
    // The update modal has a distinctive title, message, and refresh button.
    // Require all three within the same small container to avoid unrelated clicks.
    const titles = [...document.querySelectorAll('h1,h2,h3,h4,header,.title,strong,div,span')]
      .filter(el => visible(el) && (el.textContent || '').trim() === '新版本');
    for (const title of titles) {
      let root = title.parentElement;
      for (let i = 0; root && i < 7 && root !== document.body; i++, root = root.parentElement) {
        if (!visible(root)) continue;
        const content = (root.innerText || '').replace(/\s+/g, '');
        if (!/(?:遊戲有新版本|遊戲已推出新版本)/.test(content) || !/(?:重新整理頁面即可取得|請重新整理頁面)/.test(content)) continue;
        if (content.length > 700) continue;
        const refresh = [...root.querySelectorAll('button,[role="button"]')]
          .find(el => visible(el) && !el.disabled && (el.innerText || el.textContent || '').trim() === '重新整理');
        if (!refresh) continue;
        lastClickAt = now;
        refresh.click();
        return;
      }
    }
  }
  setInterval(() => { try { checkGameUpdate(); } catch (_) {} }, 800);
})();

/* Beta layout adjustments */
(()=>{const mount=()=>{const st=document.createElement('style');st.textContent=`#hans-auto-loot-panel.collapsed{width:160px} #hans-auto-loot-panel [hidden]{display:none!important} #hans-auto-loot-panel .hal-body>div:first-child label{white-space:nowrap} `;(document.head||document.documentElement).append(st);};if(document.documentElement)mount();else document.addEventListener('DOMContentLoaded',mount,{once:true});})();

(()=>{const css=document.createElement('style');css.textContent=`#hans-auto-loot-panel .spf-resume{display:flex;align-items:center;justify-content:space-between;padding:5px 0;border-bottom:1px solid #494439} #hans-auto-loot-panel .spf-switch{width:76px;border-radius:99px;background:#874747;display:flex;align-items:center;justify-content:space-between;padding:4px 8px} #hans-auto-loot-panel .spf-switch:before{content:'';width:17px;height:17px;background:white;border-radius:50%} #hans-auto-loot-panel .spf-switch.resume{background:#32865c;flex-direction:row-reverse} #hans-auto-loot-panel .common-options{display:grid;gap:5px;margin-top:8px} #hans-auto-loot-panel .common-options select{flex:1} #hans-auto-loot-panel .spf-top{display:grid!important;grid-template-columns:1fr 1fr} `;const mount=()=> (document.head||document.documentElement).append(css);if(document.documentElement)mount();else document.addEventListener('DOMContentLoaded',mount,{once:true});})();
