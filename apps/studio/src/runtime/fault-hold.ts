// SPDX-License-Identifier: Apache-2.0
// Hạn giữ vị trí sau fault: runtime gửi `detail.holdMs` và `detail.holdUntil` (mốc `timeOrigin + now`, ms).
// UI đếm ngược theo mốc `holdUntil`, không tự đếm từ `holdMs` (PLAN 3.6, UI mục 3): lỗi tới trễ hay tab
// bị bóp nhịp thì số còn lại vẫn đúng với đồng hồ của runtime.
import type { ContractError } from '@faibotic/contracts';

export interface FaultHold {
  /** Mốc hết hạn, ms theo `performance.timeOrigin + performance.now()`. */
  readonly until: number;
  readonly holdMs: number;
  /** Runtime đã báo hết hạn (`holdExpired`): torque follower đã tắt. */
  readonly expired: boolean;
}

/** Đọc hạn giữ từ lỗi của fault; `null` khi lỗi không mang `holdUntil` hợp lệ. */
export function holdOf(e: Pick<ContractError, 'detail'>): FaultHold | null {
  const until = e.detail?.['holdUntil'];
  if (typeof until !== 'number' || !Number.isFinite(until)) return null;
  const ms = e.detail?.['holdMs'];
  return { until, holdMs: typeof ms === 'number' ? ms : 0, expired: false };
}

/** Số giây còn lại (làm tròn lên, không âm) tại thời điểm `now` cùng đồng hồ với `until`. */
export function holdSecondsLeft(h: FaultHold, now: number): number {
  if (h.expired) return 0;
  return Math.max(0, Math.ceil((h.until - now) / 1000));
}

/** Đồng hồ chung của Platform và runtime (cùng gốc `timeOrigin`). */
export function wallNow(): number {
  return performance.timeOrigin + performance.now();
}
