/**
 * Pruebas de extremo a extremo del servidor autoritativo (/api/plays, /api/game, /api/scores)
 * contra SQLite real (todas las migraciones), JWT RS256 firmados y un ASSETS simulado.
 * Requiere Node ≥ 22 (node:sqlite); en versiones anteriores se omiten.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { processAnswer, createInitialScore } from '../../src/game/scoring';
import type { GameConfig, Question } from '../../src/types/geo';
import { pickQuestionIds, resetGameCaches } from './_game';
import * as game from './game';
import * as plays from './plays';
import * as scores from './scores';

const sqlite = await import('node:sqlite').catch(() => null);
const ORIGIN = 'https://geochallenge.pages.dev';

// ── Datos de prueba servidos por el ASSETS simulado ───────────────────────
const square = (lng: number, lat: number, size: number) => ({
  type: 'Polygon' as const,
  coordinates: [[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]],
});
type Shard = { id: string; theme: string; geometry: any };
const shards = (): Record<string, Shard[]> => ({
  countries: Array.from({ length: 8 }, (_, i) => ({ id: `countries-T${i}`, theme: 'countries', geometry: square(i * 20 - 80, 0, 10) })),
  capitals: Array.from({ length: 4 }, (_, i) => ({ id: `capitals-P${i}`, theme: 'capitals', geometry: { type: 'Point', coordinates: [i * 30 - 45, 20] } })),
});
let DATA: Record<string, Shard[]>;
let assetsMode: 'ok' | 'missing' | 'spa';
const manifestOf = (d: Record<string, Shard[]>) => ({ v: 'test', themes: Object.fromEntries(Object.entries(d).map(([t, a]) => [t, a.map((e) => e.id)])) });
const ASSETS = {
  fetch: async (req: Request) => {
    const p = new URL(req.url).pathname;
    if (assetsMode === 'missing') return new Response('nf', { status: 404 });
    if (assetsMode === 'spa') return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (p === '/verify/manifest.json') return json(manifestOf(DATA));
    const m = p.match(/^\/verify\/(\w+)\/(\d+)\.json$/);
    const shard = m && DATA[m[1]]?.[Number(m[2])];
    return shard ? json(shard) : new Response('nf', { status: 404 });
  },
};
const entityOf = (id: string) => Object.values(DATA).flat().find((e) => e.id === id)!;
/** Clic que acierta de pleno / clic lejos de todo */
const hit = (id: string): [number, number] => {
  const e = entityOf(id);
  return e.geometry.type === 'Point' ? e.geometry.coordinates : [e.geometry.coordinates[0][0][0] + 5, 5];
};
const MISS: [number, number] = [170, -70];

// ── D1 simulado sobre node:sqlite ────────────────────────────────────────
const migrationsDir = path.resolve(process.cwd(), 'migrations');
function makeDb() {
  const db = new sqlite!.DatabaseSync(':memory:');
  for (const f of fs.readdirSync(migrationsDir).sort()) db.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  const wrap = (sql: string, args: unknown[] = []): any => ({
    bind: (...a: unknown[]) => wrap(sql, a),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as [])).changes) } }),
    first: async () => db.prepare(sql).get(...(args as [])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as [])) }),
    _exec: () => ({ results: db.prepare(sql).all(...(args as [])) }),
  });
  return { raw: db, DB: { prepare: (s: string) => wrap(s), batch: async (stmts: any[]) => stmts.map((s) => s._exec()) } };
}

// ── JWT RS256 ─────────────────────────────────────────────────────────────
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const b64u = (b: string | Buffer) => Buffer.from(b).toString('base64url');
function token(sub: string, extra: Record<string, unknown> = {}) {
  const h = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 60, iss: 'https://x.clerk.accounts.dev', azp: ORIGIN, ...extra }));
  return `${h}.${p}.${b64u(crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey))}`;
}

