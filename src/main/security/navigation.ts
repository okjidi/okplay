import type { WebContents } from 'electron';

import { isAllowedNavigationUrl, type AppConfig } from '../config';
import { log } from '../log';

/**
 * 导航策略。
 *
 * 远程页面一旦被注入或跳到攻击者页面，这里是最后一道闸门。
 * 注意这**不是安全边界** —— 客户端是公开分发的（PRD §3.2），
 * 它防的是「页面里的恶意内容把用户导走」，不是「有人想绕过客户端」。
 */
export function applyNavigationPolicy(contents: WebContents, config: AppConfig): void {
  // 新窗口一律不开，也不自动交给系统浏览器 —— 页面被注入时，脚本可以在
  // 没有用户手势的情况下反复 window.open，把用户导去钓鱼页。要打开外链
  // 走 IPC（ipc.ts 的 openExternal，由用户点击触发）。
  contents.setWindowOpenHandler(({ url }) => {
    log.warn('已拦截新窗口', { url });
    return { action: 'deny' };
  });

  // 302 可以让浏览器绕过 will-navigate，所以两个事件都要挂。
  contents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigationUrl(url, config)) {
      event.preventDefault();
      log.warn('已拦截导航', { url });
    }
  });

  // 子框架（iframe）不参与任何导航：广告/被注入的 frame 不能把用户带走。
  contents.on('will-frame-navigate', (event) => {
    event.preventDefault();
    log.warn('已拦截子框架导航');
  });

  contents.on('will-redirect', (event, url) => {
    if (!isAllowedNavigationUrl(url, config)) {
      event.preventDefault();
      log.warn('已拦截重定向', { url });
    }
  });

  // 不使用 <webview>：额外攻击面，官方也建议避免。
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
    log.warn('已拦截 webview 挂载');
  });
}
