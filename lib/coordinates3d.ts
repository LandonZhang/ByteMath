export const axes3D = ['x', 'y', 'z'] as const;
export type Axis3D = (typeof axes3D)[number];
export type Range3D = [number, number];
export type Vec3 = [number, number, number];
export interface Box3D {
  lo: Vec3;
  hi: Vec3;
}

export interface Coordinates3DSpec {
  kind: 'axes3d';
  bounds?: Partial<Record<Axis3D, Range3D>>;
  axes?: Partial<Record<Axis3D, Range3D>>;
  steps?: Partial<Record<Axis3D, number>>;
  plane?: boolean;
  grid?: boolean;
}

const defaultRange: Range3D = [-3, 3];

export function bounds3D(spec?: Coordinates3DSpec): Box3D {
  const [x, y, z] = axes3D.map(axis => spec?.bounds?.[axis] ?? defaultRange);
  return { lo: [x[0], y[0], z[0]], hi: [x[1], y[1], z[1]] };
}

export function axisRange3D(spec: Coordinates3DSpec | undefined, axis: Axis3D): Range3D {
  return spec?.axes?.[axis] ?? spec?.bounds?.[axis] ?? defaultRange;
}

export function insideBox3D(point: readonly number[], box: Box3D): boolean {
  return axes3D.every((_, i) => point[i] >= box.lo[i] && point[i] <= box.hi[i]);
}

export function validRange3D(lo: number, hi: number): boolean {
  // 着色器用单精度，小于一个可表示间距的范围会坍缩。
  return (
    lo < hi &&
    Number.isFinite(Math.fround(lo)) &&
    Number.isFinite(Math.fround(hi)) &&
    Number.isFinite(Math.fround(hi - lo)) &&
    Math.fround(lo) < Math.fround(hi)
  );
}

export function validStep3D(step: number): boolean {
  return Math.fround(step) > 0 && Number.isFinite(Math.fround(step));
}
