// SPDX-License-Identifier: Apache-2.0
// Giới hạn mềm Faibot M1: giới hạn từng khớp và giới hạn ghép khuỷu theo vai, cổ tay theo vai-khuỷu. Mọi số đọc từ
// `joints.gen.ts` (sinh bởi tooling/m1-sync.mjs từ joints.json của repo M1, ghim commit và sha256 ở `M1_JOINTS_SOURCE`).
// Nội suy làm như `web-assets/limits.mjs` của repo M1 (bản JS của spec.elbow_max / spec.wrist_max / limits.clamp;
// bản sao ở test/fixtures/m1/limits.ref.ts, test so 3000 điểm tới 1e-12); `safeStep` như `limits.safe_step` của SDK.
//
// Số đã ghim theo v0.5 của repo robot (commit b690e93, tay AM-ARM200 6+1): wrist_flex −77,5..70 độ (trần gập 87,5 ->
// 70: đáy vỏ J56 chạm cẳng tay J4 từ gập 73,4 độ, trừ biên 3 độ, làm tròn xuống), wrist_yaw −81..80 độ, lift 0..0,45 m,
// HOME_ARM khuỷu 102 / cổ tay 68. Bảng ghép khuỷu theo vai và cổ tay theo vai-khuỷu giữ như v0.4.5; thêm bảng ghép yaw
// theo gập (`couplings.wrist_yaw`, như `spec.wrist_yaw_range`: hẹp nhất hai nút gập kề, trong giới hạn mềm yaw), áp ở
// `clampPose` và `violations` như `limits.clamp` / `limits.violations` của SDK. `safeStep` chưa xét yaw trên đoạn nội
// suy, như SDK (DK-N66 ghi chú). limits.mjs của robot (bản tham chiếu) chưa có bảng yaw: phần yaw so với bản chép tay
// của `spec.wrist_yaw_range` trong test.
// Vẫn CHƯA dùng trên phần cứng thật: chờ đo motor_missing và giữ (hold) trên tay thật (`M1_LIMITS_HARDWARE_READY`).
import { M1_COUPLINGS, M1_JOINT_LIMITS, M1_JOINTS_SOURCE } from './joints.gen.ts';
import { M1_ARM_JOINTS, M1_SIDES } from './spec.ts';

export { M1_JOINTS_SOURCE };

/**
 * `false`: số giới hạn đã theo v0.5 của repo robot (so `spec.py` cùng commit khi đồng bộ) nhưng chưa kiểm trên
 * phần cứng thật (còn chờ đo motor_missing và giữ tư thế trên tay thật). Đổi thành `true` chỉ trong PR riêng (R3)
 * sau các phép đo đó.
 */
export const M1_LIMITS_HARDWARE_READY = false;

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
/** Dung sai nút bảng (độ), như `EPS` của limits.mjs: x cách nút dưới 1e-6° thì lấy đúng nút. */
const NODE_EPS_DEG = 1e-6;

/** Giới hạn mềm theo độ của 6 khớp quay mỗi tay (lấy tay trái; test khoá hai tay trùng nhau). */
export const M1_SOFT_LIMITS_DEG: Readonly<Record<string, readonly [number, number]>> =
  Object.fromEntries(
    M1_ARM_JOINTS.filter((j) => j !== 'gripper').map((j) => {
      const d = M1_JOINT_LIMITS[`left_${j}`]!.limitSoftDeg!;
      return [j, [d[0], d[1]] as const];
    }),
  );
/** Giới hạn mềm của kẹp (%). */
export const M1_GRIPPER_LIMITS: readonly [number, number] =
  M1_JOINT_LIMITS['left_gripper']!.limitSoft;
/** Giới hạn mềm của lift (m). */
export const M1_LIFT_LIMITS_M: readonly [number, number] = M1_JOINT_LIMITS['lift']!.limitSoft;

/** `couplings.elbow_max`: khuỷu lớn nhất (độ) theo vai, nội suy tuyến tính, kẹp ở hai đầu. */
export const ELBOW_COUPLE_SHOULDER_DEG: readonly number[] = M1_COUPLINGS.elbowMax.shoulderDeg;
export const ELBOW_COUPLE_MAX_DEG: readonly number[] = M1_COUPLINGS.elbowMax.maxDeg;
/** `couplings.wrist_max`: cổ tay lớn nhất (độ) ở từng nút (vai, khuỷu); tra bằng nhỏ nhất bốn nút quanh tư thế. */
export const WRIST_COUPLE_SHOULDER_DEG: readonly number[] = M1_COUPLINGS.wristMax.shoulderDeg;
export const WRIST_COUPLE_ELBOW_DEG: readonly number[] = M1_COUPLINGS.wristMax.elbowDeg;
export const WRIST_COUPLE_MAX_DEG: readonly (readonly number[])[] = M1_COUPLINGS.wristMax.maxDeg;
/** `couplings.wrist_yaw`: tầm yaw (độ) ở từng nút gập cổ tay; tra bằng hẹp nhất hai nút kề. */
export const WRIST_YAW_COUPLE_FLEX_DEG: readonly number[] = M1_COUPLINGS.wristYaw.flexDeg;
export const WRIST_YAW_COUPLE_MIN_DEG: readonly number[] = M1_COUPLINGS.wristYaw.minDeg;
export const WRIST_YAW_COUPLE_MAX_DEG: readonly number[] = M1_COUPLINGS.wristYaw.maxDeg;

