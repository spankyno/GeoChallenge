/**
 * Genera el índice de verificación que usa el servidor (Fase 1b):
 *   <out>/manifest.json            { v, themes: { <tema>: [ids…] } }
 *   <out>/<tema>/<i>.json          { id, theme, geometry }  (una entidad por archivo)
 *
 * Usa el MISMO pipeline que el navegador (src/data/pipeline.ts), así que los ids coinciden
 * exactamente con los que ve el cliente. El servidor lee solo la entidad que necesita.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FeatureCollection } from 'geojson';
import type { GeoEntity, ThemeId } from '../src/types/geo';
import { THEME_FILES, buildThemeEntities } from '../src/data/pipeline';

export interface VerifyManifest {
  /** Huella de los ids: cambia si cambian los datos */
  v: string;
  themes: Record<string, string[]>;
}

const readCollection = (dataRoot: string, urlPath: string): FeatureCollection =>
  JSON.parse(fs.readFileSync(path.join(dataRoot, urlPath), 'utf8'));

/** Entidades de todas las temáticas, tal y como las construye el cliente. */
export function buildAllEntities(publicDir: string): Record<string, GeoEntity[]> {
  const load = (theme: ThemeId) =>
    (THEME_FILES[theme] ?? []).map((url) => readCollection(publicDir, url));
  const countries = buildThemeEntities('countries', load('countries'));
  const out: Record<string, GeoEntity[]> = {};
  for (const theme of Object.keys(THEME_FILES) as ThemeId[]) {
    out[theme] =
      theme === 'countries' ? countries : buildThemeEntities(theme, load(theme), countries);
  }
  return out;
}

export function generateVerifyData(publicDir: string, outDir: string) {
  const byTheme = buildAllEntities(publicDir);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const manifest: VerifyManifest = { v: '', themes: {} };
  let shards = 0;
  for (const [theme, entities] of Object.entries(byTheme)) {
    fs.mkdirSync(path.join(outDir, theme), { recursive: true });
    manifest.themes[theme] = entities.map((e) => e.id);
    entities.forEach((e, i) => {
      fs.writeFileSync(
        path.join(outDir, theme, `${i}.json`),
        JSON.stringify({ id: e.id, theme: e.theme, geometry: e.geometry }),
      );
      shards++;
    });
  }
  manifest.v = createHash('sha1').update(JSON.stringify(manifest.themes)).digest('hex').slice(0, 12);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest));
  return { manifest, shards };
}
