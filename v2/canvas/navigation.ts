import type { Viewport } from '@xyflow/react';

export function readRoute() {
  const [space, query] = location.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  const coords = params.get('view')?.split(',') ?? [];
  const [x, y, zoom] = coords.map(Number);
  const camera = coords.length === 3 && coords.every(v => v.trim() && Number.isFinite(Number(v)))
    && Math.abs(x) <= 1e8 && Math.abs(y) <= 1e8 && zoom >= .01 && zoom <= 2 ? { x, y, zoom } : undefined;
  return { space, params, camera };
}

export function cameraValue({ x, y, zoom }: Viewport) {
  return [x, y, zoom].map(v => Number(v.toFixed(6))).join(',');
}
