# ByteMath Core Language, Layout, and Framing Reference

Complete self-contained reference for ByteMath expression grammar, row semantics, definitions, lists/tuples/intervals, annotations, styling, 2D/3D framing, and split-panel layouts.

---

## 1. Operators, Notation, and Reserved Names

- **Arithmetic & implicit multiplication**: `+`, `-`, `*`, `/`, `^`, unary `-`, `|x|` (absolute value / vector norm), postfix `!` (`5! = 120`, non-integers use $\Gamma(x+1)$). Implicit multiplication works everywhere: `2x`, `x y`, `2cos(t)`, `a(x-1)`.
- **Division grouping by whitespace**:
  - Adjacent factors stay in the denominator: `1/2pi` = `1/(2*pi)`, `x^2/2s^2` = `x^2/(2*s^2)`, `1/x(x+1)` = `1/(x*(x+1))`.
  - A space ends the denominator: `g/L sin(th)` = `(g/L)*sin(th)`, `1/2 m v^2` = `(1/2)*m*v^2`, `a/2 J` = `(a/2)*J`.
- **No scientific notation**: Never write `1e-3` (parses as `1*e - 3`). Write `0.001` or `10^(-3)`.
- **Vector / tensor / geometric operators** (same precedence as `*`):
  - `·` / `⋅` = dot product (`dot(A, B)`)
  - `×` = cross product (`cross(A, B)`)
  - `⊗` = outer product (`outer(a, b)`)
  - `∧` = wedge product (`wedge(a, b)`)
  - `⟑` = geometric product (`gp(a, b)`)
  - `*` between vectors is an error.
- **Unicode & subscripts**:
  - Greek letters (`θ`, `α`, `Δx`) are valid names; `π` never merges into longer names (`2πr` = `2*pi*r`).
  - Superscript digits are powers (`x³` = `x^3`, `x⁻²` = `x^(-2)`).
  - Subscripts: `a_1`, `a₁`, `a_{10}`, `T_{c}` are equivalent subscript forms.
  - Comparisons: `<`, `<=`, `>`, `>=`, `≤`, `≥`, `≠`, chained inequalities (`0 < x < 2`). `==` and `!=` are for list/data filters and discrete point probability events (`P(X = 3)` also accepts `==`); equations use single `=`.
- **Built-in constants**: `pi`, `e`, imaginary unit `i`, and 3D unit basis vectors `e_x = (1,0,0)`, `e_y = (0,1,0)`, `e_z = (0,0,1)` (using them switches the panel to 3D; user definitions can shadow them).
- **Reserved names** (cannot name sliders, lists, or functions):
  - `x`, `y`, `z` (axes), `u`, `v` (parametric intervals, default `interval(0, 1)`), `t` (time in seconds), `w` (`x + iy`), `i`, `e`, `pi`, `d` (derivative operator).
  - `u` and `v` may be redefined **only** as `interval(a, b)` (e.g., `u = interval(0, 2pi)`).
  - Only `e`, `pi`, `i`, `w`, `t` can be forcibly overridden across the whole graph using `:=` (e.g., `t := 0.5` freezes animation; `e := 0.6`). `x`, `y`, `z`, `d` can never be redefined.

---

## 2. Piecewise Expressions and Domain Restrictions

Syntax: `{cond1: val1, cond2: val2, default}` (evaluated in order; default is optional).

- **Domain restriction** (omit default so points outside are undefined and undrawn):
  - `y = {0 < x < 2: x^2}` (curve segment)
  - `x^2 + y^2 = {x > 0: 16}` (half circle)
  - `(2cos(u), {sin(u) > 0: 2sin(u)})` (partial parametric curve)
  - `revolve({0 < x < 3: sqrt(x)})` (bounded surface of revolution)
- **Bare condition** equals `1` when true: `{x > 0, 5}` is `{x > 0: 1, 5}`.
- **Named conditions**:
  - `within = x^2 + y^2 < 4` defines a reusable condition (draws nothing by itself; placing `within` on its own row draws the region).
  - Reuse in piecewise (`x + y = {within: 1}`) or measure reductions (`count(within)`, `mean({within: x})`).
  - Note: `{within, 5}` parses as a tuple, so write `{within: 1, 5}`.
