import { locale } from './messages.mjs';

export function sceneFor(date, preference = 'auto') {
  if (['day', 'dusk', 'night'].includes(preference)) return preference;
  const h = date.getHours();
  return h >= 7 && h < 17 ? 'day' : h >= 5 && h < 19 ? 'dusk' : 'night';
}
export class Scope {
  #abort = new AbortController();
  #cleanups = [];
  #closed = false;
  get signal() {
    return this.#abort.signal;
  }
  add(fn) {
    if (this.#closed) fn();
    else this.#cleanups.push(fn);
    return fn;
  }
  listen(target, event, fn, options = {}) {
    target.addEventListener(event, fn, { ...options, signal: this.signal });
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    for (const fn of this.#cleanups.reverse()) {
      try {
        fn();
      } catch (e) {
        console.error(e);
      }
    }
    this.#cleanups = [];
  }
}
// The clock follows the interface language the shell selected, never the
// browser's own locale, so the same archive reads the same on any machine.
// `update` is returned so a language change redraws the label at once instead
// of waiting for the next tick.
export function environmentClock(root, label, select, scope) {
  let generation = 0;
  scope.add(() => generation++);
  function load(scene) {
    const request = ++generation;
    const image = new Image();
    // CSS paints immediately from the selected scene. A failed load
    // keeps a scene-specific fallback and can be retried without a reload.
    root.dataset.backdrop = 'loading';
    image.onload = () => {
      if (request === generation) root.dataset.backdrop = scene;
    };
    image.onerror = () => {
      if (request === generation) root.dataset.backdrop = 'fallback';
    };
    image.src = 'next/' + (scene === 'dusk' ? 'lounge' : scene) + '.webp';
  }
  const update = () => {
    const now = new Date();
    const scene = sceneFor(now, select.value);
    if (root.dataset.scene !== scene) {
      root.dataset.scene = scene;
      load(scene);
      document.dispatchEvent(new Event('aerion-scene'));
    }
    label.textContent = new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(now);
  };
  update();
  const retry = () => {
    update();
    if (root.dataset.backdrop === 'fallback') load(root.dataset.scene);
  };
  scope.listen(select, 'change', retry);
  scope.listen(window, 'online', retry);
  scope.listen(window, 'pageshow', retry);
  scope.listen(document, 'visibilitychange', update);
  const timer = setInterval(update, 15000);
  scope.add(() => clearInterval(timer));
  return update;
}
export function camera({ lon = 110, lat = 24, zoom = 1 } = {}) {
  const normalize = (x) => ((((x + 180) % 360) + 360) % 360) - 180;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  return { lon: normalize(lon), lat: clamp(lat, -85, 85), zoom: clamp(zoom, 0.7, 1.6) };
}
export function moveCamera(c, dlon, dlat, factor = 1) {
  return camera({ lon: c.lon + dlon, lat: c.lat + dlat, zoom: c.zoom * factor });
}
