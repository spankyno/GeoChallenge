/**
 * Lógica compartida de las partidas con servidor autoritativo (Fase 1b).
 *  - Índice de verificación generado en build (public/verify/, ver scripts/verify-data.ts).
 *  - Elección de preguntas y lectura de la geometría de una sola entidad.
 */
import type { Geometry } from 'geojson';
import type { Env } from './_utils';

/** Reglas de tiempo: las impone el SERVIDOR con su propio reloj */
export const QUESTION_LIMIT_MS = 15_000; // debe coincidir con QUESTION_TIME_SEC del cliente
export const LATENCY_GRACE_MS = 3_000;   // ida y vuelta de red (móvil lento)
export const MIN_ANSWER_MS = 400;        // por debajo no hay humano posible
export const MAX_ENDLESS_QUESTIONS = 500;
export const SESSION_TTL_MS = 6 * 60 * 60 * 1000;

export interface VerifyManifest {
  v: string;
  themes: Record<string, string[]>;
}
interface ManifestIndex extends VerifyManifest {
  /** id → [tema, posición en el tema] */
  byId: Map<string, [string, number]>;
}
export interface ShardEntity {
  id: string;
  theme: string;
  geometry: Geometry;
}

// Cachés por aislado: se reutilizan entre peticiones mientras el worker siga caliente
let manifestPromise: Promise<ManifestIndex> | null = null;
const shardCache = new Map<string, ShardEntity>();
const SHARD_CACHE_MAX = 48;

/** Solo para tests */
export function resetGameCaches(): void {
  manifestPromise = null;
  shardCache.clear();
}

async function fetchJson(env: Env, requestUrl: string, assetPath: string): Promise<unknown> {
  if (!env.ASSETS) throw new Error('ASSETS_UNAVAILABLE');
  const res = await env.ASSETS.fetch(new Request(new URL(assetPath, requestUrl)));
  if (!res.ok) throw new Error(`ASSET_${res.status}`);
  // Si falta el archivo, Pages puede responder index.html (SPA fallback) con 200
  const type = res.headers.get('content-type') ?? '';
  if (type && !type.includes('json')) throw new Error('ASSET_NOT_JSON');
  return res.json();
}

export function loadManifest(env: Env, requestUrl: string): Promise<ManifestIndex> {
  if (!manifestPromise) {
    manifestPromise = (async () => {
      const m = (await fetchJson(env, requestUrl, '/verify/manifest.json')) as VerifyManifest;
      if (!m || typeof m.v !== 'string' || typeof m.themes !== 'object') throw new Error('MANIFEST_INVALID');
      const byId = new Map<string, [string, number]>();
      for (const [theme, ids] of Object.entries(m.themes)) ids.forEach((id, i) => byId.set(id, [theme, i]));
      return { ...m, byId };
    })();
    manifestPromise.catch(() => { manifestPromise = null; }); // los fallos no se cachean
  }
  return manifestPromise;
}

export async function loadShard(env: Env, requestUrl: string, entityId: string): Promise<ShardEntity | null> {
  const cached = shardCache.get(entityId);
  if (cached) return cached;
  const manifest = await loadManifest(env, requestUrl);
  const loc = manifest.byId.get(entityId);
  if (!loc) return null; // datos actualizados desde que empezó la partida
  const shard = (await fetchJson(env, requestUrl, `/verify/${loc[0]}/${loc[1]}.json`)) as ShardEntity;
  if (!shard || shard.id !== entityId) throw new Error('SHARD_MISMATCH');
  if (shardCache.size >= SHARD_CACHE_MAX) shardCache.delete(shardCache.keys().next().value as string);
  shardCache.set(entityId, shard);
  return shard;
}

function randomInt(maxExclusive: number): number {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / maxExclusive) * maxExclusive; // evita el sesgo del módulo
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % maxExclusive;
}

/**
 * Elige las preguntas de la partida: ids distintos de las temáticas pedidas, en orden aleatorio.
 * count = 0 → modo infinito (hasta MAX_ENDLESS_QUESTIONS o agotar el conjunto).
 */
export function pickQuestionIds(manifest: VerifyManifest, themes: string[], count: number): string[] {
  const pool = [...new Set(themes)].sort().flatMap((t) => manifest.themes[t] ?? []);
  const wanted = count > 0 ? Math.min(count, pool.length) : Math.min(MAX_ENDLESS_QUESTIONS, pool.length);
  for (let i = 0; i < wanted; i++) { // Fisher–Yates parcial
    const j = i + randomInt(pool.length - i);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, wanted);
}

export interface SessionRow {
  id: string;
  created_at: number;
  clerk_user_id: string | null;
  game_mode: 'precise' | 'distance';
  difficulty: number;
  themes: string;
  question_count: number;
  used: number;
  question_order: string;
  issued_count: number;
  issued_at: number | null;
  finished: number;
}

export interface Tally {
  total: number;
  correct: number;
  score: number;
  timeouts: number;
  suspicious: number;
}

export async function getTally(db: NonNullable<Env['DB']>, sessionId: string): Promise<Tally> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(correct),0) AS correct, COALESCE(SUM(points),0) AS score,
            COALESCE(SUM(timed_out),0) AS timeouts, COALESCE(SUM(suspicious),0) AS suspicious
       FROM game_answers WHERE session_id = ?`,
  ).bind(sessionId).first<Tally>();
  return {
    total: Number(row?.total ?? 0), correct: Number(row?.correct ?? 0), score: Number(row?.score ?? 0),
    timeouts: Number(row?.timeouts ?? 0), suspicious: Number(row?.suspicious ?? 0),
  };
}

/** Motivo por el que una partida no puede entrar en el ranking (null = apta) */
export function ineligibleReason(t: Tally): string | null {
  if (t.total < 1) return 'La partida no tiene respuestas';
  if (t.timeouts > 0) return 'No se puede guardar: se agotó el tiempo en al menos una pregunta';
  if (t.suspicious > 0) return 'No se pudo validar la partida';
  return null;
}
