// SPDX-License-Identifier: Apache-2.0
// Kiểu teleop Faibot M1 đang chọn (tay trái, tay phải, hai tay đối xứng), dùng chung cho màn Teleop và màn Ghi dữ liệu:
// đổi ở màn này thì màn kia thấy ngay, giữ trong phiên (không lưu máy).
import { useSyncExternalStore } from 'react';
import { M1_TELEOP_MODES, type M1TeleopMode } from './joint-map.ts';

let current: M1TeleopMode = 'left';
const listeners = new Set<() => void>();

/** Kiểu đang chọn. */
export function m1TeleopMode(): M1TeleopMode {
  return current;
}

/** Đổi kiểu; giá trị lạ bị bỏ qua. */
export function setM1TeleopMode(m: M1TeleopMode): void {
  if (!(M1_TELEOP_MODES as readonly string[]).includes(m) || m === current) return;
  current = m;
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Hook React của kiểu teleop M1 đang chọn. */
export function useM1TeleopMode(): M1TeleopMode {
  return useSyncExternalStore(subscribe, m1TeleopMode, m1TeleopMode);
}
