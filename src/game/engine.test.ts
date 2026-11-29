import type { Polygon } from 'geojson';
import { describe, expect, it } from 'vitest';
import type { GameConfig, GeoEntity } from '../types/geo';
import { createInitialScore, generateQuestions, processAnswer } from './engine';

const square = (lng: number, lat: number, size: number): Polygon => ({
  type: 'Polygon',
  coordinates: [[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]],
});
const country = (i: number): GeoEntity => ({
  id: `countries-${i}`, name: `País ${i}`, theme: 'countries', geometry: square(i * 20 - 100, 0, 10),
});
const pool = (n: number) => Array.from({ length: n }, (_, i) => country(i));
const cfg = (over: Partial<GameConfig> = {}): GameConfig => ({
  themes: ['countries'], difficulty: 3, questionCount: 5, scoreMode: 'precise', ...over,
});
const q = (e: GeoEntity) => generateQuestions([e], 1)[0];

describe('generateQuestions', () => {
  it('devuelve exactamente `count` preguntas sin repetir entidades', () => {
    const qs = generateQuestions(pool(20), 7);
    expect(qs).toHaveLength(7);
    expect(new Set(qs.map((x) => x.entity.id)).size).toBe(7);
  });

  it('con menos entidades que preguntas pedidas, se acorta la ronda', () => {
    expect(generateQuestions(pool(3), 10)).toHaveLength(3);
  });

  it('count = 0 (infinito) devuelve todo el pool', () => {
    expect(generateQuestions(pool(12), 0)).toHaveLength(12);
  });

  it('excluye ids ya usados mientras queden otros', () => {
    const used = new Set(['countries-0', 'countries-1']);
    const qs = generateQuestions(pool(5), 5, used);
    expect(qs.map((x) => x.entity.id).sort()).toEqual(['countries-2', 'countries-3', 'countries-4']);
  });

  it('si todo está usado, vuelve a empezar con el pool completo', () => {
    const all = pool(3);
    const qs = generateQuestions(all, 3, new Set(all.map((e) => e.id)));
    expect(qs).toHaveLength(3);
  });

  it('los ids de pregunta son únicos', () => {
    const qs = generateQuestions(pool(10), 10);
    expect(new Set(qs.map((x) => x.id)).size).toBe(10);
  });
});

describe('prompts', () => {
  it('provincias incluyen el país para desambiguar homónimos', () => {
    const e: GeoEntity = { id: 'p', name: 'Central', parentName: 'Botsuana', theme: 'provinces', geometry: square(0, 0, 1) };
    expect(q(e).prompt).toBe('Señala la provincia/estado: Central (Botsuana)');
  });

  it('provincias sin país conocido no dejan paréntesis vacíos', () => {
    const e: GeoEntity = { id: 'p', name: 'Central', theme: 'provinces', geometry: square(0, 0, 1) };
    expect(q(e).prompt).toBe('Señala la provincia/estado: Central');
  });

  it('capitales, ríos y accidentes', () => {
    const pt = { type: 'Point' as const, coordinates: [0, 0] };
    expect(q({ id: 'c', name: 'Roma', theme: 'capitals', geometry: pt }).prompt).toBe('Señala la capital: Roma');
    expect(q({ id: 'r', name: 'Ebro', theme: 'rivers', geometry: pt }).prompt).toBe('Señala el río: Ebro');
    expect(q({ id: 'g', name: 'Sahara', subtype: 'Desert', theme: 'geo_features', geometry: pt }).prompt)
      .toBe('Señala: Sahara (Desert)');
  });
});

describe('processAnswer – modo preciso', () => {
  const e = country(5); // cuadrado de 10° con esquina en (0, 0)
  const inside = [5, 5] as const;
  const outside = [-80, 60] as const;

  it('acierto: suma puntos, racha y total', () => {
    const { result, newScore } = processAnswer(q(e), ...inside, cfg(), createInitialScore());
    expect(result.correct).toBe(true);
    expect(result.distanceKm).toBe(0);
    expect(result.pointsEarned).toBe(100 + 3 * 15 + 5); // base + dificultad + racha 1
    expect(newScore).toMatchObject({ correct: 1, total: 1, streak: 1, maxStreak: 1, points: 150 });
  });

  it('la racha da bonus creciente con tope de +50', () => {
    let score = createInitialScore();
    const pts: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = processAnswer(q(e), ...inside, cfg(), score);
      pts.push(r.result.pointsEarned);
      score = r.newScore;
    }
    expect(pts[0]).toBe(150);
    expect(pts[1]).toBe(155);
    expect(pts[9]).toBe(195); // racha 10 → +50
    expect(pts[11]).toBe(195); // tope
    expect(score.maxStreak).toBe(12);
  });

  it('fallo: 0 puntos y reinicia la racha pero conserva maxStreak', () => {
    let score = createInitialScore();
    score = processAnswer(q(e), ...inside, cfg(), score).newScore;
    score = processAnswer(q(e), ...inside, cfg(), score).newScore;
    const miss = processAnswer(q(e), ...outside, cfg(), score);
    expect(miss.result.correct).toBe(false);
    expect(miss.result.pointsEarned).toBe(0);
    expect(miss.newScore).toMatchObject({ streak: 0, maxStreak: 2, total: 3, correct: 2 });
  });

  it('no muta la puntuación de entrada', () => {
    const score = createInitialScore();
    processAnswer(q(e), ...inside, cfg(), score);
    expect(score).toEqual(createInitialScore());
  });
});

describe('processAnswer – modo distancia', () => {
  const e: GeoEntity = { id: 'pt', name: 'X', theme: 'capitals', geometry: { type: 'Point', coordinates: [0, 0] } };
  const config = cfg({ scoreMode: 'distance', difficulty: 3 });

  it('distancia 0 = puntuación máxima (100 + 20·dificultad)', () => {
    const { result } = processAnswer(q(e), 0, 0, config, createInitialScore());
    expect(result.pointsEarned).toBe(160);
  });

  it('a más distancia, menos puntos (monótono) y nunca negativos', () => {
    const at = (lng: number) => processAnswer(q(e), lng, 0, config, createInitialScore()).result.pointsEarned;
    const pts = [0, 2, 5, 10, 30, 90].map(at);
    expect([...pts].sort((a, b) => b - a)).toEqual(pts);
    expect(Math.min(...pts)).toBeGreaterThanOrEqual(0);
  });
});

/**
 * Cota de coherencia con el servidor: functions/api/scores.ts rechaza puntuaciones por encima de
 *   precise  → aciertos × (100 + 15·dif + 50)
 *   distance → preguntas × (100 + 20·dif)
 * Si el motor cambia y supera estas cotas, las partidas legítimas dejarían de poder guardarse.
 */
describe('coherencia motor ↔ servidor', () => {
  const serverMax = (mode: 'precise' | 'distance', d: number, correct: number, total: number) =>
    mode === 'precise' ? correct * (100 + d * 15 + 50) : total * (100 + d * 20);

  it.each([1, 2, 3, 4, 5] as const)('dificultad %i: ninguna partida supera la cota del servidor', (d) => {
    const e = country(5);
    for (const mode of ['precise', 'distance'] as const) {
      let score = createInitialScore();
      for (let i = 0; i < 40; i++) {
        const lng = i % 3 === 0 ? -80 : 5; // mezcla de aciertos y fallos
        score = processAnswer(q(e), lng, i % 3 === 0 ? 60 : 5, cfg({ difficulty: d, scoreMode: mode }), score).newScore;
      }
      expect(score.points).toBeLessThanOrEqual(serverMax(mode, d, score.correct, score.total));
    }
  });
});
