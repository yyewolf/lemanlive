import { LayerExtension } from '@deck.gl/core';

// What the track is made of, painted in the fragment shader of its PathLayers: the vertex colour is the material's
// mean colour (lit by the sun, see Track); the shader adds the grain. Deck's path shader gives each fragment
// `geometry.uv`: x across the path from -1 to 1, y along it from the start of its segment, both in half-widths. The
// track's vertices sit at fixed distances along the path (see Track.add), so the grain stays on the ground as the
// train passes. Where a grain is smaller than a pixel it fades to the mean colour instead of shimmering.
//
// Written against deck.gl 9.4.2 (GLSL, WebGL): it needs DECKGL_FILTER_COLOR and `geometry.uv` in the path layer's
// fragment shader (track-material.test.ts checks the installed sources).

export type TrackMaterialKind = 'ballast' | 'shoulder' | 'rail';

// a macro, not a function: the hook's body is all that is sure to come after it in the shader
const HASH = '\n#define track_hash(p) fract(sin(dot((p), vec2(12.9898, 78.233))) * 43758.5453)\n';

/**
 * Crushed stone: `cells` stones per half-width, irregular (each the cell of the nearest of a jittered grid of points),
 * each its own shade and a few warmer, with dark gaps where two stones meet; `contrast` scales it all.
 */
function gravel(cells: number, contrast: number): string {
  return /* glsl */ `
  vec2 g = geometry.uv * ${cells.toFixed(1)};
  float px = max(fwidth(g.x), fwidth(g.y));
  float detail = 1.0 - smoothstep(0.3, 0.9, px);
  vec2 base = floor(g);
  float f1 = 8.0;
  float f2 = 8.0;
  vec2 near = base;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 c = base + vec2(float(i), float(j));
      vec2 p = c + 0.15 + 0.7 * vec2(track_hash(c), track_hash(c + 17.3));
      float d = length(g - p);
      if (d < f1) { f2 = f1; f1 = d; near = c; }
      else if (d < f2) { f2 = d; }
    }
  }
  float r = track_hash(near + 5.7);
  float gap = 1.0 - smoothstep(0.04, 0.16 + px, f2 - f1);
  float face = 0.12 * (0.5 - f1); // lit on top, darker to the rim
  float shade = 1.0 + ${contrast.toFixed(2)} * ((r - 0.5) * 0.8 + face - gap * 0.55);
  vec3 tint = mix(vec3(1.0), vec3(1.07, 0.98, 0.88), step(0.88, track_hash(near + 3.1)));
  color.rgb *= mix(vec3(1.0), shade * tint, detail);
`;
}

/**
 * A rail seen from above, foot to foot: the polished running band down the middle of the head, the head's darker
 * steel either side of it, then the rusty web and foot. A rail a pixel or two wide shows the polished band only.
 */
const RAIL = /* glsl */ `
  float x = abs(geometry.uv.x);
  float px = fwidth(geometry.uv.x);
  float detail = 1.0 - smoothstep(0.25, 0.6, px);
  vec3 polished = vec3(1.0, 1.0, 1.02);
  vec3 head = vec3(0.66, 0.66, 0.68);
  vec3 rust = vec3(0.56, 0.40, 0.30);
  float aa = max(px, 0.02);
  vec3 c = mix(polished, head, smoothstep(0.18 - aa, 0.18 + aa, x));
  c = mix(c, rust, smoothstep(0.5 - aa, 0.5 + aa, x));
  float streak = 0.985 + 0.03 * track_hash(vec2(floor(geometry.uv.y * 0.5), 1.0));
  color.rgb *= mix(polished, c * mix(1.0, streak, step(x, 0.18)), detail);
`;

const BODY: Record<TrackMaterialKind, string> = {
  ballast: gravel(22, 0.55),
  shoulder: gravel(26, 0.7),
  rail: RAIL,
};

/** The fragment code injected for a material (exported for the test). */
export function trackMaterialInject(kind: TrackMaterialKind): Record<string, string> {
  return {
    'fs:DECKGL_FILTER_COLOR': HASH + BODY[kind],
  };
}

export class TrackMaterial extends LayerExtension<{ kind: TrackMaterialKind }> {
  static override extensionName = 'TrackMaterial';

  constructor(kind: TrackMaterialKind) {
    super({ kind });
  }

  override getShaders(this: unknown, extension: TrackMaterial) {
    return { inject: trackMaterialInject(extension.opts.kind) };
  }
}

/** One extension list per material, created once so deck keeps its compiled shaders. */
export const TRACK_MATERIALS: Record<TrackMaterialKind, TrackMaterial[]> = {
  ballast: [new TrackMaterial('ballast')],
  shoulder: [new TrackMaterial('shoulder')],
  rail: [new TrackMaterial('rail')],
};

/** Sleepers are lit meshes: matte, with a faint sheen for concrete and none for timber. */
export const CONCRETE = { ambient: 0.5, diffuse: 0.65, shininess: 6, specularColor: [28, 28, 28] as [number, number, number] };
