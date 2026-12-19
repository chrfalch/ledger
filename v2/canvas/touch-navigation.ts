import type { Viewport } from '@xyflow/react';

function measure(touches: TouchList) {
  const a = touches[0], b = touches[1] ?? a;
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
}

// Own touch gestures from the first contact, including on buttons and PRs.
// Leave taps to the browser. Mouse and trackpad use React Flow and native wheel inertia.
export function installTouchNavigation(surface: HTMLElement, read: () => Viewport,
  write: (next: Viewport) => void, gesturing: (active: boolean) => void) {
  let rows: HTMLElement | null = null;
  let last: ReturnType<typeof measure> | undefined;
  let time = 0, vx = 0, vy = 0, frame = 0;
  let moved = false, pinched = false;
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  function start(e: TouchEvent) {
    if (!last && (e.target as Element).closest('.return-to-graph')) return;
    e.stopPropagation();
    stop();
    if (!last) rows = (e.target as Element).closest<HTMLElement>('.rows');
    last = measure(e.touches);
    time = e.timeStamp;
    vx = vy = 0;
    if (e.touches.length > 1) {
      pinched = moved = true;
      e.preventDefault();
    }
  }
  function move(e: TouchEvent) {
    if (!last) return;
    e.stopPropagation();
    const next = measure(e.touches);
    const dx = next.x - last.x, dy = next.y - last.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    e.preventDefault();
    moved = true;
    gesturing(true);
    const view = read();
    if (rows && !pinched && rows.scrollHeight > rows.clientHeight && Math.abs(dy) > Math.abs(dx)) {
      const before = rows.scrollTop;
      rows.scrollTop -= dy / view.zoom;
      if (rows.scrollTop !== before) {
        last = next;
        time = e.timeStamp;
        vx = vy = 0;
        return;
      }
    }
    const zoom = last.distance && next.distance
      ? Math.max(.01, Math.min(2, view.zoom * next.distance / last.distance)) : view.zoom;
    const rect = surface.getBoundingClientRect();
    const delta = 1 - zoom / view.zoom;
    write({ x: view.x + dx + (last.x - rect.left - view.x) * delta,
      y: view.y + dy + (last.y - rect.top - view.y) * delta, zoom });
    const dt = Math.max(8, e.timeStamp - time);
    const weight = 1 - Math.exp(-dt / 35);
    vx += (dx / dt - vx) * weight;
    vy += (dy / dt - vy) * weight;
    last = next;
    time = e.timeStamp;
  }
  function coast() {
    const speed = Math.hypot(vx, vy);
    if (speed < .08 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const scale = Math.min(1, 3 / speed);
    const origin = read();
    const start = performance.now();
    function tick(now: number) {
      // Integrate exponential friction in screen pixels, independent of zoom and refresh rate.
      const decay = Math.exp(-Math.max(0, now - start) / 260);
      const travel = 260 * (1 - decay) * scale;
      write({ ...origin, x: origin.x + vx * travel, y: origin.y + vy * travel });
      if (speed * scale * decay > .025) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }
  function end(e: TouchEvent) {
    if (!last) return;
    e.stopPropagation();
    if (moved && e.cancelable) e.preventDefault();
    if (e.touches.length) { start(e); return; }
    if (moved && !pinched && e.type === 'touchend' && e.timeStamp - time < 75) coast();
    last = undefined;
    moved = pinched = false;
    gesturing(false);
  }
  const opts = { capture: true, passive: false };
  surface.addEventListener('touchstart', start, opts);
  surface.addEventListener('touchmove', move, opts);
  surface.addEventListener('touchend', end, opts);
  surface.addEventListener('touchcancel', end, opts);
  window.addEventListener('pointerdown', stop, true);
  window.addEventListener('wheel', stop, true);
  return () => {
    stop();
    if (last) gesturing(false);
    surface.removeEventListener('touchstart', start, true);
    surface.removeEventListener('touchmove', move, true);
    surface.removeEventListener('touchend', end, true);
    surface.removeEventListener('touchcancel', end, true);
    window.removeEventListener('pointerdown', stop, true);
    window.removeEventListener('wheel', stop, true);
  };
}
