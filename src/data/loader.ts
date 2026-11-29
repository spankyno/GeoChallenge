/**
 * Cargador centralizado de datos geográficos.
 * Los archivos viven en public/data/ (servidos estáticamente por Vite).
 * Fácil de ampliar: añade la ruta en THEME_FILES y el mapping en adapter.ts.
 */

import type { ThemeId, GeoEntity } from '../types/geo';
import { loadThemeData, mergeEntities } from './adapter';
import { getMockEntities } from './mockData';

/** Rutas relativas a public/ de los GeoJSON de Natural Earth 50m */
export const THEME_FILES: Partial<Record<ThemeId, string[]>> = {
  countries: ['/data/ne_50m_admin_0_countries.geojson'],
  capitals: ['/data/ne_50m_populated_places.geojson'],
  rivers: ['/data/ne_50m_rivers_lake_centerlines.geojson'],
  // 10m: cobertura mundial (50m solo tenía ~9 países)
  provinces: ['/data/ne_10m_admin_1_states_provinces.geojson'],
  // Polígonos (desiertos, islas, mesetas…) + montañas (puntos de elevación)
  geo_features: [
    '/data/ne_50m_geography_regions_polys.geojson',
    '/data/ne_50m_geography_regions_elevation_points.geojson',
  ],
};

/** Caché en memoria: "Jugar otra vez" o cambiar de temática no vuelve a descargar ni parsear. */
const fileCache = new Map<string, Promise<GeoEntity[]>>();

function loadFileCached(theme: ThemeId, url: string): Promise<GeoEntity[]> {
  const key = `${theme}|${url}`;
  let promise = fileCache.get(key);
  if (!promise) {
    promise = loadThemeData(theme, url);
    fileCache.set(key, promise);
    // Los fallos no se cachean: un reintento posterior vuelve a pedirlo
    promise.catch(() => fileCache.delete(key));
  }
  return promise;
}

/** Solo para tests */
export function clearLoaderCache(): void {
  fileCache.clear();
}

/**
 * Añade `parentName` (país en español) a cada provincia para desambiguar homónimos.
 * Si el archivo de países no carga, usa el nombre en inglés que traen los propios datos.
 */
async function attachCountryNames(provinces: GeoEntity[]): Promise<GeoEntity[]> {
  const byA3 = new Map<string, string>();
  try {
    const countries = await loadFileCached('countries', THEME_FILES.countries![0]);
    for (const c of countries) {
      const a3 = c.rawProperties?.ADM0_A3 ?? c.rawProperties?.ISO_A3;
      if (a3) byA3.set(String(a3), c.name);
    }
  } catch (err) {
    console.warn('[GeoChallenge] No se pudieron cargar los países para nombrar provincias:', err);
  }
  return provinces.map((p) => {
    const raw = p.rawProperties ?? {};
    const a3 = String(raw.adm0_a3 ?? '');
    const fallback = raw.admin ? String(raw.admin) : undefined;
    return { ...p, parentName: byA3.get(a3) ?? fallback };
  });
}

/**
 * Resuelve provincias que, tras añadir el país, siguen con el mismo nombre
 * (p. ej. "Kiev" ciudad y región, o 4 polígonos de Madagascar llamados "Antananarivo"
 * porque `name_es` de Natural Earth apunta a la región mayor).
 *  - Si el nombre original (`name`) las distingue → se usa ese.
 *  - Si siguen idénticas (Maputo, Taskent…) → se excluyen: no hay respuesta única justa.
 */
export function disambiguateProvinces(provinces: GeoEntity[]): GeoEntity[] {
  const groups = new Map<string, GeoEntity[]>();
  for (const p of provinces) {
    const key = `${p.name.toLowerCase()}|${(p.parentName ?? '').toLowerCase()}`;
    const list = groups.get(key);
    if (list) list.push(p);
    else groups.set(key, [p]);
  }
  const out: GeoEntity[] = [];
  for (const members of groups.values()) {
    if (members.length === 1) {
      out.push(members[0]);
      continue;
    }
    const raw = members.map((m) => String(m.rawProperties?.name ?? '').trim());
    const distinct = raw.every((n) => n !== '') && new Set(raw.map((n) => n.toLowerCase())).size === raw.length;
    if (distinct) members.forEach((m, i) => out.push({ ...m, name: raw[i] }));
    // si no son distinguibles se descartan
  }
  // conservar el orden original
  const keep = new Set(out.map((e) => e.id));
  return provinces.filter((p) => keep.has(p.id)).map((p) => out.find((o) => o.id === p.id)!);
}

/**
 * Carga las entidades de una o varias temáticas.
 * - Si el archivo existe → datos reales normalizados.
 * - Si falla o no hay archivo → fallback a mocks (para desarrollo offline).
 */
export async function loadEntitiesForThemes(themes: ThemeId[]): Promise<GeoEntity[]> {
  // Temáticas y archivos en paralelo (antes eran secuenciales)
  const results = await Promise.all(
    themes.map(async (theme): Promise<GeoEntity[]> => {
      const urls = THEME_FILES[theme];
      if (!urls || urls.length === 0) {
        // Sin archivo real aún → mock
        return getMockEntities(theme);
      }

      const files = await Promise.all(
        urls.map((url) =>
          loadFileCached(theme, url).catch((err) => {
            console.warn(`[GeoChallenge] No se pudo cargar ${url}:`, err);
            return [] as GeoEntity[];
          }),
        ),
      );
      let loaded = mergeEntities(...files);

      if (theme === 'provinces' && loaded.length > 0) {
        loaded = disambiguateProvinces(await attachCountryNames(loaded));
      }

      if (loaded.length === 0) {
        console.warn(`[GeoChallenge] Usando mocks para temática "${theme}"`);
        loaded = getMockEntities(theme);
      }
      return loaded;
    }),
  );

  return mergeEntities(...results);
}

/** Utilidad: cuenta de entidades por tema (para UI / debug) */
export async function getThemeStats(themes: ThemeId[]): Promise<Record<string, number>> {
  const entities = await loadEntitiesForThemes(themes);
  const stats: Record<string, number> = {};
  for (const e of entities) {
    stats[e.theme] = (stats[e.theme] ?? 0) + 1;
  }
  return stats;
}