- **Functions returning conditions**: `inside(p) = p < 2` then `y = {inside(x): x^2}`.
- **Equality in cases**: Supported over lists, graphs, automata, tables, and sequences (`{mod(n, 2) = 0: 1, 0}`).

---

## 3. Definitions: Sliders, Functions, Points, and Recursion

Row order does not matter for definitions (except regression fits require static data/constants defined above them).

- **Sliders & constants**:
  - `a = 2` creates a draggable slider; `b = a^2 + t` is a computed constant.
  - Bounded slider: `a = clamp(0.4, 0, 1)` (bounds travel in URL; bounds may reference constants, not `t`).
  - Integer-stepped slider: `n = round(5)` (or `floor`/`ceil`), combined as `n = round(clamp(5, 1, 20))`.
- **Functions**:
  - `f(x) = x^3 - a x` inlines symbolically, so `d/dx f(x)` and `grad(f)` differentiate through it.
  - Multi-variable functions accept a matching point or list of points as a single argument: with `f(x, y) = (x + y/2, y)` and `A = (1, 2)`, `f(A)` expands to `f(A_x, A_y)`. With point list `P`, `f(P)` maps every point (`vector(P, f(P))`, `hull(f(P))`). Built-in functions like `atan2` do not take a point argument.
- **Tail-recursive functions** (run per pixel on GPU, max 250 steps by default, up to 5000 when a step counter is capped like `k >= 600: ...` with `f(..., k + 1)`):
  - Every self-call must be a whole branch of `{...}`: `f(n, a) = {n <= 0: a, f(n - 1, a + n)}`.
  - 2D escape/termination region: `f(z) = {re(z) >= 1: 1, f(4 - 3(z^6)^(1/6))}` with `f(x i - |y|) >= 0`.
  - 3D implicit fractal: return a smooth potential (e.g., Green function `ln(r)/n^k`) rather than a jump escape count, then plot `G(x, y, z, 0) = 0.001`.
  - A point or quaternion passed to a self-call spreads into consecutive numeric parameters. `d/dx` of a recursive function and mutual recursion are errors.
- **Named points & dragging**:
  - `A = (1, 2)` draws a labeled 2D point and exposes scalar components `A_x`, `A_y` (or `A.x`, `A.y`). In 3D, `A = (1, 2, 3)` exposes `A_x`, `A_y`, `A_z` (no 3D dragging).
  - 2D dragging works **only** when coordinates are plain numbers (`(2, 3)`) or bare slider names (`(a, 3)`). Computed coordinates (`C = B + D`, `(a + 1, f(a))`) are pinned.
- **Named fields & parametric templates**:
  - A tuple definition using `x`, `y`, `z` (e.g., `s = (x, y)` or `F = (-y, x)`) is a named vector field (draws nothing until referenced, e.g., `|s| = 1`, `curl(F)`).
  - A definition using `u` or `v` (e.g., `C = (cos(2pi u), sin(2pi u))`) is a named parametric curve/surface (draws nothing until referenced, e.g., `C`, `2C + (1, 0)`, `osculating(C, 0.2)`).
  - A definition cannot mix `x/y/z` with `u/v`.
- **Coordinate fields**:
  - 2D: `r = sqrt(x^2 + y^2)` and `theta = atan2(y, x)` define coordinate fields and automatically replace the panel's Cartesian grid with their level sets (use `grid(x, y)` to keep Cartesian grid).
  - Coordinate points: `(r, theta) = (2, pi/4)` plots points in that chart (in 2D, literal/slider RHS is draggable). Parametric curves `(r, theta) = (3u, 6pi u)` and flows `(r', theta') = (r(1-r), 1)` also work.
  - 3D spherical: `rho = sqrt(x^2+y^2+z^2)`, `theta = atan2(y,x)`, `phi = acos(z/rho)` (draws no grid by itself; rows using them become 3D, e.g., `rho = 2`, `phi = pi/4`).

---

## 4. Lists, Tuples, Intervals, and Object Families