// ── Utilidades de petición ────────────────────────────────────────────────
let ctx: ReturnType<typeof makeDb>;
let ipCounter = 0;
const nextIp = () => `10.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}.1`;
type Opts = { ip?: string; auth?: string; env?: Record<string, unknown> };
const env = (o: Opts) => ({ DB: ctx.DB, ASSETS, CLERK_JWT_PUBLIC_KEY: PEM, ...o.env });
async function post(mod: any, body: unknown, o: Opts = {}) {
  const request = new Request(`${ORIGIN}/api/x`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': o.ip ?? nextIp(), ...(o.auth ? { Authorization: `Bearer ${o.auth}` } : {}) },
    body: JSON.stringify(body),
  });
  const res = await mod.onRequestPost({ request, env: env(o) });
  return { status: res.status as number, body: (await res.json()) as any };
}
const cfg = { game_mode: 'precise', difficulty: 2, themes: ['countries'], question_count: 5 };
const open = async (config: object = cfg, o: Opts = {}) => {
  const r = await post(plays, config, o);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { session_id: string; total: number; remaining?: number };
};
const g = (sid: string, action: string, extra: object = {}) => post(game, { session_id: sid, action, ...extra });
const next = (sid: string, index: number) => g(sid, 'next', { index });
const answer = (sid: string, index: number, [lng, lat]: [number, number]) => g(sid, 'answer', { index, lng, lat });
const save = (sid: string, extra: object = {}, o: Opts = {}) => post(scores, { session_id: sid, ...extra }, o);
const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);
const rows = (sql: string, ...a: unknown[]) => ctx.raw.prepare(sql).all(...(a as [])) as any[];

/** Juega n preguntas respondiendo con `pick(id)`; devuelve las respuestas del servidor */
async function playRound(sid: string, n: number, pick: (id: string, i: number) => [number, number] = hit, wait = 1500) {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const q = await next(sid, i);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    elapse(wait);
    out.push((await answer(sid, i, pick(q.body.entity_id, i))).body);
  }
  return out;
}