/** Sai số so sánh của SDK (`limits.TOL`), dùng trong `safeStep`. */
const TOL = 1e-9;
/** Bước lấy mẫu khi kiểm đoạn nội suy (`limits.STEP_RAD`). */
const STEP_RAD = rad(1);

/** Giới hạn mềm của một khớp theo đơn vị SI (rad, %, m), như `spec.limits(name)`. */
export function softLimits(joint: string): readonly [number, number] {
  const l = M1_JOINT_LIMITS[joint];
  if (!l) throw new RangeError(`không có khớp ${joint}`);
  return l.limitSoft;
}

/** `spec.elbow_max(q_shoulder)`, rad (như `elbowMax` của limits.mjs). */
export function elbowMax(qShoulder: number): number {
  const xs = ELBOW_COUPLE_SHOULDER_DEG;
  const ys = ELBOW_COUPLE_MAX_DEG;
  const d = deg(qShoulder);
  let v: number;
  if (d <= xs[0]!) v = ys[0]!;
  else if (d >= xs[xs.length - 1]!) v = ys[ys.length - 1]!;
  else {
    let i = 0;
    for (let k = 0; k < xs.length - 1; k++) if (xs[k]! <= d) i = k;
    v = ys[i]! + ((ys[i + 1]! - ys[i]!) * (d - xs[i]!)) / (xs[i + 1]! - xs[i]!);
  }
  return Math.min(rad(v), M1_JOINT_LIMITS['left_elbow']!.limitSoft[1]);
}

function bracket(nodes: readonly number[], x0: number): readonly [number, number] {
  const x = nodes.reduce((a, n) => (Math.abs(a - n) < NODE_EPS_DEG ? n : a), x0);
  const n = nodes.length;
  if (x <= nodes[0]!) return [0, 0];
  if (x >= nodes[n - 1]!) return [n - 1, n - 1];
  for (let i = 0; i < n - 1; i++) if (nodes[i]! <= x && x <= nodes[i + 1]!) return [i, i + 1];
  return [n - 1, n - 1];
}

/** `spec.wrist_max(q_shoulder, q_elbow)`, rad (như `wristMax` của limits.mjs). */
export function wristMax(qShoulder: number, qElbow: number): number {
  const [i0, i1] = bracket(WRIST_COUPLE_SHOULDER_DEG, deg(qShoulder));
  const [j0, j1] = bracket(WRIST_COUPLE_ELBOW_DEG, deg(qElbow));
  const M = WRIST_COUPLE_MAX_DEG;
  const m = Math.min(M[i0]![j0]!, M[i0]![j1]!, M[i1]![j0]!, M[i1]![j1]!);
  return Math.min(rad(m), M1_JOINT_LIMITS['left_wrist_flex']!.limitSoft[1]);
}

/** `spec.wrist_yaw_range(q_wrist_flex)`: (nhỏ nhất, lớn nhất) yaw cổ tay (rad) theo gập (rad), trong giới hạn mềm yaw. */
export function wristYawRange(qWristFlex: number): readonly [number, number] {
  const [i0, i1] = bracket(WRIST_YAW_COUPLE_FLEX_DEG, deg(qWristFlex));
  const lo = Math.max(WRIST_YAW_COUPLE_MIN_DEG[i0]!, WRIST_YAW_COUPLE_MIN_DEG[i1]!);
  const hi = Math.min(WRIST_YAW_COUPLE_MAX_DEG[i0]!, WRIST_YAW_COUPLE_MAX_DEG[i1]!);
  const L = M1_JOINT_LIMITS['left_wrist_yaw']!.limitSoft;
  return [Math.max(rad(lo), L[0]), Math.min(rad(hi), L[1])];
}

/** Tư thế theo tên khớp, đơn vị SI. */
export type M1Pose = Readonly<Record<string, number>>;

/**
 * `limits.clamp` (như `clampArm` của limits.mjs): kẹp từng khớp vào giới hạn mềm, rồi áp giới hạn ghép tại điểm
 * đích (lệnh vai làm khuỷu vượt thì hạ khuỷu; vai/khuỷu/cổ tay làm cổ tay vượt thì hạ cổ tay; lệnh gập hay yaw làm
 * yaw ra ngoài tầm theo gập thì đưa yaw về tầm). `current` là đích đã ra lệnh gần nhất, dùng cho khớp không có trong
 * `targets`. Khớp bị đổi vì giới hạn ghép có trong kết quả. Giá trị không hữu hạn trong `targets`: `RangeError` (như
 * `LenhKhongHopLe` của SDK); `sendAction` của thiết bị đã bỏ các khoá đó trước khi gọi.
 */
