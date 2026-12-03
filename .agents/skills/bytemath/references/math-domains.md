# ByteMath Built-in Functions and Mathematical Domains Reference

Complete catalog of ByteMath built-in functions, symbolic operators, and domain-specific primitives. Function names are case-insensitive (`Sin(x)` = `sin(x)`) and always require parentheses.

---

## 1. Elementary, Special, and Number-Theory Functions

- **Trigonometric (radians)**: `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2(y, x)`, `sinc`
- **Hyperbolic**: `sinh`, `cosh`, `tanh`, `sech`, `coth`, `asinh`, `acosh`, `atanh`
- **Powers, roots, logs**: `sqrt`, `exp`, `ln` (natural), `log` (base 10), `log2`
- **Rounding, bounds, sign**: `abs`, `sign`, `floor`, `ceil`, `round`, `fract`, `mod(a, b)`, `min`, `max`, `clamp(x, lo, hi)`
- **Special & stats helpers**: `gamma(x)`, `factorial(n)` (or `x!`), `erf(x)`, `normalpdf(x, mean, sd)`, `normalcdf(x, mean, sd)`
- **Number theory**:
  - `gcd(a, b)` — greatest common divisor (rounds non-integers; e.g., `1/gcd(floor(x), floor(y))`)
  - `isprime(n)` — `1` if prime else `0` (exact up to $2048^2 - 1$, undefined above)
- **Complex scalar helpers**: `re(z)`, `im(z)`, `arg(z)`, `conj(z)`, `|z|` / `abs(z)`

---

## 2. Calculus, Series, and Fourier Analysis

### Symbolic Derivatives
- `d/dx (expr)`, higher order `d^2/dx^2 (expr)`, any single-letter variable (`d/dq (q^2)`).
- Differentiates through user functions (`d/dx f(x)`) and coordinate fields (`r = sqrt(x^2+y^2); d/dx r`).
- Operand binds touching/spaced factors until the next binary `+`/`-`/`*` or closing bracket (`d/dx x sin(x)` differentiates the product; `(d/dx x^2) x` is `2x * x`).
- Broadcasts across lists over `x`, `y`, `z`: `N = [1..4]; y = d/dx x^N`.

### Sums and Products
- `sum(n=1..N, expr)` or `sum[n=1..N] expr` (also `Σ`), `prod(k=1..N, expr)` (also `Π`).
- Bounds must be numbers or static constants/sliders (not `t`), because expansion is symbolic before compilation.
- List bounds draw a family of partial sums: `N = [1, 3, 10]; y = (4/pi) sum(n=1..N, sin((2n-1)x)/(2n-1))`.

### Integrals
- **Definite**: `int[a..b] f(x) dx` (also `∫`), bounds may use sliders, `t`, `x`, or `±inf` (`∞`).
- **Indefinite (antiderivative)**: `int(f(x) dx)`.
- Uses verified symbolic antiderivatives where available, falling back to Gauss–Legendre quadrature (`y = int[0..x] sin(t)/t dt`).
- **Signed area shading**: A standalone row containing exactly one definite integral of a real integrand (`int[0..b] sin(x) dx`) both prints its value and shades the signed area in 2D (row color for positive contribution, complement for negative). Adding a coefficient or naming it (`A = int[...]`) turns it into a plain readout/value.
- Iterated integrals pair inside-out: `int[0..1] int[0..y] x dx dy`.

### Fourier Analysis
- `fourier(signal, samples?)` — draws a one-sided amplitude spectrum as `(frequency, amplitude)` points.
  - Signal over an interval (period `[lo, hi)`): `s = interval(0, 1); fourier(sin(2pi s))` or `fourier(f(s), 512)` (default 256 samples, allowed 2–4096). Do NOT pass `x` or a bare function name (`fourier(f)` is an error).
  - Signal as an ordered tuple of samples: `fourier((0, 1, 0, -1))` or `fourier(S, interval(0, 10))`.
  - Draw spectrum stems with: `S = fourier(f(s)); segment((S.x, 0), S); S`.
- `reconstruct(signal, N, samples?)` — periodic real Fourier approximation in `x` (signed mean + harmonics `1..N`, `0 <= N <= min(128, floor(samples/2))`). Plot via `y = reconstruct(f(s), N)` with `N = round(clamp(5, 0, 48))`.
- Signals cannot depend on `t` or simulation states.

