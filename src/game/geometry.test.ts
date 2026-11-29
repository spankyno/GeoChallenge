import fs from 'node:fs';
import path from 'node:path';
import type { Geometry, Polygon } from 'geojson';
import { describe, expect, it } from 'vitest';
import type { GeoEntity } from '../types/geo';
import { evaluateClick, getEntityBounds, getEntityCenter, toleranceForDifficulty } from './geometry';

const square = (lng: number, lat: number, size: number): Polygon => ({
  type: 'Polygon',
  coordinates: [[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]],
});
const entity = (geometry: Geometry, theme: GeoEntity['theme'] = 'countries'): GeoEntity => ({
  id: 'e', name: 'e', theme, geometry,
});
const KM = 1 / 111.32; // grados de latitud por km

describe('evaluateClick – polígonos', () => {
  it('clic dentro = acierto a 0 km', () => {
    const r = evaluateClick(entity(square(0, 0, 10)), 5, 5, 3, 0);
    expect(r).toEqual({ correct: true, distanceKm: 0 });
  });

  it('polígono grande: fuera = fallo aunque esté cerca (sin tolerancia extra)', () => {
    const big = entity(square(0, 0, 40)); // radio equivalente ≈ 2.500 km
    const r = evaluateClick(big, 20, 40 + 50 * KM, 1, 0);
    expect(r.correct).toBe(false);
    expect(r.distanceKm).toBeGreaterThan(40);
  });

  it('polígono pequeño: radio mínimo de acierto según dificultad', () => {
    const tiny = entity(square(10, 10, 0.02)); // ≈ 2 km de lado
    const edgeLat = 10.02;
    const at = (km: number, d: 1 | 2 | 3 | 4 | 5) => evaluateClick(tiny, 10.01, edgeLat + km * KM, d, 0).correct;
    expect(at(200, 1)).toBe(true);   // mínimo 250 km
    expect(at(300, 1)).toBe(false);
    expect(at(100, 3)).toBe(true);   // mínimo 120 km
    expect(at(150, 3)).toBe(false);
    expect(at(40, 5)).toBe(true);    // mínimo 50 km
    expect(at(70, 5)).toBe(false);
  });

  it('más difícil = radio de acierto menor', () => {
    const tiny = entity(square(10, 10, 0.02));
    const ok = (d: 1 | 2 | 3 | 4 | 5) => evaluateClick(tiny, 10.01, 10.02 + 100 * KM, d, 0).correct;
    expect([1, 2, 3, 4, 5].map((d) => ok(d as 1))).toEqual([true, true, true, false, false]);
  });

  it('respeta una tolerancia de temática mayor que el mínimo', () => {
    const mid = entity(square(0, 0, 4)); // radio equivalente ≈ 250 km → sin bonus de zona pequeña
    // la tolerancia base se escala por dificultad: 250 km × 0,4 (dif. 5) = 100 km
    expect(evaluateClick(mid, 2, 4 + 80 * KM, 5, 250).correct).toBe(true);
    expect(evaluateClick(mid, 2, 4 + 120 * KM, 5, 250).correct).toBe(false);
    expect(evaluateClick(mid, 2, 4 + 80 * KM, 5, 0).correct).toBe(false);
  });

  it('MultiPolygon: la distancia es a la parte más cercana', () => {
    const multi = entity({ type: 'MultiPolygon', coordinates: [square(0, 0, 1).coordinates, square(50, 0, 1).coordinates] });
    expect(evaluateClick(multi, 50.5, 0.5, 5, 0).correct).toBe(true);
  });

  it('agujero: un clic dentro del hueco no cuenta como dentro', () => {
    const donut = entity({
      type: 'Polygon',
      coordinates: [
        [[0, 0], [30, 0], [30, 30], [0, 30], [0, 0]],
        [[10, 10], [10, 20], [20, 20], [20, 10], [10, 10]],
      ],
    });
    expect(evaluateClick(donut, 5, 5, 3, 0).correct).toBe(true);
    expect(evaluateClick(donut, 15, 15, 3, 0).correct).toBe(false);
  });
});

