---
name: bytemath
description: >-
  Create, visually inspect, and refine interactive 2D and 3D mathematical
  demonstrations using the ByteMath MCP tools (show_graph, render_graph_preview,
  encode_graph_url, decode_graph_url). Use whenever a user asks to plot
  equations, visualize mathematical or ML/AI concepts (calculus, multivariable
  gradients/tangent planes, optimization, linear algebra, ODEs, differential
  geometry, probability, Fourier analysis, complex plots, or 3D geometry), or
  edit an existing ByteMath/Equation.io graph.
---

# ByteMath Mathematical Visualization Playbook

ByteMath is a symbolic-plus-WebGL 2 interactive graphing engine exposed via MCP.
Treat it as a live mathematical laboratory, not a static image plotter: prefer
symbolic operators (`d/dx`, `grad`, `hessian`, `int`, `action`, `osculating`),
bounded sliders (`clamp`), draggable 2D points, explicit framing (`view`,
`axes3d`, `camera`), and linked split panels (`---`) so users can explore the
math directly.

---

## 1. MCP Tools and Standard Workflow

### Available Tools

| Tool | Purpose | When to Use |
| --- | --- | --- |
| `render_graph_preview` | Validates `equations`, renders a headless PNG, and returns `graph_snapshot` (actual panel bounds, camera, parameters) without opening a UI card. | **Drafting & self-checking** before showing the final graph (available in local dev server). |
| `show_graph` | Displays the interactive graph widget in the conversation (editable rows, sliders, pan/zoom/3D orbit, bidirectional spotlight, PNG save, browser link). | **Final delivery** once equations are validated and visually verified. |
| `encode_graph_url` | Validates `equations` and returns `/g/` share links without opening a widget. | Pre-validation when `render_graph_preview` is unavailable, or link-only requests. |
| `decode_graph_url` | Decodes a `/g/...` or `/#...` URL back into its `equations` array. | Reading a user-supplied graph link before making incremental edits. |

### The 5-Step Creation Loop

1. **Design the mathematical story**: Decide what needs to be seen (2D vs 3D vs split panels), what should move (sliders, draggable points, or time `t`), and which built-in symbolic operators keep the diagram live.
2. **Structure `equations: string[]` cleanly** (one statement per array element):
   - `# Section` headings to group rows logically
   - Parameters / bounded sliders (`a = clamp(1, -3, 3)`)
   - Named functions and derived symbolic quantities (`f(x) = ...`, `g(x) = d/dx f(x)`)
   - Primary visual objects (curves, surfaces, fields, distributions)
   - Explanatory overlays (`vector`, `plane`, `segment`, points, `label(P, "...")`)
   - Framing & layout rows (`view(...)`, `axes3d(...)`, `camera(...)`, `grid(...)`, `--- ...`)
3. **Draft & inspect privately**:
   - If `render_graph_preview` is available, call it first. Check that `valid: true` (fix any row with `status: "error"`).
   - Inspect the returned PNG and `graph_snapshot` carefully:
     - **3D clipping**: Did the default `[-3, 3]^3` box chop off a surface or plane? Add or widen `axes3d(...)`.
     - **Framing & occlusion**: Is the key feature centered, readable, and unobstructed? Tune `view(...)` or `camera(theta, phi, radius, target)`.
     - **Clutter & contrast**: Are labels overlapping? Are too many curves fighting for attention? Use `#hex` accents or move secondary views into a split panel.
     - **Initial parameter state**: Do default slider values show a clear, non-degenerate moment (avoiding zero slopes, overlapping points, or singularities)?
   - If `render_graph_preview` is not available, validate with `encode_graph_url` before calling `show_graph`.
4. **Deliver once**: Call `show_graph` **once** with the verified, polished `equations` array. Mention key interactive controls (which sliders or points the user can drag) in your reply.
5. **Preserve state on follow-ups**: Every tool call takes the **complete** graph. When editing an existing graph, start from the latest `equations` in model context (user edits sync automatically) or decode a user link via `decode_graph_url`, modify only what is requested, and preserve untouched rows.

---

## 2. Craft Principles for Clear Math Demonstrations

