/**
 * 3D rendering: every equation is the zero set of F(x,y,z), rendered by
 * raymarching a bounding box in a fragment shader — sign-change detection
 * along the ray, bisection refinement, finite-difference normals, and
 * gl_FragDepth from the hit point so multiple surfaces intersect correctly.
 *
 * 2D-only equations (no z) still work here: F(x,y) extrudes to a vertical
 * sheet, which is exactly its locus in R^3.
 */
import { arrowConeInstances, buildUnitCone } from '../lib/cone.ts';
import { finiteRuns } from '../lib/curve3d.ts';
import { GLSL_PRELUDE, uniformName } from '../lib/glsl.ts';
import { type Frame, ProgramCache, QUAD_VERT, compileProgram } from './gl.ts';
import { type Box3D, type Coordinates3DSpec, type Vec3, axes3D, axisRange3D, bounds3D } from '../lib/coordinates3d.ts';
import { type Mat4, invert, lookAt, multiply, perspective } from './mat4.ts';
import { type OverlayBox, beginOverlay, drawTextLabel, niceSpacing, paramDecls } from './render2d.ts';
import { glslVec3, theme } from './theme.ts';
import { RetainedGeometry } from './retained-geometry.ts';
import { AxisLabels3D, type AxisLabel } from './axis-labels3d.ts';

export interface Camera3D {
  target: [number, number, number];
  radius: number;
  /** Azimuth around +Z. */
  theta: number;
  /** Elevation from the XY plane. */
  phi: number;
}

export interface Surface3D {
  uniforms?: Record<string, number>;
  /** GLSL expression for F(x,y,z) in terms of floats x, y, z. */
  field: string;
  color: [number, number, number];
  /** User-defined constants the field references (as u_<name> uniforms). */
  params?: string[];
}

/** 线段求解和流线采样仍使用相机附近的范围。 */
export const cameraBoxR = (cam: Camera3D): number => cam.radius * 0.85;
/** Radius of the ball around the target where a cloud is at full density;
 *  it thins to nothing at twice that, still short of the camera (at
 *  cam.radius), so the field near the lens never fogs the view. A ball, not
 *  a box: soft and round, it shows no face or corner from any side. */
export const volumeRadius = (cam: Camera3D): number => cam.radius * 0.25;

export function cameraEye(cam: Camera3D): [number, number, number] {
  const cp = Math.cos(cam.phi);
  return [
    cam.target[0] + cam.radius * cp * Math.cos(cam.theta),
    cam.target[1] + cam.radius * cp * Math.sin(cam.theta),
    cam.target[2] + cam.radius * Math.sin(cam.phi),
  ];
}

/** The camera's vertical field of view. */
const FOV = Math.PI / 4;

export function cameraMatrices(
  cam: Camera3D,
  aspect: number,
): { vp: Mat4; invVp: Mat4; eye: [number, number, number] } {
  const eye = cameraEye(cam);
  const view = lookAt(eye, cam.target, [0, 0, 1]);
  const proj = perspective(FOV, aspect, cam.radius * 0.01, cam.radius * 100);
  const vp = multiply(proj, view);
  return { vp, invVp: invert(vp), eye };
}

/** How far `p` is in front of the eye under `vp`: its clip w, the view depth. */
export const viewDepth = (vp: Mat4, p: readonly number[]): number =>
  vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];

/** How many points pointSpacing measures from. */
const SPACING_SAMPLES = 64;

/**
 * The typical distance from a point to its nearest neighbour in `pos` (xyz
 * triples): the median over up to SPACING_SAMPLES points spread through the
 * list, each against all the others. Infinity for fewer than two points.
 */
export function pointSpacing(pos: Float32Array): number {
  const n = pos.length / 3;
  if (n < 2) return Infinity;
  const samples = Math.min(n, SPACING_SAMPLES);
  const nearest: number[] = [];
  for (let s = 0; s < samples; s++) {
    const i = Math.floor((s * n) / samples) * 3;
    let best = Infinity;
    for (let j = 0; j < pos.length; j += 3) {
      if (j === i) continue;
      const dx = pos[j] - pos[i];
      const dy = pos[j + 1] - pos[i + 1];
      const dz = pos[j + 2] - pos[i + 2];
      const d = dx * dx + dy * dy + dz * dz;
      // A repeated point is not a neighbour: it would size the whole run to nothing.
      if (d > 0 && d < best) best = d;
    }
    nearest.push(best);
  }
  nearest.sort((a, b) => a - b);
  return Math.sqrt(nearest[samples >> 1]);
}

/** pointSpacing by the bits of the positions: the scene is rebuilt every
 *  frame, but a cloud's points rarely move, and hashing them is a 64th of
 *  measuring them. */
const spacingCache = new Map<string, number>();
function cachedSpacing(pos: Float32Array): number {
  let hash = 0x811c9dc5;
  const bits = new Uint32Array(pos.buffer, pos.byteOffset, pos.length);
  for (let i = 0; i < bits.length; i++) hash = Math.imul(hash ^ bits[i], 0x01000193);
  const key = `${pos.length}:${hash >>> 0}`;
  let spacing = spacingCache.get(key);
  if (spacing === undefined) {
    // Oldest first: a Map iterates in insertion order.
    if (spacingCache.size >= 256) spacingCache.delete(spacingCache.keys().next().value!);
    spacing = pointSpacing(pos);
    spacingCache.set(key, spacing);
  }
  return spacing;
}

/** Floats per point vertex (see POINT_VERT): position, colour, then world
 *  diameter, fade start depth and fade span (0: no fade). */
export const POINT_STRIDE = 9;

/**
 * The point dots as POINT_STRIDE vertices, farthest from the eye first, so
 * translucent dots blend over the ones behind them (see POINT_VERT).
 *
 * Points form runs: consecutive points of one row (`group`) and colour. A
 * run of several is a cloud: its dots are POINT_SPACING of its spacing
 * across, between `minD` and `loneD`, and fade with depth from its own
 * nearest point over its depth range or `minSpan`, whichever is more. A lone
 * point is `loneD` across and never fades.
 */
export function pointVertices(
  vp: Mat4,
  points: Scene3D['points'],
  { loneD, minD, minSpan }: { loneD: number; minD: number; minSpan: number },
): Float32Array {
  const n = points.length;
  const out = new Float32Array(n * POINT_STRIDE);
  const depth = new Float64Array(n);
  const pos = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) {
    const p = points[k].pos;
    pos.set(p, k * 3);
    depth[k] = viewDepth(vp, p);
  }
  let start = 0;
  for (let k = 1; k <= n; k++) {
    const run = points[start];
    const p = points[k];
    if (p && p.group === run.group && p.color.every((c, i) => c === run.color[i])) continue;
    const cloud = k - start > 1;
    const d = cloud
      ? Math.min(loneD, Math.max(minD, POINT_SPACING * cachedSpacing(pos.subarray(start * 3, k * 3))))
      : loneD;
    let near = Infinity;
    let far = -Infinity;
    for (let i = start; i < k; i++) {
      if (!(depth[i] > 0)) continue;
      near = Math.min(near, depth[i]);
      far = Math.max(far, depth[i]);
    }
    const span = cloud && near <= far ? Math.max(far - near, minSpan) : 0;
    for (let i = start; i < k; i++) {
      const o = i * POINT_STRIDE;
      out.set(points[i].pos, o);
      out.set(points[i].color, o + 3);
      out[o + 6] = d;
      out[o + 7] = span ? near : 0;
      out[o + 8] = span;
    }
    start = k;
  }
  // Farthest first. Points behind the eye sort last; the GPU clips them.
  const order = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => (depth[b] || 0) - (depth[a] || 0));
  const sorted = new Float32Array(out.length);
  order.forEach((from, to) =>
    sorted.set(out.subarray(from * POINT_STRIDE, (from + 1) * POINT_STRIDE), to * POINT_STRIDE),
  );
  return sorted;
}

/** Where a world point lands in a w×h viewport under `vp`, or null behind the camera. */
export function projectToScreen(vp: Mat4, p: readonly number[], w: number, h: number): [number, number] | null {
  const cx = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const cy = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const cw = viewDepth(vp, p);
  if (cw <= 0) return null;
  return [((cx / cw) * 0.5 + 0.5) * w, (0.5 - (cy / cw) * 0.5) * h];
}

const BOX_UNIFORMS = `
uniform vec3 uBoxLo;
uniform vec3 uBoxHi;

bool outsideBox(vec3 p) {
  return any(lessThan(p, uBoxLo)) || any(greaterThan(p, uBoxHi));
}
`;

const PARAMETRIC_CLIP = `
${BOX_UNIFORMS}
uniform bool uClipSurface;
`;

const MARCH_COMMON = `
uniform mat4 uInvVP;
uniform mat4 uVP;
uniform vec2 uRes;
uniform vec2 uOrigin;
uniform float t;
${BOX_UNIFORMS}

vec3 unproject(vec3 ndc) {
  vec4 p = uInvVP * vec4(ndc, 1.0);
  return p.xyz / p.w;
}

// 求光线在三维绘制范围内的区间。平行于边界的光线单独处理。
vec2 boxSpan(vec3 ro, vec3 rd) {
  vec2 span = vec2(-1e30, 1e30);
  for (int i = 0; i < 3; i++) {
    if (abs(rd[i]) < 1e-12) {
      if (ro[i] < uBoxLo[i] || ro[i] > uBoxHi[i]) return vec2(1.0, -1.0);
    } else {
      float a = (uBoxLo[i] - ro[i]) / rd[i];
      float b = (uBoxHi[i] - ro[i]) / rd[i];
      span = vec2(max(span.x, min(a, b)), min(span.y, max(a, b)));
    }
  }
  return span;
}

float depthOf(vec3 p) {
  vec4 clip = uVP * vec4(p, 1.0);
  return clamp(clip.z / clip.w * 0.5 + 0.5, 0.0, 1.0);
}
`;

const STEPS = 220;
/** Halvings of a sign-change bracket (at most 1/MIN_SAMPLES of the span):
 *  12 leave it well under a pixel. Each is one more evaluation of the field,
 *  which for an escape surface is a whole orbit. */
const BISECT = 12;
/** March samples spent bisecting onto an edge of a field's domain (where it
 *  turns NaN). */
const EDGE_BISECT = 6;
/** Domain edges refined per ray: into the domain and out of it again. */
const EDGE_BUDGET = 2;
/** Coarsest step, as a fraction of the ray's span through the box. */
const MIN_SAMPLES = 48;
/** Finest step: STEPS × FINEST of them cover the span, so a ray that grinds
 *  the whole way still reaches 1/FINEST of it. */
const FINEST = 4;
/** Fraction of the estimated distance-to-zero actually stepped. */
const SAFETY = 0.6;
/** Sign changes per ray that may be refused as jumps (see JUMP_RATIO); past
 *  the budget a field that jumps on most steps (floor(20 x) - z) is marched
 *  without further refusals, as it always was. */
const JUMP_BUDGET = 4;
/** A sign change is a root only if its bracket closes: bisecting a continuous
 *  crossing shrinks |F(b) - F(a)| with the bracket, while across a jump — the
 *  ±π cut of atan2 in theta = pi/4, a floor step, a pole — it stays the size
 *  it started. Refused when the bisected gap is still this fraction of it. */
const JUMP_RATIO = 0.25;

/** Progressive refinement (Renderer3D.drawImplicits): with uChunk =
 *  (grid, x, y), fragment (i, j) of a pass stands for full-resolution pixel
 *  (grid i + x, grid j + y) — one cell of every grid × grid block, as a
 *  dense image a grid-th the size. (Masking the full-size image down to
 *  that cell instead saves nothing: GPUs shade 2×2 quads and wider groups,
 *  which run the whole march for their one surviving pixel.) grid 0 is the
 *  plain full-resolution pass. */
const CHUNK_DECL = 'uniform ivec3 uChunk;';
const CHUNK_PIXEL =
  'vec2 pix = uChunk.x > 0 ? floor(gl_FragCoord.xy) * float(uChunk.x) + vec2(uChunk.yz) + 0.5 : gl_FragCoord.xy;';
/** A sample's offset within its pixel, for antialiasing at rest. */
const JITTER_DECL = 'uniform vec2 uJitter;';

/** The one light every lit surface shares — implicit and parametric
 *  surfaces, tubes and cones — so the same shape shades the same however it
 *  is written: a fixed key light with a Blinn–Phong highlight, a sky term
 *  brighter facing up, and a dim fill from the eye. The fill tells apart
 *  faces the key light misses at the same height (two sides of a cube seen
 *  corner-on), darkening toward the silhouette as a lit object does. The
 *  weights sum to 1, so a surface facing every light shows its own colour.
 *  `rd` runs from the eye; `facing` turns a normal toward it first. */
const SHADE = `
const vec3 LIGHT_DIR = vec3(0.3546, 0.4876, 0.7978); // normalize(0.4, 0.55, 0.9)
vec3 facing(vec3 n, vec3 rd) {
  if (any(isnan(n))) return -rd;
  return dot(n, rd) > 0.0 ? -n : n;
}
vec3 shade(vec3 base, vec3 n, vec3 rd) {
  float diffuse = max(dot(n, LIGHT_DIR), 0.0);
  float sky = 0.5 + 0.5 * n.z;
  float fill = max(dot(n, -rd), 0.0);
  float spec = pow(max(dot(n, normalize(LIGHT_DIR - rd)), 0.0), 48.0);
  return base * (0.20 + 0.22 * sky + 0.46 * diffuse + 0.12 * fill) + vec3(0.35) * spec;
}`;

/** Writes a chunk pass into its cell of the full-resolution surface target. */
const SCATTER_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uColorTex;
uniform sampler2D uDepthTex;
${CHUNK_DECL}
out vec4 outColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (p % uChunk.x != uChunk.yz) discard;
  ivec2 q = p / uChunk.x;
  outColor = texelFetch(uColorTex, q, 0);
  gl_FragDepth = texelFetch(uDepthTex, q, 0).r;
}
`;

/** Draws a surface target (premultiplied color and depth) into the frame,
 *  so the surfaces still hide, and hide behind, what the frame draws. */
const COMPOSITE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uColorTex;
uniform sampler2D uDepthTex;
uniform vec2 uOrigin;
out vec4 outColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy - uOrigin);
  vec4 c = texelFetch(uColorTex, p, 0);
  if (c.a <= 0.0) discard;
  outColor = c;
  gl_FragDepth = texelFetch(uDepthTex, p, 0).r;
}
`;