export function clampPose(targets: M1Pose, current: M1Pose): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(targets)) {
    // lớp thứ hai như `limits.clamp` của SDK (LenhKhongHopLe): NaN/±Infinity không bao giờ thành đích kẹp
    if (!Number.isFinite(v)) throw new RangeError(`khớp ${k}: giá trị ${v} không hữu hạn`);
    const [lo, hi] = softLimits(k);
    out[k] = Math.min(Math.max(v, lo), hi);
  }
  const merged: Record<string, number> = { ...current, ...out };
  for (const side of M1_SIDES) {
    const [ks, ke, kw] = [`${side}_shoulder`, `${side}_elbow`, `${side}_wrist_flex`];
    const has = (k: string) => k in merged;
    if ((ks in out || ke in out) && has(ks) && has(ke)) {
      const emax = elbowMax(merged[ks]!);
      if (merged[ke]! > emax) out[ke] = merged[ke] = emax;
    }
    if ((ks in out || ke in out || kw in out) && has(ks) && has(ke) && has(kw)) {
      const wmax = wristMax(merged[ks]!, merged[ke]!);
      if (merged[kw]! > wmax) out[kw] = merged[kw] = wmax;
    }
    const ky = `${side}_wrist_yaw`;
    if ((kw in out || ky in out) && has(kw) && has(ky)) {
      const [ylo, yhi] = wristYawRange(merged[kw]!);
      const y = merged[ky]!;
      if (!(ylo - TOL <= y && y <= yhi + TOL))
        out[ky] = merged[ky] = Math.min(Math.max(y, ylo), yhi);
    }
  }
  return out;
}

type Triple = readonly [number, number, number];

function segOk(a: Triple, b: Triple): boolean {
  const n = Math.max(
    1,
    Math.ceil(Math.max(...[0, 1, 2].map((k) => Math.abs(b[k]! - a[k]!))) / STEP_RAD),
  );
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const [s, e, w] = [0, 1, 2].map((k) => a[k]! + (b[k]! - a[k]!) * t) as [number, number, number];
    if (w > wristMax(s, e) + TOL) return false;
  }
  return true;
}

/**
 * `limits.safe_step`: đoạn nội suy cũ -> mới cắt vùng cấm ghép cổ tay thì giữ vai và khuỷu, chỉ đi cổ tay
 * (đã kẹp theo vai/khuỷu cũ); lệnh sau đi tiếp phần vai/khuỷu.
 */
export function safeStep(q0: M1Pose, q1: M1Pose): Record<string, number> {
  const out: Record<string, number> = { ...q1 };
  for (const side of M1_SIDES) {
    const ks = `${side}_shoulder`;
    const ke = `${side}_elbow`;
    const kw = `${side}_wrist_flex`;
    if (!(ks in q0 && ke in q0 && kw in q0) || !(ks in q1 || ke in q1 || kw in q1)) continue;
    const a: Triple = [q0[ks]!, q0[ke]!, q0[kw]!];
    const b: Triple = [q1[ks] ?? a[0], q1[ke] ?? a[1], q1[kw] ?? a[2]];
    if (!segOk(a, b)) {
      out[ks] = a[0];
      out[ke] = a[1];
      out[kw] = Math.min(b[2], wristMax(a[0], a[1]));
    }
  }
  return out;
}

/** `limits.violations`: danh sách vi phạm của một tư thế (rỗng là hợp lệ). */
export function violations(q: M1Pose, tol = 1e-6): string[] {
  const bad: string[] = [];
  for (const [k, v] of Object.entries(q)) {
    const [lo, hi] = softLimits(k);
    if (!(lo - tol <= v && v <= hi + tol)) bad.push(k);
  }
  for (const side of M1_SIDES) {
    const [ks, ke, kw] = [`${side}_shoulder`, `${side}_elbow`, `${side}_wrist_flex`];
    if (ks in q && ke in q && q[ke]! > elbowMax(q[ks]!) + tol) bad.push(`${side}:elbow_max`);
    if (ks in q && ke in q && kw in q && q[kw]! > wristMax(q[ks]!, q[ke]!) + tol)
      bad.push(`${side}:wrist_max`);
    const ky = `${side}_wrist_yaw`;
    if (kw in q && ky in q) {
      const [ylo, yhi] = wristYawRange(q[kw]!);
      if (!(ylo - tol <= q[ky]! && q[ky]! <= yhi + tol)) bad.push(`${side}:wrist_yaw_range`);
    }
  }
  return bad;
}
