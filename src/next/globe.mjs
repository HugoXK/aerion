import { journeyCamera, landMask, paintLand } from './earth.mjs';
let cachedWorld, mask;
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
export function mountGlobe(canvas, { world, flights, airports, arc, isConfirmed, today }) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const scope = new Scope();
  const home = journeyCamera(flights, airports, today, isConfirmed);
  if (home) canvas.dataset.focus = home.code;
  if (world !== cachedWorld) {
    mask = landMask(world);
    cachedWorld = world;
  }
  const surface = document.createElement('canvas');
  const reset = () => camera(home || {});
  let c = reset(),
    raf = 0,
    drag = null,
    disposed = false;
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
    const x = w / 2,
      y = h / 2,
      r = Math.min(w, h) * 0.43 * c.zoom;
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
    const resolution = drag ? 160 : Math.min(720, Math.ceil(r * 2 * dpr));
    if (paintLand(surface, mask, c, resolution, document.body.dataset.scene))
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
    if (!drag) for (const ring of ringPaths) trace(ring);
    ctx.stroke();
    const shade = ctx.createLinearGradient(-r, -r, r, r);
    shade.addColorStop(0, 'rgba(134,213,255,.18)');
    shade.addColorStop(0.46, 'transparent');
    shade.addColorStop(0.85, 'rgba(1,8,23,.83)');
    ctx.fillStyle = shade;
    ctx.fillRect(-r, -r, 2 * r, 2 * r);
    ctx.strokeStyle = '#e8bf80';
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
  }
  const schedule = () => {
    if (!document.hidden && !raf && !disposed) raf = requestAnimationFrame(draw);
  };
  const shift = (x, y, f = 1) => {
    c = moveCamera(c, x, y, f);
    schedule();
  };
  scope.listen(canvas, 'pointerdown', (e) => {
    drag = [e.clientX, e.clientY];
    canvas.setPointerCapture(e.pointerId);
  });
  scope.listen(canvas, 'pointermove', (e) => {
    if (!drag) return;
    shift(-(e.clientX - drag[0]) * 0.35, (e.clientY - drag[1]) * 0.35);
    drag = [e.clientX, e.clientY];
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'])
    scope.listen(canvas, event, () => {
      drag = null;
      schedule();
    });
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
      if (document.activeElement !== canvas) return;
      e.preventDefault();
      shift(0, 0, e.deltaY < 0 ? 1.1 : 0.9);
    },
    { passive: false },
  );
  scope.listen(document, 'visibilitychange', schedule);
  scope.listen(document, 'aerion-scene', schedule);
  const observer = new ResizeObserver(schedule);
  observer.observe(canvas);
  scope.add(() => observer.disconnect());
  schedule();
  return () => {
    disposed = true;
    scope.close();
    cancelAnimationFrame(raf);
  };
}
