/** Extra clear space (px) a label that is not shown yet needs on every side to appear. */
export const ENTER_PAD = 4;
/** Extra space a shown label needs to be pushed out: none, so boxes may touch. */
export const STAY_PAD = 0;
/** A shown label stays this long (ms) under a higher priority label before it gives way. */
export const HOLD_MS = 300;

const MARGIN = 100; // px beyond the screen where labels are still placed
const CELL = 48;

/**
 * Greedy label placement on screen. The caller fills the input arrays for `n` labels (`reserve(n)` first), then `run`
 * decides which are shown (`shown[i]`):
 *  - boxes are walked in priority order: selected (rank -1) first, then `rank` (0 rail, 1 tram and metro, 2 bus, 3 other),
 *    then labels already shown, then the one nearer the screen centre (`dist`), then the smaller id;
 *  - a label is shown when its box is clear of the boxes already shown, with `ENTER_PAD` of room if it was not shown
 *    in the last frame and `STAY_PAD` if it was; the selected one is always shown;
 *  - a label that was shown and now overlaps a higher priority one stays for `HOLD_MS`, then goes.
 * State is kept per label id, so the list may change order or length. Buffers are reused and grow by doubling; no
 * allocation per label per frame.
 */
export class Declutter {
  n = 0;
  ids: string[] = [];
  x = new Float32Array(0); // box centre, px
  y = new Float32Array(0);
  w = new Float32Array(0); // box size, px
  h = new Float32Array(0);
  rank = new Int8Array(0);
  dist = new Float32Array(0);
  /** Output: 1 when label i is drawn. */
  shown = new Uint8Array(0);
  /** Output: a shown label is being held under a higher priority one, so the result changes by itself within
   *  `HOLD_MS` even if nothing moves: run again until this is false. */
  holding = false;

  private since = new Float64Array(0); // when the label first overlapped a higher priority one, 0 when it does not
  private lastIds: string[] = [];
  private order = new Uint32Array(0);
  private next = new Int32Array(0); // grid: per node, the next node in the cell
  private nodeLabel = new Int32Array(0);
  private head = new Int32Array(0);
  private tmpShown = new Uint8Array(0);
  private tmpSince = new Float64Array(0);
  private cmp = (a: number, b: number): number =>
    this.rank[a] - this.rank[b] ||
    this.shown[b] - this.shown[a] ||
    this.dist[a] - this.dist[b] ||
    (this.ids[a] < this.ids[b] ? -1 : this.ids[a] > this.ids[b] ? 1 : 0);

  /** Room for `n` labels. The input arrays lose their contents when they grow; the per-label state is kept. */
  reserve(n: number): void {
    if (n <= this.x.length) return;
    let cap = Math.max(64, this.x.length);
    while (cap < n) cap *= 2;
    this.x = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.w = new Float32Array(cap);
    this.h = new Float32Array(cap);
    this.rank = new Int8Array(cap);
    this.dist = new Float32Array(cap);
    this.order = new Uint32Array(cap);
    this.nodeLabel = new Int32Array(cap * 8);
    this.next = new Int32Array(cap * 8);
    this.tmpShown = new Uint8Array(cap);
    this.tmpSince = new Float64Array(cap);
    const shown = new Uint8Array(cap);
    const since = new Float64Array(cap);
    shown.set(this.shown);
    since.set(this.since);
    this.shown = shown;
    this.since = since;
  }

  /** Carries the shown flags and overlap clocks over to a new list of ids (only when the list differs). */
  private remap(): void {
    const n = this.n;
    let same = this.lastIds.length === n;
    for (let i = 0; same && i < n; i++) same = this.lastIds[i] === this.ids[i];
    if (same) return;
    const old = new Map<string, number>();
    for (let i = 0; i < this.lastIds.length; i++) old.set(this.lastIds[i], i);
    for (let i = 0; i < n; i++) {
      const j = old.get(this.ids[i]);
      this.tmpShown[i] = j === undefined ? 0 : this.shown[j];
      this.tmpSince[i] = j === undefined ? 0 : this.since[j];
    }
    this.shown.set(this.tmpShown.subarray(0, n));
    this.since.set(this.tmpSince.subarray(0, n));
    this.shown.fill(0, n, Math.max(n, this.lastIds.length));
    this.since.fill(0, n, Math.max(n, this.lastIds.length));
    this.lastIds.length = n;
    for (let i = 0; i < n; i++) this.lastIds[i] = this.ids[i];
  }

