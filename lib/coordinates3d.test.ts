import { describe, expect, it } from 'vitest';
import { bounds3D, rayPlaneInBox } from './coordinates3d.ts';

describe('rayPlaneInBox', () => {
  it('默认将平面拾取限制在 [-3, 3]^3 绘制盒内', () => {
    const box = bounds3D(undefined);
    const planeY065: [number, number, number, number] = [0, 1, 0, -0.65];

    // 命中盒内点 (1.2, 0.65, 1.5)
    const eye = [0, -10, 1];
    const dirIn = [1.2 - eye[0], 0.65 - eye[1], 1.5 - eye[2]];
    const hitIn = rayPlaneInBox(eye, dirIn, planeY065, box);
    expect(hitIn).not.toBeNull();
    expect(hitIn!.point[0]).toBeCloseTo(1.2, 9);
    expect(hitIn!.point[1]).toBeCloseTo(0.65, 9);
    expect(hitIn!.point[2]).toBeCloseTo(1.5, 9);

    // 超出默认 x 范围（复现截图中的 x = 5.198, y = 0.65, z = 1.574）时应拒绝命中
    const dirOut = [5.198 - eye[0], 0.65 - eye[1], 1.574 - eye[2]];
    expect(rayPlaneInBox(eye, dirOut, planeY065, box)).toBeNull();
  });

  it('按自定义 axes3d 范围裁剪平面拾取，并允许命中盒面边界', () => {
    const box = bounds3D({ kind: 'axes3d', bounds: { x: [-5, 6], y: [-2, 2] } });
    const planeY065: [number, number, number, number] = [0, 1, 0, -0.65];
    const eye = [0, -10, 1];

    // 放宽 x 范围到 [-5, 6] 后，x = 5.198 位于盒内可命中
    const dirInsideCustom = [5.198 - eye[0], 0.65 - eye[1], 1.574 - eye[2]];
    expect(rayPlaneInBox(eye, dirInsideCustom, planeY065, box)).not.toBeNull();

    // 超出自定义 x 上界 6 时拒绝
    const dirOutsideCustom = [6.1 - eye[0], 0.65 - eye[1], 1.574 - eye[2]];
    expect(rayPlaneInBox(eye, dirOutsideCustom, planeY065, box)).toBeNull();

    // 恰在 z = 3 上边界的水平平面可正常命中
    const topPlane: [number, number, number, number] = [0, 0, 1, -3];
    const eyeTop = [0, -8, 6];
    const dirTop = [1 - eyeTop[0], 0 - eyeTop[1], 3 - eyeTop[2]];
    expect(rayPlaneInBox(eyeTop, dirTop, topPlane, box)).not.toBeNull();
  });

  it('忽略位于相机后方或与平面平行的射线', () => {
    const box = bounds3D(undefined);
    const planeY0: [number, number, number, number] = [0, 1, 0, 0];
    expect(rayPlaneInBox([0, -5, 0], [0, -1, 0], planeY0, box)).toBeNull();
    expect(rayPlaneInBox([0, -5, 0], [1, 0, 0], planeY0, box)).toBeNull();
  });
});
