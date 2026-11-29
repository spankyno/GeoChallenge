/**
 * Evaluación de aciertos por geometría (implementación ligera sin dependencia pesada).
 * - Polygon / MultiPolygon → ray-casting point-in-polygon
 * - Point → distancia haversine + radio de tolerancia
 * - LineString → distancia al segmento más cercano
 *
 * Cuando se carguen los JSON reales se puede sustituir por @turf/turf si se desea.
 */

import type { Geometry, Position, Polygon, MultiPolygon, LineString, MultiLineString, Point } from 'geojson';
import type { GeoEntity } from '../types/geo';

/** Radio de tolerancia en km según dificultad (1 = fácil, 5 = difícil) */
export function toleranceForDifficulty(
  baseKm: number,
  difficulty: 1 | 2 | 3 | 4 | 5
): number {
  const factors = [0, 2.5, 1.8, 1.2, 0.8, 0.4];
  return baseKm * factors[difficulty];
}

/**
 * Radio mínimo de acierto (km) para zonas pequeñas, por dificultad (1 fácil … 5 difícil).
 * Al zoom inicial del mapa 1 px ≈ 22 km en el ecuador, así que sin esto Mónaco, Malta o
 * Singapur serían imposibles. Solo se aplica a polígonos más pequeños que ese radio;
 * los grandes siguen exigiendo clic dentro.
 */
const MIN_HIT_RADIUS_KM = [0, 250, 180, 120, 80, 50];

const KM_PER_DEG = 111.32;

/** Área aproximada (km²) de un anillo: shoelace en grados escalado por cos(lat media) */
function ringAreaKm2(ring: Position[]): number {
  if (ring.length < 3) return 0;
  let sum = 0;
  let latSum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    sum += x1 * y2 - x2 * y1;
    latSum += y1;
  }
  const meanLat = latSum / ring.length;
  return (Math.abs(sum) / 2) * KM_PER_DEG * KM_PER_DEG * Math.cos((meanLat * Math.PI) / 180);
}

function polygonAreaKm2(coords: Position[][]): number {
  const [outer, ...holes] = coords;
  if (!outer) return 0;
  return Math.max(0, ringAreaKm2(outer) - holes.reduce((acc, h) => acc + ringAreaKm2(h), 0));
}

const equivalentRadiusCache = new WeakMap<object, number>();

/** Radio (km) del círculo con la misma área que el polígono / multipolígono */
function equivalentRadiusKm(geom: Polygon | MultiPolygon): number {
  const cached = equivalentRadiusCache.get(geom);
  if (cached !== undefined) return cached;
  const area =
    geom.type === 'Polygon'
      ? polygonAreaKm2(geom.coordinates)
      : geom.coordinates.reduce((acc, poly) => acc + polygonAreaKm2(poly), 0);
  const r = Math.sqrt(area / Math.PI);
  equivalentRadiusCache.set(geom, r);
  return r;
}

/** Tolerancia efectiva de un polígono: la de la temática o la que garantiza el radio mínimo */
function polygonToleranceKm(geom: Polygon | MultiPolygon, tolKm: number, difficulty: 1 | 2 | 3 | 4 | 5): number {
  return Math.max(tolKm, MIN_HIT_RADIUS_KM[difficulty] - equivalentRadiusKm(geom));
}

