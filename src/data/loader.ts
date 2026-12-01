/**
 * Cargador centralizado de datos geográficos.
 * Los archivos viven en public/data/ (servidos estáticamente por Vite).
 * Fácil de ampliar: añade la ruta en THEME_FILES y el mapping en adapter.ts.
 */

import type { ThemeId, GeoEntity } from '../types/geo';
import { loadThemeData, mergeEntities } from './adapter';
import { getMockEntities } from './mockData';
import { THEME_FILES, finalizeProvinces } from './pipeline';

// Re-exportados para compatibilidad (tests y otros módulos)
export { THEME_FILES, disambiguateProvinces } from './pipeline';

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

/** Países para nombrar provincias (si no cargan, se usa el nombre inglés de los datos) */
async function loadCountriesForProvinces(): Promise<GeoEntity[]> {
  try {
    return await loadFileCached('countries', THEME_FILES.countries![0]);
  } catch (err) {
    console.warn('[GeoChallenge] No se pudieron cargar los países para nombrar provincias:', err);
    return [];
  }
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
        loaded = finalizeProvinces(loaded, await loadCountriesForProvinces());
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
