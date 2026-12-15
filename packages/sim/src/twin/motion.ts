// SPDX-License-Identifier: Apache-2.0
// Chuyển động của tay ảo khi "người dùng cầm": dữ liệu thuần (clone được qua RPC), dựng thành hàm theo
// thời gian. Góc tính bằng radian của mô hình (`@faibotic/kinematics`), thứ tự `SO101_MOTORS`.
import { JOINTS, NJ } from '@faibotic/kinematics';
import { mulberry32 } from '../tabletop/scene.ts';

/**
 * Chuyển động của tay ảo.
 * - `hold`: đứng yên ở tư thế hiện tại (người dùng buông tay; không có trọng lực).
 * - `trajectory`: quỹ đạo mượt có seed (tổng ba sóng sin mỗi khớp), trong biên khớp; dùng làm leader cho teleop.
 * - `sweep`: kiểu calibrate: về tư thế giữa trong 1 s, rồi lần lượt từng khớp từ tư thế giữa → biên dưới → biên trên → giữa, dừng ở mỗi
 *   biên một lúc để vòng ghi biên độ (20 ms một lần đọc) chắc chắn thấy biên.
 */
export type ArmMotion =
  | { readonly kind: 'hold' }
  | {
      readonly kind: 'trajectory';
      readonly seed: number;
      /** Hệ số tốc độ, mặc định 1 (tần số 0,05–0,35 Hz mỗi thành phần). */
      readonly speed?: number;
      /** Biên độ theo phần nửa biên khớp, 0–1, mặc định 0,6. */
      readonly amplitude?: number;
    }
  | {
      readonly kind: 'sweep';
      /** Thời gian cho mỗi khớp (ms), mặc định 3000. */
      readonly msPerJoint?: number;
    };

/** Một chuyển động đã dựng: góc theo thời gian kể từ lúc bắt đầu, và thời điểm kết thúc (`Infinity` nếu không). */
export interface CompiledMotion {
  readonly at: (tMs: number) => number[];
  readonly durationMs: number;
}

/** Biên khớp của mô hình (radian), thứ tự `SO101_MOTORS`. */
export const JOINT_LIMITS: readonly { readonly lo: number; readonly hi: number }[] = JOINTS.map(
  (j) => ({ lo: j.lo!, hi: j.hi! }),
);

/** Thời gian chuyển mượt từ tư thế đang có sang quỹ đạo (ms). */
const BLEND_MS = 1000;

/** Khớp quay đủ vòng: tư thế giữa lấy 0 thay vì giữa biên (calibrate của LeRobot không ghi biên khớp này). */
const FULL_TURN = 4;

/** Tư thế giữa biên của từng khớp (radian); `wrist_roll` lấy 0. */
export function centerPose(): number[] {
  return JOINT_LIMITS.map((j, i) => (i === FULL_TURN ? 0 : (j.lo + j.hi) / 2));
}

/** Kẹp tư thế trong biên khớp của mô hình. */
export function clampPose(q: readonly number[]): number[] {
  return JOINT_LIMITS.map((j, i) => Math.min(j.hi, Math.max(j.lo, q[i] ?? 0)));
}

const smooth = (u: number) => {
  const x = Math.min(1, Math.max(0, u));
  return x * x * (3 - 2 * x);
};

/** Dựng chuyển động bắt đầu từ tư thế `from`. */
export function compileMotion(m: ArmMotion, from: readonly number[]): CompiledMotion {
  const start = clampPose(from);
  switch (m.kind) {
    case 'hold':
      return { at: () => start.slice(), durationMs: 0 };
    case 'trajectory': {
      const rng = mulberry32(m.seed >>> 0 || 1);
      const speed = m.speed ?? 1;
      const amp = Math.min(1, Math.max(0, m.amplitude ?? 0.6));
      const center = centerPose();
      const comps = JOINTS.map(() =>
        Array.from({ length: 3 }, (_, k) => ({
          f: (0.05 + 0.3 * rng()) * speed,
          ph: 2 * Math.PI * rng(),
          w: [0.55, 0.3, 0.15][k]!,
        })),
      );
      const traj = (tMs: number) =>
        JOINT_LIMITS.map((j, i) => {
          const half = (j.hi - j.lo) / 2;
          let s = 0;
          for (const c of comps[i]!) s += c.w * Math.sin(2 * Math.PI * c.f * (tMs / 1000) + c.ph);
          return center[i]! + amp * half * s;
        });
      return {
        at: (tMs) => {
          const target = traj(tMs);
          const u = smooth(tMs / BLEND_MS);
          return clampPose(target.map((v, i) => start[i]! + (v - start[i]!) * u));
        },
        durationMs: Infinity,
      };
    }
    case 'sweep': {
      const T = Math.max(100, m.msPerJoint ?? 3000);
      const center = centerPose();
      const lerp = (a: number, b: number, u: number) => a + (b - a) * smooth(u);
      return {
        at: (t) => {
          // từ tư thế đang có về tư thế giữa trong BLEND_MS, rồi mới quét
          if (t < BLEND_MS) return center.map((c, i) => lerp(start[i]!, c, t / BLEND_MS));
          const tMs = t - BLEND_MS;
          const q = center.slice();
          const k = Math.floor(tMs / T);
          if (tMs < 0 || k >= NJ) return q;
          const j = JOINT_LIMITS[k]!;
          const c = center[k]!;
          const u = tMs / T - k;
          q[k] =
            u < 0.2
              ? lerp(c, j.lo, u / 0.2)
              : u < 0.35
                ? j.lo
                : u < 0.65
                  ? lerp(j.lo, j.hi, (u - 0.35) / 0.3)
                  : u < 0.8
                    ? j.hi
                    : lerp(j.hi, c, (u - 0.8) / 0.2);
          return q;
        },
        durationMs: BLEND_MS + NJ * T,
      };
    }
  }
}