- **Keep derivations live**: Instead of hardcoding a tangent line `y = 2x - 1` at `x = 1`, define `f(x) = x^2`, `g(x) = d/dx f(x)`, `a = clamp(1, -3, 3)`, and `y = f(a) + g(a)(x - a)`. When the user drags `a`, the point and tangent move together.
- **Give sliders safe, meaningful ranges**: Use `clamp(init, lo, hi)` for continuous bounds and `round(clamp(init, lo, hi))` for integer counts (series terms `N`, binomial `n`, step index `k`).
- **Make 2D points draggable intentionally**: A 2D point is draggable only when its coordinates are plain literals or bare slider names (`P = (1, 2)` or `(a, b)`). Computed points (`(a, f(a))`, `C = A + B`) are pinned. `encode_graph_url` / `show_graph` reports `"draggable": true/false` per point row.
- **Exploit ByteMath's 8-color scientific palette & semantic accents**:
  - Default auto-assigned colors (light theme): cobalt blue `#2563EB`, crimson `#DC2626`, teal `#0D9488`, amber `#D97706`, violet `#7C3AED`, rose `#DB2777`, sky `#0284C7`, slate `#334155`.
  - Override selectively with a trailing `#hex` touching the `#` (e.g., `y = f(x) #2563EB`, `segment(A, B) #94A3B8`). Use subtle gray for auxiliary drop lines/guides and high-contrast colors for primary objects.
  - Because ByteMath supports bidirectional spotlighting between equation rows and canvas elements, clean row naming, `# Heading` groups, and brief trailing `# notes` make exploration noticeably clearer.
- **Use split views (`---`) for multi-perspective understanding**: Pair a function with its derivative (`--- below 40%, shared x`), a 3D surface with its 2D contour + gradient field (`--- right 45%`), or a signal with its Fourier spectrum.

### Core Composition Idioms

**Idiom A — Interactive 2D Calculus (symbolic derivative + bounded slider + annotation)**
```text
# Function and movable tangent
f(x) = x^3 - 3x
g(x) = d/dx f(x)
a = clamp(1, -2.5, 2.5)
y = f(x) #2563EB curve
y = f(a) + g(a)(x - a) #DC2626 tangent line
P = (a, f(a)) #DC2626
label(P, "tangent point")
view(x = -3.5..3.5, y = -4..4)
```

**Idiom B — 3D Surface + Tangent Plane Paired with 2D Contours & Gradient**
```text
# 3D surface and tangent plane
f(x, y) = 0.25(x^2 - y^2)
fx(x, y) = d/dx f(x, y)
fy(x, y) = d/dy f(x, y)
a = clamp(1, -2.5, 2.5)
b = clamp(-0.8, -2.5, 2.5)
z = f(x, y) #2563EB saddle
z = f(a, b) + fx(a, b)(x - a) + fy(a, b)(y - b) #D97706 tangent plane
(a, b, f(a, b)) #DC2626
axes3d(x = -3..3, y = -3..3, z = -3..3, plane = on, grid = off)
camera(-0.75, 0.55, 11)
--- right 45%
# 2D contour and gradient field
f(x, y) = [-2..2] #94A3B8 level sets
grad(f) #0D9488 gradient field
(a, b) #DC2626
view(x = -3..3, y = -3..3)
```

**Idiom C — Iterative Trajectory (symbolic partials + point recurrence + slider)**
```text
# 2D gradient descent on a quadratic bowl
f(x, y) = x^2 + 3 y^2
fx(x, y) = d/dx f(x, y)
fy(x, y) = d/dy f(x, y)
lr = clamp(0.18, 0.02, 0.32)
f(x, y) = [0.5, 2, 5, 10] #94A3B8 contours
p_0 = (2.8, 1.4)
p_{n+1} = (p_n[1] - lr fx(p_n[1], p_n[2]), p_n[2] - lr fy(p_n[1], p_n[2])) #DC2626 iterates
view(x = -3.5..3.5, y = -2.5..2.5)
```

**Idiom D — Phase Portrait + Live RK4 Simulation Split**
```text
# Pendulum phase portrait
(x', y') = (y, -sin(x))
y^2/2 - cos(x) = 1 #D97706 separatrix
view(x = -6..6, y = -3.5..3.5)
--- right 42%
# Live swinging pendulum
th' = om
om' = -sin(th) - 0.15 om
th(0) = 2.6
bob = (sin(th), -cos(th))
segment((0, 0), bob) #334155
bob #DC2626
trail(bob) #0D9488
grid(off)
view(x = -1.6..1.6, y = -1.6..1.6)
```

---

## 3. High-Impact Silent Pitfalls and Hard Rules

These issues either **render silently wrong without throwing an error** or cause avoidable retries. Check every draft against them:

### Silent Mis-Renders (Valid Syntax, Wrong Visual!)

