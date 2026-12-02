export type FollowCmd =
  | { kind: 'ease'; lon: number; lat: number; ms: number }
  | { kind: 'jump'; lon: number; lat: number }
  | null;

/** App sends live.setView at most this often while following. */
export const FOLLOW_VIEW_THROTTLE_MS = 1000;

const EASE_MS = 600;

/** Keeps the camera on one vehicle: an ease on the first frame, then a jump per frame. */
export class Follow {
  private id: string | null = null;
  private eased = false;

  constructor(private reducedMotion: () => boolean) {}

  start(id: string): void {
    this.id = id;
    this.eased = false;
  }

  stop(): void {
    this.id = null;
  }

  following(): string | null {
    return this.id;
  }

  /** The user moved the map: follow ends. */
  userGesture(): void {
    this.stop();
  }

  /** The followed vehicle's drawn position for this frame; stops when it is gone. */
  frame(v: { id: string; lon: number; lat: number } | undefined): FollowCmd {
    if (this.id === null) return null;
    if (!v || v.id !== this.id) {
      this.stop();
      return null;
    }
    if (!this.eased && !this.reducedMotion()) {
      this.eased = true;
      return { kind: 'ease', lon: v.lon, lat: v.lat, ms: EASE_MS };
    }
    this.eased = true;
    return { kind: 'jump', lon: v.lon, lat: v.lat };
  }
}