/** Distancia haversine en km */
function haversineKm(lng1: number, lat1: number, lng2: number, lat2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Point-in-polygon (ray casting) para un anillo */
function pointInRing(lng: number, lat: number, ring: Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygon(lng: number, lat: number, poly: Polygon): boolean {
  const [outer, ...holes] = poly.coordinates;
  if (!pointInRing(lng, lat, outer)) return false;
  for (const hole of holes) {
    if (pointInRing(lng, lat, hole)) return false;
  }
  return true;
}

function pointInMultiPolygon(lng: number, lat: number, mp: MultiPolygon): boolean {
  return mp.coordinates.some((polyCoords) =>
    pointInPolygon(lng, lat, { type: 'Polygon', coordinates: polyCoords })
  );
}

/** Distancia mínima de un punto a un segmento (aproximación euclídea en grados, luego haversine) */
function distToSegmentKm(
  lng: number,
  lat: number,
  a: Position,
  b: Position
): number {
  // Proyección simple
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) {
    t = Math.max(0, Math.min(1, ((lng - a[0]) * dx + (lat - a[1]) * dy) / len2));
  }
  const projLng = a[0] + t * dx;
  const projLat = a[1] + t * dy;
  return haversineKm(lng, lat, projLng, projLat);
}

function distToLineStringKm(lng: number, lat: number, line: LineString): number {
  let min = Infinity;
  const coords = line.coordinates;
  for (let i = 0; i < coords.length - 1; i++) {
    min = Math.min(min, distToSegmentKm(lng, lat, coords[i], coords[i + 1]));
  }
  return min;
}

function distToMultiLineStringKm(lng: number, lat: number, ml: MultiLineString): number {
  let min = Infinity;
  for (const line of ml.coordinates) {
    min = Math.min(min, distToLineStringKm(lng, lat, { type: 'LineString', coordinates: line }));
  }
  return min;
}

/** Distancia mínima al anillo exterior del polígono */
function distToPolygonKm(lng: number, lat: number, poly: Polygon): number {
  const outer = poly.coordinates[0];
  if (!outer || outer.length < 2) return Infinity;
  return distToLineStringKm(lng, lat, { type: 'LineString', coordinates: outer });
}

/**
 * Comprueba si el clic (lng, lat) acierta la entidad.
 */
export function evaluateClick(
  entity: GeoEntity,
  lng: number,
  lat: number,
  difficulty: 1 | 2 | 3 | 4 | 5,
  baseToleranceKm: number
): { correct: boolean; distanceKm: number } {
  const geom = entity.geometry;
  const tol = toleranceForDifficulty(baseToleranceKm, difficulty);

  if (geom.type === 'Polygon') {
    const inside = pointInPolygon(lng, lat, geom);
    if (inside) return { correct: true, distanceKm: 0 };
    const dist = distToPolygonKm(lng, lat, geom);
    return { correct: dist <= polygonToleranceKm(geom, tol, difficulty), distanceKm: dist };
  }
  if (geom.type === 'MultiPolygon') {
    const inside = pointInMultiPolygon(lng, lat, geom);
    if (inside) return { correct: true, distanceKm: 0 };
    let min = Infinity;
    for (const polyCoords of geom.coordinates) {
      min = Math.min(min, distToPolygonKm(lng, lat, { type: 'Polygon', coordinates: polyCoords }));
    }
    return { correct: min <= polygonToleranceKm(geom, tol, difficulty), distanceKm: min };
  }
  if (geom.type === 'Point') {
    const [plng, plat] = (geom as Point).coordinates;
    const dist = haversineKm(lng, lat, plng, plat);
    return { correct: dist <= tol, distanceKm: dist };
  }
  if (geom.type === 'LineString') {
    const dist = distToLineStringKm(lng, lat, geom);
    return { correct: dist <= tol, distanceKm: dist };
  }
  if (geom.type === 'MultiLineString') {
    const dist = distToMultiLineStringKm(lng, lat, geom);
    return { correct: dist <= tol, distanceKm: dist };
  }

  return { correct: false, distanceKm: Infinity };
}

/** Bounding box [minLng, minLat, maxLng, maxLat] de un conjunto de coordenadas anidadas */
function bboxOf(coords: any): [number, number, number, number] {
  let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  const walk = (c: any) => {
    if (typeof c[0] === 'number') {
      minLng = Math.min(minLng, c[0]);
      maxLng = Math.max(maxLng, c[0]);
      minLat = Math.min(minLat, c[1]);
      maxLat = Math.max(maxLat, c[1]);
    } else {
      c.forEach(walk);
    }
  };
  walk(coords);
  return [minLng, minLat, maxLng, maxLat];
}

/**
 * Caja [minLng, minLat, maxLng, maxLat] representativa de una entidad.
 * Para MultiPolygon usa solo el polígono más grande: la caja global falla con países que
 * cruzan el antimeridiano (Rusia, EE. UU., Fiji) o con territorios de ultramar (Francia).
 */
export function getEntityBounds(geometry: Geometry): [number, number, number, number] {
  if (geometry.type === 'Point') {
    const [lng, lat] = geometry.coordinates;
    return [lng, lat, lng, lat];
  }
  let coords: any = (geometry as any).coordinates;
  if (geometry.type === 'MultiPolygon') {
    let best = -1;
    for (const poly of geometry.coordinates) {
      const [x0, y0, x1, y1] = bboxOf(poly[0]);
      const area = (x1 - x0) * (y1 - y0);
      if (area > best) {
        best = area;
        coords = poly;
      }
    }
  }
  const box = bboxOf(coords);
  return isFinite(box[0]) ? box : [0, 20, 0, 20];
}

/** Centro aproximado de una geometría */
export function getEntityCenter(geometry: Geometry): [number, number] {
  if (geometry.type === 'Point') return geometry.coordinates as [number, number];
  const [minLng, minLat, maxLng, maxLat] = getEntityBounds(geometry);
  return [(minLng + maxLng) / 2, (minLat + maxLat) / 2];
}
