(function () {
  'use strict';
  // Use MyStremio's existing, persisted WebView2 ZoomFactor. No CSS transforms
  // or document resizing: native zoom scales the entire Web UI and its iframes.
  if (window !== window.top || window.__mystremioCtrlWheelZoom) return;
  window.__mystremioCtrlWheelZoom = true;

  const KEY = 'stremio-custom-ui-scale-percent';
  const STEPS = [50, 60, 70, 75, 80, 90, 100, 110, 120, 125, 130, 140,
    150, 160, 170, 175, 180, 190, 200, 225, 250, 275, 300, 350, 400];

  function normalize(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 100;
    return STEPS.reduce((closest, option) =>
      Math.abs(option - number) < Math.abs(closest - number) ? option : closest, 100);
  }

  let applied = normalize(localStorage.getItem(KEY));
  let target = applied;
  let timer = null;
  let busy = false;
  let accumulatedDelta = 0;

  function queueApply() {
    clearTimeout(timer);
    timer = setTimeout(flush, 85);
  }

  async function flush() {
    timer = null;
    if (busy || target === applied) return;
    const api = window.StremioCustomAPI || window.StremioEnhancedAPI;
    if (typeof api?.invoke !== 'function') return;

    const requested = target;
    busy = true;
    try {
      // The native API persists the value, binds it to the current monitor,
      // and applies the zoom on the WebView2 UI thread.
      const actual = normalize(await api.invoke('set-ui-scale', { percent: requested }));
      applied = actual;
      localStorage.setItem(KEY, String(actual));
      if (target === requested) target = actual;
    } catch (error) {
      console.warn('[MyStremio] Ctrl+wheel UI zoom failed', error);
      target = applied;
    } finally {
      busy = false;
      if (target !== applied) queueApply();
    }
  }

  function change(direction) {
    if (!direction) return;
    const index = STEPS.indexOf(target);
    const next = STEPS[Math.max(0, Math.min(STEPS.length - 1, index + direction))];
    if (next === target) return;
    target = next;
    queueApply();
  }

  // Capture before Stremio's scroll handlers and disable browser-default zoom.
  document.addEventListener('wheel', (event) => {
    if (!event.ctrlKey || event.altKey || event.metaKey) return;
    if (typeof (window.StremioCustomAPI || window.StremioEnhancedAPI)?.invoke !== 'function') return;
    event.preventDefault();
    if (!event.deltaY) return;
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1);
    accumulatedDelta += pixels;
    if (Math.abs(accumulatedDelta) < 35) return; // smooth trackpads
    const direction = accumulatedDelta < 0 ? 1 : -1;
    accumulatedDelta = 0; // one step per wheel notch, even for large deltas
    change(direction);
  }, { capture: true, passive: false });

  // Moving the window to another monitor may restore a different saved scale.
  document.addEventListener('stremio-custom-ui-scale-changed', (event) => {
    const percent = normalize(event.detail?.percent);
    applied = percent;
    if (!busy && timer === null) target = percent;
  });
})();
