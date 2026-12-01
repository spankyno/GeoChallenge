import type { Polygon } from 'geojson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeoEntity } from '../types/geo';
import { SessionError, createLocalSession, createServerSession } from './session';

const poly: Polygon = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
const ent = (id: string, name = id): GeoEntity => ({ id, name, theme: 'countries', geometry: poly });
const entities = [ent('countries-A', 'Alfa'), ent('countries-B', 'Beta'), ent('countries-C', 'Gamma')];

type Call = { action: string; body: Record<string, unknown> };
/** fetch simulado de /api/game: `handler` decide la respuesta de cada llamada */
function stubApi(handler: (c: Call, n: number) => { status?: number; body?: unknown } | 'network') {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const call = { action: body.action as string, body };
    calls.push(call);
    const r = handler(call, calls.length);
    if (r === 'network') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }));
  return calls;
}
const make = (over: object = {}) =>
  createServerSession({ sessionId: 'sid', total: 3, entities, retryDelaysMs: [0, 0], ...over });

describe('createServerSession', () => {
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('nextQuestion: traduce el id del servidor a la entidad local y construye el enunciado', async () => {
    stubApi(() => ({ body: { done: false, index: 0, entity_id: 'countries-B' } }));
    const q = await make().nextQuestion(0);
    expect(q?.entity.name).toBe('Beta');
    expect(q?.prompt).toContain('Beta');
  });

  it('nextQuestion devuelve null cuando el servidor dice done', async () => {
    stubApi(() => ({ body: { done: true } }));
    expect(await make().nextQuestion(3)).toBeNull();
  });

  it('un id que el cliente no conoce lanza un error claro (datos desactualizados)', async () => {
    stubApi(() => ({ body: { done: false, entity_id: 'countries-ZZZ' } }));
    await expect(make().nextQuestion(0)).rejects.toThrow(/no coinciden/);
  });

  it('las respuestas viajan en orden y ANTES de pedir la siguiente pregunta', async () => {
    const calls = stubApi((c) => (c.action === 'next' ? { body: { done: false, entity_id: 'countries-A' } } : { body: {} }));
    const s = make();
    s.reportAnswer(0, 10.5, 20.25);
    s.reportAnswer(1, 1, 2);
    s.reportTimeout(2);
    await s.nextQuestion(3);
    expect(calls.map((c) => c.action)).toEqual(['answer', 'answer', 'answer', 'next']);
    expect(calls[0].body).toMatchObject({ index: 0, lng: 10.5, lat: 20.25 });
    expect(calls[2].body).toMatchObject({ index: 2, timed_out: true });
  });

  it('solo se envían coordenadas: nada de puntuación ni tiempos del cliente', async () => {
    const calls = stubApi(() => ({ body: {} }));
    const s = make();
    s.reportAnswer(0, 1, 2);
    await s.finish();
    expect(Object.keys(calls[0].body).sort()).toEqual(['action', 'index', 'lat', 'lng', 'session_id']);
  });

  it('reintenta fallos de red y 5xx, y sigue verificada si se recupera', async () => {
    const calls = stubApi((c, n) => (n === 1 ? 'network' : n === 2 ? { status: 503, body: { error: 'x' } } : { body: {} }));
    const s = make();
    s.reportAnswer(0, 1, 2);
    await s.finish();
    expect(calls.filter((c) => c.action === 'answer')).toHaveLength(3);
    expect(s.isVerified()).toBe(true);
  });

  it('si la respuesta no llega tras los reintentos, la partida deja de estar verificada', async () => {
    stubApi((c) => (c.action === 'answer' ? 'network' : { body: {} }));
    const s = make();
    s.reportAnswer(0, 1, 2);
    await s.finish();
    expect(s.isVerified()).toBe(false);
  });

  it('un 4xx (conflicto) no se reintenta y desverifica', async () => {
    const calls = stubApi(() => ({ status: 409, body: { error: 'Pregunta fuera de orden' } }));
    const s = make();
    s.reportAnswer(0, 1, 2);
    await s.finish();
    expect(calls.filter((c) => c.action === 'answer')).toHaveLength(1);
    expect(s.isVerified()).toBe(false);
  });

  it('nextQuestion lanza SessionError reintentable si no hay red, y se recupera al reintentar', async () => {
    let up = false;
    stubApi(() => (up ? { body: { done: false, entity_id: 'countries-C' } } : 'network'));
    const s = make();
    const err = await s.nextQuestion(1).catch((e) => e);
    expect(err).toBeInstanceOf(SessionError);
    expect(err.network).toBe(true);
    up = true;
    expect((await s.nextQuestion(1))?.entity.id).toBe('countries-C');
  });

  it('finish: una sola llamada aunque se invoque varias veces; si falla, se puede reintentar', async () => {
    let fail = true;
    const calls = stubApi((c) => (c.action === 'finish' && fail ? { status: 500 } : { body: {} }));
    const s = make({ retryDelaysMs: [] });
    expect(await s.finish()).toBe(false);
    fail = false;
    const [a, b] = await Promise.all([s.finish(), s.finish()]);
    expect([a, b]).toEqual([true, true]);
    expect(calls.filter((c) => c.action === 'finish')).toHaveLength(2); // 1 fallida + 1 con éxito
  });

  it('un fallo al cerrar la partida no la marca como no verificada (solo las respuestas cuentan)', async () => {
    stubApi((c) => (c.action === 'finish' ? { status: 500 } : { body: {} }));
    const s = make({ retryDelaysMs: [] });
    await s.finish();
    expect(s.isVerified()).toBe(true);
  });
});

describe('createLocalSession (solo desarrollo)', () => {
  const pool = Array.from({ length: 8 }, (_, i) => ent(`countries-${i}`));
  const cfg = (n: number) => ({ themes: ['countries' as const], difficulty: 2 as const, questionCount: n, scoreMode: 'precise' as const });

  it('no tiene sesión de servidor ni ranking', async () => {
    const s = createLocalSession(pool, cfg(3));
    expect([s.kind, s.sessionId, s.isVerified()]).toEqual(['local', null, false]);
    expect(await s.finish()).toBe(false);
  });

  it('ronda fija: entrega `total` preguntas distintas y luego null', async () => {
    const s = createLocalSession(pool, cfg(3));
    expect(s.total).toBe(3);
    const ids = [(await s.nextQuestion(0))!, (await s.nextQuestion(1))!, (await s.nextQuestion(2))!].map((q) => q.entity.id);
    expect(new Set(ids).size).toBe(3);
    expect(await s.nextQuestion(3)).toBeNull();
  });

  it('modo infinito: total 0 y siempre hay más preguntas', async () => {
    const s = createLocalSession(pool, cfg(0));
    expect(s.total).toBe(0);
    expect(await s.nextQuestion(20)).not.toBeNull();
  });
});