function surfaceFrag(field: string, grad?: [string, string, string], params?: string[]): string {
  const gradFn = grad
    ? `
vec3 gradF(vec3 p, float h) {
  float x = p.x, y = p.y, z = p.z;
  return vec3(${grad[0]}, ${grad[1]}, ${grad[2]});
}`
    : `
vec3 gradF(vec3 p, float h) {
  return vec3(
    F(p + vec3(h, 0, 0)) - F(p - vec3(h, 0, 0)),
    F(p + vec3(0, h, 0)) - F(p - vec3(0, h, 0)),
    F(p + vec3(0, 0, h)) - F(p - vec3(0, 0, h)));
}`;
  return `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform vec3 uEye;
uniform bool uSurfaceGrid;
${CHUNK_DECL}
${JITTER_DECL}
${paramDecls(params)}
out vec4 outColor;
${GLSL_PRELUDE}
${MARCH_COMMON}
${SHADE}

float F(vec3 p) {
  float x = p.x, y = p.y, z = p.z;
  return ${field};
}
${gradFn}

void main() {
  ${CHUNK_PIXEL}
  vec2 ndc = ((pix + uJitter - uOrigin) / uRes) * 2.0 - 1.0;
  vec3 ro = unproject(vec3(ndc, -1.0));
  vec3 far = unproject(vec3(ndc, 1.0));
  vec3 rd = normalize(far - ro);

  vec2 span = boxSpan(ro, rd);
  float t0 = max(span.x, 0.0);
  float t1 = span.y;
  if (t1 <= t0) discard;

  // Adaptive march. Uniform steps miss any zero set thinner than the step —
  // a high-degree surface seen edge-on, or a tube like Q^2 + R^2 = e^2, which
  // a uniform march renders as stipple. The secant through the last two
  // samples estimates the distance to the next zero ALONG THE RAY (|F| over
  // the directional derivative), which costs nothing: both samples are
  // already in hand. Steps stretch across empty space and collapse as the
  // field approaches zero. Overshoot is still caught by the sign change.
  float rayLen = t1 - t0;
  float dtMax = rayLen / float(${MIN_SAMPLES});
  float dtMin = rayLen / float(${STEPS * FINEST});
  float dt = rayLen / float(${STEPS});
  float tPrev = t0;
  float vPrev = F(ro + rd * t0);
  bool hit = false;
  float tHit = 0.0;
  float tErr = 0.0;
  // Domain edges. A no-default piecewise like {0 < x < 2: sqrt(x)} is NaN
  // outside its conditions, and a step that straddles that edge cannot be
  // tested for a crossing — so the surface within a step of the edge would be
  // lost ray by ray, and a restricted surface end in a ragged rim. Instead the
  // next EDGE_BISECT samples bisect onto the edge: leaving the domain, each
  // defined midpoint is an ordinary (short) step forward; entering it, the
  // march resumes from the first defined point. They are samples of this same
  // loop, so the common ray pays nothing, and they are budgeted per ray: a
  // field whose domain is shredded (sqrt(sin(20 x y))) flips on most steps,
  // and past the budget a straddling step is skipped as it always was.
  int edges = 0, refine = 0, jumps = 0;
  bool entering = false;
  float tEdge = 0.0, tIn = 0.0, vIn = 0.0;

  for (int i = 0; i < ${STEPS}; i++) {
    bool refining = refine > 0;
    float t = refining ? 0.5 * (tEdge + (entering ? tIn : tPrev)) : min(tPrev + dt, t1);
    float v = F(ro + rd * t);
    bool undef = isnan(v);
    if (refining) {
      refine--;
      if (undef) tEdge = t;
      else if (entering) { tIn = t; vIn = v; }
      if (entering || undef) {
        if (refine == 0) {
          if (entering) { tPrev = tIn; vPrev = vIn; dt = dtMin; } else { tPrev = tEdge; vPrev = v; dt = dtMax; }
        }
        continue;
      }
    } else if (undef != isnan(vPrev) && edges < ${EDGE_BUDGET}) {
      edges++;
      refine = ${EDGE_BISECT};
      entering = !undef;
      if (entering) { tEdge = tPrev; tIn = t; vIn = v; } else { tEdge = t; }
      continue;
    }
    bool finite = !isnan(v) && !isinf(v) && !isnan(vPrev) && !isinf(vPrev);
    if (finite && sign(v) != sign(vPrev)) {
      // Bisect to the crossing.
      float a = tPrev, b = t, va = vPrev, vb = v;
      for (int j = 0; j < ${BISECT}; j++) {
        float m = 0.5 * (a + b);
        float vm = F(ro + rd * m);
        if (sign(vm) == sign(va)) { a = m; va = vm; } else { b = m; vb = vm; }
      }
      // A bracket that did not close is a jump, not a root: step over it and
      // keep marching, since the real surface may lie beyond.
      bool jump = !(abs(vb - va) < ${JUMP_RATIO} * abs(v - vPrev));
      if (!jump || jumps >= ${JUMP_BUDGET}) {
        tHit = 0.5 * (a + b);
        tErr = 0.5 * (b - a);
        hit = true;
        break;
      }
      jumps++;
      tPrev = b;
      vPrev = vb;
      dt = dtMin;
      if (b >= t1) break;
      continue;
    }
    // |dF/dt| from the secant; a flat or non-finite stretch steps at dtMax.
    float slope = finite ? abs(v - vPrev) / max(t - tPrev, 1e-20) : 0.0;
    dt = clamp(slope > 0.0 ? ${SAFETY} * abs(v) / slope : dtMax, dtMin, dtMax);
    tPrev = t;
    vPrev = v;
    if (refining && refine == 0) { tPrev = tEdge; vPrev = EQ_NAN; dt = dtMax; }
    if (t >= t1) break;
  }
  if (!hit) discard;

  vec3 p = ro + rd * tHit;
  float h = rayLen * 2e-3;
  vec3 n = normalize(gradF(p, h));
  n = facing(n, rd);

  vec3 base = uColor;
  if (uSurfaceGrid) {
    // Subtle checker so the surface reads as a grid: the product of each
    // axis's alternating ±1 cells, each box-filtered over what the pixel
    // covers along that axis — its footprint on the surface, and the march's
    // error along the ray. Unfiltered, a surface on a cell boundary flipped
    // cells with the sign of that error, in rings around the camera, and far
    // or grazing surfaces aliased into moiré; filtered, a boundary reads as an
    // even mean and fine cells fade out. Cell boundaries lie on the coordinate
    // planes, so a sphere splits along its equator and meridians like a globe;
    // a plane on a boundary (x = 0) reads flat, its mean.
    vec3 size = uBoxHi - uBoxLo;
    float cs = max(max(size.x, size.y), size.z) / 8.0;
    // The footprint along each axis, from where the next pixels' rays (across
    // and up) meet the surface's tangent plane; a ray parallel to it covers
    // the whole axis.
    vec3 footprint = vec3(0.0);
    for (int k = 0; k < 2; k++) {
      vec2 ndcK = ndc + (k == 0 ? vec2(2.0 / uRes.x, 0.0) : vec2(0.0, 2.0 / uRes.y));
      vec3 roK = unproject(vec3(ndcK, -1.0));
      vec3 rdK = unproject(vec3(ndcK, 1.0)) - roK;
      vec3 dp = roK + rdK * (dot(p - roK, n) / dot(rdK, n)) - p;
      footprint += all(lessThan(abs(dp), vec3(1e6))) ? abs(dp) : vec3(1e6);
    }
    vec3 w = max((footprint + 16.0 * tErr * abs(rd)) / cs, 1e-4);
    vec3 q = p / cs;
    // The integral of the ±1 cells is a triangle wave; its difference across w is the box filter.
    vec3 cell = 2.0 * (abs(fract((q - 0.5 * w) * 0.5) - 0.5) - abs(fract((q + 0.5 * w) * 0.5) - 0.5)) / w;
    float checker = 0.5 - 0.5 * cell.x * cell.y * cell.z;
    base *= 0.92 + 0.08 * checker;
  }


  vec3 col = shade(base, n, rd);
  outColor = vec4(col, 1.0);
  gl_FragDepth = depthOf(p);
}
`;
}

/** Samples along each ray through a cloud: its chord through the cloud's
 *  ball (to the nearest surface, if nearer) in equal steps, their start jittered per pixel
 *  and per antialiasing pass so the steps band into noise that averages out. */
const VOLUME_STEPS = 160;
/** Optical depth across the cloud's full-density radius where |F| is at its
 *  scale: a ray through that much of it is ~86% covered. */
const VOLUME_DENSITY = 1.2;

/**
 * A field in space as a cloud: emission–absorption along each ray, front to
 * back, with density (F / uScale)² — thin where the field is small, dense
 * where it is large — tinted like a field in the plane, the row colour where
 * F is positive and its complement where negative. The march stops at the
 * implicit surfaces' depth (uStopDepth), so a surface inside the cloud is
 * seen through the part in front of it.
 *
 * The reference grid is the plane z = 0, and a cloud straddles it: each ray
 * is marched in two passes split where it crosses the plane, uBack choosing
 * the part beyond it, drawn before the grid, or the part before it, drawn
 * after. They share one step size, so together they cost one march. The depth
 * is where the cloud starts, only tested against what is already drawn —
 * never written, since a faint haze must not hide the grid behind it.
 */
function volumeFrag(field: string, params?: string[]): string {
  return `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform float uScale;
uniform sampler2D uStopDepth;
uniform bool uStop;
uniform bool uBack;
uniform float uVolR;
uniform vec3 uVolC;
${CHUNK_DECL}
${JITTER_DECL}
${paramDecls(params)}
out vec4 outColor;
${GLSL_PRELUDE}
${MARCH_COMMON}

float F(vec3 p) {
  float x = p.x, y = p.y, z = p.z;
  return ${field};
}

void main() {
  ${CHUNK_PIXEL}
  vec2 uv = (pix + uJitter - uOrigin) / uRes;
  vec2 ndc = uv * 2.0 - 1.0;
  vec3 ro = unproject(vec3(ndc, -1.0));
  vec3 far = unproject(vec3(ndc, 1.0));
  vec3 rd = normalize(far - ro);

  // The chord through the ball of radius 2 uVolR where the cloud has any density.
  vec3 oc = ro - uVolC;
  float b = dot(oc, rd);
  float disc = b * b - dot(oc, oc) + 4.0 * uVolR * uVolR;
  if (disc <= 0.0) discard;
  float t0 = max(-b - sqrt(disc), 0.0);
  float t1 = -b + sqrt(disc);
  if (uStop) {
    float d = texture(uStopDepth, uv).r;
    if (d < 1.0) t1 = min(t1, dot(unproject(vec3(ndc, d * 2.0 - 1.0)) - ro, rd));
  }
  if (t1 <= t0) discard;
  float dt = (t1 - t0) / float(${VOLUME_STEPS});
  // Where the ray meets the grid's plane, or never if it runs parallel or away.
  float tPlane = rd.z != 0.0 && -ro.z / rd.z > 0.0 ? -ro.z / rd.z : 1e30;
  float from = uBack ? max(t0, tPlane) : t0;
  float to = uBack ? t1 : min(t1, tPlane);
  if (to <= from) discard;

  float offset = fract(sin(dot(pix + uJitter * 7.31, vec2(12.9898, 78.233))) * 43758.5453);
  vec3 comp = 1.0 - uColor;
  vec3 color = vec3(0.0);
  float alpha = 0.0;
  float tFront = to;
  for (int i = 0; i < ${VOLUME_STEPS}; i++) {
    float t = t0 + (float(i) + offset) * dt;
    if (t < from) continue;
    if (t > to) break;
    vec3 p = ro + rd * t;
    float s = F(p) / uScale;
    if (isnan(s) || isinf(s)) continue;
    s = clamp(s, -1.0, 1.0);
    // Full density out to uVolR, thinning smoothly to none at twice that.
    float falloff = smoothstep(2.0 * uVolR, uVolR, length(p - uVolC));
    float a = 1.0 - exp(-${VOLUME_DENSITY.toFixed(1)} * s * s * falloff * dt / uVolR);
    color += (1.0 - alpha) * a * (s >= 0.0 ? uColor : comp);
    alpha += (1.0 - alpha) * a;
    if (tFront == to && alpha > 0.0) tFront = t;
    if (alpha > 0.99) break;
  }
  if (alpha < 1.0 / 255.0) discard;
  outColor = vec4(color / alpha, alpha);
  gl_FragDepth = depthOf(ro + rd * tFront);
}
`;
}

/**
 * Parametric surface P(u,v), u,v in (0,1), the old surface3 way: a static
 * (u,v) grid mesh is displaced by P in the VERTEX shader (rasterization gives
 * depth for free), and the fragment shader lights with the symbolically
 * differentiated tangents ∂P/∂u × ∂P/∂v — finite differences only when a
 * component has no smooth derivative.
 */
function psurfVert(comps: [string, string, string], params?: string[], lift = false): string {
  // A mesh that lies on another surface (SurfacePaint lift) is raised off
  // it toward the eye, along its normal, by more than its flat cells sag
  // below the curved surface between vertices: a quarter of the second
  // differences across a cell, along the normal (the sag is an eighth).
  const main = lift
    ? `
  const float h = ${(1 / (GRID_N - 1)).toFixed(8)};
  float u = aUV.x, v = aUV.y;
  vec3 p = P(u, v);
  vec3 pu = P(u + h, v), mu = P(u - h, v), pv = P(u, v + h), mv = P(u, v - h);
  vec3 n = cross(pu - mu, pv - mv);
  float len = length(n);
  if (len > 0.0 && !isinf(len)) {
    n /= len;
    if (dot(n, uEye - p) < 0.0) n = -n;
    float sag = abs(dot(pu + mu - 2.0 * p, n)) + abs(dot(pv + mv - 2.0 * p, n));
    if (!isnan(sag) && !isinf(sag)) p += 0.25 * sag * n;
  }
  vPos = p;`
    : `
  vPos = P(aUV.x, aUV.y);`;
  return `#version 300 es
layout(location=0) in vec2 aUV;
uniform mat4 uVP;
uniform float t;
${lift ? 'uniform vec3 uEye;' : ''}
${paramDecls(params)}
out vec2 vUV;
out vec3 vPos;
${GLSL_PRELUDE}
vec3 P(float u, float v) {
  return vec3(${comps[0]}, ${comps[1]}, ${comps[2]});
}
void main() {
  vUV = aUV;${main}
  gl_Position = uVP * vec4(vPos, 1.0);
}
`;
}

