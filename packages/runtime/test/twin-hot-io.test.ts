// SPDX-License-Identifier: Apache-2.0
// T2.8a–d trên twin (WP-208): VirtualRig/VirtualArm qua HAL SO-101 thật (hạn nóng 12 ms từ ArmCapabilities,
// vòng nóng không thử lại), StsBus, VirtualStsBus. 30 Hz, 2% lần SYNC_READ mất một gói trả lời ở cả hai tay,
// 3 seed cố định, mỗi seed 10 phút đồng hồ ảo, timer trễ kiểu worker.
import { describe, expect, it } from 'vitest';
import { MAP, P, SYNC_READ, SYNC_WRITE, GOAL, checkGoals, connectTwin, twin } from './twin-rig.ts';

const LOSS = 0.02;
// Luật lỗi của bus ảo áp cho từng gói trả lời (6 servo mỗi SYNC_READ): xác suất mỗi gói để 2% lần đọc mất gói.
const PER_REPLY = 1 - Math.pow(1 - LOSS, 1 / 6);

function lossyTwin(seed: number, leaderSilentFrom = { t: Infinity }) {
  const fault = [{ kind: 'drop' as const, probability: PER_REPLY, instruction: SYNC_READ }];
  const sendTicks: number[] = [];
  const s = twin({
    seed,
    jitter: true,
    bus: {
      leader: { faults: fault, dropRequest: (r) => r.atMs >= leaderSilentFrom.t },
      follower: { faults: fault },
    },
    onRequest: (role, r) => {
      if (role === 'follower' && r.instruction === SYNC_WRITE && r.params[0] === GOAL) {
        sendTicks.push(r.atMs);
      }
    },
  });
  return { s, sendTicks };
}

/** Thời điểm các lần SYNC_READ mất gói (gom các gói mất của cùng một lần đọc). */
function lostReads(events: readonly { kind: string; instruction: number; atMs: number }[]) {
  const out: number[] = [];
  for (const e of events) {
    if (e.kind !== 'drop' || e.instruction !== SYNC_READ) continue;
    if (out.length === 0 || e.atMs - out.at(-1)! > 2) out.push(e.atMs);
  }
  return out;
}

describe('T2.8 trên twin: mất gói không làm dừng phiên', () => {
  for (const seed of [1, 2, 3]) {
    it(`T2.8a–c seed ${seed}: 10 phút, 2% lần đọc mất gói → 0 watchdog, vẫn teleop, mỗi lần mất hụt ≤ 1 tick, T2.3 đạt`, async () => {
      const { s, sendTicks } = lossyTwin(seed);
      await connectTwin(s);
      await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
      const t0 = s.clock.now();
      await s.clock.runFor(10 * 60_000);
      const state = await s.rt.getState();
      await s.clock.drive(s.rt.stop());
      const lost = [
        ...lostReads(s.rig.arm('leader').bus.faultLog),
        ...lostReads(s.rig.arm('follower').bus.faultLog),
      ].sort((a, b) => a - b);
      const ticks = sendTicks.filter((t) => t >= t0);
      let missed = 0;
      let maxRun = 0;
      let unexplained = 0;
      for (let i = 1; i < ticks.length; i++) {
        const a = ticks[i - 1]!;
        const b = ticks[i]!;
        const k = Math.round((b - a) / P) - 1;
        if (k <= 0) continue;
        missed += k;
        maxRun = Math.max(maxRun, k);
        // (b) mỗi lần mất làm hụt nhiều nhất 1 tick: khoảng hụt k tick phải chứa ≥ k lần đọc mất
        const inGap = lost.filter((t) => t > a - P && t < b).length;
        if (inGap < k) unexplained++;
      }
      const wd = s.events['runtime.error'].filter((e) => e.payload.code === 'runtime.watchdog');
      const g = checkGoals(s);
      const st = s.events['runtime.tick'].map((e) => e.payload);
      const hz = st.reduce((x, t) => x + t.hz, 0) / st.length;
      const jitter = Math.max(...st.map((t) => t.jitterP95Ms));
      console.info(
        `T2.8 twin seed ${seed}: ${ticks.length} lệnh, ${lost.length} lần đọc mất gói, ${missed} tick hụt, ` +
          `chuỗi hụt dài nhất ${maxRun}, hụt không do mất gói ${unexplained}, watchdog ${wd.length}, ` +
          `ngoài biên ${g.out}, vượt bước ${g.over}, hz TB ${hz.toFixed(3)}, jitter p95 max ${jitter.toFixed(2)} ms`,
      );
      expect(wd).toEqual([]);
      expect(state).toBe('teleop');
      expect(unexplained).toBe(0);
      expect(missed).toBeLessThanOrEqual(lost.length);
      expect(lost.length).toBeGreaterThan(400);
      expect(g.out).toBe(0);
      expect(g.over).toBe(0);
    }, 300_000);
  }

  it('T2.8d leader im hẳn: follower giữ vị trí trong ≤ 200 ms (T2.4 không lùi)', async () => {
    const silent = { t: Infinity };
    const { s, sendTicks } = lossyTwin(4, silent);
    await connectTwin(s);
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(5_000);
    silent.t = s.clock.now();
    const lastBefore = sendTicks.filter((t) => t < silent.t).at(-1)!;
    await s.clock.runFor(1_000);
    const f = s.events['runtime.state'].find((e) => e.payload.state === 'fault')!;
    expect(f.payload.error?.code).toBe('runtime.watchdog');
    // lệnh giữ vị trí là goal cuối ghi xuống follower, trước khi vào fault
    const hold = sendTicks.filter((t) => t > silent.t).at(-1)!;
    console.info(
      `T2.8d twin: fault sau ${(f.t - lastBefore).toFixed(1)} ms kể từ lệnh cuối, lệnh giữ lúc +${(hold - lastBefore).toFixed(1)} ms`,
    );
    expect(f.t - lastBefore).toBeLessThanOrEqual(200);
    expect(hold - lastBefore).toBeLessThanOrEqual(200);
  });
});
