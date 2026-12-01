// Compila scripts/verify-data.ts con esbuild y genera public/verify/ (se ejecuta en `prebuild`).
import { build } from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const bundle = path.join(root, 'node_modules/.tmp/verify-data.mjs');

await build({
  entryPoints: [path.join(root, 'scripts/verify-data.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
});

const { generateVerifyData } = await import(pathToFileURL(bundle).href);
const t0 = Date.now();
const { manifest, shards } = generateVerifyData(path.join(root, 'public'), path.join(root, 'public/verify'));
const counts = Object.entries(manifest.themes).map(([k, v]) => `${k}: ${v.length}`).join(', ');
console.log(`[verify-data] ${shards} entidades (${counts}) · v=${manifest.v} · ${Date.now() - t0} ms`);