function psurfFrag(
  comps: [string, string, string],
  du?: [string, string, string],
  dv?: [string, string, string],
  params?: string[],
  paint?: string,
): string {
  const tangents =
    du && dv
      ? `
vec3 Pu(float u, float v) { return vec3(${du[0]}, ${du[1]}, ${du[2]}); }
vec3 Pv(float u, float v) { return vec3(${dv[0]}, ${dv[1]}, ${dv[2]}); }`
      : `
vec3 P(float u, float v) { return vec3(${comps[0]}, ${comps[1]}, ${comps[2]}); }
vec3 Pu(float u, float v) { return (P(u + 1e-3, v) - P(u - 1e-3, v)) * 500.0; }
vec3 Pv(float u, float v) { return (P(u, v + 1e-3) - P(u, v - 1e-3)) * 500.0; }`;
  return `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform vec3 uEye;
uniform bool uSurfaceGrid;
uniform float t;
${paint ? 'uniform float uGain;' : ''}
${paramDecls(params)}
in vec2 vUV;
in vec3 vPos;
out vec4 outColor;
${PARAMETRIC_CLIP}
${GLSL_PRELUDE}
${SHADE}
${tangents}
${paint ? `float K(float u, float v) { return ${paint}; }` : ''}

void main() {
  if (uClipSurface && outsideBox(vPos)) discard;
  vec3 n = normalize(cross(Pu(vUV.x, vUV.y), Pv(vUV.x, vUV.y)));
  vec3 rd = normalize(vPos - uEye);
  n = facing(n, rd);

  // Faint parameter checker so the (u,v) mapping reads.
  float pattern = uSurfaceGrid ? 0.92 + 0.08 * mod(floor(vUV.x * 8.0) + floor(vUV.y * 8.0), 2.0) : 1.0;
${
  paint
    ? `  // Coloured by a scalar (its curvature), diverging about 0 as a scalar
  // field is shaded: toward the row colour where it is positive, toward its
  // complement where negative, grey at 0 and where it is undefined. uGain
  // scales the surface's typical size of it to about 1.
  float k = K(vUV.x, vUV.y);
  float s = isnan(k) || isinf(k) ? 0.0 : eq_tanh(k * uGain);
  vec3 tint = s >= 0.0 ? uColor : vec3(1.0) - uColor;
  vec3 base = mix(vec3(0.8), tint, abs(s)) * pattern;`
    : `  vec3 base = uColor * pattern;`
}

  outColor = vec4(shade(base, n, rd), 1.0);
}
`;
}

/**
 * A 2D row painted on a surface (lib/surface-map.ts): the surface's own mesh
 * (psurfVert), with x and y read at each fragment from its (u, v) — `xy` is
 * their GLSL in u and v — and the row shaded there as the 2D renderer
 * shades it: a curve as a line about two pixels wide (|F| over its change
 * across a pixel, so it stays that wide however the surface turns), a
 * region as a tint with its edges, a field signed toward the row colour or
 * its complement. Lit as the surface is, so it reads as printed on it.
 */
function paintFrag(
  comps: [string, string, string],
  du: [string, string, string] | undefined,
  dv: [string, string, string] | undefined,
  xy: [string, string],
  paint: SurfacePaint['paint'],
  params?: string[],
): string {
  const tangents =
    du && dv
      ? `
vec3 Pu(float u, float v) { return vec3(${du[0]}, ${du[1]}, ${du[2]}); }
vec3 Pv(float u, float v) { return vec3(${dv[0]}, ${dv[1]}, ${dv[2]}); }`
      : `
vec3 P(float u, float v) { return vec3(${comps[0]}, ${comps[1]}, ${comps[2]}); }
vec3 Pu(float u, float v) { return (P(u + 1e-3, v) - P(u - 1e-3, v)) * 500.0; }
vec3 Pv(float u, float v) { return (P(u, v + 1e-3) - P(u, v - 1e-3)) * 500.0; }`;
  const edges = paint.kind === 'region' ? paint.edges : [];
  const body =
    paint.kind === 'curve'
      ? `
  // |F| over its change across a pixel, from samples a pixel and half a
  // pixel either way along the screen's two directions — stepping x and y
  // as they change from pixel to pixel there, so exact for an F linear
  // across it however the surface is turned. The two steps agree at a true
  // zero, as in the 2D curve shader; a step off F's domain (past sqrt's
  // edge, onto a pole) is left out, the slope coming from the other side.
  float ax[5] = float[5](F(x - jx.x, y - jx.y), F(x - 0.5 * jx.x, y - 0.5 * jx.y), f,
                         F(x + 0.5 * jx.x, y + 0.5 * jx.y), F(x + jx.x, y + jx.y));
  float ay[5] = float[5](F(x - jy.x, y - jy.y), F(x - 0.5 * jy.x, y - 0.5 * jy.y), f,
                         F(x + 0.5 * jy.x, y + 0.5 * jy.y), F(x + jy.x, y + jy.y));
  if (pole(ax) || pole(ay)) discard;
  vec2 g1 = vec2(slope(ax[0], f, ax[4], 1.0), slope(ay[0], f, ay[4], 1.0));
  vec2 g2 = vec2(slope(ax[1], f, ax[3], 0.5), slope(ay[1], f, ay[3], 0.5));
  float e1 = abs(f) / max(length(g1), 1e-24);
  float e2 = abs(f) / max(length(g2), 1e-24);
  if (e2 > 1.6 * e1 || e1 > 1.6 * e2) discard;
  float d = max(e1, e2);
  float alpha = 1.0 - smoothstep(0.6, 1.6, d);
  vec3 base = uColor;`
      : paint.kind === 'region'
        ? `
  float aa = max(fw, 1e-24);
  float alpha = (1.0 - smoothstep(-aa, aa, f)) * 0.35;
${edges
  .map(
    (_, i) => `  {
    float w = abs(ev[${i}]) / max(ew[${i}], 1e-24);
    // An edge undefined here (log(x) at x <= 0) draws nothing here.
    if (!isnan(w) && !isinf(w)) alpha = max(alpha, 0.9 * (1.0 - smoothstep(0.5, 1.5, w)) * (1.0 - smoothstep(-aa, aa, f - 1e-6 * aa)));
  }`,
  )
  .join('\n')}
  vec3 base = uColor;`
        : `
  float s = eq_tanh(f * uGain);
  float alpha = 0.7 * abs(s);
  vec3 base = s >= 0.0 ? uColor : vec3(1.0) - uColor;`;
  return `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform vec3 uEye;
uniform float t;
${paint.kind === 'scalar' ? 'uniform float uGain;' : ''}
${paramDecls(params)}
in vec2 vUV;
in vec3 vPos;
out vec4 outColor;
${PARAMETRIC_CLIP}
${GLSL_PRELUDE}
${SHADE}
${tangents}
float F(float x, float y) { return ${paint.field}; }
// F's change over a pixel from samples a step s (in pixels) either side of
// f: central where both are defined, one-sided where only one is.
float slope(float fm, float f, float fp, float s) {
  bool m = !isnan(fm) && !isinf(fm), p = !isnan(fp) && !isinf(fp);
  return m && p ? (fp - fm) / (2.0 * s) : p ? (fp - f) / s : m ? (f - fm) / s : 0.0;
}
// Whether F changes sign between samples s (in order across the pixel) by
// a pole, not a zero: toward a zero |F| falls from both sides, toward a
// pole (tan(x) at π/2, 1/x at 0) it rises.
bool pole(float s[5]) {
  for (int i = 0; i < 4; i++)
    if (s[i] * s[i + 1] < 0.0 || isinf(s[i]) || isinf(s[i + 1]))
      return (i == 0 || abs(s[i]) > abs(s[i - 1])) && (i == 3 || abs(s[i + 1]) > abs(s[i + 2]));
  return false;
}
${edges.map((e, i) => `float E${i}(float x, float y) { return ${e}; }`).join('\n')}

void main() {
  float u = vUV.x, v = vUV.y;
  float x = ${xy[0]};
  float y = ${xy[1]};
  float f = F(x, y);
  // Derivatives before any discard, in uniform flow: how x and y change
  // from pixel to pixel, and F and the region's edges across one.
  vec2 jx = vec2(dFdx(x), dFdx(y)), jy = vec2(dFdy(x), dFdy(y));
  float fw = fwidth(f);
${edges.length ? `  float ev[${edges.length}] = float[${edges.length}](${edges.map((_, i) => `E${i}(x, y)`).join(', ')});\n  float ew[${edges.length}] = float[${edges.length}](${edges.map((_, i) => `fwidth(ev[${i}])`).join(', ')});` : ''}
  if (isnan(f) || isinf(f) || (uClipSurface && outsideBox(vPos))) discard;
${body}
  if (alpha < 0.004) discard;
  vec3 n = normalize(cross(Pu(u, v), Pv(u, v)));
  vec3 rd = normalize(vPos - uEye);
  n = facing(n, rd);
  outColor = vec4(shade(base, n, rd), alpha);
}
`;
}

/** CPU-built tube meshes (curve framing): position+normal lighting with a
 * material checker in (arclength × ring angle) coordinates, the same faint
 * grid parametric surfaces get — but painted on the tube's own material. */
const TUBE_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUV;
uniform mat4 uVP;
out vec3 vPos;
out vec3 vNormal;
out vec2 vUV;
void main() {
  vPos = aPos;
  vNormal = aNormal;
  vUV = aUV;
  gl_Position = uVP * vec4(aPos, 1.0);
}
`;

const TUBE_FRAG = `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform vec3 uEye;
uniform vec2 uCells;
in vec3 vPos;
in vec3 vNormal;
in vec2 vUV;
out vec4 outColor;
${SHADE}
void main() {
  vec3 n = normalize(vNormal);
  vec3 rd = normalize(vPos - uEye);
  n = facing(n, rd);

  // Material checker: cells are square-ish in world units and follow the
  // rotation-minimizing frame, so the pattern reads as painted on the tube.
  float checker = mod(floor(min(vUV.x, 0.9999) * uCells.x) + floor(min(vUV.y, 0.9999) * uCells.y), 2.0);
  // Fade to the average shade once cells shrink toward pixel size, so distant
  // or thin tubes don't moiré.
  vec2 cw = fwidth(vUV * uCells);
  checker = mix(checker, 0.5, clamp(max(cw.x, cw.y) * 1.5 - 0.25, 0.0, 1.0));
  // Slightly stronger than the psurface checker: tube cells are far smaller.
  vec3 base = uColor * (0.88 + 0.12 * checker);

  outColor = vec4(shade(base, n, rd), 1.0);
}
`;

/** Instanced unit cone: local +z along the shaft, tip at the origin.
 *  Lighting uses the analytic radial normal (from interpolated local xy),
 *  so a coarse tessellation still shades as a smooth cone. aNormal.z < 0
 *  marks the base cap, whose normal is just −local z. */
const CONE_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 aTip;
layout(location=3) in vec3 aDir;
layout(location=4) in vec2 aScale;
uniform mat4 uVP;
out vec3 vPos;
out vec3 vLocal;
out vec3 vX;
out vec3 vY;
out vec3 vZ;
out vec2 vScale;
out float vCap;
void main() {
  vec3 z = aDir;
  vec3 h = abs(z.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
  vec3 x = normalize(cross(h, z));
  vec3 y = cross(z, x);
  vec3 p = aTip + x * aPos.x * aScale.x + y * aPos.y * aScale.x + z * aPos.z * aScale.y;
  vPos = p;
  vLocal = aPos;
  vX = x; vY = y; vZ = z;
  vScale = aScale;
  vCap = aNormal.z < 0.0 ? 1.0 : 0.0;
  gl_Position = uVP * vec4(p, 1.0);
}
`;

const CONE_FRAG = `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform vec3 uEye;
uniform float uAlpha;
in vec3 vPos;
in vec3 vLocal;
in vec3 vX;
in vec3 vY;
in vec3 vZ;
in vec2 vScale;
in float vCap;
out vec4 outColor;
${SHADE}
void main() {
  vec3 localN;
  if (vCap > 0.5) {
    localN = vec3(0.0, 0.0, -1.0);
  } else {
    float rl = length(vLocal.xy);
    localN = rl > 1e-8 ? normalize(vec3(vLocal.xy / rl, 1.0)) : vec3(0.0, 0.0, 1.0);
  }
  vec3 n = normalize(vX * localN.x / vScale.x + vY * localN.y / vScale.x + vZ * localN.z / vScale.y);
  vec3 rd = normalize(vPos - uEye);
  n = facing(n, rd);
  outColor = vec4(shade(uColor, n, rd), uAlpha);
}
`;

