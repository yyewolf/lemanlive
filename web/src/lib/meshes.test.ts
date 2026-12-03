import { describe, expect, it } from 'vitest';
import { bodyMesh, carMesh, GLASS_FACTOR, glassMesh, heightBoost, KINDS, kindFor, NOMINAL, VARIANTS, widthBoost, yawFor } from './meshes';

const axis = (m: { positions: Float32Array }, a: number) => m.positions.filter((_, i) => i % 3 === a);

describe('meshes', () => {
  it('bodyMesh is a closed low-poly mesh in metres', () => {
    const m = bodyMesh('railcar');
    expect(m.positions.length / 3).toBeLessThanOrEqual(64);
    expect(m.normals.length).toBe(m.positions.length);
    const ys = axis(m, 1);
    expect(Math.min(...ys)).toBeCloseTo(-12, 5); // nominal 24 m, built in metres
    expect(Math.max(...ys)).toBeCloseTo(12, 5);
    expect(Math.max(...m.indices)).toBeLessThan(m.positions.length / 3);
  });

  it('every body sits on the ground, with the true width and height', () => {
    const want = { railcar: [2.9, 4.2], tramcar: [2.4, 3.5], bus: [2.55, 3.2], boat: [9, 6], small: [2.4, 3] };
    for (const kind of KINDS) {
      const m = bodyMesh(kind);
      const zs = axis(m, 2);
      const xs = axis(m, 0);
      expect(Math.min(...zs)).toBe(0);
      expect(Math.max(...zs)).toBeCloseTo(want[kind][1], 5);
      expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(want[kind][0], 5);
    }
  });

  it('faces point away from the middle and normals are unit length', () => {
    for (const kind of KINDS) {
      const m = bodyMesh(kind);
      for (let t = 0; t < m.indices.length; t += 3) {
        const [a, b, c] = [0, 1, 2].map((k) => m.indices[t + k] * 3);
        const p = (i: number) => [m.positions[i], m.positions[i + 1], m.positions[i + 2]];
        const [pa, pb, pc] = [p(a), p(b), p(c)];
        const u = pb.map((x, i) => x - pa[i]);
        const v = pc.map((x, i) => x - pa[i]);
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const stored = [m.normals[a], m.normals[a + 1], m.normals[a + 2]];
        expect(n[0] * stored[0] + n[1] * stored[1] + n[2] * stored[2]).toBeGreaterThan(0); // winding agrees with the normal
        expect(Math.hypot(...stored)).toBeCloseTo(1, 5);
      }
    }
  });

  it('the window band stands proud of the body and stays inside its height', () => {
    const body = bodyMesh('railcar');
    const glass = glassMesh('railcar');
    expect(Math.max(...axis(glass, 0))).toBeGreaterThan(Math.max(...axis(body, 0)));
    expect(Math.min(...axis(glass, 2))).toBeGreaterThan(0);
    expect(Math.max(...axis(glass, 2))).toBeLessThan(4.2);
  });

  it('tapers only the outer ends: head at +Y, tail at -Y, middle neither, single both', () => {
    const widthAt = (variant: (typeof VARIANTS)[number], y: number) => {
      const m = bodyMesh('railcar', variant);
      const xs = m.positions.filter((_, i) => i % 3 === 0 && Math.abs(m.positions[i + 1] - y) < 1e-6);
      return Math.max(...xs) - Math.min(...xs);
    };
    const full = 2.9;
    const nose = 2.9 * 0.72;
    expect(widthAt('head', -12)).toBeCloseTo(full, 5);
    expect(widthAt('head', 12)).toBeCloseTo(nose, 5);
    expect(widthAt('tail', -12)).toBeCloseTo(nose, 5);
    expect(widthAt('tail', 12)).toBeCloseTo(full, 5);
    expect(widthAt('middle', -12)).toBeCloseTo(full, 5);
    expect(widthAt('middle', 12)).toBeCloseTo(full, 5);
    expect(widthAt('single', -12)).toBeCloseTo(nose, 5);
    expect(widthAt('single', 12)).toBeCloseTo(nose, 5);
    expect(widthAt('head', 12 - 1.8)).toBeCloseTo(full, 5); // the taper is 1.8 m long, in metres
    for (const variant of VARIANTS) {
      const m = bodyMesh('railcar', variant);
      const ys = m.positions.filter((_, i) => i % 3 === 1);
      expect(Math.min(...ys)).toBeCloseTo(-12, 5);
      expect(Math.max(...ys)).toBeCloseTo(12, 5);
    }
  });

  it('widens bodies to at least 6 px on screen, at most 2.4x; heightens by 60 % of the widening', () => {
    const mpp = (z: number) => (78271.517 * Math.cos((46.4 * Math.PI) / 180)) / 2 ** z;
    const want = (w: number, z: number) => Math.min(2.4, Math.max(1, (6 * mpp(z)) / w));
    expect(widthBoost('railcar', 14)).toBe(2.4);
    expect(heightBoost('railcar', 14)).toBeCloseTo(1.84, 12);
    // railcar 2.9 m wide
    expect(widthBoost('railcar', 16)).toBeCloseTo(want(2.9, 16), 12); // 0.8236 m/px: 6 px is 4.94 m
    expect(widthBoost('railcar', 16)).toBeCloseTo(1.7041, 4);
    expect(heightBoost('railcar', 16)).toBeCloseTo(1 + 0.7041 * 0.6, 4); // 1.4225
    expect(widthBoost('railcar', 16.4)).toBeCloseTo(1.2914, 4);
    expect(heightBoost('railcar', 16.4)).toBeCloseTo(1 + 0.2914 * 0.6, 4);
    expect(widthBoost('railcar', 16.8)).toBe(1);
    expect(heightBoost('railcar', 16.8)).toBe(1);
    expect(widthBoost('railcar', 17)).toBe(1);
    expect(widthBoost('railcar', 18)).toBe(1);
    expect(heightBoost('railcar', 18)).toBe(1);
    // every kind's real width at zoom 16 (0.8236 m/px, 6 px is 4.94 m) and 16.4 (0.6242 m/px, 3.75 m)
    for (const [kind, w] of [['railcar', 2.9], ['tramcar', 2.4], ['bus', 2.55], ['boat', 9], ['small', 2.4]] as const) {
      for (const z of [16, 16.4, 16.8, 17, 18]) {
        expect(widthBoost(kind, z)).toBeCloseTo(want(w, z), 12);
        expect(heightBoost(kind, z)).toBeCloseTo(1 + (want(w, z) - 1) * 0.6, 12);
      }
    }
    expect(widthBoost('tramcar', 16)).toBeCloseTo(2.0591, 4); // 4.94 / 2.4: under the cap now
    expect(widthBoost('tramcar', 16.4)).toBeCloseTo(1.5605, 4);
    expect(widthBoost('bus', 16)).toBeCloseTo(1.938, 4);
    expect(widthBoost('boat', 16)).toBe(1); // 9 m is wider than 6 px
    // the drawn body is never under 6 px wide up to the cap
    for (const z of [16, 16.2, 16.4, 16.6]) expect(2.9 * widthBoost('railcar', z)).toBeGreaterThanOrEqual(6 * mpp(z) - 1e-9);
  });

  it('every kind is at least 6 px wide across the whole models band (zoom 15.85 up), the narrowest at 2.28x', () => {
    const mpp = (z: number) => (78271.517 * Math.cos((46.4 * Math.PI) / 180)) / 2 ** z;
    expect(widthBoost('tramcar', 15.85)).toBeCloseTo((6 * mpp(15.85)) / 2.4, 12); // 2.2847
    expect(widthBoost('tramcar', 15.85)).toBeCloseTo(2.2847, 4);
    expect(heightBoost('tramcar', 15.85)).toBeCloseTo(1 + 1.2847 * 0.6, 4);
    for (const [kind, w] of [['railcar', 2.9], ['tramcar', 2.4], ['bus', 2.55], ['boat', 9], ['small', 2.4]] as const) {
      for (let z = 15.85; z <= 16.8; z += 0.05) expect(w * widthBoost(kind, z) / mpp(z), `${kind} at ${z}`).toBeGreaterThanOrEqual(6 - 1e-9);
    }
  });

  it('one mesh per car: body vertices white, window vertices dark, same normals and positions as the parts', () => {
    for (const kind of KINDS) {
      for (const variant of VARIANTS) {
        const body = bodyMesh(kind, variant);
        const glass = glassMesh(kind, variant);
        const m = carMesh(kind, variant);
        const nb = body.positions.length / 3;
        expect(m.positions.length).toBe(body.positions.length + glass.positions.length);
        expect(m.colors.length).toBe(m.positions.length);
        expect(Array.from(m.colors.slice(0, nb * 3)).every((c) => c === 1)).toBe(true);
        expect(Array.from(m.colors.slice(nb * 3)).every((c) => Math.abs(c - GLASS_FACTOR) < 1e-7)).toBe(true);
        expect(m.indices.length).toBe(body.indices.length + glass.indices.length);
        expect(Math.max(...m.indices)).toBe(m.positions.length / 3 - 1);
        expect(m.indices[body.indices.length]).toBe(glass.indices[0] + nb);
        expect(Array.from(m.positions.slice(nb * 3, nb * 3 + 3))).toEqual(Array.from(glass.positions.slice(0, 3)));
      }
    }
    expect(NOMINAL).toEqual({ railcar: 24, tramcar: 14, bus: 12, boat: 48, small: 12 });
  });

  it('maps modes to kinds and bearings to yaw', () => {
    expect(kindFor('rail')).toBe('railcar');
    expect(kindFor('metro')).toBe('tramcar');
    expect(kindFor('cablecar')).toBe('small');
    expect(kindFor('boat')).toBe('boat');
    expect(yawFor(90)).toBe(-90); // east: deck yaw turns counter-clockwise, bearings clockwise
    expect(yawFor(0)).toBe(-0);
  });
});