---

## 3. Vector Calculus (Symbolic Expansion)

All operators expand symbolically like `d/dx`, so sliders, `t`, named functions `f(x, y)`, coordinate fields, and named vector fields `F = (-y, x)` work seamlessly.

| Operator | Unicode Form | Input | Output / Visual |
| --- | --- | --- | --- |
| `grad(f)` | `∇f` | Scalar in 2D (`x,y`) or 3D (`x,y,z`) | Vector field `(∂f/∂x, ∂f/∂y[, ∂f/∂z])` |
| `div(F)` | `∇·F` | 2D or 3D vector field | Scalar field `∂F₁/∂x + ∂F₂/∂y [+ ∂F₃/∂z]` |
| `curl(F)` | `∇×F` | 2D or 3D vector field | Scalar `∂F₂/∂x − ∂F₁/∂y` in 2D; 3D vector field in 3D |
| `laplacian(f)` | `∇²f` / `∇^2 f` | Scalar field | Scalar `div(grad(f))` (not supported on vector fields) |
| `jacobian(F)` | — | 2D or 3D vector map | 2×2 or 3×3 matrix of partials (2×2 in `x,y` draws as matrix glyphs) |
| `hessian(f)` | — | Scalar field | Matrix of second partials (pair with `streamlines(hessian(f))`) |

- Directional derivative example: `∇f · (1, 1)/sqrt(2)` (or `dot(grad(f), unit((1, 1)))`).
- `grad` of a vector and `div`/`curl` of a scalar are errors.

---

## 4. Curve and Surface Differential Geometry

### Parametric Curves in `u`
Accept a 2D/3D tuple in `u`, a named curve `C = (...)`, or a 1-arg function `f(s) = (...)`:
- `curvature(C, u0)` — signed $\kappa$ in 2D (positive turning left), unsigned $\kappa \ge 0$ in 3D; accepts a list `u0`. Without `u0`, use inside `(u, curvature(C))` (bare `curvature(C)` alone is an error).
- `torsion(C, u0)` — 3D space curve torsion $\tau$ (error on plane curves).
- `osculating(C, u0)` — draws the osculating circle (radius $1/|\kappa|$, degenerates to tangent line where $\kappa = 0$; accepts a list `u0`).
- `frame(C, u0)` — draws the Frenet unit frame (`T`, `N`, plus `B = T × N` in 3D; one point at a time; use `t/10` to animate along the curve).
- `tube((x(u), y(u), z(u)), radius?)` — sweeps a 3D parametric curve into a lit solid tube (default radius `0.1`; whole-row mode; curve must have 3 components).

### Parametric Surfaces in `u, v` and Revolution Surfaces
Accept a 3D tuple in `u, v`, a named surface `S = (...)`, or a 2-arg function:
- `gaussian(S)` / `gaussian(S, u0, v0)` — Gaussian curvature $K$. Alone on a row, draws `S` colored by $K$ on a diverging scale (positive = row color, negative = complement, zero = gray). On an `on(...)` panel, use `gaussian(x, y)` or `gaussian(P)`.
- `meancurvature(S)` / `meancurvature(S, u0, v0)` — Mean curvature $H$ (normal $\partial S/\partial u \times \partial S/\partial v$; minimal surfaces have $H = 0$). Alone on a row, colors `S` by $H$.
- `geodesic(S, (u0, v0), (du, dv), length?)` — integrates a unit-speed geodesic using symbolic Christoffel symbols (whole-row mode; negative `length` runs backward; a list of angles draws a geodesic fan: `a = [0..11] pi/6; geodesic(S, (0, 0), (cos(a), sin(a)))`). On an `on(...)` panel, write `geodesic(P, (dx, dy), L?)`.
- `revolve(f)` / `revolve(f, axis)` — revolves `y = f(x)` around the `x`-axis (or `revolve(y^2, y)` around `y`, `z` likewise). Whole-row mode; equivalent to `y^2 + z^2 = f(x)^2`. Use piecewise `{a < x < b: f(x)}` to bound it.

---

## 5. Geometry, Projective Geometry, Linear Algebra, Tensors, and Clifford/Quaternions

