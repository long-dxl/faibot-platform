// SPDX-License-Identifier: Apache-2.0
// Chế độ teleop Faibot M1 bản gọn đang chọn và tay đang jog, dùng chung cho màn Teleop và màn Ghi dữ liệu; giữ trong
// phiên (không lưu máy).
import { useSyncExternalStore } from 'react';
import { M1_LITE_MODES, type M1LiteMode } from './m1lite.ts';

export interface M1LiteChoice {
  readonly mode: M1LiteMode;
  /** Tay nhận phím jog (chế độ không leader). */
  readonly side: 'left' | 'right';
}

let current: M1LiteChoice = { mode: 'keys', side: 'left' };
const listeners = new Set<() => void>();

export function m1LiteChoice(): M1LiteChoice {
  return current;
}

export function setM1LiteChoice(patch: Partial<M1LiteChoice>): void {
  const next = { ...current, ...patch };
  if (!(M1_LITE_MODES as readonly string[]).includes(next.mode)) return;
  if (next.side !== 'left' && next.side !== 'right') return;
  if (next.mode === current.mode && next.side === current.side) return;
  current = next;
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useM1LiteChoice(): M1LiteChoice {
  return useSyncExternalStore(subscribe, m1LiteChoice, m1LiteChoice);
}
