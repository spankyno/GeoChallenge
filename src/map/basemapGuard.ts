/**
 * Mapa base mudo (sin nombres) con respaldo automático.
 *
 *  1. Principal: Esri World Shaded Relief (relieve sin etiquetas).
 *  2. Respaldo:  CARTO light_nolabels, si el principal falla de forma sostenida
 *                (CSP, bloqueador, red, caída del servicio…).
 *  3. Sin mapa:  si tampoco carga el respaldo, queda solo el color de fondo.
 *                El juego sigue siendo jugable: lo que se clica son las geometrías.
 */
import type { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';

export const PRIMARY_ID = 'basemap';
export const FALLBACK_ID = 'basemap-fallback';

/** Capas de juego que se dibujan encima del mapa base (ver MapView.ensureSources) */
const OVERLAY_LAYER_IDS = ['country-outlines-fill', 'entities-fill'];

export type BasemapStatus = 'primary' | 'fallback' | 'none';

export const BASE_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    [PRIMARY_ID]: {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Shaded_Relief/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      attribution: 'Tiles © Esri — World Shaded Relief',
      maxzoom: 13,
    },
  },
  layers: [
    // Siempre visible: si no hay teselas, el mapa sigue teniendo fondo legible
    { id: 'ocean-background', type: 'background', paint: { 'background-color': '#cfe0ec' } },
    { id: PRIMARY_ID, type: 'raster', source: PRIMARY_ID, minzoom: 0, maxzoom: 13 },
  ],
};

// MapLibre no expande {s}: se listan los subdominios (también reparte la carga)
const FALLBACK_TILES = ['a', 'b', 'c', 'd'].map(
  (s) => `https://${s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}.png`,
);

export interface BasemapGuardOptions {
  /** Errores seguidos (sin ninguna tesela cargada) antes de cambiar de mapa base */
  maxFailures?: number;
}

/**
 * Vigila los errores de teselas del mapa base activo y cambia al respaldo si hace falta.
 * Devuelve una función para desconectar los listeners.
 */
export function attachBasemapGuard(
  map: MapLibreMap,
  onStatus: (status: BasemapStatus) => void,
  { maxFailures = 4 }: BasemapGuardOptions = {},
): () => void {
  let activeId = PRIMARY_ID;
  let failures = 0;
  let anyLoaded = false;
  let done = false;

  const switchToFallback = () => {
    try {
      if (!map.getSource(FALLBACK_ID)) {
        map.addSource(FALLBACK_ID, {
          type: 'raster',
          tiles: FALLBACK_TILES,
          tileSize: 256,
          maxzoom: 19,
          attribution: '© OpenStreetMap contributors © CARTO',
        });
      }
      if (!map.getLayer(FALLBACK_ID)) {
        // Debajo de las capas de juego, encima del fondo
        const before = OVERLAY_LAYER_IDS.find((id) => map.getLayer(id));
        map.addLayer({ id: FALLBACK_ID, type: 'raster', source: FALLBACK_ID }, before);
      }
      // Quitar el principal detiene también sus reintentos de descarga
      if (map.getLayer(PRIMARY_ID)) map.removeLayer(PRIMARY_ID);
      if (map.getSource(PRIMARY_ID)) map.removeSource(PRIMARY_ID);
    } catch (err) {
      console.warn('[GeoChallenge] No se pudo activar el mapa base alternativo:', err);
      done = true;
      onStatus('none');
      return;
    }
    activeId = FALLBACK_ID;
    failures = 0;
    anyLoaded = false;
    console.warn('[GeoChallenge] Mapa base principal no disponible: usando CARTO.');
    onStatus('fallback');
  };

  const onError = (e: { sourceId?: string }) => {
    if (done || anyLoaded || e?.sourceId !== activeId) return;
    failures += 1;
    if (failures < maxFailures) return;
    if (activeId === PRIMARY_ID) {
      switchToFallback();
    } else {
      done = true;
      console.warn('[GeoChallenge] Ningún mapa base disponible: se juega sin fondo.');
      onStatus('none');
    }
  };

  const onSourceData = (e: { sourceId?: string; tile?: { state?: string } }) => {
    if (e?.sourceId === activeId && e.tile?.state === 'loaded') anyLoaded = true;
  };

  map.on('error', onError as never);
  map.on('sourcedata', onSourceData as never);
  return () => {
    map.off('error', onError as never);
    map.off('sourcedata', onSourceData as never);
  };
}
