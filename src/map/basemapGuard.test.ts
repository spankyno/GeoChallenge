import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE_STYLE, FALLBACK_ID, PRIMARY_ID, attachBasemapGuard } from './basemapGuard';

/** Mapa falso con la parte mínima de la API de MapLibre que usa el guardián */
class FakeMap {
  handlers = new Map<string, Set<(e: unknown) => void>>();
  sources = new Set<string>([PRIMARY_ID]);
  layers = ['ocean-background', PRIMARY_ID];
  failAddSource = false;

  on(ev: string, fn: (e: unknown) => void) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, new Set());
    this.handlers.get(ev)!.add(fn);
  }
  off(ev: string, fn: (e: unknown) => void) {
    this.handlers.get(ev)?.delete(fn);
  }
  emit(ev: string, payload: unknown) {
    this.handlers.get(ev)?.forEach((fn) => fn(payload));
  }
  listeners(ev: string) {
    return this.handlers.get(ev)?.size ?? 0;
  }
  getSource(id: string) {
    return this.sources.has(id) ? {} : undefined;
  }
  getLayer(id: string) {
    return this.layers.includes(id) ? {} : undefined;
  }
  addSource(id: string) {
    if (this.failAddSource) throw new Error('Style is not done loading');
    this.sources.add(id);
  }
  addLayer(layer: { id: string }, before?: string) {
    const i = before ? this.layers.indexOf(before) : -1;
    if (i >= 0) this.layers.splice(i, 0, layer.id);
    else this.layers.push(layer.id);
  }
  removeLayer(id: string) {
    this.layers = this.layers.filter((l) => l !== id);
  }
  removeSource(id: string) {
    this.sources.delete(id);
  }
}

const tileError = (sourceId: string) => ({ sourceId, error: new TypeError('Failed to fetch') });
const fail = (map: FakeMap, sourceId: string, n: number) => {
  for (let i = 0; i < n; i++) map.emit('error', tileError(sourceId));
};
const setup = (opts?: { maxFailures?: number }) => {
  const map = new FakeMap();
  const onStatus = vi.fn();
  const detach = attachBasemapGuard(map as never, onStatus, opts);
  return { map, onStatus, detach };
};

describe('BASE_STYLE', () => {
  it('tiene fondo de color por debajo del mapa base (siempre hay algo que ver)', () => {
    expect(BASE_STYLE.layers[0]).toMatchObject({ id: 'ocean-background', type: 'background' });
    expect(BASE_STYLE.layers[1]).toMatchObject({ id: PRIMARY_ID, type: 'raster' });
  });
});

describe('attachBasemapGuard', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('tolera fallos puntuales: por debajo del umbral no cambia de mapa', () => {
    const { map, onStatus } = setup();
    fail(map, PRIMARY_ID, 3);
    expect(onStatus).not.toHaveBeenCalled();
    expect(map.layers).toContain(PRIMARY_ID);
  });

  it('cambia al respaldo tras 4 errores seguidos del mapa base principal', () => {
    const { map, onStatus } = setup();
    fail(map, PRIMARY_ID, 4);
    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith('fallback');
    expect(map.layers).not.toContain(PRIMARY_ID);
    expect(map.sources.has(PRIMARY_ID)).toBe(false); // se detienen los reintentos
    expect(map.sources.has(FALLBACK_ID)).toBe(true);
    expect(map.layers).toContain('ocean-background');
  });

  it('el respaldo queda por debajo de las capas de juego', () => {
    const { map } = setup();
    map.layers.push('country-outlines-fill', 'entities-fill', 'highlight-fill');
    fail(map, PRIMARY_ID, 4);
    expect(map.layers.indexOf(FALLBACK_ID)).toBeLessThan(map.layers.indexOf('country-outlines-fill'));
    expect(map.layers.indexOf(FALLBACK_ID)).toBeGreaterThan(map.layers.indexOf('ocean-background'));
  });

  it('si ya cargó alguna tesela, los errores posteriores no provocan el cambio', () => {
    const { map, onStatus } = setup();
    map.emit('sourcedata', { sourceId: PRIMARY_ID, tile: { state: 'loaded' } });
    fail(map, PRIMARY_ID, 20);
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('una tesela aún cargando no cuenta como éxito', () => {
    const { map, onStatus } = setup();
    map.emit('sourcedata', { sourceId: PRIMARY_ID, tile: { state: 'loading' } });
    fail(map, PRIMARY_ID, 4);
    expect(onStatus).toHaveBeenCalledWith('fallback');
  });

  it('ignora errores de otras fuentes (GeoJSON de juego, etc.)', () => {
    const { map, onStatus } = setup();
    fail(map, 'entities', 10);
    fail(map, undefined as never, 10);
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('si el respaldo tampoco carga, queda "sin mapa" una sola vez', () => {
    const { map, onStatus } = setup();
    fail(map, PRIMARY_ID, 4);
    fail(map, FALLBACK_ID, 10);
    expect(onStatus.mock.calls.map((c) => c[0])).toEqual(['fallback', 'none']);
  });

  it('el contador se reinicia al pasar al respaldo (no hereda los fallos del principal)', () => {
    const { map, onStatus } = setup();
    fail(map, PRIMARY_ID, 4);
    fail(map, FALLBACK_ID, 3);
    expect(onStatus).toHaveBeenCalledTimes(1);
  });

  it('si no se puede añadir el respaldo, informa "none" sin lanzar', () => {
    const { map, onStatus } = setup();
    map.failAddSource = true;
    expect(() => fail(map, PRIMARY_ID, 4)).not.toThrow();
    expect(onStatus).toHaveBeenCalledWith('none');
  });

  it('respeta maxFailures personalizado', () => {
    const { map, onStatus } = setup({ maxFailures: 2 });
    fail(map, PRIMARY_ID, 2);
    expect(onStatus).toHaveBeenCalledWith('fallback');
  });

  it('detach() quita los listeners', () => {
    const { map, onStatus, detach } = setup();
    expect(map.listeners('error')).toBe(1);
    detach();
    expect(map.listeners('error')).toBe(0);
    expect(map.listeners('sourcedata')).toBe(0);
    fail(map, PRIMARY_ID, 10);
    expect(onStatus).not.toHaveBeenCalled();
  });
});
