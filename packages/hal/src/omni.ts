// SPDX-License-Identifier: Apache-2.0
// Copyright 2024 The HuggingFace Inc. team. All rights reserved.
// Đã sửa bởi Faibotic (2026): dịch sang TypeScript từ `LeKiwi._body_to_wheel_raw`, `LeKiwi._wheel_raw_to_body`,
// `_degps_to_raw`, `_raw_to_degps` trong `lerobot/robots/lekiwi/lekiwi.py` của LeRobot 0.6.1 (commit 7e241bd),
// Apache License 2.0. Thay đổi: góc lắp từng bánh lấy từ plugin (`OmniWheel.angleDeg`, LeKiwi cố định
// `[240, 0, 120] - 90`), bán kính và trần bước/s theo tham số; tách bước co tỉ lệ bão hoà thành hàm riêng để runtime
// co vận tốc thân trước khi gửi; thêm nghịch đảo ma trận 3×3 tường minh thay `np.linalg.inv`.
// Một bản dùng chung: plugin `faibot_m1_lite` đổi `.vel` ra Goal_Velocity bánh và Present_Velocity ra vận tốc thân,
// runtime (`motion/driver.ts`) co vận tốc thân theo bão hoà; runtime nhập lại qua `@faibotic/hal`.
import type { BaseCapabilities } from '@faibotic/contracts';

/** Bước mỗi độ của servo STS (4096 bước một vòng), như `steps_per_deg` của LeKiwi. */
export const STEPS_PER_DEG = 4096.0 / 360.0;

/** Vận tốc thân: `x`, `y` m/s, `theta` độ/s (quy ước `x.vel`, `y.vel`, `theta.vel` của LeKiwi). */
export interface BodyVelocity {
  readonly x: number;
  readonly y: number;
  readonly theta: number;
}

/** Hình học dùng cho động học: bán kính bánh, bán kính đế, góc lắp 3 bánh (độ, đã gồm độ lệch −90 của LeKiwi). */
export type OmniGeometry = Pick<BaseCapabilities, 'wheelRadiusM' | 'baseRadiusM' | 'wheels'>;

/** `round()` của Python 3 (làm tròn nửa về số chẵn), để `_degps_to_raw` trùng từng bước. */
export function pyRound(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** `LeKiwi._degps_to_raw`: độ/s → số nguyên bước/s, kẹp trong int16. */
export function degpsToRaw(degps: number): number {
  const speed = pyRound(degps * STEPS_PER_DEG);
  if (speed > 0x7fff) return 0x7fff;
  if (speed < -0x8000) return -0x8000;
  return speed;
}

/** `LeKiwi._raw_to_degps`. */
export function rawToDegps(raw: number): number {
  return raw / STEPS_PER_DEG;
}

/** Ma trận động học: mỗi dòng `[cos a, sin a, R]` như LeKiwi. */
function kinematicMatrix(g: OmniGeometry): number[][] {
  return g.wheels.map((w) => {
    const a = w.angleDeg * (Math.PI / 180);
    return [Math.cos(a), Math.sin(a), g.baseRadiusM];
  });
}

/** Tốc độ góc từng bánh, độ/s, chưa co tỉ lệ (phần đầu của `_body_to_wheel_raw`). */
export function bodyToWheelDegps(v: BodyVelocity, g: OmniGeometry): [number, number, number] {
  const thetaRad = v.theta * (Math.PI / 180.0);
  const m = kinematicMatrix(g);
  const out = m.map((row) => {
    const linear = row[0]! * v.x + row[1]! * v.y + row[2]! * thetaRad;
    return (linear / g.wheelRadiusM) * (180.0 / Math.PI);
  });
  return [out[0]!, out[1]!, out[2]!];
}

/**
 * Hệ số co để không bánh nào vượt `maxRaw` bước/s (1 nếu không bão hoà), như nhánh `max_raw_computed > max_raw` của
 * LeKiwi. Co cả 3 bánh cùng tỉ lệ (tức co vận tốc thân cùng tỉ lệ, vì động học tuyến tính), không cắt riêng từng bánh.
 */
export function wheelSaturationScale(v: BodyVelocity, g: OmniGeometry, maxRaw: number): number {
  const degps = bodyToWheelDegps(v, g);
  const maxComputed = Math.max(...degps.map((d) => Math.abs(d) * STEPS_PER_DEG));
  return maxComputed > maxRaw ? maxRaw / maxComputed : 1;
}

/** `LeKiwi._body_to_wheel_raw`: vận tốc thân → bước/s của 3 bánh theo thứ tự `wheels`, đã co khi bão hoà. */
export function bodyToWheelRaw(
  v: BodyVelocity,
  g: OmniGeometry,
  maxRaw: number,
): [number, number, number] {
  let degps = bodyToWheelDegps(v, g);
  const maxComputed = Math.max(...degps.map((d) => Math.abs(d) * STEPS_PER_DEG));
  if (maxComputed > maxRaw) {
    const scale = maxRaw / maxComputed;
    degps = [degps[0] * scale, degps[1] * scale, degps[2] * scale];
  }
  return [degpsToRaw(degps[0]), degpsToRaw(degps[1]), degpsToRaw(degps[2])];
}

/** Nghịch đảo ma trận 3×3 bằng phần phụ đại số; ma trận suy biến (góc bánh trùng nhau) thì ném. */
function invert3(m: number[][]): number[][] {
  const [a, b, c] = m[0]!;
  const [d, e, f] = m[1]!;
  const [g, h, i] = m[2]!;
  const A = e! * i! - f! * h!;
  const B = -(d! * i! - f! * g!);
  const C = d! * h! - e! * g!;
  const det = a! * A + b! * B + c! * C;
  if (!(Math.abs(det) > 1e-12)) throw new RangeError('ma trận động học đế suy biến');
  const D = -(b! * i! - c! * h!);
  const E = a! * i! - c! * g!;
  const F = -(a! * h! - b! * g!);
  const G = b! * f! - c! * e!;
  const H = -(a! * f! - c! * d!);
  const I = a! * e! - b! * d!;
  return [
    [A / det, D / det, G / det],
    [B / det, E / det, H / det],
    [C / det, F / det, I / det],
  ];
}

/** `LeKiwi._wheel_raw_to_body`: bước/s của 3 bánh (thứ tự `wheels`) → vận tốc thân. */
export function wheelRawToBody(
  raw: readonly [number, number, number],
  g: OmniGeometry,
): BodyVelocity {
  const linear = raw.map((r) => rawToDegps(r) * (Math.PI / 180.0) * g.wheelRadiusM);
  const inv = invert3(kinematicMatrix(g));
  const v = inv.map((row) => row[0]! * linear[0]! + row[1]! * linear[1]! + row[2]! * linear[2]!);
  return { x: v[0]!, y: v[1]!, theta: v[2]! * (180.0 / Math.PI) };
}
