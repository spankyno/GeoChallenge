import type { Polygon } from 'geojson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeoEntity } from '../types/geo';
import { clearLoaderCache, disambiguateProvinces, loadEntitiesForThemes } from './loader';

const poly: Polygon = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
const prov = (id: string, name: string, parentName: string | undefined, rawName?: string): GeoEntity => ({
  id, name, parentName, theme: 'provinces', geometry: poly, rawProperties: rawName ? { name: rawName } : {},
});

describe('disambiguateProvinces', () => {
  it('deja intactas las provincias con etiqueta única', () => {
    const list = [prov('1', 'Norte', 'Francia'), prov('2', 'Norte', 'Zambia'), prov('3', 'Central', 'Francia')];
    expect(disambiguateProvinces(list)).toEqual(list);
  });

  it('mismo nombre y país, pero `name` original distinto → usa el original', () => {
    const out = disambiguateProvinces([
      prov('1', 'Kiev', 'Ucrania', 'Kiev'),
      prov('2', 'Kiev', 'Ucrania', 'Kiev City'),
    ]);
    expect(out.map((e) => e.name)).toEqual(['Kiev', 'Kiev City']);
  });

  it('idénticas incluso con el nombre original → se excluyen todas las del grupo', () => {
    const out = disambiguateProvinces([
      prov('1', 'Maputo', 'Mozambique', 'Maputo'),
      prov('2', 'Maputo', 'Mozambique', 'Maputo'),
      prov('3', 'Gaza', 'Mozambique', 'Gaza'),
    ]);
    expect(out.map((e) => e.id)).toEqual(['3']);
  });

  it('sin `name` original utilizable → se excluyen (no hay respuesta única)', () => {
    expect(disambiguateProvinces([prov('1', 'X', 'Y'), prov('2', 'X', 'Y')])).toEqual([]);
  });

  it('compara sin distinguir mayúsculas y conserva el orden', () => {
    const out = disambiguateProvinces([
      prov('a', 'Zeta', 'P'), prov('b', 'ALTAI', 'R', 'Gorno-Altay'), prov('c', 'Altai', 'R', 'Altay'), prov('d', 'Beta', 'P'),
    ]);
    expect(out.map((e) => e.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

// ── Carga con fetch simulado ──────────────────────────────────────────────
const feature = (properties: Record<string, unknown>) => ({ type: 'Feature', properties, geometry: poly });
const geojson = (...features: unknown[]) => ({ type: 'FeatureCollection', features });
const COUNTRIES = geojson(feature({ NAME: 'Testland', NAME_ES: 'Testlandia', ISO_A2: 'TL', ADM0_A3: 'TST' }));
const PROVINCES = geojson(
  feature({ name: 'Central', name_es: 'Central', adm1_code: 'TST-1', adm0_a3: 'TST', admin: 'Testland' }),
);
const okJson = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

describe('loadEntitiesForThemes', () => {
  beforeEach(() => {
    clearLoaderCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('descarga cada archivo una sola vez (caché en memoria)', async () => {
    const fetchMock = vi.fn(() => okJson(COUNTRIES));
    vi.stubGlobal('fetch', fetchMock);
    const a = await loadEntitiesForThemes(['countries']);
    const b = await loadEntitiesForThemes(['countries']);
    expect(a[0].name).toBe('Testlandia');
    expect(b).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('no cachea los fallos: un reintento posterior vuelve a pedir el archivo', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve(new Response('', { status: 500 })))
      .mockImplementation(() => okJson(COUNTRIES));
    vi.stubGlobal('fetch', fetchMock);
    const first = await loadEntitiesForThemes(['countries']); // cae a mocks
    expect(first.length).toBeGreaterThan(0);
    expect(first.some((e) => e.name === 'Testlandia')).toBe(false);
    const second = await loadEntitiesForThemes(['countries']);
    expect(second.some((e) => e.name === 'Testlandia')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('lanza las descargas de varias temáticas en paralelo', async () => {
    const started: string[] = [];
    const resolvers: Array<() => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        started.push(url);
        return new Promise<Response>((resolve) =>
          resolvers.push(() => resolve(new Response(JSON.stringify(COUNTRIES), { status: 200 }))),
        );
      }),
    );
    const pending = loadEntitiesForThemes(['countries', 'capitals', 'rivers']);
    await Promise.resolve();
    await Promise.resolve();
    // las tres peticiones salen antes de que ninguna haya terminado
    expect(started).toHaveLength(3);
    resolvers.forEach((r) => r());
    await pending;
  });

  it('añade el país (en español) a cada provincia', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => okJson(url.includes('admin_1') ? PROVINCES : COUNTRIES)),
    );
    const out = await loadEntitiesForThemes(['provinces']);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: 'Central', parentName: 'Testlandia' });
  });

  it('si no carga el archivo de países, usa el nombre en inglés de la propia provincia', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.includes('admin_1') ? okJson(PROVINCES) : Promise.resolve(new Response('', { status: 404 })),
      ),
    );
    const out = await loadEntitiesForThemes(['provinces']);
    expect(out[0].parentName).toBe('Testland');
  });

  it('mezcla varias temáticas sin ids duplicados', async () => {
    vi.stubGlobal('fetch', vi.fn(() => okJson(COUNTRIES)));
    const out = await loadEntitiesForThemes(['countries', 'countries']);
    expect(new Set(out.map((e) => e.id)).size).toBe(out.length);
  });
});
