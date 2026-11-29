/**
 * Cliente API de puntuaciones (Cloudflare Pages Function + D1).
 */

import type { GameConfig, GameScore, ScoreRow } from '../types/geo';

export interface SubmitScorePayload {
  username?: string;
  game_mode: GameConfig['scoreMode'];
  difficulty: number;
  themes: string[];
  score: number;
  correct: number;
  total: number;
  hints_used: number;
  authToken?: string;
  /** Sesión emitida por /api/plays al empezar la partida (un solo uso) */
  sessionId?: string;
  /** Tiempo de respuesta por pregunta en ms; null = tiempo agotado */
  questionTimesMs?: Array<number | null>;
}

export interface SubmitScoreResult {
  ok: boolean;
  inTop100?: boolean;
  rejected?: boolean;
  rank?: number;
  message?: string;
  threshold?: number;
  id?: number;
}

export async function submitScore(payload: SubmitScorePayload): Promise<SubmitScoreResult> {
  try {
    const res = await fetch('/api/scores', {
      method: 'POST',
      headers: {
          'Content-Type': 'application/json',
          ...(payload.authToken ? { Authorization: `Bearer ${payload.authToken}` } : {}),
        },
      body: JSON.stringify({
        username: payload.username?.trim() || 'Anónimo',
        game_mode: payload.game_mode,
        difficulty: payload.difficulty,
        themes: payload.themes,
        session_id: payload.sessionId,
        question_times_ms: payload.questionTimesMs,
        score: payload.score,
        correct: payload.correct,
        total: payload.total,
        hints_used: payload.hints_used,
      }),
    });
    let data: (SubmitScoreResult & { error?: string }) | null = null;
    try { data = await res.json(); } catch { /* respuesta no JSON */ }
    if (!res.ok) return { ok: false, message: data?.error || `HTTP ${res.status}` };
    return (data ?? { ok: false, message: 'Respuesta inválida del servidor' }) as SubmitScoreResult;
  } catch {
    return { ok: false, message: 'Network error' };
  }
}

export async function fetchLeaderboard(limit = 100): Promise<ScoreRow[]> {
  const res = await fetch(`/api/scores?limit=${Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 100, 100))}`);
  if (!res.ok) throw new Error(`scores ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : data.scores ?? [];
}

export function scorePayloadFromGame(
  config: GameConfig,
  score: GameScore,
  username = 'Anónimo',
  authToken?: string,
  sessionId?: string,
  questionTimesMs?: Array<number | null>,
): SubmitScorePayload {
  return {
    username,
    game_mode: config.scoreMode,
    difficulty: config.difficulty,
    themes: config.themes,
    score: score.points,
    correct: score.correct,
    total: score.total,
    hints_used: 0,
    authToken,
    sessionId,
    questionTimesMs,
  };
}

export interface GameSessionResult {
  allowed: boolean;
  /** Identificador de sesión que habrá que enviar al guardar la puntuación */
  sessionId?: string;
  remaining?: number;
  message?: string;
}

/**
 * Abre una partida en el servidor: aplica el límite diario a invitados (por IP y día UTC),
 * registra la configuración y devuelve el `session_id` necesario para guardar el récord.
 * Con `authToken` (usuario Clerk) no hay límite diario.
 */
export async function startGameSession(config: GameConfig, authToken?: string): Promise<GameSessionResult> {
  try {
    const response = await fetch('/api/plays', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({
        game_mode: config.scoreMode,
        difficulty: config.difficulty,
        themes: config.themes,
        question_count: config.questionCount,
      }),
    });
    let data: any = null;
    try { data = await response.json(); } catch { /* respuesta no JSON */ }
    // `vite dev` no ejecuta Pages Functions: no bloquear el juego en local (sin ranking)
    if (import.meta.env.DEV && data === null) return { allowed: true };
    if (data === null) return { allowed: false, message: 'Respuesta inválida del control de partidas.' };
    if (!response.ok) return { allowed: false, message: data.error || 'No se pudo validar el límite diario.' };
    return { allowed: Boolean(data.allowed), sessionId: data.session_id, remaining: data.remaining };
  } catch {
    return { allowed: false, message: 'No se pudo conectar con el control de partidas. Inténtalo de nuevo.' };
  }
}
