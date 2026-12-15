// SPDX-License-Identifier: Apache-2.0
// Copyright 2024 The HuggingFace Inc. team. All rights reserved.
// Đã sửa bởi Faibotic (2026): động học đế 3 bánh omni theo `LeKiwi._wheel_raw_to_body` và `_body_to_wheel_raw`
// trong `lerobot/robots/lekiwi/lekiwi.py` của LeRobot 0.6.1 (commit 7e241bd), Apache License 2.0; cùng công thức với
// `packages/runtime/src/motion/omni.ts` (gói sim không được nhập runtime, test runtime `m1lite-sim.omni` so hai bản).
// Thay đổi: nhận quãng quay của bánh (bước) thay vì vận tốc thô, góc lắp từng bánh theo tham số, thêm tích phân tư
// thế đế (x, y, θ) trên mặt phẳng bằng nghiệm đúng của chuyển động vận tốc thân hằng (cung tròn).
import type { BaseCapabilities } from '@faibotic/contracts';

/** Bước mỗi độ của servo STS (4096 bước một vòng), như `steps_per_deg` của LeKiwi. */
export const M1_LITE_SIM_STEPS_PER_DEG = 4096 / 360;

/** Hình học đế cần cho động học. */
export type M1LiteSimBaseGeometry = Pick<
  BaseCapabilities,
  'wheelRadiusM' | 'baseRadiusM' | 'wheels'
>;

/** Tư thế đế trên mặt phẳng: `x`, `y` m (khung thế giới), `thetaDeg` độ (ngược chiều kim đồng hồ, không gói). */
export interface M1LiteBasePose {
  readonly x: number;
  readonly y: number;
  readonly thetaDeg: number;
}

/** Vận tốc thân: `x`, `y` m/s (khung thân), `theta` độ/s; quy ước `x.vel`, `y.vel`, `theta.vel` của LeKiwi. */
export interface M1LiteBodyVelocity {
  readonly x: number;
  readonly y: number;
  readonly theta: number;
}

function matrix(g: M1LiteSimBaseGeometry): number[][] {
  return g.wheels.map((w) => {
    const a = (w.angleDeg * Math.PI) / 180;
    return [Math.cos(a), Math.sin(a), g.baseRadiusM];
  });
}

function invert3(m: number[][]): number[][] {
  const [a, b, c] = m[0]!;
  const [d, e, f] = m[1]!;
  const [g, h, i] = m[2]!;
  const A = e! * i! - f! * h!;
  const B = -(d! * i! - f! * g!);
  const C = d! * h! - e! * g!;
  const det = a! * A + b! * B + c! * C;
  if (!(Math.abs(det) > 1e-12)) throw new RangeError('ma trận động học đế suy biến');
  return [
    [A / det, -(b! * i! - c! * h!) / det, (b! * f! - c! * e!) / det],
    [B / det, (a! * i! - c! * g!) / det, -(a! * f! - c! * d!) / det],
    [C / det, -(a! * h! - b! * g!) / det, (a! * e! - b! * d!) / det],
  ];
}

/** Động học đế: ma trận nghịch đảo dựng một lần. */
export class OmniBase {
  private readonly inv: number[][];
  private readonly m: number[][];

  constructor(readonly geometry: M1LiteSimBaseGeometry) {
    this.m = matrix(geometry);
    this.inv = invert3(this.m);
  }

  /** `_wheel_raw_to_body`: bước/s của 3 bánh (thứ tự `wheels`) → vận tốc thân. */
  wheelRawToBody(raw: readonly [number, number, number]): M1LiteBodyVelocity {
    const r = this.geometry.wheelRadiusM;
    const lin = raw.map((v) => (v / M1_LITE_SIM_STEPS_PER_DEG) * (Math.PI / 180) * r);
    const v = this.inv.map((row) => row[0]! * lin[0]! + row[1]! * lin[1]! + row[2]! * lin[2]!);
    return { x: v[0]!, y: v[1]!, theta: (v[2]! * 180) / Math.PI };
  }

  /** Phần đầu của `_body_to_wheel_raw` (chưa làm tròn, chưa co bão hoà): vận tốc thân → bước/s của 3 bánh. */
  bodyToWheelSteps(v: M1LiteBodyVelocity): [number, number, number] {
    const w = (v.theta * Math.PI) / 180;
    const out = this.m.map(
      (row) =>
        ((row[0]! * v.x + row[1]! * v.y + row[2]! * w) / this.geometry.wheelRadiusM) *
        (180 / Math.PI) *
        M1_LITE_SIM_STEPS_PER_DEG,
    );
    return [out[0]!, out[1]!, out[2]!];
  }
}

/**
 * Tư thế sau khi thân chạy vận tốc hằng `v` (khung thân) trong `dtS` giây từ `p`: nghiệm đúng (exp trên SE(2)), không
 * sai số tích phân khi lệnh hằng.
 */
export function integratePose(
  p: M1LiteBasePose,
  v: M1LiteBodyVelocity,
  dtS: number,
): M1LiteBasePose {
  const th = (p.thetaDeg * Math.PI) / 180;
  const w = (v.theta * Math.PI) / 180;
  const dth = w * dtS;
  let dx: number;
  let dy: number;
  if (Math.abs(dth) < 1e-9) {
    dx = v.x * dtS;
    dy = v.y * dtS;
  } else {
    const s = Math.sin(dth) / w;
    const c = (1 - Math.cos(dth)) / w;
    dx = s * v.x - c * v.y;
    dy = c * v.x + s * v.y;
  }
  const cos = Math.cos(th);
  const sin = Math.sin(th);
  return {
    x: p.x + cos * dx - sin * dy,
    y: p.y + sin * dx + cos * dy,
    thetaDeg: p.thetaDeg + v.theta * dtS,
  };
}
