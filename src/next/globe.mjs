import { focusForSelection, journeyCamera, landMask, paintLand } from './earth.mjs';
let cachedWorld, mask, texture, loading;
async function loadTexture() {
  const image = new Image();
  image.src = new URL('./earth.webp', import.meta.url).href;
  await image.decode();
  const map = document.createElement('canvas');
  map.width = 1440;
  map.height = 720;
  const ctx = map.getContext('2d');
  ctx.drawImage(image, 0, 0, 1440, 720);
  texture = ctx.getImageData(0, 0, 1440, 720).data;
}
import { camera, moveCamera, Scope } from './experience.mjs';
// Orthographic projection of actual repository geographic data; not a real-time track.
const rad = Math.PI / 180;
export function project(lon, lat, c) {
  const p = lat * rad,
    d = (lon - c.lon) * rad,
    a = c.lat * rad;
  return [
    Math.cos(p) * Math.sin(d),
    Math.sin(p) * Math.cos(a) - Math.cos(p) * Math.cos(d) * Math.sin(a),
    Math.sin(p) * Math.sin(a) + Math.cos(p) * Math.cos(d) * Math.cos(a),
  ];
}
export const TOUCH_DRAG_THRESHOLD = 10;
// One active pointer at a time. Touch stays pending until a horizontal drag
// crosses the threshold so a vertical page swipe or a tap never moves the
// camera; mouse and pen drag immediately. Events outside the active pointer
// are ignored until they are released.
export function createGlobeGesture(threshold = TOUCH_DRAG_THRESHOLD) {
  let active = null;
  const ignored = new Set();
  return {
    down(event) {
      const id = event.pointerId;
      if (id === undefined || id === null) return false;
      if (active) {
        if (active.pointerId !== id) ignored.add(id);
        return false;
      }
      if (ignored.has(id)) {
        ignored.add(id);
        return false;
      }
      if (event.pointerType === 'mouse' && event.button !== 0) return false;
      active = {
        pointerId: id,
        pointerType: event.pointerType || 'mouse',
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        dragging: event.pointerType !== 'touch',
        aborted: false,
      };
      return true;
    },
    move(event) {
      if (!active || active.pointerId !== event.pointerId || active.aborted) return null;
      if (active.pointerType === 'touch') {
        if (!active.dragging) {
          const totalX = event.clientX - active.startX;
          const totalY = event.clientY - active.startY;
          if (Math.abs(totalY) >= threshold && Math.abs(totalY) >= Math.abs(totalX)) {
            active.aborted = true;
            return null;
          }
          if (Math.abs(totalX) < threshold || Math.abs(totalX) <= Math.abs(totalY)) return null;
          active.dragging = true;
          active.lastX = active.startX;
          active.lastY = active.startY;
        }
      }
      const dx = event.clientX - active.lastX;
      const dy = active.pointerType === 'touch' ? 0 : event.clientY - active.lastY;
      active.lastX = event.clientX;
      active.lastY = event.clientY;
      return dx || dy ? { dx, dy } : null;
    },
    up(event) {
      if (event.pointerId === undefined || event.pointerId === null) return false;
      if (ignored.delete(event.pointerId)) return false;
      if (!active || active.pointerId !== event.pointerId) return false;
      const moved = active.dragging;
      active = null;
      return moved;
    },
    cancel(event) {
      if (event?.pointerId === undefined || event?.pointerId === null) return false;
      if (ignored.delete(event.pointerId)) return false;
      if (!active || active.pointerId !== event.pointerId) return false;
      const moved = active.dragging;
      active = null;
      return moved;
    },
    reset() {
      const had = !!active;
      active = null;
      ignored.clear();
      return had;
    },
    get activePointerId() {
      return active?.pointerId ?? null;
    },
    get dragging() {
      return !!active?.dragging;
    },
  };
}
export function mountGlobe(canvas, { world, flights, airports, arc, isConfirmed, today, selection }) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return { dispose() {}, update() { return false; } };
  const scope = new Scope();
  let currentFlights = flights;
  let home = selection
    ? focusForSelection(selection, currentFlights, airports, isConfirmed)
    : journeyCamera(flights, airports, today, isConfirmed);
  const applyFocus = () => {
    if (home) {
      canvas.dataset.focus = home.code;
      canvas.dataset.focusSource = home.source;
      if (home.legId) canvas.dataset.focusLeg = String(home.legId);
      else delete canvas.dataset.focusLeg;
    } else {
      delete canvas.dataset.focus;
      delete canvas.dataset.focusSource;
      delete canvas.dataset.focusLeg;
    }
  };
  applyFocus();
  if (world !== cachedWorld) {
    mask = landMask(world);
    cachedWorld = world;
  }
  const onStage = () => Boolean(canvas.closest('.orb'));
  const surface = document.createElement('canvas');
  const reset = () => camera(home || {});
  let c = reset(),
    raf = 0,
    disposed = false,
    capturedPointer = null;
  const gesture = createGlobeGesture();
  canvas.dataset.globe = 'true';
  const capture = (id) => {
    if (capturedPointer === id) return;
    try {
      canvas.setPointerCapture(id);
      capturedPointer = id;
    } catch {}
  };
  const releaseCapture = () => {
    const id = capturedPointer;
    capturedPointer = null;
    if (id === null) return;
    try {
      if (!canvas.hasPointerCapture || canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    } catch {}
  };
  const ringPaths = [];
  for (const f of world?.features || []) {
    const g = f.geometry;
    if (!g) continue;
    for (const poly of g.type === 'Polygon'
      ? [g.coordinates]
      : g.type === 'MultiPolygon'
        ? g.coordinates
        : [])
      for (const ring of poly) {
        if (ring.length > 1) ringPaths.push(ring);
      }
  }
  let displayAirports = true;
  canvas.dataset.airports = 'true';
  const locations = [...airports.values()].filter((p) => Number.isFinite(p[2]) && Number.isFinite(p[3]));
  const pairs = new Map();
  let omitted = 0;
  for (const f of flights) {
    if (!isConfirmed(f)) continue;
    const a = airports.get(f.from),
      b = airports.get(f.to);
    if (!a || !b) {
      omitted++;
      continue;
    }
    const key = [f.from, f.to].sort().join('|');
    if (!pairs.has(key)) pairs.set(key, arc(a, b, 40));
  }
  const routes = [...pairs.values()]; // Render cap explicitly exposed to the caller.
  const routeLimit = 1000;
  canvas.dataset.routes = String(Math.min(routes.length, routeLimit));
  canvas.dataset.omitted = String(Math.max(0, routes.length - routeLimit));
  canvas.dataset.unlocated = String(omitted);
  function draw() {
    raf = 0;
    if (disposed) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(devicePixelRatio || 1, 1.5),
      w = rect.width,
      h = rect.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Reserve the entire atmosphere at maximum magnification. Anchor its
    // lower limb to the stand even when the viewport is width-constrained.
    const fit = (Math.min(w, h) - 4) / (2 * 1.09);
    const scale = c.zoom <= 1 ? 0.86 * c.zoom : 0.86 + (c.zoom - 1) * (0.14 / 0.6);
    const r = Math.max(0.01, fit * Math.min(1, scale));
    const x = w / 2, y = onStage() ? h - 2 - 1.09 * r : h / 2;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(x, y);
    const glow = ctx.createRadialGradient(0, 0, r * 0.8, 0, 0, r * 1.09);
    glow.addColorStop(0, '#1b507c');
    glow.addColorStop(0.69, '#71c0ea');
    glow.addColorStop(1, 'rgba(42,117,171,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(-r * 1.14, -r * 1.14, r * 2.28, r * 2.28);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.clip();
    const ocean = ctx.createRadialGradient(-r * 0.3, -r * 0.4, r * 0.1, 0, 0, r);
    ocean.addColorStop(0, '#24547a');
    ocean.addColorStop(0.72, '#0b2a4b');
    ocean.addColorStop(1, '#071829');
    ctx.fillStyle = ocean;
    ctx.fillRect(-r, -r, 2 * r, 2 * r);
    const resolution = gesture.dragging ? 160 : Math.min(720, Math.ceil(r * 2 * dpr));
    if (paintLand(surface, mask, c, resolution, document.body.dataset.scene, texture))
      ctx.drawImage(surface, -r, -r, r * 2, r * 2);
    function trace(points) {
      let last = null;
      for (const point of points) {
        const v = project(point[0], point[1], c);
        if (v[2] >= 0) {
          if (last && last[2] >= 0) ctx.lineTo(v[0] * r, -v[1] * r);
          else ctx.moveTo(v[0] * r, -v[1] * r);
        }
        last = v;
      }
    }
    ctx.lineWidth = 0.5;
    ctx.strokeStyle = 'rgba(127,176,194,.19)';
    ctx.beginPath();
    for (let lon = -180; lon < 180; lon += 30)
      trace(Array.from({ length: 73 }, (_, i) => [lon, -90 + i * 2.5]));
    for (let lat = -60; lat <= 60; lat += 30)
      trace(Array.from({ length: 145 }, (_, i) => [-180 + i * 2.5, lat]));
    ctx.stroke();
    ctx.strokeStyle = '#60929f';
    ctx.lineWidth = 0.65;
    ctx.beginPath();
    if (!gesture.dragging && !texture) for (const ring of ringPaths) trace(ring);
    ctx.stroke();
    const shade = ctx.createLinearGradient(-r, -r, r, r);
    shade.addColorStop(0, 'rgba(134,213,255,.18)');
    shade.addColorStop(0.46, 'transparent');
    shade.addColorStop(0.85, 'rgba(1,8,23,.83)');
    ctx.fillStyle = shade;
    ctx.fillRect(-r, -r, 2 * r, 2 * r);
    if (displayAirports && !gesture.dragging) {
      ctx.save();
      ctx.fillStyle = '#ffdf93';
      for (const [, , lat, lon, , type] of locations) {
        const [a, b, z] = project(lon, lat, c);
        if (z <= 0) continue;
        const major = type === 'large_airport',
          radius = major ? 1.15 : 0.58;
        ctx.globalAlpha = (major ? 0.94 : 0.64) * Math.min(1, z * 4);
        ctx.fillRect(a * r - radius, -b * r - radius, radius * 2, radius * 2);
        if (major) {
          ctx.globalAlpha *= 0.17;
          ctx.beginPath();
          ctx.arc(a * r, -b * r, 3.5, 0, 2 * Math.PI);
          ctx.fill();
        }
      }
      ctx.restore();
    }
    ctx.strokeStyle = '#ffce7d';
    ctx.lineWidth = 1.1;
    ctx.globalAlpha = 0.8;
    ctx.beginPath();
    for (const route of routes.slice(0, routeLimit)) for (const segment of route) trace(segment);
    ctx.stroke();
    if (home) {
      const [a, b, z] = project(home.lon, home.lat, c);
      if (z > 0) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#ffe5a9';
        ctx.beginPath();
        ctx.arc(a * r, -b * r, 3, 0, 2 * Math.PI);
        ctx.fill();
        ctx.font = 'bold 12px monospace';
        ctx.fillText(home.code, a * r + 7, -b * r - 5);
      }
    }
    ctx.restore();
    canvas.dataset.longitude = String(c.lon);
    canvas.dataset.home = String(reset().lon);
    canvas.dataset.zoom = String(c.zoom);
  }
  const schedule = () => {
    if (!document.hidden && !raf && !disposed) raf = requestAnimationFrame(draw);
  };
  const cancelGesture = () => {
    const moved = gesture.reset();
    releaseCapture();
    if (moved) schedule();
  };
  if (!texture) {
    loading ||= loadTexture().catch(() => {
      loading = null;
    });
    loading.then(() => {
      canvas.dataset.surface = texture ? 'texture' : 'vector';
      schedule();
    });
  } else canvas.dataset.surface = 'texture';
  scope.listen(canvas, 'toggle-airports', () => {
    displayAirports = !displayAirports;
    canvas.dataset.airports = String(displayAirports);
    schedule();
  });
  const shift = (x, y, f = 1) => {
    c = moveCamera(c, x, y, f);
    schedule();
  };
  scope.listen(canvas, 'pointerdown', (e) => {
    if (!gesture.down(e)) return;
    capture(e.pointerId);
  });
  scope.listen(canvas, 'pointermove', (e) => {
    const move = gesture.move(e);
    if (!move) return;
    shift(-move.dx * 0.35, move.dy * 0.35);
  });
  const finish = (event, cancelled = false) => {
    const moved = cancelled ? gesture.cancel(event) : gesture.up(event);
    if (capturedPointer === event.pointerId) releaseCapture();
    if (moved) schedule();
  };
  scope.listen(canvas, 'pointerup', (e) => finish(e));
  scope.listen(canvas, 'pointercancel', (e) => finish(e, true));
  scope.listen(canvas, 'lostpointercapture', (e) => {
    if (capturedPointer === e.pointerId) capturedPointer = null;
    const moved = gesture.cancel(e);
    if (moved) schedule();
  });
  scope.listen(canvas, 'blur', cancelGesture);
  scope.listen(window, 'blur', cancelGesture);
  scope.listen(canvas, 'keydown', (e) => {
    const action = {
      ArrowLeft: [-12, 0],
      ArrowRight: [12, 0],
      ArrowUp: [0, 12],
      ArrowDown: [0, -12],
      '+': [0, 0, 1.15],
      '-': [0, 0, 0.87],
    }[e.key];
    if (action) {
      e.preventDefault();
      shift(...action);
    } else if (e.key === 'Home') {
      e.preventDefault();
      c = reset();
      schedule();
    }
  });
  scope.listen(
    canvas,
    'wheel',
    (e) => {
      if (e.ctrlKey || e.metaKey) return;
      if (document.activeElement !== canvas) return;
      e.preventDefault();
      shift(0, 0, e.deltaY < 0 ? 1.1 : 0.9);
    },
    { passive: false },
  );
  scope.listen(document, 'visibilitychange', () => {
    if (document.hidden) cancelGesture();
    else schedule();
  });
  scope.listen(document, 'aerion-scene', schedule);
  const observer = new ResizeObserver(schedule);
  observer.observe(canvas);
  scope.add(() => observer.disconnect());
  schedule();
  const dispose = () => {
    disposed = true;
    gesture.reset();
    releaseCapture();
    scope.close();
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
  const update = (nextSelection, nextFlights) => {
    if (nextFlights) currentFlights = nextFlights;
    const next = focusForSelection(nextSelection, currentFlights, airports, isConfirmed);
    const same =
      (!next && !home) ||
      (next &&
        home &&
        next.code === home.code &&
        next.source === home.source &&
        next.legId === home.legId &&
        next.lat === home.lat &&
        next.lon === home.lon);
    if (same) return false;
    home = next;
    applyFocus();
    c = reset();
    schedule();
    return true;
  };
  return { dispose, update };
}
