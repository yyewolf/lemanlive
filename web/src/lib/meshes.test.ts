import { describe, expect, it } from 'vitest';
import { bodyBoost, VARIANTS, bodyMesh, glassMesh, KINDS, kindFor, yawFor } from './meshes';

const axis = (m: { positions: Float32Array }, a: number) => m.positions.filter((_, i) => i % 3 === a);

describe('meshes', () => {
  it('bodyMesh is a closed low-poly mesh in metres', () => {
    const m = bodyMesh('railcar', 1);
    expect(m.positions.length / 3).toBeLessThanOrEqual(64);
    expect(m.normals.length).toBe(m.positions.length);
    const ys = axis(m, 1);
    expect(Math.min(...ys)).toBeCloseTo(-0.5, 6);
    expect(Math.max(...ys)).toBeCloseTo(0.5, 6);
    expect(Math.max(...m.indices)).toBeLessThan(m.positions.length / 3);
  });

  it('every body sits on the ground, with the true width and height', () => {
    const want = { railcar: [2.9, 4.2], tramcar: [2.4, 3.5], bus: [2.55, 3.2], boat: [9, 6], small: [2.4, 3] };
    for (const kind of KINDS) {
      const m = bodyMesh(kind, 20);
      const zs = axis(m, 2);
      const xs = axis(m, 0);
      expect(Math.min(...zs)).toBe(0);
      expect(Math.max(...zs)).toBeCloseTo(want[kind][1], 5);
      expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(want[kind][0], 5);
    }
  });

  it('faces point away from the middle and normals are unit length', () => {
    for (const kind of KINDS) {
      const m = bodyMesh(kind, 20);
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
    const body = bodyMesh('railcar', 24);
    const glass = glassMesh('railcar', 24);
    expect(Math.max(...axis(glass, 0))).toBeGreaterThan(Math.max(...axis(body, 0)));
    expect(Math.min(...axis(glass, 2))).toBeGreaterThan(0);
    expect(Math.max(...axis(glass, 2))).toBeLessThan(4.2);
  });

  it('tapers only the outer ends: head at +Y, tail at -Y, middle neither, single both', () => {
    const widthAt = (variant: (typeof VARIANTS)[number], y: number) => {
      const m = bodyMesh('railcar', 24, variant);
      const xs = m.positions.filter((_, i) => i % 3 === 0 && Math.abs(m.positions[i + 1] - y) < 1e-6);
      return Math.max(...xs) - Math.min(...xs);
    };
    const full = 2.9;
    const nose = 2.9 * 0.72;
    expect(widthAt('head', -0.5)).toBeCloseTo(full, 5);
    expect(widthAt('head', 0.5)).toBeCloseTo(nose, 5);
    expect(widthAt('tail', -0.5)).toBeCloseTo(nose, 5);
    expect(widthAt('tail', 0.5)).toBeCloseTo(full, 5);
    expect(widthAt('middle', -0.5)).toBeCloseTo(full, 5);
    expect(widthAt('middle', 0.5)).toBeCloseTo(full, 5);
    expect(widthAt('single', -0.5)).toBeCloseTo(nose, 5);
    expect(widthAt('single', 0.5)).toBeCloseTo(nose, 5);
    for (const variant of VARIANTS) {
      const m = bodyMesh('railcar', 24, variant);
      const ys = m.positions.filter((_, i) => i % 3 === 1);
      expect(Math.min(...ys)).toBeCloseTo(-0.5, 6);
      expect(Math.max(...ys)).toBeCloseTo(0.5, 6);
    }
  });

  it('widens bodies only while they would be thinner than a few pixels', () => {
    expect(bodyBoost('railcar', 14)).toBeGreaterThan(4);
    expect(bodyBoost('railcar', 15)).toBeCloseTo(bodyBoost('railcar', 14) / 2, 6);
    expect(bodyBoost('railcar', 17)).toBe(1);
    expect(bodyBoost('boat', 18)).toBe(1);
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