describe('evaluateClick – puntos y líneas', () => {
  it('punto: acierta dentro de la tolerancia y falla fuera', () => {
    const city = entity({ type: 'Point', coordinates: [0, 0] }, 'capitals');
    expect(evaluateClick(city, 0, 20 * KM, 3, 50).correct).toBe(true);
    expect(evaluateClick(city, 0, 200 * KM, 3, 50).correct).toBe(false);
  });

  it('línea: distancia al segmento más cercano', () => {
    const river = entity({ type: 'LineString', coordinates: [[0, 0], [10, 0]] }, 'rivers');
    expect(evaluateClick(river, 5, 10 * KM, 3, 50).correct).toBe(true);
    expect(evaluateClick(river, 5, 500 * KM, 3, 50).correct).toBe(false);
  });
});

describe('toleranceForDifficulty', () => {
  it('decrece con la dificultad', () => {
    const t = [1, 2, 3, 4, 5].map((d) => toleranceForDifficulty(100, d as 1));
    expect([...t].sort((a, b) => b - a)).toEqual(t);
    expect(t[0]).toBeGreaterThan(t[4]);
  });
});

describe('getEntityBounds / getEntityCenter', () => {
  it('Point', () => {
    expect(getEntityCenter({ type: 'Point', coordinates: [3, 4] })).toEqual([3, 4]);
  });

  it('MultiPolygon: solo cuenta el polígono mayor (ultramar / antimeridiano no desplazan el centro)', () => {
    const geom: Geometry = {
      type: 'MultiPolygon',
      coordinates: [square(0, 40, 10).coordinates, square(-60, 4, 1).coordinates, square(170, -20, 5).coordinates],
    };
    expect(getEntityBounds(geom)).toEqual([0, 40, 10, 50]);
    expect(getEntityCenter(geom)).toEqual([5, 45]);
  });

  it('geometría vacía no devuelve NaN', () => {
    const c = getEntityCenter({ type: 'Polygon', coordinates: [] });
    expect(c.every(Number.isFinite)).toBe(true);
  });
});

// ── Con datos reales de Natural Earth (se omite si no están en public/data) ──
const dataDir = path.resolve(process.cwd(), 'public/data');
const countriesFile = path.join(dataDir, 'ne_50m_admin_0_countries.geojson');
describe.skipIf(!fs.existsSync(countriesFile))('datos reales (países)', () => {
  const features = fs.existsSync(countriesFile) ? JSON.parse(fs.readFileSync(countriesFile, 'utf8')).features : [];
  const country = (name: string) => {
    const f = features.find((x: { properties: { NAME: string } }) => x.properties.NAME === name);
    return entity(f.geometry as Geometry);
  };

  it('Mónaco: imposible con tolerancia 0, jugable con el radio mínimo', () => {
    const monaco = country('Monaco');
    expect(evaluateClick(monaco, 7.42, 43.74, 5, 0).correct).toBe(true);
    expect(evaluateClick(monaco, 7.42, 43.74 + 40 * KM, 5, 0).correct).toBe(true);
    expect(evaluateClick(monaco, 7.42, 43.74 + 150 * KM, 3, 0).correct).toBe(false);
  });

  it('Rusia y Brasil: siguen exigiendo clic dentro', () => {
    expect(evaluateClick(country('Russia'), 37.6, 55.7, 3, 0).correct).toBe(true);
    expect(evaluateClick(country('Russia'), -30, 60, 1, 0).correct).toBe(false);
    expect(evaluateClick(country('Brazil'), -25, -10, 1, 0).correct).toBe(false);
  });

  it.each([
    ['France', [2.5, 46.5], 4],
    ['United States of America', [-98, 39], 12],
    ['Russia', [100, 62], 40],
  ] as const)('el centro de %s cae en el territorio principal', (name, [lng, lat], tol) => {
    const [cx, cy] = getEntityCenter(country(name).geometry);
    expect(Math.abs(cx - lng)).toBeLessThan(tol);
    expect(Math.abs(cy - lat)).toBeLessThan(tol);
  });
});
