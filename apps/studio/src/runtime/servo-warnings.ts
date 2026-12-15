// SPDX-License-Identifier: Apache-2.0
// Băng cảnh báo servo (`runtime.servo`, phần ui của WP-210) theo luật PLAN 3.9 mục 1c:
// - có `temperatureC`: bản chụp lúc vào phiên (ngăn `entry`); không có: theo dõi trong vòng (ngăn `loop`).
//   Hai ngăn riêng, cùng khoá (role, motor, code).
// - `entry`: xoá khi gọi `startTeleop`/`startRollout` lần sau và khi phiên về `idle` (từ trạng thái khác);
//   không chờ `active: false` (bản chụp không có).
// - `loop`: xoá theo `active: false`; xoá hết khi phiên rời vòng (bộ theo dõi mất theo vòng).
// - Bị từ chối lúc vào phiên: lỗi `bus.overheat` của lời gọi là thông báo chính; `entry` giữ tới lần thử sau.
import type { ServoWarning, SessionState } from '@faibotic/contracts';

export interface ServoWarnings {
  readonly entry: readonly ServoWarning[];
  readonly loop: readonly ServoWarning[];
}

export const NO_SERVO_WARNINGS: ServoWarnings = { entry: [], loop: [] };

/** Trạng thái có vòng điều khiển chạy (bộ theo dõi byte lỗi sống trong vòng). */
const IN_LOOP: ReadonlySet<SessionState> = new Set(['teleop', 'record', 'rollout']);

const sameKey = (a: ServoWarning, b: ServoWarning): boolean =>
  a.role === b.role && a.motor === b.motor && a.code === b.code;

/** Một sự kiện `runtime.servo`. */
export function applyServo(s: ServoWarnings, w: ServoWarning): ServoWarnings {
  if (w.temperatureC !== undefined) {
    const entry = s.entry.filter((x) => !sameKey(x, w));
    return { ...s, entry: w.active ? [...entry, w] : entry };
  }
  const loop = s.loop.filter((x) => !sameKey(x, w));
  return { ...s, loop: w.active ? [...loop, w] : loop };
}

/** Phiên đổi trạng thái (`prev` → `next`). */
export function applySession(
  s: ServoWarnings,
  prev: SessionState,
  next: SessionState,
): ServoWarnings {
  const loop = IN_LOOP.has(next) ? s.loop : [];
  const entry = next === 'idle' && prev !== 'idle' ? [] : s.entry;
  return loop === s.loop && entry === s.entry ? s : { entry, loop };
}

/** Sắp gọi `startTeleop` hoặc `startRollout`: bỏ bản chụp của lần vào phiên trước. */
export function beforeStart(s: ServoWarnings): ServoWarnings {
  return s.entry.length === 0 ? s : { ...s, entry: [] };
}
