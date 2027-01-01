import { Controls } from './controls';
import { WORLD_H, WORLD_W, type Vec } from './types';

/** 전장 드래그, 두 손가락 제스처, 미니맵 입력은 서로의 클릭을 발생시키지 않는다. */
export function bindInput(ctl: Controls, canvas: HTMLCanvasElement, minimap: HTMLCanvasElement) {
  const subscriptions = new AbortController();
  const options = { signal: subscriptions.signal };
  const view = ctl.view;
  const points = new Map<number, Vec>();
  let gesture: { anchor: Vec; span: number; scale: number } | null = null;
  let pan: Vec | null = null;
  let start: Vec | null = null;
  let miniId: number | null = null;
  let minimapAim = false;
  const local = (e: MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const pair = () => {
    const [a, b] = points.values();
    const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
    return { x, y, span: Math.max(12, Math.hypot(a.x - b.x, a.y - b.y)) };
  };
  const abort = () => {
    start = pan = gesture = null;
    points.clear();
    miniId = null;
    ctl.resetPointer();
  };
  for (const el of [canvas, minimap]) {
    el.addEventListener('contextmenu', e => e.preventDefault(), options);
    el.addEventListener('pointercancel', abort, options);
    el.addEventListener('lostpointercapture', e => {
      if (points.has(e.pointerId) || miniId === e.pointerId) abort();
    }, options);
  }
  window.addEventListener('keydown', e => {
    ctl.key(e);
    if (ctl.paused) abort();
  }, options);
  window.addEventListener('keyup', e => ctl.keys.delete(e.code), options);
  window.addEventListener('blur', abort, options);
  // 명령 패널 위로 마우스가 지나갈 때는 멈추고 브라우저 맨 아래 끝에서는 아래로 이동한다.
  window.addEventListener('pointermove', e => {
    ctl.bottomEdge = e.pointerType === 'mouse' && !e.buttons && e.clientY >= window.innerHeight - 6;
  }, options);
  document.addEventListener('pointerleave', () => {
    ctl.bottomEdge = false;
    ctl.pointer = null;
  }, options);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && ctl.active) {
      ctl.paused = true;
      abort();
    }
  }, options);
  canvas.addEventListener('wheel', e => {
    if (!ctl.active || start) return;
    e.preventDefault();
    const p = local(e);
    view.zoomAt(view.zoom * Math.exp(-Math.sign(e.deltaY) * .14), p.x, p.y);
    ctl.pointer = p;
  }, { ...options, passive: false });
  canvas.addEventListener('pointerdown', e => {
    if (!ctl.active || points.size >= 2) return;
    e.preventDefault();
    const p = local(e);
    if (e.button === 2) {
      ctl.right(view.world(p.x, p.y), e.shiftKey);
      return;
    }
    if (e.button !== 0 && e.button !== 1) return;
    canvas.setPointerCapture(e.pointerId);
    points.set(e.pointerId, p);
    if (points.size === 2) {
      const { x, y, span } = pair();
      gesture = { anchor: view.world(x, y), scale: view.zoom, span };
      pan = start = null;
      ctl.resetPointer();
      return;
    }
    if (e.button === 1 || ctl.hand) {
      pan = view.world(p.x, p.y);
      ctl.pointer = null;
      return;
    }
    start = p;
    ctl.pointer = p;
    ctl.begin(view.world(p.x, p.y));
  }, options);
  canvas.addEventListener('pointermove', e => {
    if (!ctl.active) return;
    const p = local(e);
    if (!points.has(e.pointerId)) {
      if (e.pointerType === 'mouse' && !points.size) ctl.pointer = p;
      return;
    }
    points.set(e.pointerId, p);
    if (gesture) {
      if (points.size === 2) {
        const { x, y, span } = pair();
        view.zoomAt(gesture.scale * span / gesture.span, x, y, gesture.anchor);
      }
    } else if (pan) {
      view.pan(pan.x - p.x / view.zoom, pan.y - p.y / view.zoom);
    } else if (start) {
      ctl.pointer = p;
      if (Math.hypot(start.x - p.x, start.y - p.y) >= (e.pointerType === 'touch' ? 9 : 5)) ctl.dragging = true;
    }
  }, options);
  canvas.addEventListener('pointerleave', () => { if (!points.size) ctl.pointer = null; }, options);
  canvas.addEventListener('pointerup', e => {
    if (!points.delete(e.pointerId)) return;
    const p = local(e);
    if (ctl.active && start && !gesture && !pan) ctl.end(view.world(p.x, p.y), e, e.pointerType !== 'mouse');
    if (!points.size) {
      start = pan = gesture = null;
      if (e.pointerType !== 'mouse' || p.x < 0 || p.y < 0 || p.x >= view.width || p.y >= view.height) ctl.pointer = null;
    }
  }, options);

  const mapPoint = (e: MouseEvent) => {
    const r = minimap.getBoundingClientRect();
    return {
      x: Math.max(1, Math.min(WORLD_W - 1, (e.clientX - r.left) / r.width * WORLD_W)),
      y: Math.max(1, Math.min(WORLD_H - 1, (e.clientY - r.top) / r.height * WORLD_H)),
    };
  };
  minimap.addEventListener('pointerdown', e => {
    if (!ctl.active || miniId !== null) return;
    e.preventDefault();
    ctl.pointer = null;
    if (e.button === 2) return ctl.right(mapPoint(e), e.shiftKey, true);
    if (e.button !== 0) return;
    minimap.setPointerCapture(e.pointerId);
    miniId = e.pointerId;
    minimapAim = ctl.aim;
    if (minimapAim) ctl.target(mapPoint(e), e.shiftKey, true);
    else view.centerOn(mapPoint(e));
  }, options);
  minimap.addEventListener('pointermove', e => {
    if (e.pointerId === miniId && !minimapAim && ctl.active) view.centerOn(mapPoint(e));
  }, options);
  minimap.addEventListener('pointerup', e => {
    if (e.pointerId === miniId) miniId = null;
  }, options);
  return () => subscriptions.abort();
}