### Lists `[...]` (Unordered Multisets)
- Literals & ranges: `[3, 1, 4]`, `[1..20]`, `[0, 0.5..10]` (step from first two elements), `[10..1]`, `[]` (empty). Range bounds may use constants/sliders, not `t`.
- **Zipping vs crossing (critical!)**:
  - Multiple uses of the **same** named list (or derivations from it) **zip**: `s = [1..50]/5` then `(s, sin(s))` is 50 paired points.
  - **Different** list origins **cross** (Cartesian product): `([0,1], [0,1], [0,1])` is 8 cube corners; `[1,2] + [10,20]` has 4 elements; two separate definitions `X = [1,2]` and `Y = [3,4]` make `(X, Y)` a 4-point grid.
  - To pair literal points, write `P = [(1,4), (2,5), (3,6)]`; then `P.x`, `P.y` (and `P.z`) stay zipped.
  - Independent draw from one list (binder row): `p ∈ A` (or `p \in A`) draws independently from `A`, so `p + q` crosses while `p + p` zips. Note: `a ∈ [0, 10]` is only `{0, 10}`, NOT a continuous range.
- **Filtering & cases**: `L > 2` or `L[L > 2]` filters elements; `{L > 2: L}` drops non-matching elements; `P.x < 0` keeps matching points of `P`.
- **Reductions**: `mean(L)`, `total(L)`, `count(L)`, `min(L)`, `max(L)` (symbolic, may animate with `t`); `stdev(L)`, `median(L)` (constant elements only).
- **Object families**: Putting a list in a scalar position draws one object per element: `y = [1, 2, 3] x`, `circle((0,0), [1..4])`, `f(x, y) = [-2..2]`.
  - Limits: up to **32** curves/regions/parametric objects, **8** 3D implicit surfaces/fields/intersections, and **1024** point figures (`segment`, `vector`, `polyline`, `polygon`, `hull`).
  - Scalar/RGB/domain/fractal fields cannot form families.

### Tuples `(...)` (Ordered Values & Indexing)
- Use `sort(L)` or `sort(P, P.x)` to convert a list into an ordered **tuple**.
- **1-based indexing** works on tuples (`T[2]`, `T[k]`, `T[2..3]`, `T[[3, 1]]`, `sort(L)[2]`). Indexing a list directly (`L[2]`) is an error (except `A[k]` on a list of points/tuples extracts coordinate `k`, e.g., `A[1]` is `A.x`).
- `polyline(T)` and `polygon(T)` walk an ordered tuple of points (e.g., `polyline(sort(P, P.x))`).
- `hull(P)` accepts any unordered point list directly.

### Continuous Intervals `interval(a, b)`
- Represents every real number in `[a, b]` (bounds may use sliders and `t`).
- Same named interval zips; separate `interval(...)` calls are independent.
- Swept regions: with `r = interval(1, 2)`, `(r cos(2pi u), r sin(2pi u))` fills an annulus; with `a = interval(1, 2)`, `y = sin(a x)` shades the envelope swept by the curve family.
- **Continuous measure reductions**: `count(set)` = measure (area for 2D region, length for 1D curve, root count for 1D equation), `total(expr)` = integral, `mean(expr)` = ratio:
  - `count(x^2 + y^2 < 1)` → $\pi$
  - `count(x^2 + y^2 = 1)` → $2\pi$
  - `count({-10 < x < 10, sin(x) = 0})` → root count
  - `total({x^2 + y^2 < 1: x^2 + y^2})` / `mean({y = x^2, 0 < x < 1: y})`

---

## 5. Row Types Quick Map

