/**
 * Pruebas de extremo a extremo de /api/plays y /api/scores contra una base SQLite real
 * (todas las migraciones aplicadas) y JWT RS256 firmados. Requiere Node ≥ 22 (node:sqlite);
 * en versiones anteriores se omiten.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as plays from './plays';
import * as scores from './scores';

const sqlite = await import('node:sqlite').catch(() => null);

const migrationsDir = path.resolve(process.cwd(), 'migrations');
const ORIGIN = 'https://geochallenge.pages.dev';

// ── D1 simulado sobre node:sqlite ────────────────────────────────────────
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
  return {
    raw: db,
    DB: { prepare: (s: string) => wrap(s), batch: async (stmts: any[]) => stmts.map((s) => s._exec()) },
  };
}

// ── JWT RS256 ─────────────────────────────────────────────────────────────
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const b64u = (b: string | Buffer) => Buffer.from(b).toString('base64url');
function token(sub: string, extra: Record<string, unknown> = {}) {
  const h = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify({
    sub, exp: Math.floor(Date.now() / 1000) + 60,
    iss: 'https://x.clerk.accounts.dev', azp: ORIGIN, ...extra,
  }));
  return `${h}.${p}.${b64u(crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey))}`;
}

// ── Utilidades de petición ────────────────────────────────────────────────
let ctx: ReturnType<typeof makeDb>;
let ipCounter = 0;
const nextIp = () => `10.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}.1`;

async function call(mod: any, body: unknown, opts: { ip?: string; auth?: string; env?: Record<string, unknown> } = {}) {
  const request = new Request(`${ORIGIN}/api/x`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'CF-Connecting-IP': opts.ip ?? nextIp(),
      ...(opts.auth ? { Authorization: `Bearer ${opts.auth}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const res = await mod.onRequestPost({ request, env: { DB: ctx.DB, CLERK_JWT_PUBLIC_KEY: PEM, ...opts.env } });
  return { status: res.status as number, body: (await res.json()) as any };
}

const cfg = { game_mode: 'precise', difficulty: 2, themes: ['countries'], question_count: 5 };
const good = (sid: string, extra: Record<string, unknown> = {}) => ({
  session_id: sid, score: 100, correct: 1, total: 5, hints_used: 0,
  question_times_ms: [900, 900, 900, 900, 900], ...extra,
});
const open = async (config: object = cfg, opts: Parameters<typeof call>[2] = {}) => {
  const r = await call(plays, config, opts);
  expect(r.status).toBe(200);
  return r.body.session_id as string;
};
const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe.skipIf(!sqlite)('API de partidas y ranking', () => {
  beforeAll(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = makeDb();
  });
  afterEach(() => vi.useRealTimers());

  describe('POST /api/plays', () => {
    it('invitado: abre una partida y devuelve session_id + cupo restante', async () => {
      const r = await call(plays, cfg);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ allowed: true, remaining: 4 });
      expect(r.body.session_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('invitado: la 6.ª partida del día desde la misma IP recibe 429', async () => {
      const ip = '9.9.9.9';
      let last: Awaited<ReturnType<typeof call>> | undefined;
      for (let i = 0; i < 6; i++) last = await call(plays, cfg, { ip });
      expect(last!.status).toBe(429);
      expect(last!.body.error).toMatch(/Límite diario/);
    });

    it('usuario con cuenta: sin límite diario', async () => {
      const auth = token('user_a');
      let last: Awaited<ReturnType<typeof call>> | undefined;
      for (let i = 0; i < 8; i++) last = await call(plays, cfg, { ip: '8.8.8.8', auth });
      expect(last!.status).toBe(200);
      expect(last!.body.remaining).toBeUndefined();
    });

    it.each([
      ['temática desconocida', { ...cfg, themes: ['hack'] }, /Temáticas/],
      ['sin temáticas', { ...cfg, themes: [] }, /Temáticas/],
      ['modo inválido', { ...cfg, game_mode: 'x' }, /Modo/],
      ['dificultad fuera de rango', { ...cfg, difficulty: 9 }, /Dificultad/],
      ['preguntas fuera de rango', { ...cfg, question_count: 101 }, /preguntas/],
    ])('configuración inválida (%s) → 400 y no consume cupo', async (_n, body, msg) => {
      const ip = '7.7.7.7';
      const r = await call(plays, body, { ip });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(msg);
      expect((await call(plays, cfg, { ip })).body.remaining).toBe(4);
    });

    it('token de Clerk inválido → 401', async () => {
      const r = await call(plays, cfg, { auth: token('u').slice(0, -4) + 'AAAA' });
      expect(r.status).toBe(401);
    });

    it('rechaza peticiones de otro origen', async () => {
      const request = new Request(`${ORIGIN}/api/plays`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: 'https://evil.example', 'CF-Connecting-IP': '1.2.3.4' },
        body: JSON.stringify(cfg),
      });
      const res = await plays.onRequestPost({ request, env: { DB: ctx.DB } } as any);
      expect(res.status).toBe(403);
    });
  });

  describe('POST /api/scores – sesión y tiempos', () => {
    it('flujo válido: guarda y devuelve posición', async () => {
      const sid = await open();
      elapse(2000);
      const r = await call(scores, good(sid));
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ ok: true, inTop100: true, rank: 1, username: 'Anónimo' });
    });

    it('no se puede reenviar la misma sesión (409)', async () => {
      const sid = await open();
      elapse(2000);
      expect((await call(scores, good(sid))).status).toBe(201);
      const again = await call(scores, good(sid));
      expect(again.status).toBe(409);
      expect(ctx.raw.prepare('SELECT COUNT(*) c FROM scores').get()).toEqual({ c: 1 });
    });

    it('sin session_id o con uno inventado → 400', async () => {
      expect((await call(scores, { ...good('x'), session_id: undefined })).status).toBe(400);
      expect((await call(scores, good(crypto.randomUUID()))).body.error).toMatch(/no válida/);
    });

    it('sesión caducada (> 6 h) → 400', async () => {
      const sid = await open();
      elapse(6 * 3600 * 1000 + 1000);
      const r = await call(scores, good(sid, { question_times_ms: [900, 900, 900, 900, 900] }));
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/caducado/);
    });

    it('tiempos que suman más que el tiempo real transcurrido → 400', async () => {
      const sid = await open();
      const r = await call(scores, good(sid, { question_times_ms: [15000, 15000, 15000, 15000, 15000] }));
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/incoherentes/);
    });

    it('pregunta con tiempo agotado (null) → 400', async () => {
      const sid = await open();
      elapse(5000);
      const r = await call(scores, good(sid, { question_times_ms: [900, null, 900, 900, 900] }));
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/se agotó/);
    });

    it.each([
      ['demasiado rápido (100 ms)', [100, 900, 900, 900, 900]],
      ['más de 16,5 s', [17000, 900, 900, 900, 900]],
      ['no entero', [900.5, 900, 900, 900, 900]],
    ])('tiempo %s → 400', async (_n, times) => {
      const sid = await open();
      elapse(30000);
      expect((await call(scores, good(sid, { question_times_ms: times }))).status).toBe(400);
    });

    it('nº de tiempos distinto de `total` → 400', async () => {
      const sid = await open();
      elapse(5000);
      expect((await call(scores, good(sid, { question_times_ms: [900, 900] }))).status).toBe(400);
    });

    it('total mayor que las preguntas de la sesión → 400', async () => {
      const sid = await open();
      elapse(10000);
      const r = await call(scores, good(sid, { total: 6, question_times_ms: Array(6).fill(900) }));
      expect(r.status).toBe(400);
    });

    it('modo infinito: acepta hasta 500 preguntas y rechaza 501', async () => {
      const over = await open({ ...cfg, question_count: 0 });
      const ok = await open({ ...cfg, question_count: 0 });
      elapse(500 * 900 + 5000);
      const r501 = await call(scores, good(over, { total: 501, question_times_ms: Array(501).fill(900) }));
      expect(r501.status).toBe(400);
      expect(r501.body.error).toMatch(/preguntas/);
      const r500 = await call(scores, good(ok, { total: 500, question_times_ms: Array(500).fill(900) }));
      expect(r500.status).toBe(201);
    });
  });

  describe('POST /api/scores – cotas de puntuación', () => {
    it('precise dif. 2: máximo 1 × (100+30+50) = 180', async () => {
      const s1 = await open(); const s2 = await open();
      elapse(2000);
      expect((await call(scores, good(s1, { score: 181 }))).body.error).toMatch(/coherente/);
      expect((await call(scores, good(s2, { score: 180 }))).status).toBe(201);
    });

    it('distance dif. 5: máximo 5 × 200 = 1000, con independencia de los aciertos', async () => {
      const c = { ...cfg, game_mode: 'distance', difficulty: 5 };
      const s1 = await open(c); const s2 = await open(c);
      elapse(2000);
      expect((await call(scores, good(s1, { score: 1001, correct: 0 }))).status).toBe(400);
      expect((await call(scores, good(s2, { score: 1000, correct: 0 }))).status).toBe(201);
    });

    it('el modo y la dificultad salen de la sesión, no del cuerpo', async () => {
      const sid = await open(); // precise, dif. 2 → máx. 180
      elapse(2000);
      const r = await call(scores, good(sid, { score: 900, game_mode: 'distance', difficulty: 5 }));
      expect(r.status).toBe(400);
    });

    it('aciertos > total o puntuación negativa → 400', async () => {
      const sid = await open();
      elapse(2000);
      expect((await call(scores, good(sid, { correct: 6 }))).status).toBe(400);
      expect((await call(scores, good(sid, { score: -1 }))).status).toBe(400);
    });
  });

  describe('POST /api/scores – identidad', () => {
    it('una sesión de Alice no sirve para Bob ni para un invitado (403)', async () => {
      const sid = await open(cfg, { auth: token('user_alice') });
      elapse(2000);
      expect((await call(scores, good(sid), { auth: token('user_bob') })).status).toBe(403);
      expect((await call(scores, good(sid))).status).toBe(403);
    });

    it('Alice guarda con su nombre y queda su clerk_user_id', async () => {
      const auth = token('user_alice');
      const sid = await open(cfg, { auth });
      elapse(2000);
      const r = await call(scores, good(sid, { username: 'Alice' }), { auth });
      expect(r.status).toBe(201);
      expect(r.body.username).toBe('Alice');
      expect(ctx.raw.prepare('SELECT clerk_user_id u FROM scores').get()).toEqual({ u: 'user_alice' });
    });

    it('un invitado no puede hacerse pasar por usuario con el nombre del cuerpo', async () => {
      const sid = await open();
      elapse(2000);
      const r = await call(scores, good(sid, { username: 'Alice', clerk_user_id: 'user_alice' }));
      expect(r.body.username).toBe('Anónimo');
      expect(ctx.raw.prepare('SELECT clerk_user_id u FROM scores').get()).toEqual({ u: null });
    });

    it('token caducado → 401', async () => {
      const sid = await open();
      elapse(2000);
      const r = await call(scores, good(sid), { auth: token('u', { exp: Math.floor(Date.now() / 1000) - 5 }) });
      expect(r.status).toBe(401);
    });
  });

  describe('verificación de iss / azp (opcional)', () => {
    const strict = { CLERK_ISSUER: 'https://x.clerk.accounts.dev/', CLERK_AUTHORIZED_PARTIES: ORIGIN };
    it('acepta emisor y origen correctos (ignora la barra final del emisor)', async () => {
      expect((await call(plays, cfg, { auth: token('u'), env: strict })).status).toBe(200);
    });
    it('rechaza otro emisor', async () => {
      expect((await call(plays, cfg, { auth: token('u', { iss: 'https://evil.example' }), env: strict })).status).toBe(401);
    });
    it('rechaza un azp no autorizado', async () => {
      expect((await call(plays, cfg, { auth: token('u', { azp: 'https://evil.example' }), env: strict })).status).toBe(401);
    });
    it('sin variables configuradas no exige nada (compatibilidad)', async () => {
      const r = await call(plays, cfg, { auth: token('u', { iss: 'https://otro', azp: 'https://otro' }) });
      expect(r.status).toBe(200);
    });
  });

  describe('top 100', () => {
    const fill = (n: number, score: number) => {
      const ins = ctx.raw.prepare(
        `INSERT INTO scores (username,game_mode,difficulty,themes,score,correct,total) VALUES ('x','precise',2,'["countries"]',?,1,5)`,
      );
      for (let i = 0; i < n; i++) ins.run(score);
    };

    it('lleno: un empate con el mínimo se rechaza y NO gasta la sesión', async () => {
      fill(100, 100);
      const sid = await open();
      elapse(2000);
      const r = await call(scores, good(sid, { score: 100 }));
      expect(r.body).toMatchObject({ ok: false, rejected: true });
      expect(ctx.raw.prepare('SELECT used FROM game_sessions WHERE id = ?').get(sid)).toEqual({ used: 0 });
    });

    it('lleno: superar el mínimo entra y expulsa al peor', async () => {
      fill(100, 100);
      const sid = await open();
      elapse(2000);
      const r = await call(scores, good(sid, { score: 170 }));
      expect(r.status).toBe(201);
      expect(r.body.rank).toBe(1);
      expect(ctx.raw.prepare('SELECT COUNT(*) c FROM scores').get()).toEqual({ c: 100 });
    });
  });
});
