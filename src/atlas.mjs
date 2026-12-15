import { arc, distance } from './core.mjs';

export const VIEW_WIDTH = 1000;
export const VIEW_HEIGHT = 500;

export const LAYERS = Object.freeze([
  { id: 'flown', label: '已飞', marker: '实线', dash: null, statuses: ['flown', 'diverted'] },
  { id: 'planned', label: '计划', marker: '虚线', dash: '6 5', statuses: ['scheduled'] },
  { id: 'historical', label: '取消 / 历史', marker: '点线', dash: '2 5', statuses: ['cancelled'] },
  { id: 'unknown', label: '待确认', marker: '点线', dash: '1 5', statuses: ['unknown'] },
]);

const LAYER_BY_STATUS = new Map(LAYERS.flatMap(layer => layer.statuses.map(status => [status, layer.id])));
const PRIORITY = { flown: 4, planned: 3, unknown: 2, historical: 1 };

export const PRESETS = Object.freeze({
  world: Object.freeze({ x: 0, y: 0, w: VIEW_WIDTH, h: VIEW_HEIGHT }),
  asia: Object.freeze({ x: 690, y: 75, w: 290, h: 215 }),
  america: Object.freeze({ x: 85, y: 35, w: 305, h: 245 }),
  europe: Object.freeze({ x: 445, y: 35, w: 240, h: 140 }),
});

export function layerFor(status) {
  return LAYER_BY_STATUS.get(status) || 'unknown';
}

export function project([lon, lat]) {
  return { x: ((lon + 180) * VIEW_WIDTH) / 360, y: ((90 - lat) * VIEW_HEIGHT) / 180 };
}

const round = value => Math.round(value * 100) / 100;

export function pathForSegments(segments) {
  return segments
    .filter(segment => segment.length > 1)
    .map(segment => segment.map((point, index) => {
      const { x, y } = project(point);
      return `${index ? 'L' : 'M'}${round(x)},${round(y)}`;
    }).join(' '))
    .filter(Boolean)
    .join(' ');
}

