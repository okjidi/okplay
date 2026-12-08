/**
 * Tauri 桌面桥：向原版桌面 UI 提供 window.desktop。
 * UI 本身与原版 Electron 安装包内的 app/ 完全一致，此文件由本地服务注入。
 */
(function () {
  'use strict';

  // 本地 UI 的页面 origin 是 127.0.0.1；把绝对 API 地址改回本机同源，
  // 交给 39217 反代转发。这里不写死任何域名。
  const localOrigin = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  if (localOrigin && !window.__okplayApiRewrite) {
    window.__okplayApiRewrite = true;
    const nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      const args = Array.prototype.slice.call(arguments);
      try {
        if (typeof url === 'string' && /^https?:\/\//.test(url)) {
          const parsed = new URL(url);
          if (parsed.pathname.startsWith('/api/')) {
            args[1] = parsed.pathname + parsed.search;
          }
        }
      } catch (error) {
        console.error('[tauri] api rewrite', error);
      }
      return nativeOpen.apply(this, args);
    };
  }

  // 远程页面可能自带网页垫片并切到 web 运行时；这里统一改回桌面形态。
  const applyDesktopRuntime = () => {
    try {
      if (document.documentElement) document.documentElement.dataset.runtime = 'desktop';
      for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
        if (/(?:^|\/)(?:student-)?web\.css(?:\?|$)/.test(link.getAttribute('href') || '')) link.remove();
      }
    } catch (error) {
      console.error('[tauri] runtime marker', error);
    }
  };

  // 初始化脚本与页面加载完成后的覆盖各执行一次；重复执行时保留已有桥。
  if (window.desktop && window.desktop.__okplayBridge) {
    applyDesktopRuntime();
    return;
  }

  const internals = window.__TAURI_INTERNALS__;
  const core = (window.__TAURI__ && window.__TAURI__.core) || {};
  const event = (window.__TAURI__ && window.__TAURI__.event) || {};
  const invoke = core.invoke || (internals && internals.invoke && internals.invoke.bind(internals));
  if (!invoke) {
    console.error('[tauri] IPC 不可用');
    return;
  }
  const call = (command, args) => Promise.resolve(invoke(command, args));

  let navigateHandler = null;

  const okplayDesktop = {
    windowAction(action) {
      void call('window_action', { action: String(action) });
    },
    openExternal(url) {
      return call('open_external', { url: String(url) }).then(Boolean).catch(() => false);
    },
    version() {
      return call('app_version').then(String).catch(() => '');
    },
    checkUpdate() {
      return call('check_update').catch(() => null);
    },
    downloadUpdate() {
      return call('download_update').catch(() => 'failed');
    },
    installUpdate() {
      return call('install_update').then(Boolean).catch(() => false);
    },
    autoUpdate() {
      return call('auto_update_enabled').then(Boolean).catch(() => false);
    },
    onUpdateProgress(callback) {
      if (!event.listen || typeof callback !== 'function') return () => {};
      let unlisten;
      event.listen('update-progress', (payload) => {
        try {
          callback(Number(payload.payload) || 0);
        } catch (error) {
          console.error('[tauri] update-progress', error);
        }
      }).then((fn) => {
        unlisten = fn;
      });
      return () => unlisten && unlisten();
    },
    onNavigate(callback) {
      navigateHandler = typeof callback === 'function' ? callback : null;
      return () => {
        if (navigateHandler === callback) navigateHandler = null;
      };
    },
    onPrepareClose(callback) {
      if (!event.listen) return () => {};
      let unlisten;
      event.listen('prepare-close', () => {
        try {
          callback();
        } catch (error) {
          console.error('[tauri] prepare-close', error);
        }
      }).then((fn) => {
        unlisten = fn;
      });
      return () => unlisten && unlisten();
    },
    closeReady() {
      void call('close_ready');
    },
    reload() {
      void call('reload_app');
    },
    reportIssue() {
      void call('renderer_issue');
    },
  };

  okplayDesktop.__okplayBridge = true;
  // 远程页面（如网页垫片）会再次赋值 window.desktop；用无副作用的 setter
  // 保留 Tauri 桥，避免窗口按钮/关闭握手被替换成网页空实现。
  try {
    Object.defineProperty(window, 'desktop', {
      configurable: false,
      enumerable: true,
      get: () => okplayDesktop,
      set: () => {},
    });
  } catch {
    window.desktop = okplayDesktop;
  }
  // React 学员端沿用原 Electron preload 的 window.okplay 接口名；
  // 只暴露 openExternal，统一走同一套 https/长度校验。
  const okplayBridge = {
    openExternal: (url) => okplayDesktop.openExternal(String(url)),
  };
  try {
    Object.defineProperty(window, 'okplay', {
      configurable: false,
      enumerable: true,
      get: () => okplayBridge,
      set: () => {},
    });
  } catch {
    window.okplay = okplayBridge;
  }

  applyDesktopRuntime();

  // 生产当前仍是旧版 UI，播放器没有居中的暂停/播放三角。
  // 仅针对旧版 #video 注入；Go React 播放器已有 .player-center-play，不会重复。
  const installCenterPlay = () => {
    const styleId = 'okplay-center-play-style';
    const ensureStyle = () => {
      if (document.getElementById(styleId)) return;
      const style = document.createElement('style');
      style.id = styleId;
      style.textContent = `
        .poster{position:relative}
        .okplay-center-play{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:126px;height:126px;padding:0;display:grid;place-items:center;border:2px solid rgba(0,0,0,.15);border-radius:50%;background:rgba(255,255,255,.8);cursor:pointer;z-index:3;transition:transform .18s ease,background .18s ease}
        .okplay-center-play:hover{background:rgba(237,237,237,.8);transform:translate(-50%,-50%) scale(1.06)}
        .okplay-center-play:active{transform:translate(-50%,-50%) scale(.97)}
        .okplay-center-play[hidden]{display:none}
        .okplay-center-play::after{content:"";width:0;height:0;border-left:40px solid #a24cf0;border-top:27px solid transparent;border-bottom:27px solid transparent;margin-left:12px}
      `;
      (document.head || document.documentElement).appendChild(style);
    };
    const attach = () => {
      const video = document.querySelector('#video');
      const poster = video && video.closest('.poster');
      if (!poster || poster.querySelector('.okplay-center-play')) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'okplay-center-play';
      button.setAttribute('aria-label', '播放');
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        video.play().catch(() => {});
      });
      const sync = () => {
        button.hidden = !(video.paused && video.readyState >= 2 && !video.error);
      };
      for (const name of ['play', 'pause', 'ended', 'loadeddata', 'canplay', 'error', 'emptied']) {
        video.addEventListener(name, sync);
      }
      poster.appendChild(button);
      sync();
    };
    const boot = () => {
      ensureStyle();
      attach();
      const stage = document.querySelector('#stage') || document.body;
      if (stage) new MutationObserver(attach).observe(stage, { childList: true, subtree: true });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
  };
  installCenterPlay();

  // 原版用 -webkit-app-region: drag；WebView2 不支持，改为显式 startDragging。
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0) return;
      const titlebar = event.target && event.target.closest && event.target.closest('.titlebar');
      if (!titlebar || event.target.closest('button, input, select, textarea, a')) return;
      void call('window_action', { action: 'drag' });
    },
    true,
  );

  // 渲染心跳：Rust 侧 20 秒收不到且窗口聚焦时切到恢复页。
  const beat = () => call('ui_heartbeat').catch(() => {});
  beat();
  setInterval(beat, 5000);

  // 鼠标侧键前进/后退，对应 Electron 的 app-command。
  window.addEventListener('mouseup', (event) => {
    if (!navigateHandler) return;
    if (event.button === 3) navigateHandler('back');
    if (event.button === 4) navigateHandler('forward');
  });

  // 阻止网页自行导航/弹窗/下载，保持与原版一致的封闭行为。
  window.open = function () {
    return null;
  };
  document.addEventListener('click', (event) => {
    const anchor = event.target && event.target.closest && event.target.closest('a[download]');
    if (anchor) event.preventDefault();
  });
  window.addEventListener('keydown', (event) => {
    const key = String(event.key || '').toLowerCase();
    if ((event.ctrlKey && key === 'r') || key === 'f5') {
      event.preventDefault();
      location.reload();
      return;
    }
    if ((event.ctrlKey && event.shiftKey && ['i', 'j', 'c'].includes(key)) || key === 'f12') {
      event.preventDefault();
      return;
    }
    if (event.ctrlKey && key === 'u') event.preventDefault();
  });
})();