describe.skipIf(!sqlite)('servidor autoritativo', () => {
  beforeAll(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = makeDb(); DATA = shards(); assetsMode = 'ok'; resetGameCaches();
  });
  afterEach(() => vi.useRealTimers());

  // ───────────────────────────── /api/plays ─────────────────────────────
  describe('POST /api/plays', () => {
    it('invitado: abre partida con cupo restante y total de preguntas', async () => {
      const r = await open();
      expect(r).toMatchObject({ remaining: 4, total: 5 });
      expect(r.session_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('el servidor elige preguntas distintas y de las temáticas pedidas', async () => {
      const { session_id } = await open({ ...cfg, themes: ['countries', 'capitals'], question_count: 12 });
      const order = JSON.parse(rows('SELECT question_order o FROM game_sessions WHERE id=?', session_id)[0].o);
      expect(order).toHaveLength(12);
      expect(new Set(order).size).toBe(12);
      expect(order.every((id: string) => /^(countries|capitals)-/.test(id))).toBe(true);
    });

    it('menos elementos que preguntas → ronda acortada y total real', async () => {
      const r = await open({ ...cfg, themes: ['capitals'], question_count: 10 });
      expect(r.total).toBe(4);
    });

    it('modo infinito: total 0 y se reserva todo el conjunto', async () => {
      const r = await open({ ...cfg, question_count: 0 });
      expect(r.total).toBe(0);
      expect(JSON.parse(rows('SELECT question_order o FROM game_sessions')[0].o)).toHaveLength(8);
    });

    it('invitado: la 6.ª partida del día desde la misma IP recibe 429', async () => {
      let last;
      for (let i = 0; i < 6; i++) last = await post(plays, cfg, { ip: '9.9.9.9' });
      expect(last!.status).toBe(429);
    });

    it('usuario con cuenta: sin límite diario', async () => {
      let last;
      for (let i = 0; i < 8; i++) last = await post(plays, cfg, { ip: '8.8.8.8', auth: token('user_a') });
      expect(last!.status).toBe(200);
      expect(last!.body.remaining).toBeUndefined();
    });

    it.each([
      ['temática desconocida', { ...cfg, themes: ['hack'] }, /Temáticas/],
      ['modo inválido', { ...cfg, game_mode: 'x' }, /Modo/],
      ['dificultad fuera de rango', { ...cfg, difficulty: 9 }, /Dificultad/],
      ['preguntas fuera de rango', { ...cfg, question_count: 101 }, /preguntas/],
    ])('configuración inválida (%s) → 400 y no consume cupo', async (_n, body, msg) => {
      const r = await post(plays, body, { ip: '7.7.7.7' });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(msg);
      expect((await post(plays, cfg, { ip: '7.7.7.7' })).body.remaining).toBe(4);
    });

    it('sin datos de verificación → 503 y NO consume el cupo del invitado', async () => {
      assetsMode = 'missing';
      expect((await post(plays, cfg, { ip: '6.6.6.6' })).status).toBe(503);
      assetsMode = 'ok'; resetGameCaches();
      expect((await post(plays, cfg, { ip: '6.6.6.6' })).body.remaining).toBe(4);
    });

    it('si Pages devuelve index.html en lugar del JSON → 503', async () => {
      assetsMode = 'spa';
      expect((await post(plays, cfg)).status).toBe(503);
    });

    it('token inválido → 401; otro origen → 403', async () => {
      expect((await post(plays, cfg, { auth: token('u').slice(0, -4) + 'AAAA' })).status).toBe(401);
      const request = new Request(`${ORIGIN}/api/plays`, {
        method: 'POST', body: JSON.stringify(cfg),
        headers: { 'content-type': 'application/json', Origin: 'https://evil.example', 'CF-Connecting-IP': '1.2.3.4' },
      });
      expect((await plays.onRequestPost({ request, env: env({}) } as any)).status).toBe(403);
    });
  });

  // ───────────────────────────── /api/game ──────────────────────────────
  describe('POST /api/game – partida normal', () => {
    it('5 aciertos: puntúa como el motor (135+140+145+150+155) y es apta', async () => {
      const { session_id: sid } = await open();
      const res = await playRound(sid, 5);
      expect(res.map((r) => r.points)).toEqual([135, 140, 145, 150, 155]);
      expect(res[4]).toMatchObject({ score: 725, correct_total: 5, total: 5, streak: 5, done: true });
      expect(res.every((r) => r.correct)).toBe(true);
      const fin = await g(sid, 'finish');
      expect(fin.body).toMatchObject({ finished: true, total: 5, correct: 5, score: 725, eligible: true, reason: null });
    });

    it('el servidor puntúa exactamente igual que processAnswer en el cliente (todas las modalidades)', async () => {
      for (const [mode, difficulty] of [['precise', 1], ['precise', 5], ['distance', 3], ['distance', 5]] as const) {
        const { session_id: sid } = await open({ game_mode: mode, difficulty, themes: ['countries', 'capitals'], question_count: 6 });
        let local = createInitialScore();
        const config: GameConfig = { themes: ['countries', 'capitals'], difficulty, questionCount: 6, scoreMode: mode };
        for (let i = 0; i < 6; i++) {
          const q = await next(sid, i);
          elapse(1200);
          const [x, y] = hit(q.body.entity_id);
          const click: [number, number] = i % 2 ? [x + 3, y + 4] : [x, y]; // mezcla de aciertos y fallos
          const ent = entityOf(q.body.entity_id);
          const question: Question = { id: 'q', prompt: '', entity: { id: ent.id, name: '', theme: ent.theme as any, geometry: ent.geometry } };
          const { result, newScore } = processAnswer(question, click[0], click[1], config, local);
          local = newScore;
          const server = (await answer(sid, i, click)).body;
          expect(server.points, `${mode}/${difficulty}/#${i}`).toBe(result.pointsEarned);
          expect(server.correct).toBe(result.correct);
          expect(server.score).toBe(newScore.points);
          expect(server.streak).toBe(newScore.streak);
        }
      }
    });

    it('un fallo da 0 puntos, reinicia la racha y la partida sigue siendo apta', async () => {
      const { session_id: sid } = await open();
      const res = await playRound(sid, 3, (id, i) => (i === 1 ? MISS : hit(id)));
      expect(res.map((r) => [r.correct, r.points, r.streak])).toEqual([[true, 135, 1], [false, 0, 0], [true, 135, 1]]);
      expect((await g(sid, 'finish')).body).toMatchObject({ eligible: true, total: 3, correct: 2, score: 270 });
    });

    it('terminar a mitad (quit): cuenta solo lo respondido', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 2);
      await next(sid, 2); // pregunta emitida pero sin responder
      expect((await g(sid, 'finish')).body).toMatchObject({ total: 2, eligible: true });
    });
  });

  describe('POST /api/game – orden, idempotencia y carreras', () => {
    it('pedir de nuevo la misma pregunta devuelve la misma y NO reinicia su reloj', async () => {
      const { session_id: sid } = await open();
      const a = await next(sid, 0);
      elapse(5000);
      const b = await next(sid, 0);
      expect(b.body.entity_id).toBe(a.body.entity_id);
      expect(b.body.issued_at).toBe(a.body.issued_at);
    });

    it('no se puede saltar preguntas ni pedir una anterior', async () => {
      const { session_id: sid } = await open();
      expect((await next(sid, 3)).status).toBe(409);
      await playRound(sid, 2);
      expect((await next(sid, 0)).status).toBe(409);
      expect((await next(sid, 5)).body.done).toBe(true);
    });

    it('responder una pregunta aún no emitida → 409', async () => {
      const { session_id: sid } = await open();
      expect((await answer(sid, 0, MISS)).status).toBe(409);
    });

    it('responder dos veces devuelve lo mismo y guarda una sola fila', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(1500);
      const a = await answer(sid, 0, hit(q.body.entity_id));
      const b = await answer(sid, 0, MISS); // el segundo intento (otro clic) no cuenta
      expect(b.body).toEqual(a.body);
      expect(rows('SELECT * FROM game_answers WHERE session_id=?', sid)).toHaveLength(1);
    });

    it('dos respuestas simultáneas: gana la primera, una sola fila', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(1500);
      const [a, b] = await Promise.all([answer(sid, 0, hit(q.body.entity_id)), answer(sid, 0, hit(q.body.entity_id))]);
      expect(a.body).toEqual(b.body);
      expect(rows('SELECT * FROM game_answers WHERE session_id=?', sid)).toHaveLength(1);
    });

    it('dos "next" simultáneos emiten una sola pregunta', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 1);
      const [a, b] = await Promise.all([next(sid, 1), next(sid, 1)]);
      expect(a.body.entity_id).toBe(b.body.entity_id);
      expect(rows('SELECT issued_count c FROM game_sessions WHERE id=?', sid)[0].c).toBe(2);
    });

    it('compare-and-set: si otra petición gana la carrera, no se reinicia el reloj de la pregunta', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 1);
      const rivalTime = Date.now() - 777;
      const original = ctx.DB.prepare;
      let raced = false;
      ctx.DB.prepare = (sql: string) => {
        // Justo antes de nuestro UPDATE, "otra petición" emite la misma pregunta
        if (!raced && sql.startsWith('UPDATE game_sessions SET issued_count')) {
          raced = true;
          ctx.raw.prepare('UPDATE game_sessions SET issued_count = 2, issued_at = ? WHERE id = ?').run(rivalTime, sid);
        }
        return original(sql);
      };
      const r = await next(sid, 1);
      ctx.DB.prepare = original;
      expect(raced).toBe(true);
      expect(r.body.issued_at).toBe(rivalTime);
      expect(rows('SELECT issued_count c, issued_at t FROM game_sessions WHERE id=?', sid)[0]).toEqual({ c: 2, t: rivalTime });
    });

    it('tras terminar, "next" devuelve done y la sesión guardada rechaza más acciones', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 5);
      expect((await next(sid, 5)).body.done).toBe(true);
      await g(sid, 'finish');
      expect((await next(sid, 5)).body.done).toBe(true);
      expect((await save(sid)).status).toBe(201);
      expect((await next(sid, 0)).status).toBe(409);
    });

    it.each([
      ['coordenada no numérica', { lng: '5', lat: 5 }],
      ['NaN', { lng: null, lat: 5 }],
      ['latitud fuera de rango', { lng: 5, lat: 91 }],
      ['longitud fuera de rango', { lng: 181, lat: 5 }],
      ['sin coordenadas', {}],
    ])('clic inválido (%s) → 400 sin consumir la pregunta', async (_n, body) => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(1500);
      expect((await g(sid, 'answer', { index: 0, ...body })).status).toBe(400);
      expect((await answer(sid, 0, hit(q.body.entity_id))).status).toBe(200); // aún se puede responder
    });

    it('sesión inexistente, mal formada, acción desconocida', async () => {
      expect((await next(crypto.randomUUID(), 0)).status).toBe(404);
      expect((await next('nope', 0)).status).toBe(400);
      const { session_id: sid } = await open();
      expect((await g(sid, 'hack')).status).toBe(400);
      expect((await post(game, { session_id: sid, action: 'next', index: -1 })).status).toBe(400);
    });

    it('si cambian los datos del juego durante la partida → 409 (sin puntuar mal)', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      DATA.countries = DATA.countries.filter((e) => e.id !== q.body.entity_id); resetGameCaches();
      elapse(1500);
      const r = await answer(sid, 0, hit('countries-T0'));
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/actualizado/);
    });
  });

  describe('POST /api/game – tiempo (reloj del servidor)', () => {
    it('responder pasado el límite (15 s + 3 s de red) = tiempo agotado, aunque el clic fuera bueno', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(18_001);
      const r = await answer(sid, 0, hit(q.body.entity_id));
      expect(r.body).toMatchObject({ timed_out: true, correct: false, points: 0 });
      expect((await g(sid, 'finish')).body).toMatchObject({ eligible: false, timeouts: 1 });
    });

    it('justo dentro del margen (17,9 s) todavía cuenta', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(17_900);
      expect((await answer(sid, 0, hit(q.body.entity_id))).body).toMatchObject({ timed_out: false, correct: true });
    });

    it('el cliente declara tiempo agotado → se registra como tal', async () => {
      const { session_id: sid } = await open();
      await next(sid, 0);
      elapse(15_000);
      const r = await g(sid, 'answer', { index: 0, timed_out: true });
      expect(r.body).toMatchObject({ timed_out: true, points: 0, streak: 0 });
    });

    it('pedir la siguiente sin responder la anterior = tiempo agotado', async () => {
      const { session_id: sid } = await open();
      await next(sid, 0);
      elapse(2000);
      await next(sid, 1);
      const [row] = rows('SELECT timed_out t FROM game_answers WHERE session_id=? AND idx=0', sid);
      expect(row.t).toBe(1);
      await playRound(sid, 0);
      expect((await g(sid, 'finish')).body.eligible).toBe(false);
    });

    it('respuesta sospechosamente rápida (< 400 ms) hace la partida no apta', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(100);
      await answer(sid, 0, hit(q.body.entity_id));
      const fin = (await g(sid, 'finish')).body;
      expect(fin).toMatchObject({ eligible: false });
      expect(fin.reason).toMatch(/validar/);
    });

    it('450 ms es humano: la partida sigue apta', async () => {
      const { session_id: sid } = await open();
      const q = await next(sid, 0);
      elapse(450);
      await answer(sid, 0, hit(q.body.entity_id));
      expect((await g(sid, 'finish')).body.eligible).toBe(true);
    });
  });

  // ───────────────────────────── /api/scores ────────────────────────────
  describe('POST /api/scores', () => {
    it('guarda el recuento del servidor e ignora cualquier puntuación enviada por el cliente', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 5);
      await g(sid, 'finish');
      const r = await save(sid, { score: 999_999, correct: 5, total: 5, question_times_ms: [1, 1, 1, 1, 1], game_mode: 'distance', difficulty: 5 });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ ok: true, rank: 1, score: 725, username: 'Anónimo' });
      expect(rows('SELECT score, correct, total, game_mode m, difficulty d FROM scores')[0]).toMatchObject({ score: 725, correct: 5, total: 5, m: 'precise', d: 2 });
    });

    it('termina sola si se respondieron todas las preguntas (sin llamar a finish)', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 5);
      expect((await save(sid)).status).toBe(201);
    });

    it('partida sin terminar → 400; sin ninguna respuesta → 400', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 2);
      expect((await save(sid)).body.error).toMatch(/no ha terminado/);
      const { session_id: empty } = await open();
      await g(empty, 'finish');
      expect((await save(empty)).status).toBe(400);
    });

    it('partida abandonada a mitad pero cerrada con finish: se puede guardar lo jugado', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 3);
      await g(sid, 'finish');
      expect((await save(sid)).body).toMatchObject({ ok: true, score: 135 + 140 + 145 });
    });

    it('con un tiempo agotado no se puede guardar', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 2);
      const q = await next(sid, 2);
      elapse(20_000);
      await answer(sid, 2, hit(q.body.entity_id));
      await g(sid, 'finish');
      const r = await save(sid);
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/tiempo/);
    });

    it('no se puede guardar dos veces la misma partida (409)', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 5);
      expect((await save(sid)).status).toBe(201);
      expect((await save(sid)).status).toBe(409);
      expect(rows('SELECT COUNT(*) c FROM scores')[0].c).toBe(1);
    });

    it('sin session_id / inventada / caducada', async () => {
      expect((await save('x')).status).toBe(400);
      expect((await save(crypto.randomUUID())).body.error).toMatch(/no válida/);
      const { session_id: sid } = await open();
      await playRound(sid, 5);
      elapse(6 * 3600 * 1000 + 1000);
      expect((await save(sid)).body.error).toMatch(/caducad/);
    });

    it('una partida de Alice no sirve a Bob ni a un invitado (403)', async () => {
      const { session_id: sid } = await open(cfg, { auth: token('user_alice') });
      await playRound(sid, 5);
      expect((await save(sid, {}, { auth: token('user_bob') })).status).toBe(403);
      expect((await save(sid)).status).toBe(403);
    });

    it('Alice guarda con su nombre y su clerk_user_id; un invitado siempre es "Anónimo"', async () => {
      const auth = token('user_alice');
      const a = await open(cfg, { auth });
      await playRound(a.session_id, 5);
      expect((await save(a.session_id, { username: 'Alice' }, { auth })).body.username).toBe('Alice');
      expect(rows('SELECT clerk_user_id u FROM scores')[0].u).toBe('user_alice');

      const b = await open();
      await playRound(b.session_id, 5);
      const r = await save(b.session_id, { username: 'Alice', clerk_user_id: 'user_alice' });
      expect(r.body.username).toBe('Anónimo');
      expect(rows('SELECT clerk_user_id u FROM scores WHERE username=?', 'Anónimo')[0].u).toBeNull();
    });

    it('token caducado → 401', async () => {
      const { session_id: sid } = await open();
      await playRound(sid, 5);
      expect((await save(sid, {}, { auth: token('u', { exp: Math.floor(Date.now() / 1000) - 5 }) })).status).toBe(401);
    });

    describe('top 100', () => {
      const fill = (n: number, score: number) => {
        const ins = ctx.raw.prepare(`INSERT INTO scores (username,game_mode,difficulty,themes,score,correct,total) VALUES ('x','precise',2,'["countries"]',?,1,5)`);
        for (let i = 0; i < n; i++) ins.run(score);
      };
      it('lleno: un empate con el mínimo se rechaza y NO gasta la sesión', async () => {
        fill(100, 725);
        const { session_id: sid } = await open();
        await playRound(sid, 5);
        const r = await save(sid);
        expect(r.body).toMatchObject({ ok: false, rejected: true });
        expect(rows('SELECT used FROM game_sessions WHERE id=?', sid)[0].used).toBe(0);
      });
      it('lleno: superar el mínimo entra y expulsa al peor', async () => {
        fill(100, 700);
        const { session_id: sid } = await open();
        await playRound(sid, 5);
        const r = await save(sid);
        expect(r.status).toBe(201);
        expect(r.body.rank).toBe(1);
        expect(rows('SELECT COUNT(*) c FROM scores')[0].c).toBe(100);
      });
    });
  });

  describe('verificación de iss / azp (opcional)', () => {
    const strict = { CLERK_ISSUER: 'https://x.clerk.accounts.dev/', CLERK_AUTHORIZED_PARTIES: ORIGIN };
    it('acepta emisor y origen correctos (ignora la barra final)', async () => {
      expect((await post(plays, cfg, { auth: token('u'), env: strict })).status).toBe(200);
    });
    it('rechaza otro emisor', async () => {
      expect((await post(plays, cfg, { auth: token('u', { iss: 'https://evil.example' }), env: strict })).status).toBe(401);
    });
    it('rechaza un azp no autorizado', async () => {
      expect((await post(plays, cfg, { auth: token('u', { azp: 'https://evil.example' }), env: strict })).status).toBe(401);
    });
    it('sin variables configuradas no exige nada', async () => {
      expect((await post(plays, cfg, { auth: token('u', { iss: 'https://otro', azp: 'https://otro' }) })).status).toBe(200);
    });
  });
});

describe('pickQuestionIds', () => {
  const manifest = { v: 't', themes: { a: Array.from({ length: 600 }, (_, i) => `a-${i}`), b: ['b-0', 'b-1'] } };
  it('modo infinito: tope de 500 preguntas', () => {
    expect(pickQuestionIds(manifest, ['a'], 0)).toHaveLength(500);
  });
  it('ids únicos, solo de las temáticas pedidas y orden no determinista', () => {
    const x = pickQuestionIds(manifest, ['b', 'a'], 20);
    expect(new Set(x).size).toBe(20);
    expect(pickQuestionIds(manifest, ['b'], 5).sort()).toEqual(['b-0', 'b-1']);
    expect(pickQuestionIds(manifest, ['a'], 20)).not.toEqual(pickQuestionIds(manifest, ['a'], 20));
  });
  it('temática desconocida → conjunto vacío', () => {
    expect(pickQuestionIds(manifest, ['zzz'], 5)).toEqual([]);
  });
});