### Euclidean Geometry (2D and 3D)
- **Point/vector helpers**: `dot(A, B)`, `cross(A, B)` (2D scalar / 3D vector), `cross(n)` (3×3 rotation generator $v \mapsto n \times v$), `midpoint(A, B)`, `unit(V)`, `perp(V)` (2D 90° CCW), `distance(A, B)` (`|A - B|`), `angle(A, B, C)` or `angle(U, V)` (signed $(-\pi, \pi]$ in 2D, unsigned $[0, \pi]$ in 3D).
- **Rotations**: `rotate(P, a)` (2D origin / 3D z-axis), `rotate(P, a, center)` (2D), `rotate(P, a, axis)` (3D), `rotate(X, M)` (by motor or rotor/quaternion).
- **Whole-row figures**: `segment(A, B)`, `polyline(A, B, C, ...)` or `polyline(T)`, `vector(A, B)` or `vector(V)` (from origin), `line(A, B)`, `polygon(A, B, C, ...)` or `polygon(T)` (3D triangles fill; larger 3D polygons outline), `square(A, B)` (2D only, erected left of $A \to B$), `circle(center, r)` (2D only), `hull(A, B, ...)` or `hull(P)` (2D filled polygon / 3D lit opaque convex solid, up to 2000 points).
- **Transforming whole figures**: `R hull(P)`, `2 polygon(A, B, C) + (1, 0)`, `rotate(hull(P), th)` (a list `th` draws a rosette of hulls, whereas `hull(rotate(P, th))` builds one combined hull).

### Projective Geometry (Lines, Planes, and Rigid Motors)
- `join(A, B)` (same as `line(A, B)`): 2D or 3D infinite line.
- `join(A, B, C)` / `plane(A, B, C)` / `plane(P, n)`: 3D plane (draws as a translucent sheet clipped to `axes3d` box and prints its equation).
- `meet(L, M)`: intersection point of two 2D lines, a 3D line and a plane, or intersection line of two 3D planes.
- `project(P, L)`, `reflect(P, L)`, `distance(P, L)`, `angle(L, M)` (acute $[0, \pi/2]$).
- `motor(L, th, d?)` (3D screw motion about line `L`) / `motor(P, th)` (2D turn about `P`), applied via `rotate(X, M)` and interpolated via `slerp(M1, M2, s)`.

### Matrices (2×2 and 3×3) and Tensors
- **Matrix syntax**: Tuple of row tuples `M = ((a, b), (c, d))` or `M = (A, B)`.
- **Operations**: `M v`, `M N`, `M + N`, `M^k` ($0 \le k \le 8$), `M^-1`, `transpose(M)`, `det(M)`, `trace(M)`, `solve(M, v)` (symbolic Cramer's rule — ideal for Lagrangian $M(\theta)\omega' = f$).
- **Matrix exponential**: `e^(t A)` works for any 2×2 matrix (`e^(t A) (x0, y0)` solves linear ODEs exactly) and for 3×3 skew-symmetric rotation generators `e^(a cross(n))`.
- **Visualizing matrices (whole-row)**:
  - `action(M)` — draws image of the unit square/circle (2D) or unit cube (3D) plus basis column arrows `M e_x`, `M e_y` (and `M e_z`). Broadcasts over matrix lists.
  - 2×2 matrix field in `x, y` (e.g., `jacobian(F)` or `((x, y), (y, -x))`) — draws circle-image glyphs colored by sign of `det`.
  - `streamlines(M)` — draws a 2×2 matrix field as headless streamlines along the major eigenvector of $(M + M^\top)/2$ (e.g., `streamlines(hessian(x^3 - 3x y^2))`).
- **Tensors**: Nested tuples; `outer(a, b)` (`a ⊗ b`), `wedge(a, b)` (`a ∧ b`), `contract(T, i, j)` (1-based indices), slice `T[k]`. Juxtaposition contracts adjacent indices. `mean((P - mean(P)) ⊗ (P - mean(P)))` computes a covariance matrix.