| Syntax Pattern | Drawn Result |
| --- | --- |
| `y = f(x)` or `F(x, y) = 0` | 2D explicit or implicit curve |
| `y < f(x)` or `4 <= x^2 + y^2 <= 9` | 2D shaded region (non-strict draws solid boundary) |
| Bare `f(x, y)` (e.g. `sin(x)cos(y)`) | 2D scalar field (row color positive, complement negative) |
| `z = f(x, y)` or `F(x, y, z) = 0` | 3D surface |
| Bare `f(x, y, z)` (e.g. `x y z`) | 3D translucent volumetric cloud (auto-scaled) |
| `(f(u), g(u))` / `(f(u), g(u), h(u))` | 2D / 3D parametric curve (`u` defaults to `0..1`) |
| `(f(u,v), g(u,v))` / `(f(u,v), g(u,v), h(u,v))` | 2D filled parametric region / 3D parametric surface |
| 3 components in 3 parameters (`u`, `v`, `interval`) | 3D opaque parametric solid |
| `(x^2+y^2+z^2, z) = (9, 1)` | 3D curve of surface intersection |
| Bare constant / measurement (`2+2`, `distance(A,B)`) | Live numeric readout `= ...` (draws nothing) |
| Decided / identity equation (`sin(x)^2+cos(x)^2=1`) | Readout ("Always true" / "Holds everywhere") |
| `1 + 2i` / `w^3 = 1` / `exp(i 2pi u)` | Complex point / complex roots / complex path |

---

## 6. Styling, Comments, Labels, and Trails

- **Section headings**: A row starting with `#` (e.g., `# Tangent plane`) draws nothing and creates a collapsible group heading in the editor.
- **Row notes**: `#` after math attaches a caption under the row (`y = x^2 # parabola`).
- **Custom row color**: A `#` immediately followed by 3 or 6 hex digits sets the row's color (`y = x^2 #DC2626`, `y = sin(x) #2563EB wave`). A space after `#` (`# 100 samples`) keeps it a plain note.
- **Default 8-color scientific palette (light / dark)**:
  1. Cobalt `#2563EB` / `#60A5FA`
  2. Crimson `#DC2626` / `#F87171`
  3. Teal `#0D9488` / `#2DD4BF`
  4. Amber `#D97706` / `#FBBF24`
  5. Violet `#7C3AED` / `#A78BFA`
  6. Rose `#DB2777` / `#F472B6`
  7. Sky `#0284C7` / `#38BDF8`
  8. Slate `#334155` / `#CBD5E1`
  - Definitions (except named points), comments, view rows, and plain value readouts do not consume palette slots.
- **Canvas labels**: `label(point, "text")` draws fixed plain text beside a 2D or 3D point in the row's color. Point may use constants, sliders, states, and `t` (no free `x/y/z` or `u/v`). Whole-row statement.
- **Live motion trails**: `trail(A)` or `trail((cos(t), sin(t), t/5))` traces a moving 2D/3D point or vector state (retains up to 30 s / 2048 samples live; not persisted in share URLs). Whole-row statement.

---

## 7. Viewport Framing: 2D `view`, 3D `axes3d` & `camera`, Surface Panels `on`, and `grid`

All bounds and angles accept `pi` and defined constants (evaluated at `t = 0`). Add `locked` anywhere in `view(...)` or `camera(...)` to disable user drag/zoom on that panel.

### 2D Framing: `view(...)`
- Standard window: `view(x = -5..5, y = -2..2)` (either axis alone works; uniform scale fits the whole box).
- Aspect ratio: `view(x = -10..10, y = -1..1, ratio = 5)` (`ratio` = pixels per `y` unit / pixels per `x` unit; default `1`).
- **Log / nonlinear axis maps**: Map from linear screen coordinates `X`, `Y` using increasing expressions (`exp`, `ln`, `log`, powers, `sqrt`, `sinh`):
  - Log-log: `view(x = 0.1..100, y = 0.01..10000, x = 10^X, y = 10^Y)`
  - Symlog: `view(y = -100..100, y = sinh(Y))`
  - Note: 3D rows are not drawn on mapped axes; coordinate-field grids are hidden.
- **Plane maps** (frame with screen `X`, `Y`, not `x`, `y`):
  - Polar unroll: `view((x, y) = (Y cos(X), Y sin(X)), X = -pi..pi, Y = 0..5)`
  - Log-polar: `view((x, y) = (exp(Y) cos(X), exp(Y) sin(X)), X = -pi..pi, Y = -2..2)`
- **Lattice views** (for cellular automata, tables, stacks): name index axes, e.g., `view(i = -60..60, n = 0..80)`.

