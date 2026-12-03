import * as maplibregl from 'maplibre-gl';
import { journeyFeatures, type JourneyGeometry, type LatLon } from './journey';
import { tokenColor } from './token';

const SOURCE = 'journey';
const CASING = 'journey-casing';
const RIDE = 'journey-ride';
const WALK = 'journey-walk';
const LAYERS = [CASING, RIDE, WALK];

const cssToken = (name: string, fallback: [number, number, number]) => `rgb(${tokenColor(name, fallback).join(', ')})`;

/**
 * Draws a planned journey on the map: each ride as a line in its line's colour over a dark casing, each walk as a
 * dotted line, and a "you are here" marker at the origin. These are MapLibre layers, so they lie on the map under the
 * vehicles (which deck.gl draws above it) and need no frame loop.
 */
export class JourneyLayer {
  private data: JourneyGeometry | null = null;
  private marker: maplibregl.Marker | undefined;
  private destroyed = false;

  constructor(private map: maplibregl.Map) {
    map.on('styledata', this.keepVisible);
  }

  /** Shows `g`, or removes the journey with null. */
  show(g: JourneyGeometry | null): void {
    this.data = g;
    this.apply();
  }

  /** Puts the marker of a start chosen on the map at `pos`, or removes it with null. (A journey from the user's own
   *  position needs none: PositionLayer draws that dot.) */
  here(pos: LatLon | null): void {
    if (!pos) {
      this.marker?.remove();
      this.marker = undefined;
      return;
    }
    if (!this.marker) this.marker = new maplibregl.Marker({ element: hereElement() }).setLngLat([pos.lon, pos.lat]).addTo(this.map);
    else this.marker.setLngLat([pos.lon, pos.lat]);
  }

  /** Shows that the map waits for a click to set the start: a crosshair in place of the hand. */
  picking(on: boolean): void {
    try {
      this.map.getCanvasContainer().classList.toggle('journey-picking', on);
      this.map.getCanvasContainer().style.cursor = on ? 'crosshair' : '';
    } catch {
      // removed with the map
    }
  }

  /**
   * Moves the camera so the whole journey shows, clear of `padding` pixels on each side (the open panel, the controls).
   * MapLibre fits a box as if the map were seen from straight above; on a tilted map the near and far corners then fall
   * off the screen. So the fitted camera is tried, and zoomed out a quarter level at a time until the corners of the
   * journey's box are inside the padding. The trying happens between two frames: nothing of it is drawn.
   */
  fit(g: JourneyGeometry, padding: { top: number; right: number; bottom: number; left: number }, animate: boolean): void {
    const map = this.map;
    const [w, s, e, n] = g.bounds;
    if (!Number.isFinite(w + s + e + n)) return;
    const cam = map.cameraForBounds(
      [
        [w, s],
        [e, n],
      ],
      { padding, maxZoom: 16, bearing: map.getBearing() },
    );
    if (!cam?.center || cam.zoom === undefined) return;
    const box = map.getContainer();
    const corners: [number, number][] = [
      [w, s],
      [w, n],
      [e, s],
      [e, n],
    ];
    const inside = () =>
      corners.every((c) => {
        const p = map.project(c);
        return p.x >= padding.left && p.x <= box.clientWidth - padding.right && p.y >= padding.top && p.y <= box.clientHeight - padding.bottom;
      });
    const from = { center: map.getCenter(), zoom: map.getZoom() };
    let zoom = cam.zoom;
    map.jumpTo({ center: cam.center, zoom });
    for (let i = 0; i < 16 && zoom > 1 && !inside(); i++) map.jumpTo({ center: cam.center, zoom: (zoom -= 0.25) });
    if (!animate) return;
    map.jumpTo(from);
    map.easeTo({ center: cam.center, zoom, duration: 800 });
  }

  /** What is on the map now: the debug hook's `journey()`. */
  drawn(): { rides: number; walks: number; here: LatLon | null; layers: boolean } {
    const at = this.marker?.getLngLat();
    return {
      rides: this.data?.rides.length ?? 0,
      walks: this.data?.walks.length ?? 0,
      here: at ? { lat: at.lat, lon: at.lng } : null,
      layers: LAYERS.every((id) => !!this.map.getLayer(id) && this.map.getLayoutProperty(id, 'visibility') !== 'none'),
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.map.off('styledata', this.keepVisible);
    this.map.off('styledata', this.apply);
    this.here(null);
    this.remove();
  }

  private remove(): void {
    // the map may already be gone (the app is closing): nothing to take off it then
    try {
      for (const id of LAYERS) if (this.map.getLayer(id)) this.map.removeLayer(id);
      if (this.map.getSource(SOURCE)) this.map.removeSource(SOURCE);
    } catch {
      // removed with the map
    }
  }

  private apply = (): void => {
    if (this.destroyed) return;
    const map = this.map;
    if (!this.data) return this.remove();
    try {
      const src = map.getSource(SOURCE) as maplibregl.GeoJSONSource | undefined;
      if (src) {
        src.setData(journeyFeatures(this.data) as never);
        return;
      }
      map.addSource(SOURCE, { type: 'geojson', data: journeyFeatures(this.data) as never });
      const round = { 'line-cap': 'round', 'line-join': 'round' } as const;
      map.addLayer({
        id: CASING,
        type: 'line',
        source: SOURCE,
        filter: ['==', ['get', 'kind'], 'ride'],
        layout: round,
        paint: { 'line-color': cssToken('--color-map-bg', [20, 23, 28]), 'line-width': 9, 'line-opacity': 0.85 },
      });
      map.addLayer({
        id: RIDE,
        type: 'line',
        source: SOURCE,
        filter: ['==', ['get', 'kind'], 'ride'],
        layout: round,
        paint: { 'line-color': ['get', 'color'], 'line-width': 5 },
      });
      map.addLayer({
        id: WALK,
        type: 'line',
        source: SOURCE,
        filter: ['==', ['get', 'kind'], 'walk'],
        layout: round,
        // zero-length dashes with round caps: a row of dots
        paint: { 'line-color': cssToken('--color-ink', [240, 243, 247]), 'line-width': 4, 'line-dasharray': [0, 2] },
      });
    } catch {
      // the style is still loading: try again when it has changed
      map.once('styledata', this.apply);
    }
  };

  // Switching to aerial imagery hides the style's own line layers (see applyBasemap); the journey is not one of them.
  private keepVisible = (): void => {
    for (const id of LAYERS) {
      if (this.map.getLayer(id) && this.map.getLayoutProperty(id, 'visibility') === 'none') this.map.setLayoutProperty(id, 'visibility', 'visible');
    }
  };
}

/** The marker: a light diamond with a dark rim, so that it is not taken for the round dot of the user's position, a
 *  stop or a vehicle. Styled here so the layer needs no global CSS; the diamond is a child because MapLibre places the
 *  marker with a transform of its own. */
function hereElement(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'journey-here';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Start of the route');
  el.style.pointerEvents = 'none';
  const shape = document.createElement('div');
  Object.assign(shape.style, {
    boxSizing: 'border-box',
    width: '16px',
    height: '16px',
    transform: 'rotate(45deg)',
    background: 'var(--color-ink)',
    border: '4px solid var(--color-map-bg)',
    boxShadow: '0 0 0 2px var(--color-ink)',
  });
  el.append(shape);
  return el;
}
