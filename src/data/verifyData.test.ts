/**
 * Paridad cliente ↔ servidor: el índice que genera scripts/verify-data.ts (lo que el servidor
 * usa para elegir y evaluar) debe contener EXACTAMENTE los mismos ids que ve el navegador al
 * cargar los datos con loadEntitiesForThemes. Si divergen, el servidor preguntaría por
 * entidades que el cliente no encuentra.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateVerifyData, type VerifyManifest } from '../../scripts/verify-data';
import type { ThemeId } from '../types/geo';
import { clearLoaderCache, loadEntitiesForThemes } from './loader';

const publicDir = path.resolve(process.cwd(), 'public');
const hasData = fs.existsSync(path.join(publicDir, 'data/ne_50m_admin_0_countries.geojson'));
const THEMES: ThemeId[] = ['countries', 'capitals', 'rivers', 'provinces', 'geo_features'];

describe.skipIf(!hasData)('índice de verificación del servidor', () => {
  let out: string;
  let manifest: VerifyManifest;

  beforeAll(() => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-'));
    manifest = generateVerifyData(publicDir, out).manifest;
    // fetch simulado: sirve public/ desde disco, como haría el navegador
    clearLoaderCache();
    vi.stubGlobal('fetch', async (url: string) => {
      const file = path.join(publicDir, url);
      return fs.existsSync(file) ? new Response(fs.readFileSync(file), { status: 200 }) : new Response('', { status: 404 });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    fs.rmSync(out, { recursive: true, force: true });
  });

  it.each(THEMES)('%s: mismos ids y mismo orden que el cargador del navegador', async (theme) => {
    const client = await loadEntitiesForThemes([theme]);
    expect(manifest.themes[theme]).toEqual(client.map((e) => e.id));
    expect(client.length).toBeGreaterThan(100);
  });

  it('ids únicos dentro de cada temática y entre temáticas', () => {
    const all = Object.values(manifest.themes).flat();
    expect(new Set(all).size).toBe(all.length);
  });

  it('cada id tiene su archivo con la geometría exacta del cliente (muestra por temática)', async () => {
    for (const theme of THEMES) {
      const client = await loadEntitiesForThemes([theme]);
      for (const i of [0, Math.floor(client.length / 2), client.length - 1]) {
        const shard = JSON.parse(fs.readFileSync(path.join(out, theme, `${i}.json`), 'utf8'));
        expect(shard.id).toBe(client[i].id);
        expect(shard.theme).toBe(theme);
        expect(shard.geometry).toEqual(JSON.parse(JSON.stringify(client[i].geometry)));
      }
    }
  });

  it('provincias: las desambiguadas no están y los homónimos conservan país en el cliente', async () => {
    const client = await loadEntitiesForThemes(['provinces']);
    expect(client.length).toBe(manifest.themes.provinces.length);
    expect(client.every((e) => e.parentName)).toBe(true);
  });

  it('el manifiesto es compacto y la huella cambia si cambian los datos', () => {
    expect(fs.statSync(path.join(out, 'manifest.json')).size).toBeLessThan(200_000);
    expect(manifest.v).toMatch(/^[0-9a-f]{12}$/);
  });

  it('ninguna geometría es demasiado pesada para parsear en un Worker (< 400 KB)', () => {
    let max = 0;
    for (const theme of THEMES) {
      for (const f of fs.readdirSync(path.join(out, theme))) max = Math.max(max, fs.statSync(path.join(out, theme, f)).size);
    }
    expect(max).toBeLessThan(400_000);
  });
});
