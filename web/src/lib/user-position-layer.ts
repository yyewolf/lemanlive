import * as maplibregl from 'maplibre-gl';
import type { GeoState, LatLon } from './journey';
import { tokenColor } from './token';
import { LOCATE_LABEL, accuracyRing, inArea, locateState, type UserPosition } from './user-position';

const SOURCE = 'user-position';
const RING = 'user-position-accuracy';
/** How close the map goes to the position: streets and stops can be told apart, the neighbourhood still shows. */
export const POSITION_ZOOM = 14;

// MapLibre has a GeolocateControl with a dot, a circle and a button. It is not used: it asks the browser by itself, so
// a route would ask a second time and could disagree with the dot; it has no second, coarse request for computers
// without GPS, no word for a page that is not on https, and its button is a toggle that locks the camera to the
// position, where this one only ever goes there.

/**
 * The user's position on the map: a dot with its accuracy circle, and a button beside the map's zoom buttons that goes
 * there. It draws what the app's one `UserPosition` knows and asks it for more; a route reads the same object, so the
 * dot and a route's start are never two answers.
 */
export class PositionLayer {
  private marker: maplibregl.Marker | undefined;
  private button: HTMLButtonElement | undefined;
  private why: HTMLElement | undefined; // the reason a press found no position, shown for a while
  private whyTimer: ReturnType<typeof setTimeout> | undefined;
  private fix: { position: LatLon; accuracy: number } | null = null;
  private moved = false; // the user has moved the map themselves
  private destroyed = false;
  private unlisten: () => void;
  private control: maplibregl.IControl;

  constructor(
    private map: maplibregl.Map,
    private position: UserPosition,
    private opts: {
      reducedMotion?: () => boolean;
      /** The user has selected something: the map is theirs now, and the first fix must not move it. */
      acted?: () => boolean;
      /** Pixels from the middle of the map to the middle of what an open panel leaves free (see `followOffset`). */
      offset?: () => { x: number; y: number };
      /** The camera is being sent to the position: whatever else was steering it lets go. */
      ongo?: () => void;
    } = {},
  ) {
    this.control = {
      onAdd: () => {
        const el = document.createElement('div');
        el.className = 'maplibregl-ctrl maplibregl-ctrl-group locate-ctrl';
        const b = (this.button = document.createElement('button'));
        b.type = 'button';
        b.className = 'locate';
        // a sight: ring and four ticks; the middle fills when the position is known, a stroke crosses it when it cannot be
        b.innerHTML =
          '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
          '<circle cx="12" cy="12" r="6"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>' +
          '<circle class="core" cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path class="slash" d="M4 4l16 16"/></svg>';
        b.addEventListener('click', this.go);
        const why = (this.why = document.createElement('p'));
        why.className = 'locate-why';
        why.setAttribute('role', 'status');
        why.hidden = true;
        el.append(b, why);
        this.paint(this.position.state);
        return el;
      },
      onRemove: () => {
        this.button?.removeEventListener('click', this.go);
        this.button?.parentElement?.remove();
        this.button = undefined;
      },
    };
    map.addControl(this.control, 'top-right');
    map.on('movestart', this.onMove);
    this.unlisten = position.listen((s) => this.paint(s));
    this.paint(position.state);
  }

  /**
   * What the app does about the position when it opens. A plain open (no view, selection or route in the link) asks
   * the browser and, when it answers, puts the map there: unless the user has moved the map or selected something
   * meanwhile, or the position is outside the area the app covers (the dot is shown all the same). A link is opened as
   * it was made: the camera stays, and the browser is asked only if that cannot prompt. Either way a refusal or a
   * failure is silent here; the button says why when asked.
   */
  boot(plain: boolean): void {
    if (!plain) {
      void this.position.locateIfGranted();
      return;
    }
    void this.position.locate().then((s) => {
      if (this.destroyed || s.status !== 'located' || this.moved || this.opts.acted?.() || !inArea(s.position)) return;
      this.centre(s.position, false, POSITION_ZOOM);
    });
  }

