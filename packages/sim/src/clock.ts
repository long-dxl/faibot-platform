// SPDX-License-Identifier: Apache-2.0
// Đồng hồ cho giả lập: đồng hồ giả (test tất định, `sleep` tua ngay) và đồng hồ thật (twin trong worker).

/** Nguồn thời gian (ms) và cách chờ. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Tuỳ chọn của `ManualClock`. */
export interface ManualClockOptions {
  /**
   * Các lần `sleep` chồng nhau dậy theo thứ tự thời gian (mặc định tắt: `sleep` tua ngay). Bật khi nhiều bus ảo cùng
   * chờ trên một đồng hồ (đọc song song hai bus): tua ngay thì một bus chờ hết hạn đẩy đồng hồ qua lúc gói trả lời của
   * bus kia tới, bus kia báo hết hạn oan. Bật thì mỗi `sleep` nhường một macrotask để mọi bên đang chạy kịp đăng ký
   * lần chờ của mình, rồi đồng hồ nhảy tới mốc sớm nhất và chỉ đánh thức bên chờ mốc đó.
   */
  readonly ordered?: boolean;
}

interface Waiter {
  readonly at: number;
  readonly resolve: () => void;
}

const nextMacrotask: (fn: () => void) => void = (() => {
  const si = (globalThis as { setImmediate?: (fn: () => void) => unknown }).setImmediate;
  if (typeof si === 'function') return (fn) => void si(fn);
  return (fn) => void setTimeout(fn, 0);
})();

/** Đồng hồ giả: chỉ chạy khi `advance` hoặc `sleep`; `sleep` tua ngay rồi trả về (xem `ordered`). */
export class ManualClock implements Clock {
  private t: number;
  private readonly ordered: boolean;
  private readonly waiters: Waiter[] = [];
  private scheduled = false;
  constructor(startMs = 0, o: ManualClockOptions = {}) {
    this.t = startMs;
    this.ordered = o.ordered ?? false;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    if (ms > 0) this.t += ms;
  }
  sleep(ms: number): Promise<void> {
    if (!this.ordered) {
      this.advance(ms);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push({ at: this.t + Math.max(0, ms), resolve });
      this.schedule();
    });
  }
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    nextMacrotask(() => {
      this.scheduled = false;
      this.wake();
    });
  }
  /** Nhảy tới mốc chờ sớm nhất, đánh thức mọi bên chờ tới mốc đó (theo thứ tự đăng ký). */
  private wake(): void {
    if (this.waiters.length === 0) return;
    const at = Math.min(...this.waiters.map((w) => w.at));
    if (at > this.t) this.t = at;
    const due = this.waiters.filter((w) => w.at <= this.t);
    const rest = this.waiters.filter((w) => w.at > this.t);
    this.waiters.length = 0;
    this.waiters.push(...rest);
    for (const w of due) w.resolve();
    if (this.waiters.length > 0) this.schedule();
  }
}

/** Đồng hồ thật theo `performance.now()`. */
export class RealClock implements Clock {
  now(): number {
    return performance.now();
  }
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }
}
