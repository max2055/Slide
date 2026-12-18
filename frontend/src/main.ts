/**
 * Slide - Main Entry Point
 *
 * Architecture layers:
 * - Core: Gateway protocol, UI lifecycle, state management
 * - Business (slide/): Database operations, LLM integration, alerts
 */
// Core styles
import './app/styles.css';
import { isHertzBeatJumpPath } from './app/ui/hertzbeat-jump-path.js';

const configuredBasePath = (window as { __SLIDE_CONTROL_UI_BASE_PATH__?: string }).__SLIDE_CONTROL_UI_BASE_PATH__;
let stopRuntimeObservation: (() => void) | undefined;
let disposed = false;

if (isHertzBeatJumpPath(window.location.pathname, configuredBasePath)) {
  void import('./app/ui/hertzbeat-jump.js')
    .then(({ runHertzBeatJump }) => {
      if (disposed) return;
      return runHertzBeatJump(window);
    })
    .catch(() => {
      if (disposed) return;
      document.body.textContent = '加载 HertzBeat 跳转页失败，请返回 Slide 重试。';
    });
} else {
  void Promise.all([
    import('./app/ui/app.js'),
    import('./api/index.js'),
    import('./platform-runtime.js'),
  ]).then(([, { authFetch }, { installPlatformRuntimeObservation }]) => {
    if (disposed) return;
    stopRuntimeObservation = installPlatformRuntimeObservation(window,
      body => authFetch('/api/platform/frontend-events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      () => { try { return Boolean(localStorage.getItem('token')); } catch { return false; } }, import.meta.env.VITE_SLIDE_BUILD_ID ?? 'unknown');
  });
}

import.meta.hot?.dispose(() => {
  disposed = true;
  stopRuntimeObservation?.();
});