export function cameraViewBox(camera) {
  return `${round(camera.x)} ${round(camera.y)} ${round(camera.w)} ${round(camera.h)}`;
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function zoomCamera(camera, factor) {
  const w = clamp(camera.w * factor, 30, VIEW_WIDTH);
  const h = w / 2;
  const cx = camera.x + camera.w / 2;
  const cy = camera.y + camera.h / 2;
  return {
    x: clamp(cx - w / 2, 0, VIEW_WIDTH - w),
    y: clamp(cy - h / 2, 0, VIEW_HEIGHT - h),
    w,
    h,
  };
}

export function panCamera(camera, dx, dy) {
  return {
    ...camera,
    x: clamp(camera.x + dx, 0, VIEW_WIDTH - camera.w),
    y: clamp(camera.y + dy, 0, VIEW_HEIGHT - camera.h),
  };
}

export function normalizeCamera(value) {
  if (!value || typeof value !== 'object') return { ...PRESETS.world };
  const w = clamp(Number(value.w) || VIEW_WIDTH, 30, VIEW_WIDTH);
  const h = clamp(Number(value.h) || w / 2, 15, VIEW_HEIGHT);
  return {
    x: clamp(Number(value.x) || 0, 0, VIEW_WIDTH - w),
    y: clamp(Number(value.y) || 0, 0, VIEW_HEIGHT - h),
    w,
    h,
  };
}

// Collapse a route key independent of direction so a leg and its return share
// one selectable line. The highest-priority status determines the visual layer.
export function buildAtlas(flights, airports, options = {}) {
  const camera = normalizeCamera(options.camera || PRESETS.world);
  const layers = options.layers ? new Set(options.layers) : new Set(LAYERS.map(layer => layer.id));
  const selected = options.selectedRoute || null;
  const clusterCells = options.clusterCells || Math.max(6, camera.w / 50);
  const routeMap = new Map();
  const includedFlights = [];

  for (const flight of flights) {
    const from = airports.get(flight.from);
    const to = airports.get(flight.to);
    if (!from || !to) continue;
    const layer = layerFor(flight.status);
    if (!layers.has(layer)) continue;
    includedFlights.push(flight);
    const codes = [flight.from, flight.to].sort();
    const id = codes.join('-');
    let route = routeMap.get(id);
    if (!route) {
      route = {
        id,
        from: codes[0],
        to: codes[1],
        layer,
        statuses: new Set(),
        flights: [],
        km: distance(from, to),
      };
      routeMap.set(id, route);
    }
    route.statuses.add(flight.status || 'unknown');
    route.flights.push(flight);
    if (PRIORITY[layer] > PRIORITY[route.layer]) route.layer = layer;
  }

  const routes = [...routeMap.values()].map(route => {
    const from = airports.get(route.from);
    const to = airports.get(route.to);
    const points = includedFlights.length > 1000 ? 24 : 64;
    const segments = arc(from, to, points);
    return {
      ...route,
      statuses: [...route.statuses],
      flights: route.flights.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))),
      segments,
      d: pathForSegments(segments),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));

  const pathGroups = LAYERS
    .filter(layer => layers.has(layer.id))
    .map(layer => ({
      layer: layer.id,
      d: routes.filter(route => route.layer === layer.id).map(route => route.d).join(' '),
      count: routes.filter(route => route.layer === layer.id).length,
    }))
    .filter(group => group.d);

  const airportMap = new Map();
  for (const route of routes) {
    for (const code of [route.from, route.to]) {
      if (airportMap.has(code)) airportMap.get(code).count++;
      else airportMap.set(code, { code, count: 1 });
    }
  }
  const cells = new Map();
  for (const entry of airportMap.values()) {
    const airport = airports.get(entry.code);
    const point = project([airport[3], airport[2]]);
    const key = `${Math.floor(point.x / clusterCells)}:${Math.floor(point.y / clusterCells)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push({ code: entry.code, x: point.x, y: point.y, count: entry.count });
  }
  const clusters = [...cells.values()].map(cell => {
    const x = cell.reduce((sum, point) => sum + point.x, 0) / cell.length;
    const y = cell.reduce((sum, point) => sum + point.y, 0) / cell.length;
    return {
      x,
      y,
      count: cell.length,
      airportCount: cell.reduce((sum, point) => sum + point.count, 0),
      codes: cell.map(point => point.code).sort(),
      radius: cell.length > 1 ? Math.max(6, camera.w / 110) : Math.max(2, camera.w / 320),
    };
  }).sort((a, b) => b.count - a.count || a.codes[0].localeCompare(b.codes[0]));

  return {
    camera,
    viewBox: cameraViewBox(camera),
    layers: [...layers],
    routes,
    flights: includedFlights.length,
    airports: airportMap.size,
    segments: routes.reduce((sum, route) => sum + route.segments.length, 0),
    pathGroups,
    selected: routes.find(route => route.id === selected) || null,
    clusters,
    empty: routes.length === 0,
    notice: '大圆估算，非实飞轨迹；机型、时刻与执飞信息以原始档案为准。',
  };
}

// Reserve space around airport dots first, then give frequent stops priority.
// All dimensions use projected coordinates so zoom preserves the label size.
export function airportLabels({camera, clusters}, compact = false) {
  const scale = camera.w / (compact ? 550 : 1000);
  const width = 28 * scale, height = 14 * scale;
  const {x, y, w, h} = camera;
  const visible = clusters.filter(p => p.x >= x && p.x <= x+w && p.y >= y && p.y <= y+h);
  const occupied = visible.map(p => ({x:p.x,y:p.y,w:2*p.radius,h:2*p.radius}));
  const labels = [];
  for (const p of visible.sort((a,b) => b.airportCount-a.airportCount)) {
    if (p.count !== 1) continue;
    const dx = width/2 + p.radius + 3*scale, dy = height/2 + p.radius + 3*scale;
    for (const [cx,cy] of [[p.x+dx,p.y],[p.x-dx,p.y],[p.x,p.y-dy],[p.x,p.y+dy]]) {
      if (cx-width/2<x || cx+width/2>x+w || cy-height/2<y || cy+height/2>y+h) continue;
      if (occupied.some(box => Math.abs(cx-box.x)*2 < width+box.w && Math.abs(cy-box.y)*2 < height+box.h)) continue;
      occupied.push({x:cx,y:cy,w:width,h:height});
      labels.push({code:p.codes[0],x:cx,y:cy,size:11*scale});
      break;
    }
    if (labels.length >= (compact ? 8 : 18)) break;
  }
  return labels;
}
