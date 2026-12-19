import { selectNextFlight } from './next-flight.mjs';
// Rasterize the shipped geographic polygons once. The camera inverse maps
// the visible hemisphere into that mask, including coastlines at the limb.
export function landMask(world) {
  if (!world?.features) return null;
  const map = document.createElement('canvas');
  map.width = 1440;
  map.height = 720;
  const ctx = map.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  for (const { geometry: g } of world.features) {
    if (!g) continue;
    for (const poly of g.type === 'Polygon'
      ? [g.coordinates]
      : g.type === 'MultiPolygon'
        ? g.coordinates
        : []) {
      ctx.beginPath();
      for (const ring of poly) {
        for (const [i, [x, y]] of ring.entries()) {
          if (i === 0) ctx.moveTo(720 + 4 * x, 360 - 4 * y);
          else ctx.lineTo(720 + 4 * x, 360 - 4 * y);
        }
        ctx.closePath();
      }
      ctx.fill('evenodd');
    }
  }
  return ctx.getImageData(0, 0, 1440, 720).data;
}

export function compareDepartures(a, b) {
  return a.date.localeCompare(b.date) || (a.departureTime || '24:00').localeCompare(b.departureTime || '24:00');
}

function airportAt(airports, code) {
  const row = airports?.get(code);
  if (!row) return null;
  const [, , lat, lon] = row;
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

// Resolve one focus from the already selected leg. A selected scheduled leg
// without coordinates is never replaced by another upcoming leg; the most
// recent confirmed arrival is a separate, labelled fallback.
export function focusForSelection(selection, flights, airports, confirmed) {
  const leg = selection?.leg;
  if (leg) {
    const coords = airportAt(airports, leg.from);
    if (coords)
      return {
        code: leg.from,
        lat: coords.lat,
        lon: coords.lon,
        source: 'next-flight',
        legId: leg.id ?? null,
      };
  }
  let last;
  for (const row of flights || []) {
    if (!confirmed(row)) continue;
    const coords = airportAt(airports, row.to);
    if (!coords) continue;
    if (!last || row.date > last.row.date) last = { row, coords };
  }
  if (!last) return null;
  return {
    code: last.row.to,
    lat: last.coords.lat,
    lon: last.coords.lon,
    source: 'last-confirmed',
    legId: last.row.id ?? null,
  };
}

// Backward-compatible wrapper: callers with an already computed selection pass
// it as the fifth argument and the camera uses that exact leg.
export function journeyCamera(flights, airports, today, confirmed, selection) {
  let chosen = selection;
  if (!chosen) {
    if (typeof today === 'string') {
      chosen = selectNextFlight(flights, { now: new Date(), localDay: today });
    } else {
      chosen = selectNextFlight(flights, { now: today ?? new Date() });
    }
  }
  return focusForSelection(chosen, flights, airports, confirmed);
}

export function paintLand(surface, mask, c, size, scene, texture) {
  const ctx = surface.getContext('2d');
  if (!ctx || !mask) return false;
  surface.width = surface.height = size;
  const image = ctx.createImageData(size, size),
    data = image.data;
  const angle = (c.lat * Math.PI) / 180,
    cos = Math.cos(angle),
    sin = Math.sin(angle);
  const warm = scene === 'dusk',
    day = scene === 'day';
  const scale = 720 / Math.PI;
  for (let row = 0; row < size; row++) {
    const y = 1 - (2 * row + 1) / size;
    for (let col = 0; col < size; col++) {
      const x = (2 * col + 1) / size - 1;
      const z2 = 1 - x * x - y * y;
      if (z2 <= 0) continue;
      const z = Math.sqrt(z2);
      const u = Math.floor((2160 + 4 * c.lon + Math.atan2(x, z * cos - y * sin) * scale) % 1440);
      const v = Math.min(
        719,
        Math.max(0, Math.floor(360 - Math.asin(Math.min(1, Math.max(-1, y * cos + z * sin))) * scale)),
      );
      const a = mask[(v * 1440 + u) * 4 + 3];
      if (!a && !texture) continue;
      const light = Math.max(0, 0.45 * z + 0.48 * y - 0.67 * x);
      const k = 4 * (row * size + col);
      if (texture) {
        const offset = 4 * (1440 * v + u);
        const gain = day ? 0.68 + light * 1.12 : warm ? 0.43 + light : 0.23 + light * 0.74;
        const rim = Math.pow(1 - z, 3);
        data[k] = texture[offset] * gain + 45 * rim;
        data[k + 1] = texture[offset + 1] * gain + 11 + 155 * rim;
        data[k + 2] = texture[offset + 2] * gain + 33 + 230 * rim;
        data[k + 3] = 255;
        continue;
      }
      data[k] = 18 + light * (warm ? 172 : day ? 90 : 55);
      data[k + 1] = 47 + light * (day ? 127 : 96);
      data[k + 2] = 66 + light * (warm ? 46 : 85);
      data[k + 3] = a;
    }
  }
  ctx.putImageData(image, 0, 0);
  return true;
}
