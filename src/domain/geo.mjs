// Great-circle geometry on the airport table `[code, name, lat, lon, country, type]`.
// A leg whose endpoint is not in the table has no distance; callers must not
// treat that as zero kilometres.

const radians = x => (x * Math.PI) / 180, deg = x => (x * 180) / Math.PI;
function vector(a) {
  const lat = radians(a[2]), lon = radians(a[3]);
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}

export function distance(a, b) {
  if (a === b) return 0;
  const x = vector(a), y = vector(b);
  const dot = Math.min(1, Math.max(-1, x.reduce((s, v, i) => s + v * y[i], 0)));
  // acos loses half its precision next to 1: two rows of the same airport are
  // zero kilometres apart, not a rounding artefact.
  return dot > 1 - 1e-12 ? 0 : 6371 * Math.acos(dot);
}

/** Kilometres for one leg, or null when an endpoint is unknown to the table. */
export function legDistance(airports, flight) {
  const from = airports?.get(flight.from), to = airports?.get(flight.to);
  if (!from || !to) return null;
  return distance(from, to);
}

/** Country of an endpoint, or '' when the airport is unknown to the table. */
export function legCountry(airports, code) {
  return airports?.get(code)?.[4] || '';
}

export function arc(a, b, n = 64) {
  const x = vector(a), y = vector(b), w = distance(a, b) / 6371;
  const segments = [[]];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    let v;
    if (Math.abs(Math.sin(w)) < 1e-9) {
      const axis = Math.abs(x[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0],
        z = [x[1] * axis[2] - x[2] * axis[1], x[2] * axis[0] - x[0] * axis[2], x[0] * axis[1] - x[1] * axis[0]],
        norm = Math.hypot(...z);
      v = x.map((k, j) => k * Math.cos(w * t) + (z[j] / norm) * Math.sin(w * t));
    } else v = x.map((k, j) => (k * Math.sin((1 - t) * w) + y[j] * Math.sin(t * w)) / Math.sin(w));
    const point = [deg(Math.atan2(v[1], v[0])), deg(Math.atan2(v[2], Math.hypot(v[0], v[1])))];
    const last = segments.at(-1).at(-1);
    if (last && Math.abs(last[0] - point[0]) > 180) {
      const edge = last[0] > 0 ? 180 : -180,
        shift = point[0] + 2 * edge,
        lat = last[1] + ((point[1] - last[1]) * (edge - last[0])) / (shift - last[0]);
      segments.at(-1).push([edge, lat]);
      segments.push([[-edge, lat]]);
    }
    segments.at(-1).push(point);
  }
  return segments;
}
