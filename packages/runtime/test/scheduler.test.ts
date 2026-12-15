// SPDX-License-Identifier: Apache-2.0
// T2.1 (bộ lập lịch 30 Hz theo hạn tuyệt đối, jitter) và T2.2 (phát hiện bị bóp nhịp) trên đồng hồ ảo.
// T2.1 ở đây chỉ chứng minh bộ lập lịch; 30 Hz trên WebSerial thật là T7.7.
import { describe, expect, it } from 'vitest';
import {
  PerformanceClock,
  TickLoop,
  VirtualClock,
  mean,
  percentile,
  type LoopWindowStats,
  type ThrottleSignal,
  type TickInfo,
} from '../src/index.ts';
import { rng } from './fakes.ts';

const P = 1000 / 30;

/** Trễ timer giống `setTimeout` trong worker: thường 0–2 ms, 1% dậy muộn 4 ms. */
function workerLikeLatency(seed: number): (at: number) => number {
  const r = rng(seed);
  return () => (r() < 0.01 ? 4 : r() * 2);
}

async function runLoop(
  clock: VirtualClock,
  minutes: number,
  work: (i: TickInfo) => Promise<void> | void,
): Promise<{ ticks: TickInfo[]; windows: LoopWindowStats[]; throttles: ThrottleSignal[] }> {
  const ticks: TickInfo[] = [];
  const windows: LoopWindowStats[] = [];
  const throttles: ThrottleSignal[] = [];
  const loop = new TickLoop({
    clock,
    fps: 30,
    onTick: async (i) => {
      ticks.push(i);
      await work(i);
    },
    onWindow: (w) => windows.push(w),
    onThrottle: (t) => throttles.push(t),
  });
  loop.start();
  await clock.runFor(minutes * 60_000);
  await clock.drive(loop.stop());
  return { ticks, windows, throttles };
}