### Geometric Algebra (Cl(2), Cl(3)) and Quaternions
- Built-in 3D blades: `e_x`, `e_y`, `e_z`, `e_xy`, `e_yz`, `e_zx`, `e_xyz`.
- `gp(a, b)` (`a ⟑ b`), `rev(A)`, `conj(A)`, `dual(A)`, `grade(A, k)`, `e^(-(th/2) B)` (rotor), `rotate(X, R)`.
- `quat(w, x, y, z)` or `quat(w, v)` — multiplies by juxtaposition, `q^-1`, `conj(q)`, `vec(q)` (vector part), `slerp(q1, q2, s)` (shortest-arc rotation interpolation), `rotate(X, q)`.

---

## 6. Vector Fields, ODEs, and Live RK4 Simulations

- **Slope field**: `y' = x - y` or `dy/dx = x y` (2D direction field; click canvas to trace trajectories).
- **2D Vector field / phase portrait**: `(-y, x)` or `(x', y') = (y, -sin(x))` (animated streamlines; add conserved energy level sets like `y^2/2 - cos(x) = 1` to highlight separatrices/orbits).
- **3D Vector field / 3D ODE**: `(x', y', z') = (10(y-x), x(28-z)-y, x y - 8z/3)` (32 auto-seeded RK4 trajectories in space, switchable to 5×5×5 arrow lattice).
- **Live integrated states (use non-reserved names, NOT `x, y, z`)**:
  - Scalar state: `th' = om`, `om' = -sin(th) - om/8`, `th(0) = 3` (initial values default to 0 and get sliders that restart the run).
  - Vector state (2D or 3D): `r' = vel`, `vel' = -9 r/|r|^3`, `r(0) = (2, 0)`, `vel(0) = (0, 1.5)`. Access components via `r_1`, `r_2`, `r_3`; bare `r` draws as a moving point.
  - **State family**: Give a list/tuple of initial values (up to 1024 parallel runs): `s = 2pi sort([0..299])/300`, `p(0) = (8cos(s), 8sin(s), 0)` (sorted tuple lets `p[1]` pick one run).
  - **Pre-integrated orbit**: `p(10..100)` or `p[1](10..100)` draws the path over $t \in [10, 100]$ (start $> 0$ skips transient onto an attractor); for a scalar state, `th(0..20)` plots `(t, th)`. Works on derived points too (`b2(0..30)`).

---

## 7. Complex Analysis, Fractals, and Color Fields

- **Complex variable `w = x + iy`**:
  - Bare complex expression `ln(w - 2) - ln(w + 2)` draws field lines & equipotentials.
  - `domain(f(w))` — domain coloring (hue = `arg(f)`, brightness = `|f|`; zeros black, poles white).
  - `conformal(f(w))` — coordinate grid image (level curves of `re(f)` and `im(f)`).
  - `w^3 = 1` — numerical complex root finder with exact algebraic labels.
  - `exp(i 2pi u)` — complex path traced over `u` in the `(re, im)` plane.
  - Complex lists: `n = 5; e^(2pi i [0..n-1]/n)` plots $n$-th roots of unity.
- **Escape-time fractals (whole-row)**: `iter(step, maxIter?)` (`z` is the iterate inside `iter` only; default 250, max 5000):
  - Mandelbrot (mentions `w`/`x`/`y`, starts at 0): `iter(z^2 + w)`
  - Julia (fixed constant, starts at pixel): `iter(z^2 - 0.7269 + 0.1889i)`
- **Color fields (whole-row, 2D only, channels 0–1, hue in radians, optional 4th arg opacity 0–1)**:
  - `rgb(r, g, b, alpha?)`
  - `hsl(hue, sat, light, alpha?)`
  - `oklch(light, chroma, hue, alpha?)` (chroma typically `0..0.4`; perceptually uniform lightness)
  - Undefined/infinite channel renders transparent (enables masking via `{x > 0: 1}`).

---

## 8. Probability, Statistics, and Regression

### Continuous Random Variables (`X ~ Family(...)`)
Parameters may use sliders and `t` (case-insensitive; bare names work only where noted):
- `Normal(mean, sd)` (alias `N`; bare = `(0, 1)`)
- `Uniform(lo, hi)` (alias `U`; bare = `(0, 1)`)
- `Exponential(rate)` (alias `Exp`; bare = `1`)
- `Gamma(shape, rate)` (**rate**, not scale: mean = `shape/rate`)
- `Beta(a, b)` (on `[0, 1]`)
- `ChiSquared(df)` (aliases `ChiSq`, `Chi2`)
- `StudentT(df)` (alias `T`)
- `LogNormal(mu, sigma)` (bare = `(0, 1)`)
- `Cauchy(location, scale)` (bare = `(0, 1)`)
- `Weibull(shape, scale)`