### 3D Coordinate Box & Reference Visuals: `axes3d(...)`
One optional row per 3D panel:
```text
axes3d(x = -4..4, y = -4..4, z = -2..6, x_axis = -5..5, z_step = 1, plane = on, grid = off)
```
- `x`, `y`, `z` (`lo..hi`): drawing/clipping box (defaults to `-3..3` on each axis). Clips implicit surfaces, geometric planes, and (when explicitly specified) parametric surfaces. Stays fixed during camera orbit/zoom.
- `x_axis`, `y_axis`, `z_axis` (`lo..hi`): override visible axis endpoints independently of the clipping box.
- `x_step`, `y_step`, `z_step` (`> 0`): fix major tick spacing (omitted axes adapt automatically to screen projection).
- `plane = on | off`: toggle translucent $xOy$ ($z = 0$) reference plane (default `on`).
- `grid = on | off`: toggle 3D reference grid & surface grid lines (default `off`).
- When `axes3d(...)` is set without `camera(...)`, the camera automatically aims at the center of the box.

### 3D Camera: `camera(...)`
```text
camera(theta, phi, radius?, (tx, ty, tz)?, spin = rate?, locked?)
```
- `theta`, `phi`: orbit angles in **radians** (`phi` clamped slightly inside $(-\pi/2, \pi/2)$). Example: `camera(-0.8, 0.5, 12, (0, 0, 2))`.
- `radius` (`> 0`) and target `(tx, ty, tz)` are optional.
- `spin = rate` (must be last before/after `locked`): continuous vertical-axis orbit in rad/s (e.g., `camera(-pi/3, 0.5, 10, spin = 0.25)`).

### 2D-on-Surface 3D Panel: `on(...)`
Draw 2D curves, inequalities, scalar/vector fields, points, figures, and geodesics directly on a 3D surface:
```text
on((X, Y, Z) = (3cos(y) cos(x), 3cos(y) sin(x), 3sin(y)), x = -pi..pi, y = -pi/2..pi/2)
```
- The panel is 3D — frame it with `camera(...)` (put `locked` on `camera(...)`, never on `on(...)`).
- Supports 2D curves, regions, scalar fields, vector fields (drawn as tangent arrows), points (draggable along the surface!), parametric curves/regions, labels, figures (outlines), `gaussian(x, y)`, `meancurvature(x, y)`, and `geodesic(P, (dx, dy))`.
- Refuses matrix fields, complex rows, color fields, and histograms.

### Grid Control: `grid(...)`
One per panel:
- `grid(off)` (or `grid(none)`): hide grid, axes, and tick labels (great for pendulums / clean diagrams; in 3D hides axes and floor grid).
- `grid(axes)`: show only axes and numbers.
- `grid(on)`: restore default grid.
- `grid(x, y)`: keep Cartesian grid even when coordinate fields (`r`, `theta`) are defined.
- `grid(r, theta)`: explicitly choose which coordinate fields draw grid lines.

---

## 8. Split Views (Multi-Panel Layouts): `---`

A row of three or more dashes (`---`) starts a new panel (up to **8 panels**).
- **Shared vs per-panel**: Definitions (sliders, functions, states, lists) are shared across all panels; each panel has its own 2D/3D mode, `view`/`camera`/`axes3d`/`grid`, and plotted rows.
- **Placement**: `--- right`, `--- left`, `--- below`, `--- above`, bare `---` (splits along longer side), or floating picture-in-picture `--- inset top right` (corners: `top`/`bottom` + `left`/`right`, default `top right`).
- **Size**: optional percentage between `0%` and `100%`, e.g., `--- below 35%` (default `50%`; inset default `35%`).
- **Tiling order**: Each tiled split divides the most recently created tiled panel (e.g., a 3D scene on the left with two stacked 2D panels on the right: `--- right 40%`, then `--- below`). Insets float over the most recent tiled panel.
- **Linked axes**: `shared x` locks horizontal center and scale to the parent panel (ideal for stacked function + derivative or signal + reconstruction; frame only `view(y = lo..hi)` in the child panel). `shared y` locks vertical alignment for side-by-side panels. Options may be comma- or space-separated in any order (`--- below 40%, shared x`).
