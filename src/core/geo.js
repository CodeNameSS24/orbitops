export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;
export const EARTH_RADIUS_KM = 6371;

// Verified against planet.glb (20/20 land & ocean calibration hits at +270 deg).
export const GLOBE_LON_OFFSET_DEG = 270;

export function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi);
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Convert geographic latitude/longitude (degrees) to planet-local 3D coordinates.
 */
export function latLonToVec3(lat, lon, radius = 1) {
  const phi = (90 - lat) * DEG2RAD;
  const theta = (lon + GLOBE_LON_OFFSET_DEG) * DEG2RAD;
  const sinPhi = Math.sin(phi);
  return {
    x: -radius * sinPhi * Math.cos(theta),
    y: radius * Math.cos(phi),
    z: radius * sinPhi * Math.sin(theta),
  };
}

/**
 * Inverse of latLonToVec3: convert planet-local 3D coordinates to { lat, lon }.
 */
export function vec3ToLatLon(x, y, z) {
  const r = Math.hypot(x, y, z);
  if (r === 0) return { lat: 0, lon: 0 };
  const lat = 90 - Math.acos(clamp(y / r, -1, 1)) * RAD2DEG;
  let lon = Math.atan2(z, -x) * RAD2DEG - GLOBE_LON_OFFSET_DEG;
  while (lon > 180) lon -= 360;
  while (lon < -180) lon += 360;
  return { lat, lon };
}

/**
 * Great-circle surface distance in kilometers (Haversine formula).
 */
export function haversineKm(a, b) {
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLon = (b.lon - a.lon) * DEG2RAD;
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Sample elevated spherical slerp arc points between two { lat, lon } points.
 * Altitude lifts smoothly at the midpoint proportionally to great-circle distance.
 */
export function greatCircleArcPoints(from, to, radius, segments = 48, maxLiftRatio = 0.28) {
  const v0 = latLonToVec3(from.lat, from.lon, 1);
  const v1 = latLonToVec3(to.lat, to.lon, 1);
  const dot = clamp(v0.x * v1.x + v0.y * v1.y + v0.z * v1.z, -1, 1);
  const omega = Math.acos(dot);
  const distRatio = clamp(omega / Math.PI, 0.08, 1);
  const lift = radius * maxLiftRatio * Math.pow(distRatio, 0.75);
  const sinOmega = Math.sin(omega);

  const points = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    let x;
    let y;
    let z;

    if (sinOmega < 1e-4) {
      x = lerp(v0.x, v1.x, t);
      y = lerp(v0.y, v1.y, t);
      z = lerp(v0.z, v1.z, t);
    } else {
      const s0 = Math.sin((1 - t) * omega) / sinOmega;
      const s1 = Math.sin(t * omega) / sinOmega;
      x = s0 * v0.x + s1 * v1.x;
      y = s0 * v0.y + s1 * v1.y;
      z = s0 * v0.z + s1 * v1.z;
    }

    const len = Math.hypot(x, y, z) || 1;
    const alt = radius * 1.012 + Math.sin(Math.PI * t) * lift;
    points.push({
      x: (x / len) * alt,
      y: (y / len) * alt,
      z: (z / len) * alt,
    });
  }
  return points;
}

/**
 * Compute approximate subsolar { lat, lon } and unit planet-local sun direction vector
 * for a given Date (UTC). Uses solar declination approximation accurate to ~0.3 deg.
 */
export function getUtcSunDirection(date = new Date()) {
  const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 1);
  const dayOfYear = (date.getTime() - startOfYear) / 86400000 + 1;

  // Solar declination in degrees (Cooper's formula shifted for solstice alignment)
  const declDeg = -23.44 * Math.cos(((360 / 365) * (dayOfYear + 10)) * DEG2RAD);

  // Subsolar longitude: 0 deg at 12:00 UTC, moving west 15 deg per hour
  const utcHours =
    date.getUTCHours() +
    date.getUTCMinutes() / 60 +
    date.getUTCSeconds() / 3600;
  let lonDeg = (12 - utcHours) * 15;
  while (lonDeg > 180) lonDeg -= 360;
  while (lonDeg < -180) lonDeg += 360;

  const dir = latLonToVec3(declDeg, lonDeg, 1);
  return { lat: declDeg, lon: lonDeg, dir };
}

/**
 * Format signed lat/lon for display (e.g. "51.5°N, 0.1°W").
 */
export function formatLatLon(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(1)}°${ns}, ${Math.abs(lon).toFixed(1)}°${ew}`;
}