const LINE_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
uniform mat4 uVP;
uniform float uCount;
out float vProgress;
void main() { gl_Position = uVP * vec4(aPos, 1.0); vProgress = float(gl_VertexID) / max(1.0, uCount - 1.0); }
`;

const LINE_FRAG = `#version 300 es
precision highp float;
uniform vec3 uColor;
out vec4 outColor;
uniform float uAlpha;
uniform float uFade;
in float vProgress;
void main() { outColor = vec4(uColor, uAlpha * mix(1.0, 0.15 + 0.85 * vProgress, uFade)); }
`;

/** A point's dot in framebuffer pixels at the camera's target distance, at
 *  most: a dense cloud's dots are smaller (see POINT_VERT). */
const POINT_PX = 14;
/** A cloud's dots, as a fraction of the spacing between its points. */
const POINT_SPACING = 0.5;
/** The least a cloud's dots are at the target distance, in framebuffer
 *  pixels, however close its points: two roots a hair apart, or a tight
 *  cluster setting the spacing, would otherwise size every dot to nothing. */
const POINT_CLOUD_MIN_PX = 3;
/** The smallest and largest a dot is drawn, in framebuffer pixels. Below the
 *  smallest a dot keeps that size and fades by the area it lost instead, so a
 *  far cloud thins rather than shimmering on and off between pixels. The
 *  largest is also held to what the device can draw (uMaxPx). */
const POINT_MIN_PX = 2;
const POINT_MAX_PX = 64;
/** How far toward the eye a point's dot is depth-tested, in dot radii. */
const POINT_LIFT = 4;
/** What a cloud's dot fades to at the far end of its depth (see POINT_VERT). */
const POINT_FAR_ALPHA = 0.25;

/**
 * A point's dot is depth-tested POINT_LIFT of its radii nearer the eye than
 * the point — moved along its own sight line, so it lands on the same pixel.
 * A surface the point lies on (a plane, or three meeting at a system's
 * solution) used to cut the flat dot in half or hide it. Seen at an angle α
 * to the view, a plane through the point comes r / tan α nearer the eye
 * across the dot, so a lift of L radii clears every plane steeper than
 * atan(1 / L) (14° for 4); a shallower one draws as a thin band and covers
 * little. A surface more than the lift in front of the point still hides it.
 * In perspective a dot of px pixels has a radius in world units that is a
 * fixed fraction of the distance to the eye, px tan(fov/2) / viewport height,
 * so the lift is that fraction (uLiftK × px) of the way to the eye, at most
 * half of it.
 *
 * The lift is a screen-space stand-in for deciding visibility at the dot's
 * centre alone: a surface in front of the point but within the lift (a
 * sphere under ~4 dot radii on screen around it) does not hide it, and a
 * thin object that close in front is drawn behind the dot.
 *
 * A dot is a ball of fixed size in the world, aDot.x across, so in
 * perspective it is aDot.x × uPxK / depth pixels: bigger nearer the eye,
 * smaller farther off, and growing as the camera zooms in. A cloud's dots
 * are POINT_SPACING of its points' spacing (see pointVertices), so a dense
 * cloud's dots stay apart and its shape shows; a lone point's, and any dot's
 * at most, are POINT_PX at the camera's target distance, as before.
 *
 * A cloud's dots fade with depth across (aDot.y, aDot.y + aDot.z): full at
 * its nearest point's depth, down to POINT_FAR_ALPHA at the far end, so it
 * reads front to back. A lone point is drawn solid wherever it is, until it
 * is under POINT_MIN_PX and fades by area like any dot.
 *
 * Translucent dots are drawn farthest first without writing depth, so each
 * blends over what is behind it — other dots included — and still hides
 * behind surfaces. A second pass (uDepthPass) then writes depth for the
 * mostly-opaque core of each dot alone, so what is drawn later (the grid)
 * stays behind a solid dot but shows through a faint one or its soft edge.
 */
const POINT_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aColor;
layout(location=2) in vec3 aDot;
uniform mat4 uVP;
uniform vec3 uEye;
uniform float uLiftK;
uniform float uPxK;
uniform float uMaxPx;
out vec3 vColor;
out float vAlpha;
out float vSize;
void main() {
  float depth = max((uVP * vec4(aPos, 1.0)).w, 1e-6);
  float size = clamp(aDot.x * uPxK / depth, ${POINT_MIN_PX.toFixed(1)}, uMaxPx);
  float px = min(aDot.x * uPxK / depth, size);
  float cover = px * px / (size * size);
  float far = aDot.z > 0.0 ? smoothstep(0.0, 1.0, (depth - aDot.y) / aDot.z) : 0.0;
  vColor = aColor;
  vAlpha = cover * mix(1.0, ${POINT_FAR_ALPHA.toFixed(2)}, far);
  vSize = size;
  gl_Position = uVP * vec4(mix(aPos, uEye, min(uLiftK * size, 0.5)), 1.0);
  gl_PointSize = size;
}
`;

const POINT_FRAG = `#version 300 es
precision highp float;
uniform bool uDepthPass;
uniform vec3 uRimColor;
in vec3 vColor;
in float vAlpha;
in float vSize;
out vec4 outColor;
void main() {
  vec2 q = gl_PointCoord - 0.5;
  float r = length(q);
  if (r > 0.5) discard;
  // Edges a pixel wide at any size. The outline rim follows the canvas theme
  // so bright dots stay crisp on dark canvases without a harsh white ring.
  float px = 1.0 / vSize;
  float edge = 1.0 - smoothstep(0.5 - px, 0.5, r);
  float rim = vSize < 4.0 ? 1.0 : 1.0 - smoothstep(0.38 - px, 0.5 - px, r);
  vec3 col = mix(mix(uRimColor, vColor, rim), vColor, 1.0 - smoothstep(4.0, 10.0, vSize));
  float alpha = vAlpha * edge;
  if (uDepthPass && alpha < 0.5) discard;
  outColor = vec4(col, alpha);
}
`;

/**
 * A plane a x + b y + c z + d = 0, met analytically along each ray: a
 * translucent sheet clipped to the box, its rim — where it crosses the
 * box's faces — drawn solid, with the depth of the point hit so what lies in
 * front of it hides it. It writes no depth, so whatever lies behind it — the
 * line where two planes cross, a point in it — shows through.
 */
function planeSheetFrag(coeffs: [string, string, string, string], params?: string[]): string {
  return `#version 300 es
precision highp float;
uniform vec3 uColor;
${paramDecls(params)}
out vec4 outColor;
${GLSL_PRELUDE}
${MARCH_COMMON}

void main() {
  vec2 ndc = ((gl_FragCoord.xy - uOrigin) / uRes) * 2.0 - 1.0;
  vec3 ro = unproject(vec3(ndc, -1.0));
  vec3 far = unproject(vec3(ndc, 1.0));
  vec3 rd = normalize(far - ro);
  vec3 n = vec3(${coeffs[0]}, ${coeffs[1]}, ${coeffs[2]});
  float d = ${coeffs[3]};
  float den = dot(n, rd);
  if (!(abs(den) > 1e-12 * length(n))) discard;
  float hitT = -(dot(n, ro) + d) / den;
  vec2 span = boxSpan(ro, rd);
  if (!(hitT >= max(span.x, 0.0) && hitT <= span.y)) discard;
  vec3 p = ro + rd * hitT;
  vec3 edge = min(p - uBoxLo, uBoxHi - p);
  float inside = min(min(edge.x, edge.y), edge.z);
  float w = hitT * 0.0015;
  float rim = 1.0 - smoothstep(w, 2.0 * w, inside);
  // Seen edge-on a sheet thins to nothing, so it takes a touch more colour.
  float facing = abs(den) / length(n);
  float a = mix(${PLANE_ALPHA.toFixed(3)} + 0.12 * (1.0 - facing), 0.95, rim);
  outColor = vec4(uColor, a);
  gl_FragDepth = depthOf(p);
}
`;
}
/** How opaque a plane's sheet is: enough to read as a surface, little
 *  enough that a line in it or behind it shows. */
const PLANE_ALPHA = 0.22;

/** z = 0 的柔和半透明参考平面，边缘平滑渐隐，网格间距与坐标轴一致。 */
const planeFrag = (): string => `#version 300 es
precision highp float;
uniform vec2 uStep;
out vec4 outColor;
${MARCH_COMMON}

float lineAlpha(float coord, float spacing, float footprint) {
  float d = abs(mod(coord + spacing * 0.5, spacing) - spacing * 0.5);
  return (1.0 - smoothstep(0.1, 1.25, d / footprint)) * smoothstep(3.0, 10.0, spacing / footprint);
}

void main() {
  vec2 ndc = ((gl_FragCoord.xy - uOrigin) / uRes) * 2.0 - 1.0;
  vec3 ro = unproject(vec3(ndc, -1.0));
  vec3 far = unproject(vec3(ndc, 1.0));
  vec3 rd = normalize(far - ro);
  if (abs(rd.z) < 1e-9) discard;
  float t = -ro.z / rd.z;
  if (t <= 0.0) discard;
  vec3 p = ro + rd * t;
  p.z = 0.0;
  vec2 footprint = max(fwidth(p.xy), vec2(1e-12));
  if (outsideBox(p)) discard;
  vec2 span = max(uBoxHi.xy - uBoxLo.xy, vec2(1e-6));
  vec2 inset = min(p.xy - uBoxLo.xy, uBoxHi.xy - p.xy) / span;
  // 边缘平滑羽化淡出，呈现类似 GeoGebra 3D 的轻盈柔和平面，避免生硬外框。
  float feather = smoothstep(0.0, 0.12, inset.x) * smoothstep(0.0, 0.12, inset.y);
  float baseAlpha = ${theme.dark ? '0.14' : '0.12'} * feather;
  float grid = uStep.x > 0.0 ? max(lineAlpha(p.x, uStep.x, footprint.x), lineAlpha(p.y, uStep.y, footprint.y)) : 0.0;
  float alpha = max(baseAlpha, grid * 0.22 * feather);
  if (alpha < 0.002) discard;
  outColor = vec4(${glslVec3(theme.plane)}, alpha);
  gl_FragDepth = depthOf(p);
}
`;

const AXES_VERT = `#version 300 es
layout(location=0) in vec3 aStart;
layout(location=1) in vec3 aEnd;
layout(location=2) in vec3 aColor;
layout(location=3) in vec3 aStyle;
uniform mat4 uVP;
uniform vec2 uRes;
out vec3 vColor;
out float vDash;
out float vOpacity;
out float vEdge;
out float vHalfWidth;
void main() {
  vec4 a = uVP * vec4(aStart, 1.0);
  vec4 b = uVP * vec4(aEnd, 1.0);
  // 先裁剪近端，再求屏幕宽度，避免放大后线段穿过相机时翻转。
  float nearA = a.z + a.w;
  float nearB = b.z + b.w;
  if (max(nearA, nearB) < 0.0) {
    gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
    return;
  }
  float start = 0.0, end = 1.0;
  if (nearA < 0.0) { start = nearA / (nearA - nearB); a = mix(a, b, start); }
  if (nearB < 0.0) { end = nearA / (nearA - nearB); b = mix(a, b, end); }
  vec2 line = (b.xy / b.w - a.xy / a.w) * uRes;
  vec2 normal = vec2(-line.y, line.x) / max(length(line), 1e-6);
  float side = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  bool startVertex = gl_VertexID < 2;
  vec4 p = startVertex ? a : b;
  float halfWidth = aStyle.y * 0.5;
  float pad = halfWidth + 0.85;
  p.xy += side * normal * (2.0 * pad) / uRes * p.w;
  vColor = aColor;
  vDash = aStyle.x * (startVertex ? start : end);
  vOpacity = aStyle.z;
  vEdge = side * pad;
  vHalfWidth = halfWidth;
  gl_Position = p;
}
`;

const AXES_FRAG = `#version 300 es
precision highp float;
in vec3 vColor;
in float vDash;
in float vOpacity;
in float vEdge;
in float vHalfWidth;
uniform bool uOccluded;
out vec4 outColor;
void main() {
  if (uOccluded && fract(vDash) >= 0.50) discard;
  float aa = 1.0 - smoothstep(vHalfWidth - 0.5, vHalfWidth + 0.75, abs(vEdge));
  if (aa <= 0.005) discard;
  outColor = vec4(vColor, vOpacity * aa * (uOccluded ? 0.42 : 0.96));
}
`;

/** 坐标轴沿线刻度圆点着色器：严格按轴线真实深度参与遮挡测试，任意视角均保持圆润。 */
const AXIS_TICK_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aColor;
uniform mat4 uVP;
uniform float uSize;
uniform float uRefDepth;
out vec3 vColor;
out float vSize;
void main() {
  vec4 p = uVP * vec4(aPos, 1.0);
  gl_Position = p;
  float depth = max(p.w, 1e-4);
  float size = clamp(uSize * uRefDepth / depth, uSize * 0.74, uSize * 1.24);
  gl_PointSize = size;
  vColor = aColor;
  vSize = size;
}
`;

const AXIS_TICK_FRAG = `#version 300 es
precision highp float;
uniform bool uOccluded;
in vec3 vColor;
in float vSize;
out vec4 outColor;
void main() {
  vec2 q = gl_PointCoord - 0.5;
  float r = length(q);
  if (r > 0.5) discard;
  float px = 1.0 / max(vSize, 1.0);
  float edge = 1.0 - smoothstep(0.5 - px * 1.25, 0.5, r);
  outColor = vec4(vColor, edge * (uOccluded ? 0.40 : 0.98));
}
`;

/** Lattice cells per axis: an N×N×N jittered lattice fills the camera box. */
const STREAMLINE_CELLS_N = 13;
/** Streamlines seeded in each lattice cell. */
const STREAMLINES_PER_CELL = 8;
/** Integration steps each way from a streamline's seed. */
const STREAMLINE_STEPS = 24;
/** Integration step as a fraction of the box half-width: a streamline spans
 *  about one half-width, long enough to read as flow. */
const STREAMLINE_STEP = 0.02;

/**
 * A 3D vector field as dense short streamlines, the space counterpart of the
 * 2D line-integral convolution (render2d vfieldFrag): each seed integrates
 * the unit field forward and back in the vertex shader, and alpha carries
 * the same Hann window times a travelling wave, so dashes drift downstream.
 * One instanced LINE_STRIP per seed; vertex i is i − N steps from the seed.
 */
function streamlineVert(comps: [string, string, string], params?: string[]): string {
  return `#version 300 es
