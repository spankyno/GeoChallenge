import { clientIp, consumeRateLimit, digest, json, verifyClerkToken, type Env } from './_utils';
import { SESSION_TTL_MS, getTally, ineligibleReason, type SessionRow } from './_game';

const TOP_N = 100;
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) return json({ error: 'Servicio temporalmente no disponible' }, 503);
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Origen no permitido' }, 403);
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: 'Origen no permitido' }, 403);
  const url = new URL(request.url);
  const rawLimit = url.searchParams.get('limit') ?? '100';
  if (!/^\d{1,3}$/.test(rawLimit)) return json({ error: 'Parámetro limit inválido' }, 400);
  const limit = Math.max(1, Math.min(Number(rawLimit), TOP_N));
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, created_at, username, game_mode, difficulty, themes, score, correct, total, hints_used
       FROM scores ORDER BY score DESC, created_at ASC LIMIT ?`,
    ).bind(limit).all();
    return json(results ?? []);
  } catch (error) {
    console.error('Leaderboard query failed', error);
    return json({ error: 'No se pudo consultar el ranking' }, 503);
  }
};

const MAX_BODY_BYTES = 2 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/scores — guarda una partida terminada en el ranking.
 * El cuerpo solo lleva { session_id, username }: la puntuación es el recuento del SERVIDOR
 * (respuestas evaluadas y cronometradas en /api/game). Nada de lo que declare el cliente cuenta.
 */
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) return json({ error: 'Servicio temporalmente no disponible' }, 503);
  if (request.method !== 'POST') return json({ error: 'Método no permitido' }, 405, { Allow: 'POST' });
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Origen no permitido' }, 403);
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: 'Origen no permitido' }, 403);
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return json({ error: 'Content-Type debe ser application/json' }, 415);
  }
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY_BYTES) return json({ error: 'Petición demasiado grande' }, 413);

  const ipHash = await digest(clientIp(request));
  try {
    if (!(await consumeRateLimit(env.DB, `score:${ipHash}`, 8, 60))) {
      return json({ error: 'Demasiadas solicitudes. Inténtalo más tarde.' }, 429, { 'Retry-After': '60' });
    }
  } catch (error) {
    console.error('Rate-limit storage failed', error);
    return json({ error: 'Servicio temporalmente no disponible' }, 503);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: 'Petición demasiado grande' }, 413);
    body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
  } catch { return json({ error: 'JSON inválido' }, 400); }

  let clerkUserId: string | null = null;
  try { clerkUserId = await verifyClerkToken(request, env); }
  catch (error) {
    if (String(error).includes('AUTH_NOT_CONFIGURED')) return json({ error: 'Autenticación no configurada en el servidor' }, 503);
    return json({ error: 'Sesión no válida. Vuelve a iniciar sesión.' }, 401);
  }
  // El identificador de usuario nunca se acepta desde el cuerpo: solo procede del JWT verificado.

  const sessionId = body.session_id;
  if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) {
    return json({ error: 'Falta la sesión de partida. Inicia una partida nueva.' }, 400);
  }
  let session: SessionRow | null;
  try {
    session = await env.DB.prepare('SELECT * FROM game_sessions WHERE id = ?').bind(sessionId).first<SessionRow>();
  } catch (error) {
    console.error('Session lookup failed', error);
    return json({ error: 'No se pudo validar la partida' }, 503);
  }
  if (!session) return json({ error: 'Sesión de partida no válida' }, 400);
  if (session.used) return json({ error: 'Esta partida ya se guardó' }, 409);
  if (Date.now() - session.created_at > SESSION_TTL_MS) return json({ error: 'La sesión de partida ha caducado' }, 400);
  if ((session.clerk_user_id ?? null) !== clerkUserId) return json({ error: 'La partida pertenece a otro usuario' }, 403);

  const mode = session.game_mode;
  const difficulty = session.difficulty;
  const themes = JSON.parse(session.themes) as string[];
  const order = JSON.parse(session.question_order) as string[];

  const username = clerkUserId
    ? (typeof body.username === 'string' ? body.username.trim().slice(0, 40) : 'Jugador') || 'Jugador'
    : 'Anónimo';

  try {
    // ── Recuento del servidor ─────────────────────────────────────────
    const tally = await getTally(env.DB, sessionId);
    if (!session.finished && tally.total < order.length) {
      return json({ error: 'La partida no ha terminado' }, 400);
    }
    const reason = ineligibleReason(tally);
    if (reason) return json({ error: reason }, 400);

    const normalizedScore = tally.score;
    const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM scores').first<{ c: number }>();
    if (Number(countRow?.c ?? 0) >= TOP_N) {
      const worst = await env.DB.prepare('SELECT score FROM scores ORDER BY score ASC, created_at DESC LIMIT 1').first<{ score: number }>();
      // Con empate en la puntuación mínima, la nueva (created_at posterior) sería podada
      if (worst && normalizedScore <= worst.score) {
        return json({ ok: false, rejected: true, inTop100: false, message: 'Puntuación fuera del top 100', threshold: worst.score });
      }
    }

    // Consumir la sesión (un solo uso): si otra petición ya la gastó, changes = 0.
    const consumed = await env.DB.prepare('UPDATE game_sessions SET used = 1 WHERE id = ? AND used = 0').bind(sessionId).run();
    if (Number(consumed.meta?.changes ?? 0) !== 1) return json({ error: 'Esta partida ya se guardó' }, 409);

    // D1 batch ejecuta inserción y poda dentro de una transacción.
    const batch = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO scores (username, game_mode, difficulty, themes, score, correct, total, hints_used, clerk_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?) RETURNING id, created_at, username, score`,
      ).bind(username, mode, difficulty, JSON.stringify(themes), normalizedScore, tally.correct, tally.total, clerkUserId),
      env.DB.prepare(
        `DELETE FROM scores WHERE id NOT IN (SELECT id FROM scores ORDER BY score DESC, created_at ASC, id ASC LIMIT ?)`,
      ).bind(TOP_N),
    ]);
    const result = (batch[0]?.results?.[0] ?? null) as Record<string, unknown> | null;
    await env.DB.prepare('DELETE FROM api_rate_limits WHERE expires_at < ?').bind(Math.floor(Date.now() / 1000)).run();

    const createdAt = String(result?.created_at ?? '');
    const rankRow = await env.DB.prepare(
      `SELECT COUNT(*) + 1 AS rank FROM scores WHERE score > ? OR (score = ? AND created_at < ?)`,
    ).bind(normalizedScore, normalizedScore, createdAt).first<{ rank: number }>();
    return json({ ok: true, inTop100: true, rank: Number(rankRow?.rank ?? 1), ...result }, 201);
  } catch (error) {
    console.error('Score insert failed', error);
    return json({ error: 'No se pudo guardar la puntuación' }, 503);
  }
};
