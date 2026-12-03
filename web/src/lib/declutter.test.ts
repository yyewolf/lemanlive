import { describe, expect, it } from 'vitest';
import { Declutter, ENTER_PAD, HOLD_MS } from './declutter';

type L = { id: string; x: number; y: number; rank?: number; dist?: number; w?: number; h?: number };

/** Runs one frame at `now` ms and returns the ids that are shown, in input order. */
function frame(d: Declutter, labels: L[], now: number): string[] {
  d.reserve(labels.length);
  d.n = labels.length;
  labels.forEach((l, i) => {
    d.ids[i] = l.id;
    d.x[i] = l.x;
    d.y[i] = l.y;
    d.w[i] = l.w ?? 40;
    d.h[i] = l.h ?? 16;
    d.rank[i] = l.rank ?? 2;
    d.dist[i] = l.dist ?? 0;
  });
  d.ids.length = labels.length;
  d.run(now, 1400, 900);
  return labels.filter((_, i) => d.shown[i]).map((l) => l.id);
}

describe('Declutter', () => {
  it('keeps both labels when their boxes do not touch', () => {
    const d = new Declutter();
    expect(frame(d, [{ id: 'a', x: 100, y: 100 }, { id: 'b', x: 200, y: 100 }], 0)).toEqual(['a', 'b']);
  });

  it('of two overlapping labels draws the higher priority one: rank first, whatever the order', () => {
    const bus = { id: 'bus', x: 100, y: 100, rank: 2 };
    const rail = { id: 'rail', x: 110, y: 104, rank: 0 };
    expect(frame(new Declutter(), [bus, rail], 0)).toEqual(['rail']);
    expect(frame(new Declutter(), [rail, bus], 0)).toEqual(['rail']);
    // tram before bus
    expect(frame(new Declutter(), [{ ...bus }, { ...rail, id: 'tram', rank: 1 }], 0)).toEqual(['tram']);
  });

  it('within a rank the label nearer the screen centre wins, and a tie goes to the smaller id', () => {
    expect(frame(new Declutter(), [{ id: 'far', x: 100, y: 100, dist: 500 }, { id: 'near', x: 110, y: 100, dist: 20 }], 0)).toEqual(['near']);
    expect(frame(new Declutter(), [{ id: 'b', x: 100, y: 100, dist: 5 }, { id: 'a', x: 110, y: 100, dist: 5 }], 0)).toEqual(['a']);
  });

  it('a chain: a hides b, so b no longer hides c', () => {
    // a-b overlap, b-c overlap, a-c clear (boxes 40 wide: 30 apart overlap, 60 apart clear)
    const chain = [
      { id: 'a', x: 100, y: 100, rank: 0 },
      { id: 'b', x: 130, y: 100, rank: 1 },
      { id: 'c', x: 160, y: 100, rank: 2 },
    ];
    expect(frame(new Declutter(), chain, 0)).toEqual(['a', 'c']);
    // the same chain with b the strongest: b hides both neighbours
    expect(frame(new Declutter(), [{ ...chain[0], rank: 2 }, { ...chain[1], rank: 0 }, { ...chain[2], rank: 2, dist: 9 }], 0)).toEqual(['b']);
  });

  it('the selected vehicle is always shown, and hides what it overlaps', () => {
    const d = new Declutter();
    expect(frame(d, [{ id: 'rail', x: 100, y: 100, rank: 0 }, { id: 'sel', x: 105, y: 100, rank: -1 }], 0)).toEqual(['sel']);
    // even when it is the one that was hidden before
    expect(frame(d, [{ id: 'rail', x: 100, y: 100, rank: 0 }, { id: 'sel', x: 105, y: 100, rank: -1 }], 5000)).toEqual(['sel']);
  });

  it('a label that is already shown yields to a higher priority label only after HOLD_MS of overlap', () => {
    const d = new Declutter();
    const bus = { id: 'bus', x: 100, y: 100, rank: 2 };
    expect(frame(d, [bus], 0)).toEqual(['bus']);
    const rail = { id: 'rail', x: 110, y: 100, rank: 0 };
    expect(frame(d, [bus, rail], 1000)).toEqual(['bus', 'rail']); // overlap begins: the old label is held
    expect(frame(d, [bus, rail], 1000 + HOLD_MS - 1)).toEqual(['bus', 'rail']);
    expect(frame(d, [bus, rail], 1000 + HOLD_MS)).toEqual(['rail']);
    expect(frame(d, [bus, rail], 1000 + HOLD_MS + 16)).toEqual(['rail']);
  });

  it('says while a label is held: the result then changes with time alone', () => {
    const d = new Declutter();
    const bus = { id: 'bus', x: 100, y: 100, rank: 2 };
    const rail = { id: 'rail', x: 110, y: 100, rank: 0 };
    frame(d, [bus], 0);
    expect(d.holding).toBe(false);
    frame(d, [bus, rail], 1000);
    expect(d.holding).toBe(true);
    frame(d, [bus, rail], 1000 + HOLD_MS - 1);
    expect(d.holding).toBe(true);
    frame(d, [bus, rail], 1000 + HOLD_MS); // gone: nothing left to wait for
    expect(d.holding).toBe(false);
    frame(d, [bus, rail], 1000 + HOLD_MS + 16);
    expect(d.holding).toBe(false);
    // a label that never got in is not held
    expect(frame(new Declutter(), [rail, bus], 0)).toEqual(['rail']);
  });

  it('an overlap that ends within HOLD_MS starts the clock afresh next time', () => {
    const d = new Declutter();
    const bus = { id: 'bus', x: 100, y: 100, rank: 2 };
    frame(d, [bus], 0);
    expect(frame(d, [bus, { id: 'rail', x: 110, y: 100, rank: 0 }], 1000)).toEqual(['bus', 'rail']);
    expect(frame(d, [bus, { id: 'rail', x: 300, y: 100, rank: 0 }], 1200)).toEqual(['bus', 'rail']); // clear again
    expect(frame(d, [bus, { id: 'rail', x: 110, y: 100, rank: 0 }], 1400)).toEqual(['bus', 'rail']); // new overlap at 1400
    expect(frame(d, [bus, { id: 'rail', x: 110, y: 100, rank: 0 }], 1400 + HOLD_MS - 1)).toEqual(['bus', 'rail']);
    expect(frame(d, [bus, { id: 'rail', x: 110, y: 100, rank: 0 }], 1400 + HOLD_MS)).toEqual(['rail']);
  });

  it('a label does not flicker when a neighbour moves a pixel: entering needs a gap, staying does not', () => {
    const d = new Declutter();
    const a = { id: 'a', x: 100, y: 100, rank: 1 };
    // b is 40 px to the right: its box touches a's (boxes are 40 wide) with no gap
    expect(frame(d, [a, { id: 'b', x: 140, y: 100, rank: 1 }], 0)).toEqual(['a']); // a new label needs ENTER_PAD of clear space
    expect(frame(d, [a, { id: 'b', x: 140 + ENTER_PAD - 1, y: 100, rank: 1 }], 16)).toEqual(['a']);
    expect(frame(d, [a, { id: 'b', x: 140 + ENTER_PAD, y: 100, rank: 1 }], 32)).toEqual(['a', 'b']); // enough room: b enters
    // b is now shown and drifts a pixel closer: it stays (no gap needed to stay)
    expect(frame(d, [a, { id: 'b', x: 140, y: 100, rank: 1 }], 48)).toEqual(['a', 'b']);
    expect(frame(d, [a, { id: 'b', x: 140.5, y: 100, rank: 1 }], 64)).toEqual(['a', 'b']);
  });

  it('a label wider than a grid cell (48 px) still meets the labels in the cells it spans', () => {
    // 150 px wide, centred at 200: spans x 125..275, three to four cells; the small label at 270 sits in its last cell
    const wide = { id: 'wide', x: 200, y: 100, w: 150, rank: 0 };
    expect(frame(new Declutter(), [wide, { id: 'small', x: 270, y: 100, rank: 2 }], 0)).toEqual(['wide']);
    expect(frame(new Declutter(), [wide, { id: 'small', x: 130, y: 100, rank: 2 }], 0)).toEqual(['wide']);
    // clear of it, beyond the padding
    expect(frame(new Declutter(), [wide, { id: 'small', x: 275 + 20 + ENTER_PAD, y: 100, rank: 2 }], 0)).toEqual(['wide', 'small']);
  });

  it('boxes that straddle a cell border still meet (the cell border is at x = 100 + 48 k on screen)', () => {
    // 148 is a border (100 margin + 48): a at 140 spans 120..160, b at 156 spans 136..176: they overlap across the border
    expect(frame(new Declutter(), [{ id: 'a', x: 140, y: 100, rank: 0 }, { id: 'b', x: 156, y: 100, rank: 1 }], 0)).toEqual(['a']);
    // and a pair on opposite sides of it, 3 px apart in the clear, is refused to enter (needs ENTER_PAD = 4)
    expect(frame(new Declutter(), [{ id: 'a', x: 100, y: 100, rank: 0 }, { id: 'b', x: 143, y: 100, rank: 1 }], 0)).toEqual(['a']);
    expect(frame(new Declutter(), [{ id: 'a', x: 100, y: 100, rank: 0 }, { id: 'b', x: 144, y: 100, rank: 1 }], 0)).toEqual(['a', 'b']);
  });

  it('pads vertically too: boxes 16 px high stacked with a 3 px gap are refused, with 4 px they are shown', () => {
    expect(frame(new Declutter(), [{ id: 'a', x: 100, y: 100, rank: 0 }, { id: 'b', x: 100, y: 100 + 16 + 3, rank: 1 }], 0)).toEqual(['a']);
    expect(frame(new Declutter(), [{ id: 'a', x: 100, y: 100, rank: 0 }, { id: 'b', x: 100, y: 100 + 16 + 4, rank: 1 }], 0)).toEqual(['a', 'b']);
    // a shown label does not need that gap to stay
    const d = new Declutter();
    frame(d, [{ id: 'a', x: 100, y: 100, rank: 0 }, { id: 'b', x: 100, y: 100 + 16 + 4, rank: 1 }], 0);
    expect(frame(d, [{ id: 'a', x: 100, y: 100, rank: 0 }, { id: 'b', x: 100, y: 100 + 16, rank: 1 }], 16)).toEqual(['a', 'b']);
  });

  it('keeps each label state when the list is reordered or grows', () => {
    const d = new Declutter();
    const bus = { id: 'bus', x: 100, y: 100, rank: 2 };
    const rail = { id: 'rail', x: 110, y: 100, rank: 0 };
    frame(d, [bus], 0);
    frame(d, [rail, bus], 1000); // new list, the bus is the old, shown label: held
    expect(frame(d, [rail, { id: 'x', x: 900, y: 500 }, bus], 1000 + HOLD_MS - 1)).toEqual(['rail', 'x', 'bus']);
    expect(frame(d, [rail, { id: 'x', x: 900, y: 500 }, bus], 1000 + HOLD_MS)).toEqual(['rail', 'x']);
  });

  it('labels far outside the screen are not shown and take no room', () => {
    const d = new Declutter();
    expect(frame(d, [{ id: 'gone', x: -5000, y: 100 }, { id: 'in', x: 100, y: 100 }], 0)).toEqual(['in']);
  });

  it('puts 500 labels in a 1400 x 900 viewport in well under a millisecond per frame, with no new buffers after the first', () => {
    const d = new Declutter();
    const n = 500;
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const labels: L[] = Array.from({ length: n }, (_, i) => ({
      id: `v${i}`,
      x: rnd() * 1400,
      y: rnd() * 900,
      w: 24 + Math.floor(rnd() * 24),
      h: 16,
      rank: i % 4,
      dist: rnd() * 800,
    }));
    frame(d, labels, 0);
    const x = d.x;
    const t0 = performance.now();
    const frames = 200;
    for (let f = 1; f <= frames; f++) {
      for (let i = 0; i < n; i++) d.x[i] += 0.3; // everything drifts, as vehicles do
      d.run(f * 16, 1400, 900);
    }
    const per = (performance.now() - t0) / frames;
    expect(d.x).toBe(x);
    console.log(`declutter: ${per.toFixed(3)} ms per frame for ${n} labels, ${d.shown.reduce((s, v) => s + v, 0)} shown`);
    expect(per).toBeLessThan(1);
  });
});
