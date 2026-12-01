/**
 * Pipeline PURO de datos: de GeoJSON de Natural Earth a GeoEntity[].
 * Lo usan el navegador (loader.ts) y el script de build que genera el índice de verificación
 * del servidor (scripts/verify-data.ts): ambos obtienen exactamente los mismos ids.
 */

import type { FeatureCollection } from 'geojson';
import type { ThemeId, GeoEntity } from '../types/geo';
import { mergeEntities, normalizeFeatureCollection } from './adapter';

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

/**
 * Añade `parentName` (país en español) a cada provincia para desambiguar homónimos.
 * Si no se conoce el país por código, usa el nombre en inglés que traen los propios datos.
 */
export function withCountryNames(provinces: GeoEntity[], countries: GeoEntity[]): GeoEntity[] {
  const byA3 = new Map<string, string>();
  for (const c of countries) {
    const a3 = c.rawProperties?.ADM0_A3 ?? c.rawProperties?.ISO_A3;
    if (a3) byA3.set(String(a3), c.name);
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

/** Post-proceso de provincias: país + desambiguación de homónimos. */
export function finalizeProvinces(provinces: GeoEntity[], countries: GeoEntity[]): GeoEntity[] {
  return disambiguateProvinces(withCountryNames(provinces, countries));
}

/**
 * Construye las entidades de una temática a partir de sus GeoJSON ya leídos
 * (en el mismo orden que THEME_FILES[theme]). `countries` solo hace falta para provincias.
 */
export function buildThemeEntities(
  theme: ThemeId,
  collections: FeatureCollection[],
  countries: GeoEntity[] = [],
): GeoEntity[] {
  const merged = mergeEntities(...collections.map((c) => normalizeFeatureCollection(c, theme)));
  return theme === 'provinces' && merged.length > 0 ? finalizeProvinces(merged, countries) : merged;
}

