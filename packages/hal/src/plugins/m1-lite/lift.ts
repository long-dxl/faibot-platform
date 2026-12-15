// SPDX-License-Identifier: Apache-2.0
// Phần thuần của lift M1 bản gọn: bộ đếm nhiều vòng từ `Present_Position` (0–4095, gói vòng) và vòng P đổi đích mm
// ra `Goal_Velocity`. Ý tưởng lấy từ `lift_axis.py` của lerobot_alohamini (d78dd5c, Apache-2.0), viết lại, đã sửa
// bởi Faibotic: không đoán khi lỡ gói hay cách quãng quá lâu (fault thay vì cộng một bước mơ hồ), kẹp đích theo
// giới hạn mm và độ vượt so với độ cao đọc.
import type { LiftCapabilities } from '@faibotic/contracts';
import { M1_LITE_STEPS_PER_REV } from './spec.ts';

const HALF = M1_LITE_STEPS_PER_REV / 2;
/** Hệ số an toàn trên trần tốc độ khi xét một bước đếm có thật không. */
const SPEED_MARGIN = 1.5;
/** Nhiễu encoder cho phép thêm (bước). */
const NOISE_STEPS = 8;

/** Lý do bộ đếm mất dấu. */
export type LiftTrackLoss = 'missed' | 'gap' | 'jump';

/** Kết quả một lần cập nhật bộ đếm. */
export type LiftTrackResult =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly reason: LiftTrackLoss };

/**
 * Bộ đếm nhiều vòng. Mỗi lần đọc được cộng bước `d` gói về (−2048, 2048]; chỉ đúng khi trục quay chưa tới nửa vòng
 * giữa hai lần đọc. Vì vậy:
 * - lỡ gói (`miss`) được tới `maxMissed` lần liên tiếp; lần lỡ thứ `maxMissed + 1` là `missed`;
 * - quãng thời gian từ lần đọc tốt trước mà trần tốc độ (×1,5) cho phép quay từ nửa vòng trở lên là `gap` (không
 *   phân biệt được tiến hay lùi);
 * - bước đọc được lớn hơn trần tốc độ cho phép trong quãng đó là `jump` (gói sai, trượt răng).
 * Mất dấu thì bộ đếm dừng (phải `reset`); không bao giờ đoán số vòng.
 */
export class LiftCounter {
  private last = 0;
  private lastT = 0;
  private c = 0;
  private missed = 0;
  private live = false;

  constructor(
    private readonly maxMissed: number,
    /** Trần tốc độ (bước/ms) mọi lệnh của plugin có thể đạt. */
    private readonly maxStepsPerMs: number,
  ) {}

  /** Bắt đầu đếm tại số đọc `raw` (0–4095), thời điểm `t` (ms). */
  reset(raw: number, t: number): void {
    this.last = raw;
    this.lastT = t;
    this.c = raw;
    this.missed = 0;
    this.live = true;
  }

  /** Đang đếm (chưa mất dấu). */
  get tracking(): boolean {
    return this.live;
  }

  /** Số bước tuyệt đối (đã gỡ vòng). */
  get count(): number {
    return this.c;
  }

  /** Thời điểm lần đọc tốt gần nhất (ms). */
  get lastReadAt(): number {
    return this.lastT;
  }

  /** Quãng tối đa giữa hai lần đọc tốt còn đếm được (ms). */
  get maxGapMs(): number {
    return (HALF - NOISE_STEPS) / (this.maxStepsPerMs * SPEED_MARGIN);
  }

  /** Dừng đếm (mất gốc). */
  stop(): void {
    this.live = false;
  }

  /** Một lần đọc tốt. */
  update(raw: number, t: number): LiftTrackResult {
    if (!this.live) return { ok: false, reason: 'gap' };
    const bound = this.maxStepsPerMs * SPEED_MARGIN * Math.max(0, t - this.lastT) + NOISE_STEPS;
    if (bound >= HALF) return this.lose('gap');
    const d =
      ((((raw - this.last + HALF) % M1_LITE_STEPS_PER_REV) + M1_LITE_STEPS_PER_REV) %
        M1_LITE_STEPS_PER_REV) -
      HALF;
    if (Math.abs(d) > bound) return this.lose('jump');
    this.c += d;
    this.last = raw;
    this.lastT = t;
    this.missed = 0;
    return { ok: true, count: this.c };
  }

  /** Một lần đọc lỡ (không có gói hay gói hỏng). */
  miss(): LiftTrackResult {
    if (!this.live) return { ok: false, reason: 'gap' };
    this.missed++;
    if (this.missed > this.maxMissed) return this.lose('missed');
    return { ok: true, count: this.c };
  }

  private lose(reason: LiftTrackLoss): LiftTrackResult {
    this.live = false;
    return { ok: false, reason };
  }
}

/** Đích đã kẹp và lý do kẹp. */
export interface LiftClamp {
  readonly targetMm: number;
  readonly sentMm: number;
  readonly heightMm: number;
  /** `limit`: ngoài `minMm`/`maxMm`; `lead`: vượt độ cao đọc quá `maxLeadMm`; `null`: không kẹp. */
  readonly clampedBy: 'limit' | 'lead' | null;
}

/** Kẹp đích lift: trước theo giới hạn mềm mm, rồi theo độ cao đọc ± `maxLeadMm`. */
export function clampLiftTarget(
  caps: LiftCapabilities,
  targetMm: number,
  heightMm: number,
): LiftClamp {
  let v = Math.min(caps.maxMm, Math.max(caps.minMm, targetMm));
  let by: LiftClamp['clampedBy'] = v !== targetMm ? 'limit' : null;
  const lo = heightMm - caps.maxLeadMm;
  const hi = heightMm + caps.maxLeadMm;
  if (v < lo || v > hi) {
    v = Math.min(hi, Math.max(lo, v));
    by = 'lead';
  }
  return { targetMm, sentMm: v, heightMm, clampedBy: by };
}

/** Vùng chết của vòng P (mm): sai số nhỏ hơn thì lệnh 0, servo không rung quanh đích. */
export const LIFT_DEADBAND_MM = 0.5;

/** Vòng P: vận tốc (mm/s) = kp · sai số, kẹp ±`maxSpeedMmS`, vùng chết `LIFT_DEADBAND_MM`. */
export function liftVelocityMmS(
  targetMm: number,
  heightMm: number,
  kpPerS: number,
  maxSpeedMmS: number,
): number {
  const e = targetMm - heightMm;
  if (Math.abs(e) < LIFT_DEADBAND_MM) return 0;
  return Math.min(maxSpeedMmS, Math.max(-maxSpeedMmS, kpPerS * e));
}

/** mm/s → `Goal_Velocity` (bước/s, có dấu theo `direction`), làm tròn. */
export function liftVelocityRaw(mmS: number, leadMmPerRev: number, direction: 1 | -1): number {
  const v = Math.round((direction * mmS * M1_LITE_STEPS_PER_REV) / leadMmPerRev);
  return Object.is(v, -0) ? 0 : v;
}
