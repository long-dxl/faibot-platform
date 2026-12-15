// SPDX-License-Identifier: Apache-2.0
// Lọc an toàn cho mọi lệnh trước `sendAction`: giới hạn bước mỗi tick rồi kẹp biên.
import type { SafetyConfig } from '@faibotic/contracts';
import { motorOf, type BoundsMap } from './bounds.ts';

/**
 * Bước tối đa mặc định mỗi tick (đơn vị LeRobot: độ với khớp thân, % với gripper).
 *
 * Chọn 5: ở 30 Hz là 150 °/s, khoảng một nửa tốc độ không tải của STS3215 theo datasheet (≈ 0,22 s/60°
 * ở 7,4 V, tức ≈ 270 °/s; chưa đo trên kit), và trên tốc độ tay người cầm leader khi teleop bình thường
 * (ước lượng, chưa đo). Như vậy teleop bình thường gần như không bị cắt, còn lệnh đầu tiên sau connect,
 * fault hay estop khi leader và follower lệch nhau xa thì follower đi từ từ (50° mất ~0,33 s) thay vì
 * giật hết tốc độ: đây là phần soft start ở phía lệnh, bổ sung cho Goal = Present lúc bật torque.
 * Ở fps khác thì tốc độ đổi theo (5 · fps đơn vị/giây).
 */
export const DEFAULT_MAX_RELATIVE_TARGET = 5;

/**
 * Bề rộng cửa sổ quanh vị trí đọc được `p`, tính theo số lần giới hạn bước: goal nằm trong `p ± k·m`.
 *
 * Không lấy `k = 1` như `ensure_safe_goal_position` của LeRobot: servo vị trí bám goal có trễ (hằng số
 * thời gian τ của vòng vị trí, cộng một tick vì `p` đọc đầu tick), nên khi goal chạy đúng tốc độ trần
 * `m`/tick thì goal − p ổn định quanh `m·(1 + τ/T)`. Với `k = 1` cửa sổ hẹp hơn mức đó, follower bị
 * ghìm ở khoảng `m·(1 − e^(−T/τ))/T` thay vì `m/T`: τ = 60 ms của servo ảo (ước lượng, chưa đo), 30 Hz
 * cho ≈ 63 °/s, dưới tốc độ tay người cầm leader, follower tụt xa leader (wrist_roll lệch ≈ 30° ở D1a).
 * `k = 3` ≥ 1 + 60/33,3 ≈ 2,8 nên ở 30 Hz trần thật là giới hạn bước (150 °/s), còn khi servo bị chặn
 * thì goal vẫn không chạy xa servo quá `3·m` (15° với mặc định). Lệnh đầu sau `reset` (chưa có trễ bám)
 * vẫn dùng `p ± m` như soft start. Ở fps cao hơn hoặc servo chậm hơn (τ lớn) thì cửa sổ lại là trần
 * trước; đo τ trên kit (GĐ7) rồi chỉnh.
 */
export const PRESENT_WINDOW_STEPS = 3;

/**
 * Cấu hình mặc định: giới hạn bước 5 đơn vị/tick, watchdog 200 ms, kẹp biên. `maxRelativeTarget = null`
 * (không giới hạn, như mặc định của LeRobot) chỉ khi người dùng chủ động đặt qua `setSafety`.
 */
export const DEFAULT_SAFETY: SafetyConfig = {
  maxRelativeTarget: DEFAULT_MAX_RELATIVE_TARGET,
  watchdogMs: 200,
  clampToRange: true,
};

/** Kiểm cấu hình; trả lý do sai hoặc `null`. */
export function validateSafetyConfig(c: SafetyConfig): string | null {
  if (!(Number.isFinite(c.watchdogMs) && c.watchdogMs > 0)) return 'watchdogMs phải > 0';
  const m = c.maxRelativeTarget;
  if (m === null) return null;
  const values = typeof m === 'number' ? [m] : Object.values(m);
  for (const v of values) {
    if (!(Number.isFinite(v) && v > 0)) return 'maxRelativeTarget phải > 0';
  }
  return null;
}

/** Kết quả lọc một lệnh. */
export interface SafetyResult {
  /** Lệnh đã an toàn, chỉ gồm các khoá gửi được. */
  readonly action: Record<string, number>;
  /** Khoá bị kẹp biên. */
  readonly clamped: readonly string[];
  /** Khoá bị giới hạn bước. */
  readonly limited: readonly string[];
  /** Khoá bị bỏ (giá trị không hữu hạn, khoá bị chặn, không có biên, hoặc không biết vị trí để giới hạn bước). */
  readonly dropped: readonly string[];
}

