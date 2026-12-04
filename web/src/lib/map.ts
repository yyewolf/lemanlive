import * as maplibregl from 'maplibre-gl';
import { loadIgnTile } from './basemap';
import { MAX_PITCH, MAX_ZOOM, type View } from './hash';
import { shareCameraElevation } from './terrain';
// maplibre-gl 6 loads its worker from a separate file next to the bundle; bundling
// moves the bundle, so point it at the emitted copy.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

maplibregl.setWorkerUrl(workerUrl);
// MapLibre decodes tiles in one worker everywhere but Safari, so a view's tiles are decoded one after the other. Where
// JavaScript is slow (a phone, a browser with its JIT off) that is most of the wait for the map: use the cores there are,
// leaving one for the page.
maplibregl.setWorkerCount(Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)));
// IGN orthophotos arrive through here, so that the white IGN sends where it has no photograph becomes transparent (see keyWhite).
maplibregl.addProtocol('ign', async (params, abort) => ({ data: await loadIgnTile(params.url, abort.signal) }));

const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

/** `view` (from a link) replaces the default camera; the map is built there, so nothing animates. */
export function createMap(el: HTMLElement, view?: View): maplibregl.Map {
  const map = new maplibregl.Map({
    container: el,
    style: STYLE_URL,
    // the default looks over Geneva and the lake's west end; a tall screen is too narrow for both, so it takes the city
    center: view ? [view.lon, view.lat] : el.clientWidth < el.clientHeight ? [6.145, 46.2] : [6.19, 46.2],
    zoom: view?.zoom ?? 11.5,
    pitch: view?.pitch ?? 50,
    bearing: view?.bearing ?? -15,
    maxZoom: MAX_ZOOM,
    maxPitch: MAX_PITCH,
    // MapLibre's default turns the map like a wheel around its centre: the same drag turns it one way above the
    // centre and the other way below, and many degrees per pixel close to it. Linear is the same anywhere.
    dragRotate: { around: 'center', movement: 'linear' },
    attributionControl: false,
  });
  shareCameraElevation(map);
  map.addControl(new maplibregl.AttributionControl({ compact: false }));
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  return map;
}
