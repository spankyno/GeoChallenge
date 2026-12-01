/**
 * Motor de juego: preguntas, evaluación (preciso / distancia) y puntuación.
 */

import type { GeoEntity, Question } from '../types/geo';

export { loadEntitiesForThemes } from '../data/loader';
// La puntuación vive en scoring.ts (módulo puro compartido con el servidor)
export { createInitialScore, processAnswer, precisePoints, distancePoints } from './scoring';

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function generateQuestions(
  entities: GeoEntity[],
  count: number,
  excludeIds: Set<string> = new Set()
): Question[] {
  const fresh = entities.filter((e) => !excludeIds.has(e.id));
  const pool = shuffle(fresh.length > 0 ? fresh : entities);
  const selected = count > 0 ? pool.slice(0, Math.min(count, pool.length)) : pool;
  return selected.map((entity, i) => ({
    id: `q-${i}-${entity.id}-${Math.random().toString(36).slice(2, 7)}`,
    entity,
    prompt: buildPrompt(entity),
  }));
}

export function buildPrompt(entity: GeoEntity): string {
  switch (entity.theme) {
    case 'capitals':
      return `Señala la capital: ${entity.name}`;
    case 'rivers':
      return `Señala el río: ${entity.name}`;
    case 'provinces':
      // Muchos nombres se repiten entre países (Central, Norte, Amazonas…): incluir el país
      return `Señala la provincia/estado: ${entity.name}${entity.parentName ? ` (${entity.parentName})` : ''}`;
    case 'geo_features':
      return `Señala: ${entity.name}${entity.subtype ? ` (${entity.subtype})` : ''}`;
    default:
      return `Señala en el mapa: ${entity.name}`;
  }
}
