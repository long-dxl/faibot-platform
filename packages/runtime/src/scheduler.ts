// SPDX-License-Identifier: Apache-2.0
// Bộ lập lịch 30 Hz theo hạn tuyệt đối: hạn thứ k là `t0 + k · period`, không cộng dồn
// thời gian ngủ nên không trôi. Đo jitter, đếm tick trễ hạn, phát hiện bị bóp nhịp (bước nhảy lớn giữa
// hai tick, hoặc jitter p95 của cửa sổ vượt ngưỡng).
import type { Clock } from './clock.ts';
import { percentile } from './stats.ts';

/** Thông tin một tick. */
export interface TickInfo {
  /** Số thứ tự tick, từ 0. */
  readonly index: number;
  /** Hạn của tick (ms, theo `clock.now()`). */
  readonly deadline: number;
  /** Lúc tick thực sự bắt đầu. */
  readonly start: number;
  /** `start − deadline` (ms, ≥ 0). */
  readonly latenessMs: number;
  /** Khoảng cách tới lúc bắt đầu tick trước (ms); `null` ở tick đầu. */
  readonly gapMs: number | null;
}

/** Số đo của một cửa sổ. */
export interface LoopWindowStats {
  readonly windowMs: number;
  readonly ticks: number;
  /** Số tick / độ dài cửa sổ. */
  readonly hz: number;
  /** p95 của |khoảng cách giữa hai tick − chu kỳ| (ms). */
  readonly jitterP95Ms: number;
  /** p95 của độ trễ so với hạn (ms). */
  readonly latenessP95Ms: number;
  /** Số hạn bị lỡ: hạn bị bỏ qua vì tick trước chạy quá lâu, cộng tick dậy trễ hơn ngưỡng jitter. */
  readonly missedDeadlines: number;
}

/** Lý do coi là bị bóp nhịp. */
export interface ThrottleSignal {
  /** `jump`: một bước nhảy lớn giữa hai tick (máy ngủ, tab bị đóng băng); `jitter`: p95 cửa sổ vượt ngưỡng. */
  readonly kind: 'jump' | 'jitter';
  /** Bước nhảy (ms) hoặc jitter p95 (ms). */
  readonly valueMs: number;
  readonly limitMs: number;
  readonly at: number;
}

export interface TickLoopOptions {
  readonly clock: Clock;
  readonly fps: number;
  /** Việc của mỗi tick; ném lỗi thì vòng dừng và gọi `onError`. */
  readonly onTick: (info: TickInfo) => Promise<void> | void;
  readonly onWindow?: (s: LoopWindowStats) => void;
  readonly onThrottle?: (s: ThrottleSignal) => void;
  readonly onError?: (e: unknown) => void;
  /** Độ dài cửa sổ đo (ms), mặc định 1000. */
  readonly windowMs?: number;
  /** Ngưỡng jitter p95 (ms), mặc định 5. */
  readonly jitterLimitMs?: number;
  /** Ngưỡng bước nhảy giữa hai tick (ms), mặc định 3 chu kỳ. */
  readonly jumpLimitMs?: number;
}

/** Vòng lặp theo hạn tuyệt đối. */
export class TickLoop {
  readonly periodMs: number;
  private readonly clock: Clock;
  private readonly opts: TickLoopOptions;
  private readonly windowMs: number;
  private readonly jitterLimitMs: number;
  private readonly jumpLimitMs: number;
  private stopping = false;
  private done: Promise<void> | null = null;

  constructor(opts: TickLoopOptions) {
    if (!(opts.fps > 0 && opts.fps <= 1000)) throw new RangeError(`fps không hợp lệ: ${opts.fps}`);
    this.opts = opts;
    this.clock = opts.clock;
    this.periodMs = 1000 / opts.fps;
    this.windowMs = opts.windowMs ?? 1000;
    this.jitterLimitMs = opts.jitterLimitMs ?? 5;
    this.jumpLimitMs = opts.jumpLimitMs ?? 3 * this.periodMs;
  }

  get running(): boolean {
    return this.done !== null && !this.stopping;
  }

  /** Bắt đầu; tick đầu chạy ngay ở lượt sự kiện kế tiếp. */
  start(): void {
    if (this.done) throw new Error('TickLoop đã chạy');
    this.done = this.loop();
  }

  /** Dừng sau tick đang chạy; trả về khi vòng đã thoát. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.done) await this.done;
  }

  private async loop(): Promise<void> {
    const P = this.periodMs;
    const t0 = this.clock.now();
    let k = 0; // chỉ số hạn trên lưới
    let index = 0;
    let prevStart: number | null = null;
    let winStart = t0;
    let winTicks = 0;
    let winMissed = 0;
    const winGaps: number[] = [];
    const winLate: number[] = [];

    try {
      while (!this.stopping) {
        const deadline = t0 + k * P;
        await this.clock.sleepUntil(deadline);
        if (this.stopping) break;
        const start = this.clock.now();
        const latenessMs = Math.max(0, start - deadline);
        const gapMs = prevStart === null ? null : start - prevStart;

        if (gapMs !== null) {
          winGaps.push(Math.abs(gapMs - P));
          if (gapMs > this.jumpLimitMs) {
            this.opts.onThrottle?.({
              kind: 'jump',
              valueMs: gapMs,
              limitMs: this.jumpLimitMs,
              at: start,
            });
          }
        }
        winLate.push(latenessMs);
        if (latenessMs > this.jitterLimitMs) winMissed++;
        winTicks++;
        prevStart = start;

        await this.opts.onTick({ index, deadline, start, latenessMs, gapMs });
        index++;

        // Hạn kế tiếp trên lưới. Trễ dưới một chu kỳ thì chạy ngay; trễ từ một chu kỳ trở lên thì bỏ
        // mọi hạn đã lỡ và chờ điểm lưới kế tiếp sau `now`, không chạy dồn hai tick liền nhau.
        k++;
        const now = this.clock.now();
        const behind = now - (t0 + k * P);
        if (behind >= P) {
          const skip = Math.floor(behind / P) + 1;
          k += skip;
          winMissed += skip;
        }

        if (now - winStart >= this.windowMs) {
          const span = now - winStart;
          const jitterP95Ms = percentile(winGaps, 0.95);
          const stats: LoopWindowStats = {
            windowMs: span,
            ticks: winTicks,
            hz: (winTicks * 1000) / span,
            jitterP95Ms,
            latenessP95Ms: percentile(winLate, 0.95),
            missedDeadlines: winMissed,
          };
          if (jitterP95Ms > this.jitterLimitMs) {
            this.opts.onThrottle?.({
              kind: 'jitter',
              valueMs: jitterP95Ms,
              limitMs: this.jitterLimitMs,
              at: now,
            });
          }
          this.opts.onWindow?.(stats);
          winStart = now;
          winTicks = 0;
          winMissed = 0;
          winGaps.length = 0;
          winLate.length = 0;
        }
      }
    } catch (e) {
      this.stopping = true;
      this.opts.onError?.(e);
    }
  }
}
