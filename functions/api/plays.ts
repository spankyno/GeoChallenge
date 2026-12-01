import { clientIp, consumeRateLimit, digest, json, verifyClerkToken, type Env } from './_utils';
import { loadManifest, pickQuestionIds } from './_game';

const DAILY_LIMIT = 5;
const MAX_BODY_BYTES = 2 * 1024;
const SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const ALLOWED_THEMES = new Set(['countries', 'capitals', 'rivers', 'provinces', 'geo_features']);

function parseThemes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > ALLOWED_THEMES.size) return null;
  if (!value.every((item) => typeof item === 'string' && ALLOWED_THEMES.has(item))) return null;
  return [...new Set(value as string[])].sort();
}

/**
 * Inicia una partida: valida la configuración, elige las preguntas (solo ids, en el servidor),
 * aplica el límite diario si es invitado y devuelve el `session_id` con el que se juega
 * (/api/game) y se guarda el récord (/api/scores).
 */
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) return json({ error: 'Servicio temporalmente no disponible' }, 503);
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Origen no permitido' }, 403);
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: 'Origen no permitido' }, 403);
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return json({ error: 'Content-Type debe ser application/json' }, 415);
  }
  const ip = clientIp(request);
  if (ip === 'unknown') return json({ error: 'No se pudo identificar la conexión' }, 400);
  const key = await digest(ip);
  try {
    if (!(await consumeRateLimit(env.DB, `plays:${key}`, 10, 60))) {
      return json({ error: 'Demasiadas solicitudes. Inténtalo más tarde.' }, 429, { 'Retry-After': '60' });
    }
  } catch (error) {
    console.error('Play rate-limit failed', error);
    return json({ error: 'Servicio temporalmente no disponible' }, 503);
  }

  // Configuración de la partida (se guarda en el servidor y se exigirá al guardar la puntuación)
  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: 'Petición demasiado grande' }, 413);
    body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
  } catch { return json({ error: 'JSON inválido' }, 400); }

  const mode = body.game_mode;
  const difficulty = body.difficulty;
  const questionCount = body.question_count;
  const themes = parseThemes(body.themes);
  if (mode !== 'precise' && mode !== 'distance') return json({ error: 'Modo de juego inválido' }, 400);
  if (!Number.isInteger(difficulty) || Number(difficulty) < 1 || Number(difficulty) > 5) return json({ error: 'Dificultad inválida' }, 400);
  if (!Number.isInteger(questionCount) || Number(questionCount) < 0 || Number(questionCount) > 100) return json({ error: 'Número de preguntas inválido' }, 400);
  if (!themes) return json({ error: 'Temáticas inválidas' }, 400);

  // El servidor elige las preguntas: el cliente no decide qué se le pregunta
  let order: string[];
  try {
    order = pickQuestionIds(await loadManifest(env, request.url), themes, Number(questionCount));
  } catch (error) {
    console.error('Verification manifest unavailable', error);
    return json({ error: 'Datos de verificación no disponibles' }, 503);
  }
  if (order.length === 0) return json({ error: 'No hay elementos para las temáticas elegidas' }, 400);
  // Ronda acortada si hay menos elementos que preguntas pedidas (0 = infinito)
  const effectiveCount = Number(questionCount) > 0 ? order.length : 0;

  // Identidad: con sesión Clerk válida no hay límite diario; sin ella, sí.
  let clerkUserId: string | null = null;
  try { clerkUserId = await verifyClerkToken(request, env); }
  catch (error) {
    if (String(error).includes('AUTH_NOT_CONFIGURED')) return json({ error: 'Autenticación no configurada en el servidor' }, 503);
    return json({ error: 'Sesión no válida. Vuelve a iniciar sesión.' }, 401);
  }

  const now = Date.now();
  try {
    let remaining: number | undefined;
    if (!clerkUserId) {
      const day = new Date(now).toISOString().slice(0, 10);
      const reservation = await env.DB.prepare(
        `INSERT INTO anonymous_daily_plays (ip_hash, play_day, plays) VALUES (?, ?, 1)
         ON CONFLICT(ip_hash, play_day) DO UPDATE SET plays = plays + 1
         WHERE plays < ?`,
      ).bind(key, day, DAILY_LIMIT).run();
      if (Number(reservation.meta?.changes ?? 0) === 0) {
        return json({ allowed: false, remaining: 0, error: 'Límite diario de partidas como invitado alcanzado' }, 429);
      }
      const row = await env.DB.prepare(
        'SELECT plays FROM anonymous_daily_plays WHERE ip_hash = ? AND play_day = ?',
      ).bind(key, day).first<{ plays: number }>();
      remaining = Math.max(0, DAILY_LIMIT - Number(row?.plays ?? DAILY_LIMIT));
      await env.DB.prepare('DELETE FROM anonymous_daily_plays WHERE play_day < ?')
        .bind(new Date(now - 14 * 86400000).toISOString().slice(0, 10)).run();
    }

    const sessionId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO game_sessions (id, created_at, clerk_user_id, game_mode, difficulty, themes, question_count, question_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(sessionId, now, clerkUserId, mode, difficulty, JSON.stringify(themes), effectiveCount, JSON.stringify(order)).run();
    await env.DB.prepare('DELETE FROM game_answers WHERE session_id IN (SELECT id FROM game_sessions WHERE created_at < ?)')
      .bind(now - SESSION_RETENTION_MS).run();
    await env.DB.prepare('DELETE FROM game_sessions WHERE created_at < ?').bind(now - SESSION_RETENTION_MS).run();

    return json({ allowed: true, remaining, session_id: sessionId, total: effectiveCount });
  } catch (error) {
    console.error('Game session creation failed', error);
    return json({ error: 'No se pudo iniciar la partida' }, 503);
  }
};