describe('scheduler', () => {
  it('T2.1: 10 phút, 30 ± 0,3 Hz, jitter p95 ≤ 5 ms, không trôi', async () => {
    const clock = new VirtualClock({ timerLatency: workerLikeLatency(7) });
    const r = rng(3);
    // mỗi tick làm việc 3–9 ms (đọc hai tay, ghi một lần)
    const { ticks, windows, throttles } = await runLoop(clock, 10, () =>
      clock.sleepUntil(clock.now() + 3 + 6 * r()),
    );
    const first = ticks[0]!;
    const last = ticks[ticks.length - 1]!;
    const hz = ((ticks.length - 1) * 1000) / (last.start - first.start);
    const gaps = ticks.slice(1).map((t, i) => Math.abs(t.start - ticks[i]!.start - P));
    const jitterP95 = percentile(gaps, 0.95);
    // không trôi: tick thứ i luôn sát hạn t0 + i·P
    const drift = Math.max(...ticks.map((t) => t.start - (first.start + t.index * P)));
    console.info(
      `T2.1 (đồng hồ ảo): ${ticks.length} tick, ${hz.toFixed(4)} Hz, jitter p95 ${jitterP95.toFixed(2)} ms, ` +
        `lệch hạn lớn nhất ${drift.toFixed(2)} ms, cửa sổ hz [${Math.min(...windows.map((w) => w.hz)).toFixed(2)}, ` +
        `${Math.max(...windows.map((w) => w.hz)).toFixed(2)}]`,
    );
    expect(ticks.length).toBeGreaterThanOrEqual(17_999);
    expect(Math.abs(hz - 30)).toBeLessThanOrEqual(0.3);
    expect(jitterP95).toBeLessThanOrEqual(5);
    expect(drift).toBeLessThan(5);
    expect(throttles).toEqual([]);
    expect(windows.length).toBeGreaterThanOrEqual(580);
    for (const w of windows) expect(w.jitterP95Ms).toBeLessThanOrEqual(5);
    expect(mean(windows.map((w) => w.hz))).toBeCloseTo(30, 0);
  }, 60_000);

  it('tick chạy quá chu kỳ: bỏ hạn đã lỡ, không chạy dồn, giữ lưới', async () => {
    const clock = new VirtualClock();
    const { ticks, windows } = await runLoop(clock, 0.05, (i) =>
      i.index === 10 ? clock.sleepUntil(clock.now() + 80) : undefined,
    );
    const t0 = ticks[0]!.start;
    // sau tick 10 (80 ms) tick kế tiếp nằm trên lưới, không bắn liền nhiều tick
    // tick 10 xong ở 10P + 80 ms; tick 11 chờ điểm lưới kế tiếp (13P), tick 12 ở 14P
    expect(ticks[11]!.start - t0).toBeCloseTo(13 * P, 6);
    expect(ticks[12]!.start - t0).toBeCloseTo(14 * P, 6);
    expect(windows[0]!.missedDeadlines).toBeGreaterThanOrEqual(2);
  });

  it('T2.2: tab bị ẩn (timer bị kẹp) → báo jitter vượt ngưỡng trong cửa sổ đầu tiên', async () => {
    const clock = new VirtualClock({ timerLatency: workerLikeLatency(9) });
    const throttles: ThrottleSignal[] = [];
    const loop = new TickLoop({
      clock,
      fps: 30,
      onTick: () => undefined,
      onThrottle: (t) => throttles.push(t),
    });
    loop.start();
    await clock.runFor(30_000);
    expect(throttles).toEqual([]);
    // từ giây 30: timer dậy muộn 0–25 ms như khi tab ẩn bị bóp nhịp
    const r = rng(5);
    clock.setTimerLatency(() => r() * 25);
    const hiddenAt = clock.now();
    await clock.runFor(3_000);
    await clock.drive(loop.stop());
    const first = throttles[0];
    expect(first?.kind).toBe('jitter');
    expect(first!.valueMs).toBeGreaterThan(5);
    expect(first!.at - hiddenAt).toBeLessThanOrEqual(2_100);
  });

  it('T2.2: máy ngủ / tab đóng băng 5 s → báo bước nhảy ngay ở tick kế tiếp', async () => {
    const clock = new VirtualClock();
    const throttles: ThrottleSignal[] = [];
    const ticks: TickInfo[] = [];
    const loop = new TickLoop({
      clock,
      fps: 30,
      onTick: (i) => void ticks.push(i),
      onThrottle: (t) => throttles.push(t),
    });
    loop.start();
    await clock.runFor(1_000);
    const n = ticks.length;
    clock.stall(5_000);
    await clock.runFor(100);
    await clock.drive(loop.stop());
    expect(throttles[0]).toMatchObject({ kind: 'jump' });
    expect(throttles[0]!.valueMs).toBeGreaterThan(5_000);
    expect(throttles[0]!.at).toBe(ticks[n]!.start);
    // sau bước nhảy chỉ chạy đúng một tick muộn rồi về lưới, không bắn dồn 150 tick đã lỡ
    const after = ticks.slice(n + 1);
    for (let i = 1; i < after.length; i++) {
      expect(after[i]!.start - after[i - 1]!.start).toBeGreaterThan(P - 1e-6);
    }
    expect(ticks.length - n).toBeLessThanOrEqual(6);
  });

  it('đồng hồ thật: 1 s trong Node chạy 30 ± 2 tick (kiểm thô, không thay T2.1 trên Chrome)', async () => {
    const clock = new PerformanceClock();
    let n = 0;
    const loop = new TickLoop({ clock, fps: 30, onTick: () => void n++ });
    const t0 = clock.now();
    loop.start();
    await new Promise((r) => setTimeout(r, 1000));
    await loop.stop();
    const span = clock.now() - t0;
    const expected = (span * 30) / 1000;
    expect(Math.abs(n - expected)).toBeLessThanOrEqual(2);
  });
});
