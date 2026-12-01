/**
 * POST /api/game — servidor autoritativo (Fase 1b).
 *
 *  { session_id, action: 'next',   index }                       → emite la pregunta `index`
 *  { session_id, action: 'answer', index, lng, lat | timed_out } → evalúa el clic y puntúa
 *  { session_id, action: 'finish' }                              → cierra la partida y devuelve el recuento
 *
 * El cliente nunca envía puntuación ni tiempos: el servidor mide el tiempo con su reloj,
 * evalúa el clic con el mismo código que el navegador (src/game/scoring.ts) y lleva la cuenta.
 * Todas las acciones son idempotentes: reintentar tras un fallo de red no duplica ni altera nada.
 */
import { processAnswer } from '../../src/game/scoring';
import type { GameConfig, Question, ScoreMode } from '../../src/types/geo';
import { json, type Env } from './_utils';
import {
  LATENCY_GRACE_MS, MIN_ANSWER_MS, QUESTION_LIMIT_MS, SESSION_TTL_MS,
  getTally, ineligibleReason, loadShard, type SessionRow,
} from './_game';

const MAX_BODY_BYTES = 2 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface AnswerRow {
  idx: number; correct: number; distance_km: number | null; points: number; timed_out: number;
  score_total: number; correct_total: number; streak: number; max_streak: number;
}
type Db = NonNullable<Env['DB']>;

const ZERO = { score_total: 0, correct_total: 0, streak: 0, max_streak: 0 };

async function cumulativeBefore(db: Db, sessionId: string, idx: number) {
  if (idx <= 0) return ZERO;
  const row = await db.prepare(
    'SELECT score_total, correct_total, streak, max_streak FROM game_answers WHERE session_id = ? AND idx = ?',
  ).bind(sessionId, idx - 1).first<typeof ZERO>();
  return row ?? ZERO;
}

function answerPayload(row: AnswerRow, orderLength: number) {
  return {
    index: row.idx,
    correct: row.correct === 1,
    distance_km: row.distance_km,
    points: row.points,
    score: row.score_total,
    correct_total: row.correct_total,
    total: row.idx + 1,
    streak: row.streak,
    timed_out: row.timed_out === 1,
    done: row.idx + 1 >= orderLength,
  };
}

interface Ctx { env: Env; db: Db; requestUrl: string; session: SessionRow; order: string[]; body: Record<string, unknown>; now: number }

async function handleNext(c: Ctx) {
  const n = c.body.index;
  if (!Number.isInteger(n) || Number(n) < 0) return json({ error: 'Índice de pregunta inválido' }, 400);
  const index = Number(n);
  let session = c.session;
  if (session.finished || index >= c.order.length) return json({ done: true });

  const question = (issuedAt: number) => json({
    done: false, index, entity_id: c.order[index], total: session.question_count > 0 ? c.order.length : 0, issued_at: issuedAt,
  });

  if (index === session.issued_count) {
    // Pedir la siguiente sin haber respondido la anterior = tiempo agotado (la partida deja de ser apta)
    if (index > 0) {
      const prev = await cumulativeBefore(c.db, session.id, index - 1);
      await c.db.prepare(
        `INSERT OR IGNORE INTO game_answers
           (session_id, idx, entity_id, issued_at, answered_at, correct, points, timed_out, score_total, correct_total, streak, max_streak)
         VALUES (?, ?, ?, ?, ?, 0, 0, 1, ?, ?, 0, ?)`,
      ).bind(session.id, index - 1, c.order[index - 1], session.issued_at ?? c.now, c.now,
        prev.score_total, prev.correct_total, prev.max_streak).run();
    }
    // Compare-and-set: si dos peticiones compiten, solo una emite la pregunta
    const upd = await c.db.prepare(
      'UPDATE game_sessions SET issued_count = ?, issued_at = ? WHERE id = ? AND issued_count = ?',
    ).bind(index + 1, c.now, session.id, index).run();
    if (Number(upd.meta?.changes ?? 0) === 1) {
      session = { ...session, issued_count: index + 1, issued_at: c.now };
      return question(c.now);
    }
    session = (await c.db.prepare('SELECT * FROM game_sessions WHERE id = ?').bind(session.id).first<SessionRow>()) ?? session;
  }
  // Reintento de la pregunta ya emitida: se devuelve la misma y NO se reinicia su reloj
  if (index === session.issued_count - 1) return question(session.issued_at ?? c.now);
  return json({ error: 'Pregunta fuera de orden' }, 409);
}

