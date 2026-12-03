export type LonLat = { lon: number; lat: number };
/** Where the camera should put the followed vehicle this frame: `at` shown at the offset point. */
export type FollowCmd = { kind: 'jump'; lon: number; lat: number } | null;
export type Rect = { left: number; top: number; right: number; bottom: number };

/** App sends live.setView at most this often while following. */
export const FOLLOW_VIEW_THROTTLE_MS = 1000;

const EASE_MS = 600;
const easeOut = (p: number) => 1 - (1 - p) ** 3;

/**
 * Keeps the camera on one vehicle. The first frame starts an ease: the point the camera aims at moves from where
 * it was to the vehicle's current position over 600 ms (or at once under reduced motion), so there is no step when
 * it ends. After that the camera aims at the vehicle every frame.
 */
export class Follow {
  private id: string | null = null;
  private from: LonLat | null = null;
  private t0 = 0;

  constructor(private reducedMotion: () => boolean) {}

  start(id: string): void {
    this.id = id;
    this.from = null;
  }

  stop(): void {
    this.id = null;
  }

  /** The camera was left alone for a while (see CameraEases): ease back onto the vehicle instead of stepping. */
  resume(): void {
    this.from = null;
  }

  following(): string | null {
    return this.id;
  }

  /** The user moved the map away (see endsFollow): follow ends. */
  userGesture(): void {
    this.stop();
  }

  /**
   * The followed vehicle's drawn position for this frame; stops when it is gone.
   * `here` gives the place the camera aims at now (read on the first frame only); `now` is in ms.
   */
  frame(v: { id: string; lon: number; lat: number } | undefined, here: () => LonLat, now: number): FollowCmd {
    if (this.id === null) return null;
    if (!v || v.id !== this.id) {
      this.stop();
      return null;
    }
    if (this.from === null) {
      this.t0 = now;
      this.from = this.reducedMotion() ? { lon: v.lon, lat: v.lat } : here();
    }
    const p = (now - this.t0) / EASE_MS;
    if (p >= 1) return { kind: 'jump', lon: v.lon, lat: v.lat };
    const f = easeOut(Math.max(0, p));
    return { kind: 'jump', lon: this.from.lon + (v.lon - this.from.lon) * f, lat: this.from.lat + (v.lat - this.from.lat) * f };
  }
}

/**
 * Whether a map gesture of the user's ends follow. Only moving the map away does: a drag with the mouse or one
 * finger, or an arrow key. Rotating, tilting and zooming keep the vehicle in place, so follow stays on. Two fingers
 * twisting or pinching also drag the map a little, which is no pan either.
 * `type` is the MapLibre event, `ev` its originalEvent.
 */
export function endsFollow(type: string, ev: unknown): boolean {
  const e = ev as { touches?: { length: number }; key?: string; shiftKey?: boolean };
  if (type === 'dragstart') return !(e.touches && e.touches.length > 1);
  // the keyboard has no dragstart: arrows pan, and with shift they rotate and tilt
  if (type === 'movestart') return typeof e.key === 'string' && e.key.startsWith('Arrow') && !e.shiftKey;
  return false;
}

/**
 * Tells when MapLibre is animating the camera's zoom, bearing or pitch: after a key, a zoom or compass button, or a
 * double click. Any camera move of ours would cut such an animation short, so follow leaves the camera alone until
 * it is over. A drag, a pinch and the wheel set the camera themselves each frame and are not waited for.
 * `ev` is the originalEvent of the axis' start event (zoomstart, rotatestart, pitchstart).
 */
export class CameraEases {
  private axes = new Set<string>();

  started(axis: string, ev: unknown): void {
    const type = (ev as { type?: string } | undefined)?.type;
    if (type !== 'mousemove' && type !== 'touchmove' && type !== 'wheel') this.axes.add(axis);
  }

  ended(axis: string): void {
    this.axes.delete(axis);
  }

  running(): boolean {
    return this.axes.size > 0;
  }
}

/** Two presses on one vehicle at most this far apart are a double click or double tap. */
export const DOUBLE_TAP_MS = 400;

/** Tells the second press of a double click or double tap on a vehicle from a new click. Times are in ms. */
export class DoubleTap {
  private last: { id: string; x: number; y: number; t: number } | null = null;

  /** A click picked this vehicle (or nothing) at (x, y). */
  picked(id: string | null, x: number, y: number, now: number): void {
    this.last = id === null ? null : { id, x, y, t: now };
  }

  /** The vehicle a press at (x, y) now would be the second press on, or null. */
  pending(x: number, y: number, now: number, radius: number): string | null {
    const l = this.last;
    return l && now - l.t <= DOUBLE_TAP_MS && Math.hypot(x - l.x, y - l.y) <= radius ? l.id : null;
  }

  /** As `pending`, and forgets the first press: a third one starts over. */
  take(x: number, y: number, now: number, radius: number): string | null {
    const id = this.pending(x, y, now, radius);
    if (id !== null) this.last = null;
    return id;
  }
}

/** Pixel offset from the viewport centre to the centre of the part of the map the panel leaves free. */
export function followOffset(view: { w: number; h: number }, panel: Rect | null): { x: number; y: number } {
  if (!panel) return { x: 0, y: 0 };
  if (panel.left <= 0 && panel.right >= view.w) {
    // a bottom sheet: the free map is above it
    const top = Math.min(view.h, Math.max(0, panel.top));
    return { x: 0, y: top / 2 - view.h / 2 };
  }
  // a side drawer on the right: the free map is to its left
  const left = Math.min(view.w, Math.max(0, panel.left));
  return { x: left / 2 - view.w / 2, y: 0 };
}

/** The vehicle with this id, without allocating. */
export function findVehicle<T extends { id: string }>(vs: readonly T[], id: string): T | undefined {
  for (let i = 0; i < vs.length; i++) if (vs[i].id === id) return vs[i];
  return undefined;
}

/** Sends the view straight away, or at most once per `ms` while following (a trailing send follows). */
export function viewSender(send: () => void, following: () => boolean, ms = FOLLOW_VIEW_THROTTLE_MS) {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    clearTimeout(timer);
    timer = undefined;
    last = Date.now();
    send();
  };
  return {
    moved(): void {
      const wait = following() ? last + ms - Date.now() : 0;
      if (wait <= 0) fire();
      else timer ??= setTimeout(fire, wait);
    },
    cancel(): void {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** A restored follow waits this long for its vehicle to be drawn, then gives up. */
export const PENDING_FOLLOW_MS = 10_000;

/** A follow asked for by a link, waiting for the vehicle to be drawn. Any user action cancels it. */
export class PendingFollow {
  private target: string | null = null;
  private since = 0;

  arm(id: string, now: number): void {
    this.target = id;
    this.since = now;
  }

  armed(): boolean {
    return this.target !== null;
  }

  id(): string | null {
    return this.target;
  }

  /** Returns whether it was armed. */
  cancel(): boolean {
    const was = this.target !== null;
    this.target = null;
    return was;
  }

  /** The id to start following now (and disarms), or null: still waiting, expired or not armed. `drawn` is only asked while waiting. */
  poll(now: number, drawn: (id: string) => boolean): string | null {
    const id = this.target;
    if (id === null) return null;
    if (now - this.since >= PENDING_FOLLOW_MS) {
      this.target = null;
      return null;
    }
    if (!drawn(id)) return null;
    this.target = null;
    return id;
  }
}
