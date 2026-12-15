// SPDX-License-Identifier: Apache-2.0
// Đồng hồ của runtime. Vòng lặp chỉ hỏi giờ và chờ tới một mốc tuyệt đối, nên chạy được với đồng hồ
// thật (`performance.now()` trong worker) lẫn đồng hồ ảo (test tất định, 10 phút chạy trong vài giây).

/** Nguồn thời gian đơn điệu (ms) và cách chờ tới một mốc tuyệt đối. */
export interface Clock {
  /**
   * Gốc của `now()` theo giờ Unix (ms). Mốc thời gian đi qua ranh giới worker là `timeOrigin + now()`
   *, vì `performance.now()` của mỗi worker có gốc riêng.
   */
  readonly timeOrigin: number;
  /** Giờ đơn điệu (ms). */
  now(): number;
  /** Chờ tới mốc tuyệt đối `at` (theo `now()`); mốc đã qua thì trả về ở lượt sự kiện kế tiếp. */
  sleepUntil(at: number): Promise<void>;
}

/** Mốc thời gian dùng được giữa các worker: `timeOrigin + now()` (ms). */
export function wallTime(clock: Clock): number {
  return clock.timeOrigin + clock.now();
}

/** Tuỳ chọn của đồng hồ thật. */
export interface PerformanceClockOptions {
  /**
   * Chờ bận trong `spinMs` cuối trước hạn, để bù `setTimeout` bị kẹp trong worker (chưa đo trên trình duyệt).
   * Mặc định 0: không chờ bận.
   */
  readonly spinMs?: number;
}

/** Đồng hồ thật theo `performance.now()`; dùng trong control.worker. */
export class PerformanceClock implements Clock {
  readonly timeOrigin: number;
  private readonly spinMs: number;

  constructor(opts: PerformanceClockOptions = {}) {
    this.timeOrigin = performance.timeOrigin;
    this.spinMs = Math.max(0, opts.spinMs ?? 0);
  }

  now(): number {
    return performance.now();
  }

  async sleepUntil(at: number): Promise<void> {
    const wait = at - performance.now() - this.spinMs;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, wait)));
    if (this.spinMs > 0) {
      while (performance.now() < at) {
        // chờ bận ngắn tới đúng hạn
      }
    }
  }
}

interface Timer {
  readonly at: number;
  readonly seq: number;
  readonly resolve: () => void;
}

/** Tuỳ chọn của đồng hồ ảo. */
export interface VirtualClockOptions {
  readonly start?: number;
  readonly timeOrigin?: number;
  /**
   * Độ trễ thêm (ms, ≥ 0) cho mỗi lần chờ, như `setTimeout` của trình duyệt dậy muộn.
   * Nhận mốc hẹn; dùng để giả jitter (T2.1) và tab bị bóp nhịp (T2.2).
   */
  readonly timerLatency?: (at: number) => number;
}

type Yield = () => Promise<void>;

/** Nhường một lượt macrotask để mọi microtask đang chờ chạy hết (setImmediate nếu có, nhanh hơn setTimeout). */
const yieldMacrotask: Yield = (() => {
  const g = globalThis as { setImmediate?: (cb: () => void) => unknown };
  const si = g.setImmediate;
  if (typeof si === 'function') return () => new Promise<void>((r) => void si(r));
  return () => new Promise<void>((r) => setTimeout(r, 0));
})();

/**
 * Đồng hồ ảo cho test: thời gian chỉ chạy khi gọi `runFor`/`runUntil`. Mỗi lần tới một timer, đồng hồ
 * nhảy tới mốc đó, đánh thức bên chờ, rồi nhường lượt cho mọi việc bất đồng bộ chạy xong mới đi tiếp.
 */
export class VirtualClock implements Clock {
  readonly timeOrigin: number;
  private t: number;
  private seq = 0;
  private readonly timers: Timer[] = [];
  private latency: ((at: number) => number) | undefined;

  constructor(opts: VirtualClockOptions = {}) {
    this.t = opts.start ?? 0;
    this.timeOrigin = opts.timeOrigin ?? 1_700_000_000_000;
    this.latency = opts.timerLatency;
  }

  now(): number {
    return this.t;
  }

  /** Đổi hàm trễ timer giữa chừng (ví dụ tab bị ẩn từ phút thứ 2). */
  setTimerLatency(fn: ((at: number) => number) | undefined): void {
    this.latency = fn;
  }

  sleepUntil(at: number): Promise<void> {
    const extra = this.latency ? Math.max(0, this.latency(at)) : 0;
    const due = Math.max(at, this.t) + extra;
    return new Promise<void>((resolve) => {
      const timer: Timer = { at: due, seq: this.seq++, resolve };
      // chèn giữ thứ tự (at, seq)
      let i = this.timers.length;
      while (i > 0) {
        const prev = this.timers[i - 1];
        if (prev === undefined || prev.at <= due) break;
        i--;
      }
      this.timers.splice(i, 0, timer);
    });
  }

  /**
   * Đẩy đồng hồ đi `ms` ngay lập tức mà không đánh thức ai (máy ngủ, tab bị đóng băng): mọi timer tới
   * hạn trong khoảng này sẽ dậy muộn ở lần chạy kế tiếp.
   */
  stall(ms: number): void {
    if (ms > 0) this.t += ms;
  }

  /** Số timer đang chờ. */
  get pending(): number {
    return this.timers.length;
  }

  /** Chạy tới mốc `end`, đánh thức lần lượt mọi timer tới hạn. */
  async runUntil(end: number): Promise<void> {
    for (;;) {
      await yieldMacrotask();
      const next = this.timers[0];
      if (next === undefined || next.at > end) break;
      this.timers.shift();
      if (next.at > this.t) this.t = next.at;
      next.resolve();
    }
    if (end > this.t) this.t = end;
    await yieldMacrotask();
  }

  /** Chạy thêm `ms`. */
  runFor(ms: number): Promise<void> {
    return this.runUntil(this.t + ms);
  }

  /** Chạy tới khi `p` xong (tối đa `limitMs`), trả kết quả của `p`. */
  async drive<T>(p: Promise<T>, limitMs = 60_000): Promise<T> {
    let done = false;
    const tracked = p.finally(() => {
      done = true;
    });
    tracked.catch(() => undefined);
    const end = this.t + limitMs;
    while (!done && this.t < end) {
      await yieldMacrotask();
      if (done) break;
      const next = this.timers[0];
      if (next === undefined) {
        // không còn timer nào: chỉ còn chờ microtask/macrotask
        await yieldMacrotask();
        if (!done && this.timers.length === 0) break;
        continue;
      }
      if (next.at > end) break;
      this.timers.shift();
      if (next.at > this.t) this.t = next.at;
      next.resolve();
    }
    if (!done) throw new Error(`VirtualClock.drive: promise chưa xong sau ${limitMs} ms ảo`);
    return tracked;
  }
}