async function handleAnswer(c: Ctx) {
  const n = c.body.index;
  if (!Number.isInteger(n) || Number(n) < 0) return json({ error: 'Índice de pregunta inválido' }, 400);
  const index = Number(n);

  const existing = await c.db.prepare('SELECT * FROM game_answers WHERE session_id = ? AND idx = ?')
    .bind(c.session.id, index).first<AnswerRow>();
  if (existing) return json(answerPayload(existing, c.order.length)); // idempotente

  if (index !== c.session.issued_count - 1 || c.session.issued_at == null) {
    return json({ error: 'Pregunta fuera de orden' }, 409);
  }
  const issuedAt = c.session.issued_at;
  const elapsed = c.now - issuedAt;
  const timedOut = c.body.timed_out === true || elapsed > QUESTION_LIMIT_MS + LATENCY_GRACE_MS;

  const prev = await cumulativeBefore(c.db, c.session.id, index);
  let row: Omit<AnswerRow, 'idx'> & { lng: number | null; lat: number | null; suspicious: number };

  if (timedOut) {
    row = { lng: null, lat: null, correct: 0, distance_km: null, points: 0, timed_out: 1, suspicious: 0,
      score_total: prev.score_total, correct_total: prev.correct_total, streak: 0, max_streak: prev.max_streak };
  } else {
    const lng = c.body.lng, lat = c.body.lat;
    if (typeof lng !== 'number' || typeof lat !== 'number' || !Number.isFinite(lng) || !Number.isFinite(lat)
      || Math.abs(lng) > 180 || Math.abs(lat) > 90) {
      return json({ error: 'Coordenadas inválidas' }, 400);
    }
    let shard;
    try { shard = await loadShard(c.env, c.requestUrl, c.order[index]); }
    catch (error) {
      console.error('Shard load failed', error);
      return json({ error: 'Datos de verificación no disponibles' }, 503);
    }
    if (!shard) return json({ error: 'Los datos del juego se han actualizado. Empieza una partida nueva.' }, 409);

    const config: GameConfig = {
      themes: JSON.parse(c.session.themes), difficulty: c.session.difficulty as GameConfig['difficulty'],
      questionCount: c.session.question_count, scoreMode: c.session.game_mode as ScoreMode,
    };
    const question: Question = {
      id: `q-${index}`, prompt: '',
      entity: { id: shard.id, name: '', theme: shard.theme as Question['entity']['theme'], geometry: shard.geometry },
    };
    const { result, newScore } = processAnswer(question, lng, lat, config, {
      correct: prev.correct_total, total: index, streak: prev.streak, maxStreak: prev.max_streak,
      points: prev.score_total, timedOut: false,
    });
    row = {
      lng, lat, correct: result.correct ? 1 : 0, distance_km: result.distanceKm ?? null, points: result.pointsEarned,
      timed_out: 0, suspicious: elapsed < MIN_ANSWER_MS ? 1 : 0,
      score_total: newScore.points, correct_total: newScore.correct, streak: newScore.streak, max_streak: newScore.maxStreak,
    };
  }

  const ins = await c.db.prepare(
    `INSERT OR IGNORE INTO game_answers
       (session_id, idx, entity_id, issued_at, answered_at, lng, lat, correct, distance_km, points, timed_out, suspicious,
        score_total, correct_total, streak, max_streak)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(c.session.id, index, c.order[index], issuedAt, c.now, row.lng, row.lat, row.correct, row.distance_km,
    row.points, row.timed_out, row.suspicious, row.score_total, row.correct_total, row.streak, row.max_streak).run();

  if (Number(ins.meta?.changes ?? 0) === 0) { // carrera: gana la primera, la otra devuelve lo guardado
    const stored = await c.db.prepare('SELECT * FROM game_answers WHERE session_id = ? AND idx = ?')
      .bind(c.session.id, index).first<AnswerRow>();
    if (stored) return json(answerPayload(stored, c.order.length));
  }
  return json(answerPayload({ idx: index, ...row }, c.order.length));
}

async function handleFinish(c: Ctx) {
  await c.db.prepare('UPDATE game_sessions SET finished = 1 WHERE id = ? AND used = 0').bind(c.session.id).run();
  const tally = await getTally(c.db, c.session.id);
  const reason = ineligibleReason(tally);
  return json({ finished: true, ...tally, eligible: reason === null, reason });
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) return json({ error: 'Servicio temporalmente no disponible' }, 503);
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Origen no permitido' }, 403);
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: 'Origen no permitido' }, 403);
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return json({ error: 'Content-Type debe ser application/json' }, 415);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ error: 'Petición demasiado grande' }, 413);
    body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
  } catch { return json({ error: 'JSON inválido' }, 400); }

  const sessionId = body.session_id;
  if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return json({ error: 'Sesión de partida no válida' }, 400);
  const action = body.action;
  if (action !== 'next' && action !== 'answer' && action !== 'finish') return json({ error: 'Acción no válida' }, 400);

  try {
    const session = await env.DB.prepare('SELECT * FROM game_sessions WHERE id = ?').bind(sessionId).first<SessionRow>();
    if (!session) return json({ error: 'Sesión de partida no válida' }, 404);
    if (session.used) return json({ error: 'Esta partida ya se guardó' }, 409);
    const now = Date.now();
    if (now - session.created_at > SESSION_TTL_MS) return json({ error: 'La sesión de partida ha caducado' }, 400);
    const ctx: Ctx = { env, db: env.DB, requestUrl: request.url, session, order: JSON.parse(session.question_order), body, now };
    if (action === 'next') return await handleNext(ctx);
    if (action === 'answer') return await handleAnswer(ctx);
    return await handleFinish(ctx);
  } catch (error) {
    console.error('Game action failed', error);
    return json({ error: 'No se pudo procesar la acción' }, 503);
  }
};
