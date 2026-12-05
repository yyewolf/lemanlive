import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { trackMaterialInject, TRACK_MATERIALS } from './track-material';

describe('TrackMaterial against the installed deck.gl', () => {
  // the materials paint through this hook, from the path's own coordinates, in the fragment shader of the path layer
  const root = path.resolve(import.meta.dirname, '../../node_modules/@deck.gl/layers');

  it('the path layer fragment shader sets geometry.uv, then calls DECKGL_FILTER_COLOR', () => {
    const src = readFileSync(path.join(root, 'dist/path-layer/path-layer-fragment.glsl.js'), 'utf8');
    const uv = src.indexOf('geometry.uv = vPathPosition;');
    const hook = src.indexOf('DECKGL_FILTER_COLOR(fragColor, geometry);');
    expect(uv).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(uv);
  });

  it('injects only into that hook, its hash defined before it is used', () => {
    for (const kind of ['ballast', 'shoulder', 'rail'] as const) {
      const inject = trackMaterialInject(kind);
      expect(Object.keys(inject)).toEqual(['fs:DECKGL_FILTER_COLOR']);
      const body = inject['fs:DECKGL_FILTER_COLOR'];
      const def = body.indexOf('#define track_hash(p)');
      expect(def).toBeGreaterThan(-1);
      expect(body.indexOf('track_hash(', def + 20)).toBeGreaterThan(def);
      expect(body).toContain('color.rgb *=');
      expect(TRACK_MATERIALS[kind][0].opts.kind).toBe(kind);
    }
  });
});
