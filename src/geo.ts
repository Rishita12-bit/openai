export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371.0088;

export function isValidLatLng(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface BoundingBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export function boundingBox(center: LatLng, radiusKm: number): BoundingBox {
  const latDelta = radiusKm / 110.574;
  const cos = Math.max(0.01, Math.cos((center.lat * Math.PI) / 180));
  const lngDelta = radiusKm / (111.32 * cos);
  // A small epsilon makes up for the single-precision storage of R*Tree values.
  const eps = 0.0001;
  return {
    minLat: Math.max(-90, center.lat - latDelta - eps),
    maxLat: Math.min(90, center.lat + latDelta + eps),
    minLng: Math.max(-180, center.lng - lngDelta - eps),
    maxLng: Math.min(180, center.lng + lngDelta + eps),
  };
}

export function roundEta(seconds: number, now: number) {
  const safe = Math.max(0, Math.round(seconds));
  return {
    eta_seconds: safe,
    eta_minutes: Math.round((safe / 60) * 10) / 10,
    eta_at: new Date(now + safe * 1000).toISOString(),
  };
}