  /** What is on the map now: the debug hook's `position()`. */
  drawn(): { status: GeoState['status']; here: LatLon | null; accuracy: number | null; ring: boolean } {
    const at = this.marker?.getLngLat();
    return {
      status: this.position.state.status,
      here: at ? { lat: at.lat, lon: at.lng } : null,
      accuracy: this.fix?.accuracy ?? null,
      ring: !!this.map.getLayer(RING),
    };
  }

  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.whyTimer);
    this.unlisten();
    this.map.off('movestart', this.onMove);
    this.map.off('styledata', this.ring);
    this.marker?.remove();
    try {
      this.map.removeControl(this.control);
      if (this.map.getLayer(RING)) this.map.removeLayer(RING);
      if (this.map.getSource(SOURCE)) this.map.removeSource(SOURCE);
    } catch {
      // removed with the map
    }
  }

  // The button: back to where the user is, every time. It asks first when the position is not known. It does not hold
  // the camera there afterwards, and a second click does not turn anything off.
  private go = (): void => {
    this.say('');
    void this.position.locate().then((s) => {
      if (this.destroyed) return;
      // the button's title says why, but a touch screen never shows a title
      if (s.status !== 'located') return this.say(LOCATE_LABEL[s.status].replace('Click to try', 'Try'));
      this.opts.ongo?.();
      // closer already: stay that close
      this.centre(s.position, !this.opts.reducedMotion?.(), Math.max(this.map.getZoom(), POSITION_ZOOM));
    });
  };

  private say(text: string): void {
    clearTimeout(this.whyTimer);
    if (!this.why) return;
    this.why.textContent = text;
    this.why.hidden = text === '';
    if (text) this.whyTimer = setTimeout(() => this.say(''), 8000);
  }

  /** Bearing and pitch stay as they are. */
  private centre(at: LatLon, animate: boolean, zoom: number): void {
    const off = this.opts.offset?.() ?? { x: 0, y: 0 };
    this.map.easeTo({ center: [at.lon, at.lat], zoom, offset: [off.x, off.y], duration: animate ? 600 : 0 });
  }

  private onMove = (e: { originalEvent?: unknown }): void => {
    if (e.originalEvent) this.moved = true; // a drag, a wheel, a key, a zoom button: not the app's own moves
  };

  private paint(s: GeoState): void {
    if (this.destroyed) return;
    if (this.button) {
      this.button.dataset.state = locateState(s.status);
      this.button.title = LOCATE_LABEL[s.status];
      this.button.setAttribute('aria-label', LOCATE_LABEL[s.status]);
      this.button.setAttribute('aria-busy', String(s.status === 'locating'));
    }
    // the last fix stays on the map while the browser is asked again; a refusal or a failure takes it off
    if (s.status === 'located') this.fix = { position: s.position, accuracy: s.accuracy };
    else if (s.status !== 'locating') this.fix = null;
    if (!this.fix) {
      this.marker?.remove();
      this.marker = undefined;
    } else {
      const at: [number, number] = [this.fix.position.lon, this.fix.position.lat];
      if (!this.marker) this.marker = new maplibregl.Marker({ element: dotElement() }).setLngLat(at).addTo(this.map);
      else this.marker.setLngLat(at);
    }
    this.ring();
  }

  /** The accuracy circle, a polygon on the map so that it tilts and scales with it. */
  private ring = (): void => {
    if (this.destroyed) return;
    const map = this.map;
    const data = {
      type: 'FeatureCollection',
      features: this.fix
        ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [accuracyRing(this.fix.position, this.fix.accuracy)] } }]
        : [],
    };
    try {
      const src = map.getSource(SOURCE) as maplibregl.GeoJSONSource | undefined;
      if (src) {
        src.setData(data as never);
        return;
      }
      if (!this.fix) return;
      const colour = `rgb(${tokenColor('--color-position', [84, 160, 255]).join(', ')})`;
      map.addSource(SOURCE, { type: 'geojson', data: data as never });
      map.addLayer({ id: RING, type: 'fill', source: SOURCE, paint: { 'fill-color': colour, 'fill-opacity': 0.16, 'fill-outline-color': colour } });
    } catch {
      // the style is still loading: try again when it has changed
      map.once('styledata', this.ring);
    }
  };
}

/** The dot: round and blue with a light rim, the one saturated blue on the map, so that it is not taken for a stop (a
 *  hollow ring), a vehicle (a shape in its line's colour) or a route's chosen start (a light diamond). */
function dotElement(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'user-position';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Your position');
  Object.assign(el.style, {
    boxSizing: 'border-box',
    width: '18px',
    height: '18px',
    borderRadius: '50%',
    background: 'var(--color-position)',
    border: '3px solid var(--color-ink)',
    boxShadow: '0 0 0 1px var(--color-map-bg)',
    pointerEvents: 'none',
  });
  return el;
}
