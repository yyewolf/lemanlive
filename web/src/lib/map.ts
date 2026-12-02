import * as maplibregl from 'maplibre-gl';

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
  map.addControl(new maplibregl.AttributionControl({ compact: true }));
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  return map;
}