  private hits(i: number, pad: number, cols: number, rows: number): boolean {
    const x = this.x[i];
    const y = this.y[i];
    const hw = this.w[i] / 2 + pad;
    const hh = this.h[i] / 2 + pad;
    const c0 = Math.max(0, Math.floor((x - hw + MARGIN) / CELL));
    const c1 = Math.min(cols - 1, Math.floor((x + hw + MARGIN) / CELL));
    const r0 = Math.max(0, Math.floor((y - hh + MARGIN) / CELL));
    const r1 = Math.min(rows - 1, Math.floor((y + hh + MARGIN) / CELL));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        for (let k = this.head[r * cols + c]; k >= 0; k = this.next[k]) {
          const j = this.nodeLabel[k];
          if (Math.abs(this.x[j] - x) < this.w[j] / 2 + hw && Math.abs(this.y[j] - y) < this.h[j] / 2 + hh) return true;
        }
      }
    }
    return false;
  }

  private put(i: number, cols: number, rows: number, count: { n: number }): void {
    const x = this.x[i];
    const y = this.y[i];
    const hw = this.w[i] / 2;
    const hh = this.h[i] / 2;
    const c0 = Math.max(0, Math.floor((x - hw + MARGIN) / CELL));
    const c1 = Math.min(cols - 1, Math.floor((x + hw + MARGIN) / CELL));
    const r0 = Math.max(0, Math.floor((y - hh + MARGIN) / CELL));
    const r1 = Math.min(rows - 1, Math.floor((y + hh + MARGIN) / CELL));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (count.n >= this.nodeLabel.length) {
          const grown = new Int32Array(this.nodeLabel.length * 2);
          grown.set(this.nodeLabel);
          this.nodeLabel = grown;
          const grownNext = new Int32Array(this.next.length * 2);
          grownNext.set(this.next);
          this.next = grownNext;
        }
        const k = count.n++;
        this.nodeLabel[k] = i;
        this.next[k] = this.head[r * cols + c];
        this.head[r * cols + c] = k;
      }
    }
  }

  private count = { n: 0 };

  /** Decides `shown` for the labels given, on a screen of `width` x `height` px, at time `now` (ms). */
  run(now: number, width: number, height: number): void {
    const n = this.n;
    this.remap();
    const cols = Math.ceil((width + 2 * MARGIN) / CELL);
    const rows = Math.ceil((height + 2 * MARGIN) / CELL);
    if (this.head.length < cols * rows) this.head = new Int32Array(cols * rows);
    this.head.fill(-1, 0, cols * rows);
    this.count.n = 0;

    const order = this.order.subarray(0, n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort(this.cmp); // `shown` still holds the last frame: shown labels come first within a rank

    let holding = false;
    // the new flags go to tmpShown: `shown` is the last frame's until the walk is over (a label's own flag decides its pad)
    for (let k = 0; k < n; k++) {
      const i = order[k];
      const was = this.shown[i] === 1;
      let show = false;
      const onScreen = this.x[i] > -MARGIN && this.x[i] < width + MARGIN && this.y[i] > -MARGIN && this.y[i] < height + MARGIN;
      if (onScreen) {
        if (this.rank[i] < 0) {
          show = true;
          this.since[i] = 0;
        } else if (!this.hits(i, was ? STAY_PAD : ENTER_PAD, cols, rows)) {
          show = true;
          this.since[i] = 0;
        } else if (was) {
          if (this.since[i] === 0) this.since[i] = now;
          show = now - this.since[i] < HOLD_MS; // held under a higher priority label for HOLD_MS
          if (show) holding = true;
        } else {
          this.since[i] = 0;
        }
        if (show) this.put(i, cols, rows, this.count);
      } else {
        this.since[i] = 0;
      }
      this.tmpShown[i] = show ? 1 : 0;
    }
    for (let i = 0; i < n; i++) this.shown[i] = this.tmpShown[i];
    this.holding = holding;
  }
}