layout(location=0) in vec4 aSeed;
uniform mat4 uVP;
uniform float uBoxR;
uniform vec3 uTarget;
uniform vec3 uEye;
uniform float t;
${paramDecls(params)}
out float vAlpha;
${GLSL_PRELUDE}
vec3 V(float x, float y, float z) { return vec3(${comps[0]}, ${comps[1]}, ${comps[2]}); }
vec3 dir(vec3 q) {
  vec3 v = V(q.x, q.y, q.z);
  float m = length(v);
  return (isnan(m) || isinf(m) || m < 1e-24) ? vec3(0.0) : v / m;
}
const int N = ${STREAMLINE_STEPS};
const float LAMBDA = 10.0; // wave length in steps
const float OMEGA = 4.0;   // wave angular speed (rad/s), as in 2D
void main() {
  int i = gl_VertexID - N;
  float h = uBoxR * ${STREAMLINE_STEP} * (i < 0 ? -1.0 : 1.0);
  vec3 p = uTarget + aSeed.xyz * uBoxR;
  bool alive = true;
  for (int k = 0; k < N; k++) {
    if (k >= abs(i)) break;
    vec3 d = dir(p);
    vec3 dm = dir(p + 0.5 * h * d);
    if (dot(d, d) == 0.0 || dot(dm, dm) == 0.0) { alive = false; break; }
    p += h * dm;
  }
  float s = float(i);
  float hann = 0.5 + 0.5 * cos(3.14159265 * s / float(N + 1));
  float wave = 0.5 + 0.5 * cos(6.2831853 * s / LAMBDA - OMEGA * t + aSeed.w);
  vec3 u = abs(p - uTarget) / uBoxR;
  float inBox = 1.0 - smoothstep(0.85, 1.0, max(u.x, max(u.y, u.z)));
  // Depth cue: full strength up to halfway between the near face and the
  // centre of the box, down to an eighth at the far face, so near flow
  // reads over the far side.
  float near = length(uEye - uTarget) - 0.5 * uBoxR;
  float depth = clamp((length(p - uEye) - near) / (1.5 * uBoxR), 0.0, 1.0);
  vAlpha = alive ? hann * wave * wave * inBox * mix(1.0, 0.125, depth) : 0.0;
  gl_Position = uVP * vec4(p, 1.0);
}
`;
}

const STREAMLINE_FRAG = `#version 300 es
precision highp float;
uniform vec3 uColor;
in float vAlpha;
out vec4 outColor;
void main() {
  if (vAlpha < 0.01) discard;
  outColor = vec4(uColor, vAlpha);
}
`;

/** A 2D row painted on a surface: the surface as a parametric surface's
 *  GLSL in u and v, the GLSL of x and y in u and v, and the row. */
export interface SurfacePaint {
  comps: [string, string, string];
  du?: [string, string, string];
  dv?: [string, string, string];
  xy: [string, string];
  /** A curve F = 0, a region F < 0 (edges its constraints'), a field F. */
  paint:
    | { kind: 'curve'; field: string }
    | { kind: 'region'; field: string; edges: string[] }
    /** `gain` multiplies F before it is shaded (0.6, as in 2D, without). */
    | { kind: 'scalar'; field: string; gain?: number };
  color: [number, number, number];
  params?: string[];
  uniforms?: Record<string, number>;
  /** A mesh of its own over the surface (a parametric region's), coarser
   *  or finer than the surface's: raised off it so it is not lost under
   *  the surface's facets (psurfVert). */
  lift?: boolean;
}

export interface Scene3D {
  /** 2D rows painted on a panel's surface (lib/surface-map.ts). */
  paints?: SurfacePaint[];
  implicits: Array<Surface3D & { grad?: [string, string, string] }>;
  psurfaces: Array<{
    uniforms?: Record<string, number>;
    comps: [string, string, string];
    du?: [string, string, string];
    dv?: [string, string, string];
    color: [number, number, number];
    params?: string[];
    /** A scalar in u and v the surface is coloured by, and the gain that
     *  brings its typical size to about 1. */
    paint?: string;
    gain?: number;
  }>;
  curves: Array<{
    pts: Float32Array;
    color: [number, number, number];
    arrow?: boolean;
    /** Closed, with its first vertex repeated last: fill it as a fan. */
    fill?: boolean;
    fade?: boolean;
    alpha?: number;
  }>;
  /** Disconnected segments (comb teeth, hull edges), drawn as vertex pairs.
   * Retained arrays are immutable and can keep their GPU buffers. */
  segments: Array<{ pts: Float32Array; color: [number, number, number]; retained?: boolean; alpha?: number }>;
  /** Indexed position+normal meshes (curve tubes, hull solids) with material UVs. */
  tubes: Array<{
    positions: Float32Array;
    normals: Float32Array;
    /** Per-vertex (arclength fraction, ring-angle fraction). */
    uvs: Float32Array;
    indices: Uint32Array;
    /** Checker cell counts along (length, circumference). */
    cells: [number, number];
    color: [number, number, number];
    /** All four geometry arrays are immutable and can keep their GPU buffers. */
    retained?: boolean;
  }>;
  /** Dots. `group` is the row a point came from: consecutive points of one
   *  group (and colour) are a cloud, sized and faded together. */
  points: Array<{
    pos: [number, number, number];
    color: [number, number, number];
    label?: string;
    group?: unknown;
    hot?: boolean;
  }>;
  /** Planes a x + b y + c z + d = 0, the GLSL of [a, b, c, d]: drawn
   *  translucent over everything opaque, outlined where they meet the box. */
  planes?: Array<{
    coeffs: [string, string, string, string];
    color: [number, number, number];
    params?: string[];
    uniforms?: Record<string, number>;
  }>;
  /** `label(point, "text")` rows: text only, no point sprite. */
  texts?: Array<{
    pos: [number, number, number];
    text: string;
    color: [number, number, number];
    hot?: boolean;
    alpha?: number;
  }>;
  /** Fields in space, drawn as clouds (see volumeFrag); `scale` is the size
   *  of the field that draws densest, for the box of half-width r at center. */
  volumes?: Array<{
    field: string;
    scale: (center: readonly number[], r: number) => number;
    color: [number, number, number];
    params?: string[];
    uniforms?: Record<string, number>;
  }>;
  /** 3D vector fields drawn as animated streamlines (see streamlineVert). */
  streamlines?: Array<{
    comps: [string, string, string];
    color: [number, number, number];
    params?: string[];
    uniforms?: Record<string, number>;
  }>;
}

const GRID_N = 160;

/** Pixels a raymarch of the surfaces may cover in a frame where the view
 *  or the surfaces changed. A larger panel draws them at 1/2 (or 1/4 …) the
 *  resolution on such frames, then refines at rest (drawImplicits). */
const MOVING_PIXELS = 2e6;
/** Rays per pixel the surfaces average once at rest: the first through the
 *  pixel's center, the rest jittered within it. */
const AA_SAMPLES = 8;
/** How long the surfaces must hold still before refining begins: during a
 *  drag the gaps between moves would otherwise each draw a refinement pass,
 *  as costly as the drag's own frames, only for the next move to discard it. */
const REST_MS = 150;

/** Sample k's offset within the pixel, in (−½, ½)²: the Halton (2, 3)
 *  sequence, which covers the pixel evenly at every count. */
function haltonJitter(k: number): [number, number] {
  const halton = (i: number, base: number) => {
    let f = 1;
    let r = 0;
    for (; i > 0; i = Math.floor(i / base)) {
      f /= base;
      r += f * (i % base);
    }
    return r;
  };
  return [halton(k, 2) - 0.5, halton(k, 3) - 0.5];
}

/** An offscreen color and depth pair the implicit surfaces raymarch into. */
interface SurfaceTarget {
  fb: WebGLFramebuffer;
  color: WebGLTexture;
  depth: WebGLTexture;
  w: number;
  h: number;
}

/** A panel's surfaces as last drawn, and how far their refinement has got. */
interface SurfaceState {
  full: SurfaceTarget;
  low: SurfaceTarget | null;
  /** Everything the surfaces' pixels depend on but time. */
  key: string;
  time: number;
  /** The grid × grid cells still to draw at full resolution, in order. */
  cells: Array<[number, number]>;
  grid: number;
  /** The sample the cells belong to: 0 unjittered, up to AA_SAMPLES − 1. */
  sample: number;
  /** performance.now() when the key last changed. */
  changedAt: number;
  used: boolean;
}

/** The cells of a grid × grid block (grid a power of two) in ordered-dither
 *  order, so each pass spreads its samples evenly over the block. */
function ditherOrder(grid: number): Array<[number, number]> {
  const cells: Array<[number, number, number]> = [];
  const levels = Math.log2(grid);
  for (let y = 0; y < grid; y++)
    for (let x = 0; x < grid; x++) {
      let rank = 0;
      for (let i = 0; i < levels; i++)
        rank += [0, 2, 3, 1][((y >> i) & 1) * 2 + ((x >> i) & 1)] * 4 ** (levels - 1 - i);
      cells.push([x, y, rank]);
    }
  return cells.sort((a, b) => a[2] - b[2]).map(([x, y]) => [x, y]);
}

export interface Frame3D extends Frame {
  coordinates?: Coordinates3DSpec;
  referencePlane?: boolean;
  pixelRatio?: number;
  previousAxisSteps?: ReadonlyArray<number | undefined>;
}

/** 浅色主题 XYZ 坐标轴配色（对齐现代科研风调色板：朱红 / 翠绿 / 钴蓝）。 */
const axisColors: Vec3[] = [
  [0.851, 0.22, 0.227], // X #D9383A
  [0.086, 0.541, 0.29], // Y #168A4A
  [0.114, 0.357, 0.839], // Z #1D5BD6
];
/** 深色主题 XYZ 坐标轴配色。 */
const axisColorsDark: Vec3[] = [
  [0.949, 0.427, 0.427], // X #F26D6D
  [0.29, 0.871, 0.502], // Y #4ADE80
  [0.376, 0.647, 0.98], // Z #60A5FA
];

/** 返回轴线在相机视锥中的参数区间，包含穿过近裁剪面的轴线。 */
function visibleSegment(vp: Mat4, start: Vec3, end: Vec3): [number, number] | null {
  const transform = (p: Vec3) => [0, 1, 2, 3].map(i => vp[i] * p[0] + vp[i + 4] * p[1] + vp[i + 8] * p[2] + vp[i + 12]);
  const a = transform(start);
  const b = transform(end);
  let first = 0;
  let last = 1;
  for (let i = 0; i < 3; i++) {
    for (const sign of [-1, 1]) {
      const d0 = a[3] + sign * a[i];
      const d1 = b[3] + sign * b[i];
      if (d0 < 0 && d1 < 0) return null;
      if (d0 < 0) first = Math.max(first, d0 / (d0 - d1));
      if (d1 < 0) last = Math.min(last, d0 / (d0 - d1));
    }
  }
  return first < last ? [first, last] : null;
}

const TICK_PIXELS = 36;
const MAX_AXIS_TICKS = 80;

function automaticStep(unitsPerPixel: number, previous: number | undefined): number {
  const step = niceSpacing(unitsPerPixel, TICK_PIXELS).major;
  if (previous === undefined) return step;
  // 留出切换余量。缓慢来回移动时，刻度不会在两个档位间反复切换。
  if (step < previous && step / unitsPerPixel < TICK_PIXELS * 1.12) return previous;
  if (step > previous && previous / unitsPerPixel > TICK_PIXELS * 0.88) return previous;
  return step;
}

export function axisLayout(frame: Frame3D, bounds: Box3D, index: number, vp: Mat4, w: number, h: number) {
  const name = axes3D[index];
  const [lo, hi] = axisRange3D(frame.coordinates, name);
  const base = bounds.lo.map((a, i) => Math.min(bounds.hi[i], Math.max(a, 0))) as Vec3;
  const point = (value: number): Vec3 => {
    const p: Vec3 = [...base];
    p[index] = value;
    return p;
  };
  const visible = visibleSegment(vp, point(lo), point(hi));
  const toValue = (t: number) => lo + (hi - lo) * t;
  // 用可见轴线中部的投影估算屏幕比例，避免透视下近端把刻度挤到远端。
  const [from, to] = visible ? visible.map(toValue) : [lo, hi];
  const inset = (to - from) * 0.25;
  const a = visible && projectToScreen(vp, point(from + inset), w, h);
  const b = visible && projectToScreen(vp, point(to - inset), w, h);
  const pixels = a && b ? Math.hypot(b[0] - a[0], b[1] - a[1]) : 0;
  const fixed = frame.coordinates?.steps?.[name];
  const step =
    fixed ??
    (pixels >= 1 && inset > 0
      ? automaticStep((2 * inset) / pixels, frame.previousAxisSteps?.[index])
      : niceSpacing((hi - lo) / 6, 1).major);
  const ticks: number[] = [];
  if (visible && pixels >= 1) {
    // 只生成画面内的刻度。AI 指定的间隔在过密时以固定倍数抽样。
    const span = fixed === undefined ? to - from : hi - lo;
    const spacing = step * Math.max(1, Math.ceil(span / step / MAX_AXIS_TICKS));
    const first = Math.ceil(from / spacing - 1e-8);
    const last = Math.floor(to / spacing + 1e-8);
    for (let i = 0; i <= Math.min(MAX_AXIS_TICKS, last - first); i++) ticks.push((first + i) * spacing);
  }
  return {
    name,
    lo,
    hi,
    point,
    ticks,
    step,
    autoStep: fixed === undefined ? step : undefined,
    color: (theme.dark ? axisColorsDark : axisColors)[index],
  };
}

type AxisLayout = ReturnType<typeof axisLayout>;

export class Renderer3D {
  private geometry: RetainedGeometry;
  private cache: ProgramCache;
  private axesProgram: WebGLProgram;
  private axesVao: WebGLVertexArrayObject;
  private axesBuffer: WebGLBuffer;
  private vectorShaftVao: WebGLVertexArrayObject;
  private vectorShaftBuffer: WebGLBuffer;
  private axisTicksProgram: WebGLProgram;
  private axisTicksVao: WebGLVertexArrayObject;
  private axisTicksBuffer: WebGLBuffer;
  private axesLabels: AxisLabels3D;
  private lineProgram: WebGLProgram;
  private pointProgram: WebGLProgram;
  private tubeProgram: WebGLProgram;
  private dynVao: WebGLVertexArrayObject;
  private dynBuf: WebGLBuffer;
  private pointVao: WebGLVertexArrayObject;
  private pointBuf: WebGLBuffer;
  /** The largest dot the device draws, held to POINT_MAX_PX. */
  private maxPointPx: number;
  private tubeVao: WebGLVertexArrayObject;
  private tubePosBuf: WebGLBuffer;
  private tubeNrmBuf: WebGLBuffer;
  private tubeUvBuf: WebGLBuffer;
  private tubeIdxBuf: WebGLBuffer;
  private coneProgram: WebGLProgram;
  private coneVao: WebGLVertexArrayObject;
  private coneInstBuf: WebGLBuffer;
  private coneIndexCount: number;
  private gridVao: WebGLVertexArrayObject;
  private gridIndexCount: number;
  private streamlineVao!: WebGLVertexArrayObject;
  private streamlineSeeds = 0;
  /** Per panel, by its viewport origin. */
  private surfaceStates = new Map<string, SurfaceState>();

  constructor(
    private gl: WebGL2RenderingContext,
    private quad: { draw(): void },
  ) {
    this.geometry = new RetainedGeometry(gl);
    this.cache = new ProgramCache(gl);
    this.axesProgram = compileProgram(gl, AXES_VERT, AXES_FRAG);
    this.axisTicksProgram = compileProgram(gl, AXIS_TICK_VERT, AXIS_TICK_FRAG);
    this.axesLabels = new AxisLabels3D(gl);
    this.lineProgram = compileProgram(gl, LINE_VERT, LINE_FRAG);
    this.pointProgram = compileProgram(gl, POINT_VERT, POINT_FRAG);
    this.dynVao = gl.createVertexArray()!;
    this.dynBuf = gl.createBuffer()!;
    gl.bindVertexArray(this.dynVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    // Point dots: position, colour and size/fade, interleaved (see pointVertices).
    this.pointVao = gl.createVertexArray()!;
    this.pointBuf = gl.createBuffer()!;
    gl.bindVertexArray(this.pointVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointBuf);
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, POINT_STRIDE * 4, i * 12);
    }
    gl.bindVertexArray(null);
    const sizes = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array | null;
    this.maxPointPx = Math.max(POINT_MIN_PX, Math.min(POINT_MAX_PX, sizes?.[1] ?? POINT_MAX_PX));

    // Dynamic indexed mesh (curve tubes): separate position/normal/uv buffers.
    this.tubeProgram = compileProgram(gl, TUBE_VERT, TUBE_FRAG);
    this.tubeVao = gl.createVertexArray()!;
    this.tubePosBuf = gl.createBuffer()!;
    this.tubeNrmBuf = gl.createBuffer()!;
    this.tubeUvBuf = gl.createBuffer()!;
    this.tubeIdxBuf = gl.createBuffer()!;
    gl.bindVertexArray(this.tubeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tubePosBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tubeNrmBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tubeUvBuf);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.tubeIdxBuf);
    gl.bindVertexArray(null);

    const cone = buildUnitCone();
    this.coneProgram = compileProgram(gl, CONE_VERT, CONE_FRAG);
    this.coneVao = gl.createVertexArray()!;
    this.coneInstBuf = gl.createBuffer()!;
    this.coneIndexCount = cone.indices.length;
    gl.bindVertexArray(this.coneVao);
    const conePos = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, conePos);
    gl.bufferData(gl.ARRAY_BUFFER, cone.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    const coneNrm = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, coneNrm);
    gl.bufferData(gl.ARRAY_BUFFER, cone.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.coneInstBuf);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 32, 12);
    gl.vertexAttribDivisor(3, 1);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 2, gl.FLOAT, false, 32, 24);
    gl.vertexAttribDivisor(4, 1);
    const coneIdx = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, coneIdx);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, cone.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    // Static (u,v) unit-square grid, displaced per-surface in the vertex shader.
    const uvs = new Float32Array(GRID_N * GRID_N * 2);
    for (let j = 0; j < GRID_N; j++) {
      for (let i = 0; i < GRID_N; i++) {
        uvs[(j * GRID_N + i) * 2] = i / (GRID_N - 1);
        uvs[(j * GRID_N + i) * 2 + 1] = j / (GRID_N - 1);
      }
    }
    const indices = new Uint32Array((GRID_N - 1) * (GRID_N - 1) * 6);
    let k = 0;
    for (let j = 0; j < GRID_N - 1; j++) {
      for (let i = 0; i < GRID_N - 1; i++) {
        const a = j * GRID_N + i;
        indices[k++] = a;
        indices[k++] = a + 1;
        indices[k++] = a + GRID_N;
        indices[k++] = a + 1;
        indices[k++] = a + GRID_N + 1;
        indices[k++] = a + GRID_N;
      }
    }
    this.gridIndexCount = indices.length;
    this.gridVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.gridVao);
    const uvBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const idxBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.initStreamlineSeeds();
    this.axesVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.axesVao);
    this.axesBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.axesBuffer);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 48, 12 * i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);

    this.vectorShaftVao = gl.createVertexArray()!;
    this.vectorShaftBuffer = gl.createBuffer()!;
    gl.bindVertexArray(this.vectorShaftVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vectorShaftBuffer);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 48, 12 * i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);

    this.axisTicksVao = gl.createVertexArray()!;
    this.axisTicksBuffer = gl.createBuffer()!;
    gl.bindVertexArray(this.axisTicksVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.axisTicksBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindVertexArray(null);
  }

  clearGeometry() {
    this.geometry.clear();
  }

  /** Jittered lattice seeds in the unit box, each with a wave phase. */
  private initStreamlineSeeds(): void {
    const { gl } = this;
    const n = STREAMLINE_CELLS_N;
    const seeds = new Float32Array(n * n * n * STREAMLINES_PER_CELL * 4);
    let hash = 0x2545f491;
    const random = () => {
      hash ^= hash << 13;
      hash ^= hash >>> 17;
      hash ^= hash << 5;
      return (hash >>> 0) / 4294967296;
    };
    let o = 0;
    for (let k = 0; k < n; k++)
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; i++)
          for (let c = 0; c < STREAMLINES_PER_CELL; c++) {
            seeds[o++] = -1 + (2 * (i + random())) / n;
            seeds[o++] = -1 + (2 * (j + random())) / n;
            seeds[o++] = -1 + (2 * (k + random())) / n;
            seeds[o++] = 2 * Math.PI * random();
          }
    this.streamlineSeeds = n * n * n * STREAMLINES_PER_CELL;
    this.streamlineVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.streamlineVao);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.bindVertexArray(null);
  }

  render(cam: Camera3D, scene: Scene3D, time = 0, env: Record<string, number> = {}, frame: Frame3D = {}) {
    const surfaces = scene.implicits;
    const { gl } = this;
    const { x: ox, y: oy, w, h } = frame.vp ?? { x: 0, y: 0, w: gl.drawingBufferWidth, h: gl.drawingBufferHeight };
    const grid = frame.grid ?? 'axes';
    const coordinates = frame.coordinates;
    const bounds = bounds3D(coordinates);
    const showGrid = coordinates?.grid ?? grid === 'on';
    gl.viewport(ox, oy, w, h);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    const { vp, invVp, eye } = cameraMatrices(cam, w / h);
    const boxR = cameraBoxR(cam);
    const dpr = frame.pixelRatio ?? 1;
    const axes = axes3D.map((_, i) => axisLayout(frame, bounds, i, vp, w / dpr, h / dpr));

    const setCommon = (prog: WebGLProgram) => {
      gl.useProgram(prog);
      gl.uniformMatrix4fv(gl.getUniformLocation(prog, 'uVP'), false, vp);
      const inv = gl.getUniformLocation(prog, 'uInvVP');
      if (inv) gl.uniformMatrix4fv(inv, false, invVp);
      const res = gl.getUniformLocation(prog, 'uRes');
      if (res) gl.uniform2f(res, w, h);
      const origin = gl.getUniformLocation(prog, 'uOrigin');
      if (origin) gl.uniform2f(origin, ox, oy);
      const box = gl.getUniformLocation(prog, 'uBoxR');
      if (box) gl.uniform1f(box, boxR);
      const boxLo = gl.getUniformLocation(prog, 'uBoxLo');
      if (boxLo) gl.uniform3fv(boxLo, bounds.lo);
      const boxHi = gl.getUniformLocation(prog, 'uBoxHi');
      if (boxHi) gl.uniform3fv(boxHi, bounds.hi);
      const clip = gl.getUniformLocation(prog, 'uClipSurface');
      if (clip) gl.uniform1i(clip, coordinates?.bounds ? 1 : 0);
      const surfaceGrid = gl.getUniformLocation(prog, 'uSurfaceGrid');
      if (surfaceGrid) gl.uniform1i(surfaceGrid, showGrid ? 1 : 0);
      const tLoc = gl.getUniformLocation(prog, 't');
      if (tLoc) gl.uniform1f(tLoc, time);
    };
    const setParams = (prog: WebGLProgram, params?: string[], uniforms?: Record<string, number>) => {
      for (const p of params ?? []) {
        const loc = gl.getUniformLocation(prog, uniformName(p));
        if (loc) gl.uniform1f(loc, uniforms?.[uniformName(p)] ?? env[p] ?? 0);
      }
    };

    // 轴线、实心圆锥箭头和沿轴圆点刻度走深度测试，曲面可遮挡它们并呈现虚线/淡化穿透效果。
    let axisSegmentCount = 0;
    let axisTickCount = 0;
    const axisCones: Array<{ color: Vec3; instance: Float32Array }> = [];
    const axisArrowLens: number[] = [0, 0, 0];
    const drawAxes = (occluded: boolean) => {
      setCommon(this.axesProgram);
      gl.uniform1i(gl.getUniformLocation(this.axesProgram, 'uOccluded'), occluded ? 1 : 0);
      gl.bindVertexArray(this.axesVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, axisSegmentCount);
      if (axisTickCount) {
        setCommon(this.axisTicksProgram);
        gl.uniform1i(gl.getUniformLocation(this.axisTicksProgram, 'uOccluded'), occluded ? 1 : 0);
        gl.uniform1f(gl.getUniformLocation(this.axisTicksProgram, 'uSize'), 5.4 * dpr);
        gl.uniform1f(gl.getUniformLocation(this.axisTicksProgram, 'uRefDepth'), cam.radius);
        gl.bindVertexArray(this.axisTicksVao);
        gl.drawArrays(gl.POINTS, 0, axisTickCount);
      }
      if (axisCones.length) {
        setCommon(this.coneProgram);
        gl.uniform3f(gl.getUniformLocation(this.coneProgram, 'uEye'), ...eye);
        gl.uniform1f(gl.getUniformLocation(this.coneProgram, 'uAlpha'), occluded ? 0.38 : 1);
        gl.bindVertexArray(this.coneVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.coneInstBuf);
        gl.enable(gl.CULL_FACE);
        for (const cone of axisCones) {
          gl.uniform3f(gl.getUniformLocation(this.coneProgram, 'uColor'), ...cone.color);
          gl.bufferData(gl.ARRAY_BUFFER, cone.instance, gl.DYNAMIC_DRAW);
          gl.drawElementsInstanced(gl.TRIANGLES, this.coneIndexCount, gl.UNSIGNED_SHORT, 0, 1);
        }
        gl.disable(gl.CULL_FACE);
      }
      gl.bindVertexArray(null);
    };
    if (grid !== 'off') {
      const vertices: number[] = [];
      const tickVertices: number[] = [];
      axes.forEach(({ lo, hi, point, color, ticks }, i) => {
        const segment = (a: Vec3, b: Vec3, dash = 0, width = 2.0, opacity = 1) =>
          vertices.push(...a, ...b, ...color, dash, width * dpr, opacity);
        const arrowLen = Math.min(0.085 * (hi - lo), (19 * cam.radius * dpr) / h);
        axisArrowLens[i] = arrowLen;
        const shaftEnd = Math.max(lo, hi - arrowLen);
        segment(point(lo), point(shaftEnd), Math.min(1e4, ((shaftEnd - lo) * h) / (12 * cam.radius)));
        if (arrowLen > 1e-6) {
          const tip = point(hi);
          const dir: Vec3 = [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0];
          axisCones.push({
            color,
            instance: new Float32Array([...tip, ...dir, arrowLen * 0.32, arrowLen]),
          });
        }
        for (const tick of ticks) {
          if (Math.abs(tick) < 1e-12 || tick > hi - arrowLen * 1.1) continue;
          tickVertices.push(...point(tick), ...color);
        }
      });
      gl.bindBuffer(gl.ARRAY_BUFFER, this.axesBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
      axisSegmentCount = vertices.length / 12;
      if (tickVertices.length) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.axisTicksBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(tickVertices), gl.DYNAMIC_DRAW);
        axisTickCount = tickVertices.length / 6;
      }
    }

    let surfaceState: SurfaceState | undefined;
    let surfaceKey = '';
    if (surfaces.length) {
      const drawSurfaces = (res: [number, number], chunk: [number, number, number], jitter: [number, number]) => {
        for (const s of surfaces) {
          let prog: WebGLProgram;
          try {
            prog = this.cache.get(QUAD_VERT, surfaceFrag(s.field, s.grad, s.params));
          } catch (e) {
            console.error(e);
            continue;
          }
          setCommon(prog);
          setParams(prog, s.params, s.uniforms);
          // Offscreen: the target's own pixels, which may be coarser than the panel's.
          gl.uniform2f(gl.getUniformLocation(prog, 'uRes'), ...res);
          gl.uniform2f(gl.getUniformLocation(prog, 'uOrigin'), 0, 0);
          gl.uniform3i(gl.getUniformLocation(prog, 'uChunk'), ...chunk);
          gl.uniform2f(gl.getUniformLocation(prog, 'uJitter'), ...jitter);
          gl.uniform3f(gl.getUniformLocation(prog, 'uColor'), ...s.color);
          gl.uniform3f(gl.getUniformLocation(prog, 'uEye'), ...eye);
          this.quad.draw();
        }
      };
      // What the surfaces' pixels depend on, bar time: a frame that changes
      // none of it (a hover, an edit to another row) reuses them as drawn.
      const key = JSON.stringify([
        Array.from(vp),
        bounds,
        showGrid,
        w,
        h,
        surfaces.map(s => [
          s.field,
          s.grad,
          s.color,
          (s.params ?? []).map(p => s.uniforms?.[uniformName(p)] ?? env[p] ?? 0),
        ]),
      ]);
      const timed = surfaces.some(s => /\bt\b/.test([s.field, ...(s.grad ?? [])].join(' ')));
      const id = `${ox},${oy}`;
      this.drawImplicits(id, w, h, key, timed ? time : 0, drawSurfaces);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(ox, oy, w, h);
      surfaceState = this.surfaceStates.get(id)!;
      this.composite(surfaceState.full, ox, oy);
      // A cloud stops at the surfaces, so it redraws when they do — and once
      // more when their full-resolution depth is in.
      surfaceKey = `${key}|${surfaceState.grid === 1 || surfaceState.sample > 0 || !surfaceState.cells.length}|${timed ? time : 0}`;
    }

    for (const s of scene.psurfaces) {
      let prog: WebGLProgram;
      try {
        prog = this.cache.get(psurfVert(s.comps, s.params), psurfFrag(s.comps, s.du, s.dv, s.params, s.paint));
      } catch (e) {
        console.error(e);
        continue;
      }
      setCommon(prog);
      setParams(prog, s.params, s.uniforms);
      gl.uniform3f(gl.getUniformLocation(prog, 'uColor'), ...s.color);
      gl.uniform3f(gl.getUniformLocation(prog, 'uEye'), ...eye);
      if (s.paint) gl.uniform1f(gl.getUniformLocation(prog, 'uGain'), s.gain ?? 1);
      gl.bindVertexArray(this.gridVao);
      gl.drawElements(gl.TRIANGLES, this.gridIndexCount, gl.UNSIGNED_INT, 0);
      gl.bindVertexArray(null);
    }

    // Rows painted on a surface: over it, pulled a hair toward the eye so
    // they win its depth test, and translucent, so they leave depth alone.
    if (scene.paints?.length) {
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(-1, -4);
      gl.depthMask(false);
      for (const s of scene.paints) {
        let prog: WebGLProgram;
        try {
          prog = this.cache.get(
            psurfVert(s.comps, s.params, s.lift),
            paintFrag(s.comps, s.du, s.dv, s.xy, s.paint, s.params),
          );
        } catch (e) {
          console.error(e);
          continue;
        }
        setCommon(prog);
        setParams(prog, s.params, s.uniforms);
        gl.uniform3f(gl.getUniformLocation(prog, 'uColor'), ...s.color);
        gl.uniform3f(gl.getUniformLocation(prog, 'uEye'), ...eye);
        if (s.paint.kind === 'scalar') gl.uniform1f(gl.getUniformLocation(prog, 'uGain'), s.paint.gain ?? 0.6);
        gl.bindVertexArray(this.gridVao);
        gl.drawElements(gl.TRIANGLES, this.gridIndexCount, gl.UNSIGNED_INT, 0);
        gl.bindVertexArray(null);
      }
      gl.depthMask(true);
      gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    // CPU-built lit meshes: tubes and hull solids. Pushed a hair back so a
    // hull's edge lines, which lie exactly in its faces, stay on top of them.
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 1);
    for (const tube of scene.tubes) {
      setCommon(this.tubeProgram);
      gl.uniform3f(gl.getUniformLocation(this.tubeProgram, 'uColor'), ...tube.color);
      gl.uniform3f(gl.getUniformLocation(this.tubeProgram, 'uEye'), ...eye);
      gl.uniform2f(gl.getUniformLocation(this.tubeProgram, 'uCells'), ...tube.cells);
      if (tube.retained) {
        this.geometry.bind(
          tube.positions,
          [
            { data: tube.positions, size: 3 },
            { data: tube.normals, size: 3 },
            { data: tube.uvs, size: 2 },
          ],
          tube.indices,
        );
      } else {
        gl.bindVertexArray(this.tubeVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.tubePosBuf);
        gl.bufferData(gl.ARRAY_BUFFER, tube.positions, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.tubeNrmBuf);
        gl.bufferData(gl.ARRAY_BUFFER, tube.normals, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.tubeUvBuf);
        gl.bufferData(gl.ARRAY_BUFFER, tube.uvs, gl.DYNAMIC_DRAW);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, tube.indices, gl.DYNAMIC_DRAW);
      }
      gl.drawElements(gl.TRIANGLES, tube.indices.length, gl.UNSIGNED_INT, 0);
      gl.bindVertexArray(null);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);

    // CPU-sampled parametric curves and points.
    // 三维向量箭头按屏幕像素约束上限（约 14px），略秀气于坐标轴圆锥（约 19px），避免在大画布下膨胀失调。
    const vectorArrowMax = Math.min(0.03 * boxR, (14 * cam.radius * dpr) / h);
    gl.bindVertexArray(this.dynVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    for (const c of scene.curves) {
      const cones = c.arrow ? arrowConeInstances(c.pts, finiteRuns(c.pts), boxR, vectorArrowMax) : null;
      const pts = cones ? cones.shafts : c.pts;
      const alpha = c.alpha ?? 1;
      // One strip per finite run: a NaN vertex inside a strip is undefined
      // behaviour in GL, not a pen lift. A lattice of 2-point glyphs packs
      // as LINES so hundreds of arrows are one draw.
      const runs = finiteRuns(pts);
      const thickVectors =
        c.arrow && !c.fade && !c.fill && runs.length > 0 && runs.length <= 64 && runs.every(([, n]) => n === 2);
      if (thickVectors) {
        const shafts: number[] = [];
        for (const [first] of runs) {
          const i = first * 3;
          shafts.push(
            pts[i],
            pts[i + 1],
            pts[i + 2],
            pts[i + 3],
            pts[i + 4],
            pts[i + 5],
            ...c.color,
            0,
            1.8 * dpr,
            alpha,
          );
        }
        setCommon(this.axesProgram);
        gl.uniform1i(gl.getUniformLocation(this.axesProgram, 'uOccluded'), 0);
        gl.bindVertexArray(this.vectorShaftVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vectorShaftBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(shafts), gl.DYNAMIC_DRAW);
        gl.depthMask(false);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, runs.length);
        gl.depthMask(true);
        gl.bindVertexArray(this.dynVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
      } else {
        setCommon(this.lineProgram);
        gl.uniform3f(gl.getUniformLocation(this.lineProgram, 'uColor'), ...c.color);
        gl.bufferData(gl.ARRAY_BUFFER, pts, gl.DYNAMIC_DRAW);
        gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uAlpha'), alpha);
        gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uFade'), c.fade ? 1 : 0);
        gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uCount'), pts.length / 3);
        if (c.fill) {
          gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uAlpha'), 0.18 * alpha);
          gl.depthMask(false);
          gl.drawArrays(gl.TRIANGLE_FAN, 0, pts.length / 3 - 1);
          gl.depthMask(true);
          gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uAlpha'), alpha);
        }
        const glyphLattice = c.arrow && runs.length > 1 && runs.every(([, n]) => n === 2);
        if (glyphLattice) {
          const packed = new Float32Array(runs.length * 6);
          let o = 0;
          for (const [first] of runs) {
            const i = first * 3;
            packed[o++] = pts[i];
            packed[o++] = pts[i + 1];
            packed[o++] = pts[i + 2];
            packed[o++] = pts[i + 3];
            packed[o++] = pts[i + 4];
            packed[o++] = pts[i + 5];
          }
          gl.bufferData(gl.ARRAY_BUFFER, packed, gl.DYNAMIC_DRAW);
          gl.drawArrays(gl.LINES, 0, runs.length * 2);
        } else {
          for (const [first, count] of runs) gl.drawArrays(gl.LINE_STRIP, first, count);
        }
      }
      if (cones && cones.count) {
        setCommon(this.coneProgram);
        gl.uniform3f(gl.getUniformLocation(this.coneProgram, 'uColor'), ...c.color);
        gl.uniform3f(gl.getUniformLocation(this.coneProgram, 'uEye'), ...eye);
        gl.uniform1f(gl.getUniformLocation(this.coneProgram, 'uAlpha'), alpha);
        gl.bindVertexArray(this.coneVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.coneInstBuf);
        gl.bufferData(gl.ARRAY_BUFFER, cones.instances, gl.DYNAMIC_DRAW);
        gl.drawElementsInstanced(gl.TRIANGLES, this.coneIndexCount, gl.UNSIGNED_SHORT, 0, cones.count);
        gl.bindVertexArray(this.dynVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
      }
    }
    for (const s of scene.segments) {
      setCommon(this.lineProgram);
      gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uAlpha'), s.alpha ?? 1);
      gl.uniform1f(gl.getUniformLocation(this.lineProgram, 'uFade'), 0);
      gl.uniform3f(gl.getUniformLocation(this.lineProgram, 'uColor'), ...s.color);
      if (s.retained) this.geometry.bind(s.pts, [{ data: s.pts, size: 3 }]);
      else {
        gl.bindVertexArray(this.dynVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
        gl.bufferData(gl.ARRAY_BUFFER, s.pts, gl.DYNAMIC_DRAW);
      }
      gl.drawArrays(gl.LINES, 0, s.pts.length / 3);
    }
    if (scene.points.length) {
      // One upload and two draws for every point in the scene: a 10 000-point
      // cloud is not 10 000 draws (see POINT_VERT for the two passes).
      setCommon(this.pointProgram);
      gl.uniform3f(gl.getUniformLocation(this.pointProgram, 'uEye'), ...eye);
      const rimColor: Vec3 = theme.dark ? theme.bg : [1, 1, 1];
      gl.uniform3f(gl.getUniformLocation(this.pointProgram, 'uRimColor'), ...rimColor);
      const liftK = (POINT_LIFT * Math.tan(FOV / 2)) / h;
      gl.uniform1f(gl.getUniformLocation(this.pointProgram, 'uLiftK'), Number.isFinite(liftK) ? liftK : 0);
      // Framebuffer pixels per world unit, times the depth.
      const pxK = h / (2 * Math.tan(FOV / 2));
      gl.uniform1f(gl.getUniformLocation(this.pointProgram, 'uPxK'), pxK);
      gl.uniform1f(gl.getUniformLocation(this.pointProgram, 'uMaxPx'), this.maxPointPx);
      const verts = pointVertices(vp, scene.points, {
        loneD: (POINT_PX * cam.radius) / pxK,
        minD: (POINT_CLOUD_MIN_PX * cam.radius) / pxK,
        minSpan: boxR,
      });
      gl.bindVertexArray(this.pointVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pointBuf);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
      const uDepthPass = gl.getUniformLocation(this.pointProgram, 'uDepthPass');
      gl.uniform1i(uDepthPass, 0);
      gl.depthMask(false);
      gl.drawArrays(gl.POINTS, 0, scene.points.length);
      gl.depthMask(true);
      gl.uniform1i(uDepthPass, 1);
      gl.colorMask(false, false, false, false);
      gl.drawArrays(gl.POINTS, 0, scene.points.length);
      gl.colorMask(true, true, true, true);
    }
    gl.bindVertexArray(null);

    // Planes over everything opaque, translucent: depth-tested, writing none.
    for (const s of scene.planes ?? []) {
      let prog: WebGLProgram;
      try {
        prog = this.cache.get(QUAD_VERT, planeSheetFrag(s.coeffs, s.params));
      } catch (e) {
        console.error(e);
        continue;
      }
      setCommon(prog);
      setParams(prog, s.params, s.uniforms);
      gl.uniform3f(gl.getUniformLocation(prog, 'uColor'), ...s.color);
      gl.depthMask(false);
      this.quad.draw();
      gl.depthMask(true);
    }

    // Clouds over everything opaque, raymarched like the surfaces — as
    // costly, so drawn progressively the same way, into targets of their own:
    // one for the part of each ray beyond the grid's plane, drawn now, and one
    // for the part before it, drawn over the grid (see volumeFrag).
    const volumes = scene.volumes ?? [];
    const volR = volumeRadius(cam);
    const scales = volumes.map(v => v.scale(cam.target, volR));
    const drawClouds = (back: boolean) => {
      if (!volumes.length) return;
      const stop = surfaceState?.full.depth ?? null;
      const drawVolumes = (res: [number, number], chunk: [number, number, number], jitter: [number, number]) => {
        volumes.forEach((v, k) => {
          let prog: WebGLProgram;
          try {
            prog = this.cache.get(QUAD_VERT, volumeFrag(v.field, v.params));
          } catch (e) {
            console.error(e);
            return;
          }
          setCommon(prog);
          setParams(prog, v.params, v.uniforms);
          gl.uniform2f(gl.getUniformLocation(prog, 'uRes'), ...res);
          gl.uniform2f(gl.getUniformLocation(prog, 'uOrigin'), 0, 0);
          gl.uniform3i(gl.getUniformLocation(prog, 'uChunk'), ...chunk);
          gl.uniform2f(gl.getUniformLocation(prog, 'uJitter'), ...jitter);
          gl.uniform3f(gl.getUniformLocation(prog, 'uColor'), ...v.color);
          gl.uniform1f(gl.getUniformLocation(prog, 'uScale'), scales[k]);
          gl.uniform1f(gl.getUniformLocation(prog, 'uVolR'), volR);
          gl.uniform3f(gl.getUniformLocation(prog, 'uVolC'), ...cam.target);
          gl.uniform1i(gl.getUniformLocation(prog, 'uBack'), back ? 1 : 0);
          gl.uniform1i(gl.getUniformLocation(prog, 'uStop'), stop ? 1 : 0);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, stop);
          gl.uniform1i(gl.getUniformLocation(prog, 'uStopDepth'), 0);
          this.quad.draw();
          gl.bindTexture(gl.TEXTURE_2D, null);
        });
      };
      const key = JSON.stringify([
        Array.from(vp),
        boxR,
        w,
        h,
        surfaceKey,
        volumes.map((v, k) => [
          v.field,
          v.color,
          scales[k],
          (v.params ?? []).map(p => v.uniforms?.[uniformName(p)] ?? env[p] ?? 0),
        ]),
      ]);
      const timed = volumes.some(v => /\bt\b/.test(v.field));
      const id = `${ox},${oy}/volume-${back ? 'back' : 'front'}`;
      this.drawImplicits(id, w, h, key, timed ? time : 0, drawVolumes);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(ox, oy, w, h);
      gl.depthMask(false);
      this.composite(this.surfaceStates.get(id)!.full, ox, oy);
      gl.depthMask(true);
    };
    drawClouds(true);

    // Streamlines blend over everything opaque but write no depth, so the
    // dense cloud never hides itself.
    for (const f of scene.streamlines ?? []) {
      let prog: WebGLProgram;
      try {
        prog = this.cache.get(streamlineVert(f.comps, f.params), STREAMLINE_FRAG);
      } catch (e) {
        console.error(e);
        continue;
      }
      setCommon(prog);
      setParams(prog, f.params, f.uniforms);
      gl.uniform3f(gl.getUniformLocation(prog, 'uTarget'), ...cam.target);
      gl.uniform3f(gl.getUniformLocation(prog, 'uEye'), ...eye);
      gl.uniform3f(gl.getUniformLocation(prog, 'uColor'), ...f.color);
      gl.depthMask(false);
      gl.bindVertexArray(this.streamlineVao);
      gl.drawArraysInstanced(gl.LINE_STRIP, 0, 2 * STREAMLINE_STEPS + 1, this.streamlineSeeds);
      gl.bindVertexArray(null);
      gl.depthMask(true);
    }

    // 参考平面参与深度测试，只给位于它后方的曲面加一层淡灰色。
    if ((frame.referencePlane ?? grid !== 'off') && bounds.lo[2] <= 0 && bounds.hi[2] >= 0) {
      const plane = this.cache.get(QUAD_VERT, planeFrag());
      setCommon(plane);
      gl.uniform2f(gl.getUniformLocation(plane, 'uStep'), showGrid ? axes[0].step : 0, showGrid ? axes[1].step : 0);
      gl.depthMask(false);
      this.quad.draw();
      gl.depthMask(true);
    }
    drawClouds(false);
    if (axisSegmentCount) {
      // 轴和数字放到曲面之后绘制，用同一深度缓冲区区分前后。
      gl.depthMask(false);
      drawAxes(false);
      gl.depthFunc(gl.GREATER);
      drawAxes(true);
      gl.depthFunc(gl.LEQUAL);
      this.drawAxisLabels(vp, axes, axisArrowLens, w / dpr, h / dpr);
      gl.depthMask(true);
    }
    return { vp, axes };
  }

  private drawAxisLabels(vp: Mat4, axes: AxisLayout[], arrowLens: number[], w: number, h: number): void {
    const labels: Array<AxisLabel & { width: number }> = [];
    const label = (text: string, p: Vec3, color: Vec3, dx: number, dy: number) => {
      const at = projectToScreen(vp, p, w, h);
      if (!at) return;
      const [x, y] = [at[0] + dx, at[1] + dy];
      const width = this.axesLabels.width(text) + 4;
      if (x < width / 2 || x > w - width / 2 || y < 8 || y > h - 8) return;
      if (labels.some(a => Math.abs(a.y - y) < 14 && Math.abs(a.x - x) < (a.width + width) / 2)) return;
      const depth = (vp[2] * p[0] + vp[6] * p[1] + vp[10] * p[2] + vp[14]) / viewDepth(vp, p);
      if (depth < -1 || depth > 1) return;
      labels.push({ text, x, y, depth, color, width });
    };
    axes.forEach(({ name, lo, hi, point, color }, i) => {
      const arrowLen = arrowLens[i] ?? 0;
      const tip = point(hi + arrowLen * 0.22);
      const a = projectToScreen(vp, point(lo), w, h);
      const b = projectToScreen(vp, point(hi), w, h);
      let dx = 11;
      let dy = -8;
      if (a && b) {
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len > 2) {
          dx = ((b[0] - a[0]) / len) * 9 + (name === 'z' ? 8 : 0);
          dy = ((b[1] - a[1]) / len) * 9 + (name === 'z' ? 4 : -4);
        }
      }
      label(name, tip, color, dx, dy);
    });
    axes.forEach(({ ticks, lo, hi, point, color, name }, i) => {
      const arrowLen = arrowLens[i] ?? 0;
      // 保持与坐标轴一致的同色系高清晰度文字，浅色模式下轻微压深以提升印刷对比度。
      const ink = (theme.dark ? color : color.map(c => c * 0.88)) as Vec3;
      let ox = name === 'z' ? -14 : 0;
      let oy = name === 'z' ? 0 : 13;
      if (name !== 'z') {
        const a = projectToScreen(vp, point(lo), w, h);
        const b = projectToScreen(vp, point(hi), w, h);
        if (a && b) {
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (len > 2) {
            let nx = -(b[1] - a[1]) / len;
            let ny = (b[0] - a[0]) / len;
            if (ny < 0) {
              nx = -nx;
              ny = -ny;
            }
            ox = nx * 13;
            oy = ny * 13;
          }
        }
      }
      for (const tick of ticks) {
        if (Math.abs(tick) < 1e-12 || tick > hi - arrowLen * 1.1) continue;
        label(String(Number(tick.toPrecision(8))), point(tick), ink, ox, oy);
      }
    });
    this.axesLabels.draw(labels, w, h, theme.bg);
  }

  /**
   * Raymarch a panel's implicit surfaces into its offscreen target, as little
   * as the frame needs. Raymarching is by far the costliest thing drawn: a
   * fractal's field is a whole orbit, sampled ~50 times per pixel.
   *
   * - Nothing changed since the last frame: keep the target as it is.
   * - The view, a slider or the surfaces changed: raymarch at a resolution
   *   of at most MOVING_PIXELS, upscale it into the target, and queue the
   *   full-resolution pixels to follow as the cells of a grid × grid block,
   *   one cell per frame in dither order, while nothing changes again
   *   (`refining` asks for those frames).
   * - Once they are in, keep going at rest: AA_SAMPLES − 1 more passes, each
   *   jittered within the pixel and blended in as a running average, so
   *   edges smooth and the dust of thin detail a single ray hits or misses
   *   averages out. Depth stays the unjittered pass's.
   * - Only time changed (an animated field): raymarch at full resolution,
   *   as an animation has no rest to refine in.
   */
  private drawImplicits(
    id: string,
    w: number,
    h: number,
    key: string,
    time: number,
    drawSurfaces: (res: [number, number], chunk: [number, number, number], jitter: [number, number]) => void,
  ): void {
    const { gl } = this;
    let st = this.surfaceStates.get(id);
    if (st && (st.full.w !== w || st.full.h !== h)) {
      this.freeState(st);
      st = undefined;
    }
    if (!st) {
      st = {
        full: this.makeTarget(w, h),
        low: null,
        key: '',
        time: NaN,
        cells: [],
        grid: 1,
        sample: AA_SAMPLES,
        changedAt: 0,
        used: true,
      };
      this.surfaceStates.set(id, st);
    }
    st.used = true;

    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const clearColor = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    // Premultiplied, so the target composites as the surfaces would have
    // blended into the frame directly.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const clear = (t: SurfaceTarget) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    };

    const grid = Math.max(1, 2 ** Math.ceil(Math.log(Math.max(1, (w * h) / MOVING_PIXELS)) / Math.log(4)));
    const lw = Math.ceil(w / grid);
    const lh = Math.ceil(h / grid);
    if (!st.low || st.low.w !== lw || st.low.h !== lh) {
      if (st.low) this.freeTarget(st.low);
      st.low = this.makeTarget(lw, lh);
    }
    const low = st.low;
    if (key !== st.key) {
      st.key = key;
      st.time = time;
      st.changedAt = performance.now();
      st.grid = grid;
      st.sample = 0;
      if (grid > 1) {
        clear(low);
        gl.viewport(0, 0, lw, lh);
        // A coarse pixel's center is its block's center, so the upscale lines up.
        drawSurfaces([w / grid, h / grid], [0, 0, 0], [0, 0]);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, low.fb);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, st.full.fb);
        gl.blitFramebuffer(0, 0, lw, lh, 0, 0, lw * grid, lh * grid, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        gl.blitFramebuffer(0, 0, lw, lh, 0, 0, lw * grid, lh * grid, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        st.cells = ditherOrder(grid);
      } else {
        clear(st.full);
        gl.viewport(0, 0, w, h);
        drawSurfaces([w, h], [0, 0, 0], [0, 0]);
        st.cells = [];
      }
    } else if (time !== st.time) {
      st.time = time;
      clear(st.full);
      gl.viewport(0, 0, w, h);
      drawSurfaces([w, h], [0, 0, 0], [0, 0]);
      st.cells = [];
      st.sample = AA_SAMPLES;
    } else if (st.cells.length && performance.now() - st.changedAt >= REST_MS) {
      const [x, y] = st.cells.shift()!;
      const chunk: [number, number, number] = [st.grid, x, y];
      // Raymarch this cell of every block as a dense coarse image …
      clear(low);
      gl.viewport(0, 0, lw, lh);
      drawSurfaces([w, h], chunk, st.sample ? haltonJitter(st.sample) : [0, 0]);
      // … then write it over the upscaled pass's pixels there, or for a
      // jittered sample, blend it into their running average (color only).
      gl.bindFramebuffer(gl.FRAMEBUFFER, st.full.fb);
      gl.viewport(0, 0, w, h);
      if (st.sample) {
        gl.blendColor(0, 0, 0, 1 / (st.sample + 1));
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        gl.depthMask(false);
      } else gl.disable(gl.BLEND);
      gl.depthFunc(gl.ALWAYS);
      const prog = this.cache.get(QUAD_VERT, SCATTER_FRAG);
      gl.useProgram(prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, low.color);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, low.depth);
      gl.uniform1i(gl.getUniformLocation(prog, 'uColorTex'), 0);
      gl.uniform1i(gl.getUniformLocation(prog, 'uDepthTex'), 1);
      gl.uniform3i(gl.getUniformLocation(prog, 'uChunk'), ...chunk);
      this.quad.draw();
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.enable(gl.BLEND);
    }
    // A pass done, and none of its cells left: the next jittered sample.
    if (!st.cells.length && st.sample + 1 < AA_SAMPLES) {
      st.sample++;
      st.cells = ditherOrder(st.grid);
    }

    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
  }

  /** Draw a surface target into the bound frame at its viewport. */
  private composite(t: SurfaceTarget, ox: number, oy: number): void {
    const { gl } = this;
    const prog = this.cache.get(QUAD_VERT, COMPOSITE_FRAG);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, t.color);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, t.depth);
    gl.uniform1i(gl.getUniformLocation(prog, 'uColorTex'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'uDepthTex'), 1);
    gl.uniform2f(gl.getUniformLocation(prog, 'uOrigin'), ox, oy);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.quad.draw();
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  private makeTarget(w: number, h: number): SurfaceTarget {
    const { gl } = this;
    const texture = (format: number) => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      return tex;
    };
    const color = texture(gl.RGBA8);
    const depth = texture(gl.DEPTH_COMPONENT24);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fb, color, depth, w, h };
  }

  private freeTarget(t: SurfaceTarget): void {
    this.gl.deleteFramebuffer(t.fb);
    this.gl.deleteTexture(t.color);
    this.gl.deleteTexture(t.depth);
  }

  private freeState(st: SurfaceState): void {
    this.freeTarget(st.full);
    if (st.low) this.freeTarget(st.low);
  }

  /** Milliseconds until a panel's surfaces are due their next refinement
   *  pass (0: now), or null once none has any left. The caller renders then. */
  refineIn(): number | null {
    let wait: number | null = null;
    const now = performance.now();
    for (const st of this.surfaceStates.values()) {
      if (!st.cells.length) continue;
      const due = Math.max(0, st.changedAt + REST_MS - now);
      wait = wait === null ? due : Math.min(wait, due);
    }
    return wait;
  }

  /** Free retained geometry no render drew since the last call. Once per
   *  frame, after every panel has rendered: a split view renders several
   *  scenes a frame, and each must keep the others' meshes. */
  endFrame() {
    this.geometry.endFrame();
    for (const [id, st] of this.surfaceStates) {
      if (!st.used) {
        this.freeState(st);
        this.surfaceStates.delete(id);
      } else st.used = false;
    }
  }
}

/** 在覆盖层绘制图中的点名和自定义标签。 */
export function drawLabels3D(
  ctx: CanvasRenderingContext2D,
  cam: Camera3D,
  dpr: number,
  vp: Mat4,
  points: Scene3D['points'] = [],
  texts: NonNullable<Scene3D['texts']> = [],
  box?: OverlayBox,
): void {
  const { w, h } = beginOverlay(ctx, dpr, box);
  const css = (color: Vec3) => `rgb(${color.map(c => Math.round(c * 255)).join(',')})`;
  ctx.font = 'italic 13px ui-sans-serif, system-ui';
  for (const p of points) {
    if (!p.hot) continue;
    const at = projectToScreen(vp, p.pos, w, h);
    if (!at) continue;
    ctx.beginPath();
    ctx.arc(at[0], at[1], 10, 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = theme.pointOutline;
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = css(p.color);
    ctx.stroke();
  }
  for (const { pos, label, color, hot } of points) {
    if (!label) continue;
    const at = projectToScreen(vp, pos, w, h);
    if (!at) continue;
    const depth = viewDepth(vp, pos);
    const off = 7 * Math.min(Math.max(cam.radius / depth, 0.6), POINT_MAX_PX / POINT_PX);
    if (hot) {
      ctx.save();
      ctx.font = 'bold 13px ui-sans-serif, system-ui';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 4;
      ctx.strokeStyle = css(theme.bg);
      ctx.strokeText(label, at[0] + off, at[1] - off);
      ctx.fillStyle = css(color);
      ctx.fillText(label, at[0] + off, at[1] - off);
      ctx.restore();
    } else {
      ctx.fillStyle = css(color);
      ctx.fillText(label, at[0] + off, at[1] - off);
    }
  }
  for (const { pos, text, color, hot, alpha } of texts) {
    const at = projectToScreen(vp, pos, w, h);
    if (at) drawTextLabel(ctx, text, at[0], at[1], css(color), !!hot, alpha ?? 1);
  }
  ctx.restore();
}