1. **Bare `sin(x)` is a 2D scalar field, NOT a curve.** Always write `y = sin(x)` for a 2D graph, and `... = 0` for a 3D implicit surface (bare `x y z` renders a volumetric cloud).
2. **No scientific notation.** `1e-3` parses as `1 * e - 3 ≈ -0.2817` (Euler's `e` minus 3). Write `0.001` or `10^(-3)`.
3. **Spaces after `/` change grouping.** Adjacent factors stay in the denominator: `1/2pi` is `1/(2π)` and `x^2/2s^2` is `x²/(2s²)`, whereas `1/2 pi` is `(1/2)·π` and `a/2 J` is `(a/2)·J`. Writing `a/2J` or `a/2e_xy` attempts division by a matrix/multivector and fails.
4. **Color fields use `0..1` channels (and radians for hue), not CSS units.** `rgb(255, 128, 0)` clamps to solid white; divide RGB by `255` and write degree hues as `h pi/180`.
5. **Lists `[...]` are unordered multisets: different origins cross (Cartesian product), same origin zips.**
   - Writing `X = [1, 2, 3]`, `Y = [4, 5, 6]`, `(X, Y)` plots **9 grid points**, not 3 pairs!
   - To pair literal coordinates, write points directly: `P = [(1, 4), (2, 5), (3, 6)]`, then `P.x` and `P.y` stay paired.
   - To index or walk a list with `polyline(...)` / `polygon(...)`, order it into a tuple first via `sort(L)` or `sort(P, P.x)`.
6. **3D default clipping box is `[-3, 3]^3`.** Any 3D surface or geometric plane extending outside `[-3, 3]` is clipped unless you add `axes3d(x = lo..hi, y = lo..hi, z = lo..hi)`.
7. **Viewport persistence requires an explicit row.** Without `view(...)` or `camera(...)`, default framing applies and user pan/zoom/orbit is not saved back into the equations or share URL.
8. **Polar `r = f(theta)` hides negative `r`.** `r = sqrt(x^2 + y^2)` is nonnegative, so `r = sin(4 theta)` draws only 4 of 8 rose petals. Use a parametric curve in `u` when negative radii should appear.
9. **Using `z` (outside `iter`) or `e_x`/`e_y`/`e_z` forces the panel into 3D.** Don't use `z` as a dummy variable or slider in a 2D panel.

### Hard MCP & Parser Rules

- **Tool argument schema**: Always pass `{"equations": ["...", "..."]}` (never `"rows"`). One equation/definition per string — never join rows with `;` or `\n`.
- **Reserved names**: Never define `x`, `y`, `z`, `u`, `v`, `t`, `w`, `i`, `d`, `e`, `pi` as sliders, lists, or functions (`t = 3`, `i = [0..9]`, `v = (1, 2, 3)`, and `u(x, y) = ...` all fail or misparse). Use `k, n, m, a, b, c, s, r, p, q, f, g, h` or words like `lr`, `vel`, `step`. (`u` and `v` may only be set to `interval(a, b)`; `e, pi, i, w, t` can only be overridden intentionally via `:=`.)
- **Explicit function parens & vector products**: Always write `sin(x)` (not `sin x`). Between vectors, `*` is an error — use `dot(A, B)` / `A · B` or `cross(A, B)` / `A × B`.
- **Whole-row plot modes cannot nest**: `label`, `trail`, `revolve`, `tube`, `geodesic`, `hist`, `rgb`, `hsl`, `oklch`, `domain`, `conformal`, `iter`, `action`, `streamlines`, and geometry statements (`segment`, `polyline`, `vector`, `line`, `polygon`, `square`, `circle`, `hull`) must occupy their own row (point figures can still be transformed as a whole, e.g., `rotate(hull(P), a)`).

---

## 4. Reference Guides (Read On Demand)

This skill is completely self-contained. Load the targeted reference file when a graph goes beyond basic curves/surfaces:

- **[references/core-language.md](./references/core-language.md)** — Full expression syntax, piecewise/domain restrictions, sliders (`clamp`/`round`), functions & tail recursion, lists vs tuples, continuous `interval(a, b)`, coordinate fields, styling (`#hex`, `# Heading`, `label`, `trail`), 2D `view` (including log & plane maps), 3D `axes3d` / `camera` / `on(...)` surface panels, `grid(...)`, and `---` split views.
- **[references/math-domains.md](./references/math-domains.md)** — Complete catalog of built-in functions and domain-specific primitives: elementary/special/number theory, calculus/series/Fourier (`d/dx`, `int`, `sum`, `fourier`, `reconstruct`), vector calculus (`grad`/`∇`, `div`, `curl`, `laplacian`, `jacobian`, `hessian`), curve & surface differential geometry (`curvature`, `torsion`, `osculating`, `frame`, `gaussian`, `meancurvature`, `geodesic`, `revolve`, `tube`), linear algebra/tensors/PGA/Clifford/quaternions (`action`, `streamlines`, `solve`, `plane`, `meet`, `motor`, `slerp`, `quat`, `hull`), ODEs & state simulations (`th'`, state families, orbits), complex/fractals/color fields, probability/statistics/regression (`X ~ Normal`, `P(...)`, `E(...)`, `P.y ~ ...`), and discrete structures (sequences, recurrences, stacks, cellular automata, tables, graphs).
