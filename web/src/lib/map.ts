import * as maplibregl from 'maplibre-gl';
// maplibre-gl 6 loads its worker from a separate file next to the bundle; bundling
// moves the bundle, so point it at the emitted copy.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

maplibregl.setWorkerUrl(workerUrl);

const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

export function createMap(el: HTMLElement): maplibregl.Map {
  const map = new maplibregl.Map({
    container: el,
    style: STYLE_URL,
    center: [6.19, 46.2],
    zoom: 11.5,
    pitch: 50,
    bearing: -15,
    attributionControl: false,
  });
  map.addControl(new maplibregl.AttributionControl({ compact: false }));
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  return map;
}
