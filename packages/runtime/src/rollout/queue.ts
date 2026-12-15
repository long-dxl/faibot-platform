// SPDX-License-Identifier: Apache-2.0
// Hàng đợi action duy nhất của runtime (C11, PLAN 3.3): giữ phần chưa thực thi của cụm hành động mới nhất.
// Bước i của cụm ứng với tick `chunk.tick + i`. Cụm tới muộn thì bỏ các bước có tick đã qua; cụm mới ghi đè
// toàn bộ phần còn lại của cụm cũ từ tick đầu tiên chưa thực thi (không trộn, không làm trung bình).
import type { ActionChunk } from '@faibotic/contracts';

/** Kết quả nhận một cụm. */
export type AcceptResult =
  | { readonly ok: true; readonly dropped: number; readonly length: number }
  | {
      readonly ok: false;
      /**
       * `stale`: mọi bước đã qua; `shape`: sai chiều; `not_finite`: có NaN hoặc vô cực; `tick`: `chunk.tick` không
       * phải số nguyên hữu hạn (không biết bước nào ứng với tick nào).
       */
      readonly reason: 'stale' | 'shape' | 'not_finite' | 'tick';
    };

/** Hàng đợi action theo tick. Không có IO, không có thời gian thật: runtime đưa tick vào. */
export class ActionQueue {
  private readonly dim: number;
  private actions: Float32Array | null = null;
  /** Tick của bước 0 trong `actions`. */
  private base = 0;
  private steps = 0;
  /** Tick kế tiếp chưa thực thi; bước có tick nhỏ hơn coi như đã qua. */
  private next = 0;

  constructor(actionDim: number) {
    if (!(Number.isInteger(actionDim) && actionDim > 0)) {
      throw new RangeError(`actionDim không hợp lệ: ${actionDim}`);
    }
    this.dim = actionDim;
  }

  /** Tick kế tiếp sẽ được lấy. */
  get nextTick(): number {
    return this.next;
  }

  /** Số bước còn lại tính từ `tick` (gồm cả bước của chính `tick`). */
  remaining(tick: number): number {
    if (this.actions === null) return 0;
    const from = Math.max(tick, this.next);
    return Math.max(0, this.base + this.steps - from);
  }

  /**
   * Nhận cụm mới khi tick kế tiếp chưa thực thi là `nowTick`. Bước có tick < `nowTick` bị bỏ. Cụm không còn
   * bước nào dùng được thì từ chối và giữ cụm cũ. Mọi giá trị phải hữu hạn (không bao giờ gửi NaN).
   */
  accept(chunk: ActionChunk, nowTick: number): AcceptResult {
    if (!Number.isSafeInteger(chunk.tick)) return { ok: false, reason: 'tick' };
    if (
      chunk.actionDim !== this.dim ||
      !(Number.isInteger(chunk.steps) && chunk.steps > 0) ||
      chunk.actions.length !== chunk.steps * chunk.actionDim
    ) {
      return { ok: false, reason: 'shape' };
    }
    for (const v of chunk.actions)
      if (!Number.isFinite(v)) return { ok: false, reason: 'not_finite' };
    const from = Math.max(nowTick, this.next);
    const dropped = Math.max(0, from - chunk.tick);
    if (dropped >= chunk.steps) return { ok: false, reason: 'stale' };
    this.actions = chunk.actions.slice();
    this.base = chunk.tick;
    this.steps = chunk.steps;
    this.next = from;
    return { ok: true, dropped, length: chunk.steps - dropped };
  }

  /**
   * Lấy action của `tick` và đánh dấu mọi bước tới `tick` là đã qua. Không có bước cho `tick` thì `null`
   * (hàng đợi cạn); tick không bao giờ lùi.
   */
  take(tick: number): Float32Array | null {
    const t = Math.max(tick, this.next);
    this.next = t + 1;
    if (this.actions === null) return null;
    const i = t - this.base;
    if (i < 0 || i >= this.steps) return null;
    return this.actions.subarray(i * this.dim, (i + 1) * this.dim);
  }

  /** Xoá hết (giữa hai episode). */
  clear(): void {
    this.actions = null;
    this.steps = 0;
    this.base = 0;
    this.next = 0;
  }
}