/**
 * Bộ lọc giữ goal đã gửi gần nhất của từng khớp.
 *
 * Giới hạn bước: goal mới nằm trong `goal_trước ± m`, nên bước giữa hai lệnh liên tiếp không quá `m`
 * kể cả khi gói đọc bị mất. Khi có vị trí hiện tại `p` trong tick, goal còn nằm trong `p ± k·m`
 * (`k = PRESENT_WINDOW_STEPS`, rộng hơn `ensure_safe_goal_position` của LeRobot vì servo bám goal có
 * trễ); hai khoảng không giao nhau (servo bị chặn, tụt xa goal) thì lấy điểm của `goal_trước ± m` gần
 * `p` nhất, tức kéo goal về phía servo mà vẫn giữ bước ≤ m.
 *
 * Kẹp biên làm sau cùng và luôn thắng: nếu goal trước nằm ngoài biên (chỉ xảy ra khi đổi calibration
 * giữa chừng) thì lệnh vẫn bị kẹp vào biên dù bước lớn hơn `m`.
 */
export class SafetyFilter {
  private config: SafetyConfig;
  private bounds: BoundsMap | null;
  private readonly last = new Map<string, number>();
  /** Khoá chưa gửi lệnh nào từ lần `reset`: servo chưa có trễ bám, cửa sổ quanh `p` chỉ rộng `m`. */
  private readonly fresh = new Set<string>();
  /** Kẹp biên cả khi `clampToRange = false` (biên của thiết bị, `JointSpec.limits`: không có nhánh "không kẹp"). */
  private readonly enforce: boolean;
  /** Khoá không bao giờ gửi (khớp `locked`, khớp thiếu biên hay biên sai). */
  private readonly blocked: ReadonlySet<string>;

  constructor(
    config: SafetyConfig = DEFAULT_SAFETY,
    bounds: BoundsMap | null = null,
    opts: { readonly enforce?: boolean; readonly blocked?: Iterable<string> } = {},
  ) {
    this.config = config;
    this.bounds = bounds;
    this.enforce = opts.enforce === true;
    this.blocked = new Set(opts.blocked ?? []);
  }

  setConfig(c: SafetyConfig): void {
    this.config = c;
  }

  setBounds(b: BoundsMap | null): void {
    this.bounds = b;
  }

  get safety(): SafetyConfig {
    return this.config;
  }

  /** Goal đã gửi gần nhất. */
  lastGoal(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.last);
  }

  /** Đặt lại điểm tựa giới hạn bước, thường bằng vị trí hiện tại lúc bắt đầu phiên (soft start). */
  reset(reference: Readonly<Record<string, number>>): void {
    this.last.clear();
    this.fresh.clear();
    for (const [k, v] of Object.entries(reference)) {
      if (Number.isFinite(v)) {
        this.last.set(k, v);
        this.fresh.add(k);
      }
    }
  }

  /** Ghi nhận một lệnh đã gửi ngoài `filter` (ví dụ lệnh giữ vị trí). */
  commit(action: Readonly<Record<string, number>>): void {
    for (const [k, v] of Object.entries(action)) {
      this.last.set(k, v);
      this.fresh.delete(k);
    }
  }

  private maxStep(key: string): number | null {
    const m = this.config.maxRelativeTarget;
    if (m === null) return null;
    if (typeof m === 'number') return m;
    return m[motorOf(key)] ?? m[key] ?? null;
  }

  /**
   * Lọc `target`; `present` là vị trí đọc được trong tick này (có thể thiếu khoá hoặc `null` khi gói đọc
   * bị mất). Không tự ghi nhận: gọi `commit(result.action)` sau khi gửi thành công.
   */
  filter(
    target: Readonly<Record<string, number>>,
    present: Readonly<Record<string, number>> | null,
  ): SafetyResult {
    const action: Record<string, number> = {};
    const clamped: string[] = [];
    const limited: string[] = [];
    const dropped: string[] = [];

    for (const [key, raw] of Object.entries(target)) {
      if (!Number.isFinite(raw) || this.blocked.has(key)) {
        dropped.push(key);
        continue;
      }
      let v = raw;
      const m = this.maxStep(key);
      if (m !== null) {
        const prev = this.last.get(key);
        const p = present?.[key];
        const pOk = p !== undefined && Number.isFinite(p);
        const ref = prev ?? (pOk ? p : undefined);
        if (ref === undefined) {
          dropped.push(key);
          continue;
        }
        let lo = ref - m;
        let hi = ref + m;
        if (pOk && prev !== undefined) {
          const w = this.fresh.has(key) ? m : PRESENT_WINDOW_STEPS * m;
          const lo2 = Math.max(lo, p - w);
          const hi2 = Math.min(hi, p + w);
          if (lo2 <= hi2) {
            lo = lo2;
            hi = hi2;
          } else {
            // hai khoảng rời nhau: chọn điểm của goal_trước ± m gần p nhất
            const nearest = p < lo ? lo : hi;
            lo = nearest;
            hi = nearest;
          }
        }
        if (v < lo || v > hi) {
          v = Math.min(hi, Math.max(lo, v));
          limited.push(key);
        }
      }
      if ((this.config.clampToRange || this.enforce) && this.bounds) {
        const b = this.bounds[key];
        if (!b) {
          // không có biên cho khớp này: không gửi
          dropped.push(key);
          continue;
        }
        if (v < b.min || v > b.max) {
          v = Math.min(b.max, Math.max(b.min, v));
          clamped.push(key);
        }
      }
      action[key] = v;
    }
    return { action, clamped, limited, dropped };
  }
}