### Discrete Random Variables (drawn as PMF stems; no bare forms)
- `Binomial(n, p)` (`Binom`), `Poisson(mean)` (`Pois`), `Geometric(p)` (`Geom`, trial of 1st success: support `1, 2, ...`, mean `1/p`), `NegativeBinomial(r, p)` (`NegBin`, failures before $r$-th success: support `0, 1, ...`, mean `r(1-p)/p`), `Bernoulli(p)`, `DiscreteUniform(a, b)` (inclusive integers $a \le b$).
- Use `round(n)` on integer sliders (`Binomial(round(n), p)`) to avoid fractional-value errors.

### Derived Variables, Events, and Expectations
- Distinct RV names are independent (`S = X1 + X2` convolves); same name stays dependent (`X + X` = `2X`, `X - X` = `0`).
- Piecewise & nonlinear transforms work (`Y = {X > 0: X^2, 1}`): exact for closed families/affine forms/discrete enumerations, 131,072-sample joint estimation otherwise.
- `P(a < X < b)`, `P(X > 0)`, `P(X > Y)`: shades density area (continuous) or highlights PMF stems (discrete) and prints value. Strict vs non-strict differs on discrete RVs; point events `P(X = 3)` / `P(X != 3)` are valid only on discrete RVs.
- `E(expr)`: prints expectation and marks vertical line at mean (reports heavy tails when undefined).

### Histograms and Regression
- `hist(L)` / `hist(L, bins)` — whole-row bar chart (may be scaled vertically: `hist(L, 40) / 800`).
- **Regression**: `P = [(0,1), (1,3), (2,5), (3,7)]` then `P.y ~ m P.x + b` (polynomial `a P.x^2 + b P.x + c` or nonlinear `a exp(b P.x)`).
  - Unbound scalars become fitted parameters (reusable in later rows: `y = m x + b`, residuals `(P.x, P.y - (m P.x + b))`).
  - Reports coefficients, RMSE, $R^2$, and observation count. Static data only (no `t`/states; max 8 coefficients).

---

## 9. Discrete Math: Sequences, Automata, Tables, and Graphs

- **Explicit sequences**: `a_n = 1/n^2` plots points `(n, a_n)`; read terms via `a_3`, `a_k`, `a_[1..10]`, `sum(k=1..n, a_k)`. Indices: integers `0..1000`.
- **Scalar & point recurrences**:
  - Self-only step draws a **cobweb** (`a_0 = 0.15; a_{n+1} = r a_n (1 - a_n)`); using `x` draws a **bifurcation diagram** (`a_{n+1} = x a_n (1 - a_n)`).
  - Step referencing `n`, another sequence, or a tuple draws dots (`a_{n+1} = (n + 1) a_n`).
  - **Point recurrence** draws an orbit (`p_0 = (0, 0); p_{n+1} = (1 - 1.4 p_n[1]^2 + p_n[2], 0.3 p_n[1])`).
- **Tuple/stack recurrences**: `s_0 = ()`, `push(s, a)`, `pop(s)`, `top(s)`, `count(s_n)` — draws lattice rows.
- **1D & 2D Cellular automata** (auto-renders in a lattice panel; frame with `view(i = -60..60, n = 0..80)`):
  - 1D: `c_{n+1}[i] = ...` reading `c_n[i-1]`, `c_n[i]`, `c_n[i+1]`; optional seed `c_0[i] = ...`.
  - 2D (animates 8 gen/s on `-256..256`): `L_{n+1}[i, j] = ...` reading `L_n[i+a, j+b]`; seed via `L_0[i, j] = ...` or live-cell list `L_0 = [(0,1), (1,2), ...]`.
- **Integer tables**: `T[i, j] = {0 <= i < n: {0 <= j < n: mod(i + j, n)}}` (lattice cell shading).
- **Directed graphs**: `graph(from, to, label?)` or `graph([(1, 2), (2, 3)])` (auto-laid out, no grid; lists combine across arguments, e.g., `k = [0..11]; g = [1, 4]; graph(k, mod(k + g, 12), g)`). Highlight vertex `v` with `mark(v)`.
