export interface LatLon {
  lat: number;
  lon: number;
}

/** A recorded position. Extra fields (altitude, battery…) pass through untouched. */
export interface Fix extends LatLon {
  ts: number; // epoch ms
  accuracy?: number | null; // metres
  speed?: number | null; // m/s
}

const R = 6_371_000;
const RAD = Math.PI / 180;

/** Great-circle distance in metres. */
export function metres(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * RAD;
  const dLon = (b.lon - a.lon) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Total length of a path in metres. */
export function pathLength(points: LatLon[]): number {
  let m = 0;
  for (let i = 1; i < points.length; i++) m += metres(points[i - 1], points[i]);
  return m;
}

/** Distance in metres from p to the line segment a–b (flat-earth approximation, fine below ~10 km). */
export function metresToSegment(p: LatLon, a: LatLon, b: LatLon): number {
  const kx = Math.cos(p.lat * RAD) * RAD * R;
  const ky = RAD * R;
  const ax = (a.lon - p.lon) * kx;
  const ay = (a.lat - p.lat) * ky;
  const bx = (b.lon - p.lon) * kx;
  const by = (b.lat - p.lat) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** A latitude/longitude box around a point, for "anything within r metres" database queries. */
export function boxAround(c: LatLon, r: number) {
  const dLat = r / (R * RAD);
  const dLon = r / (R * RAD * Math.max(0.01, Math.cos(c.lat * RAD)));
  return { minLat: c.lat - dLat, maxLat: c.lat + dLat, minLon: c.lon - dLon, maxLon: c.lon + dLon };
}

export function median(values: number[]): number {
  return quantile(values, 0.5);
}

export function quantile(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
