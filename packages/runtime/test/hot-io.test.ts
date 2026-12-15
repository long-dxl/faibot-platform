// SPDX-License-Identifier: Apache-2.0
// WP-208 phần runtime: thời hạn thao tác bus theo hạn nóng của plugin, watchdog 200 ms chịu 3 tick hụt liên
// tiếp, kiểm fps và watchdog khi mở phiên theo `ArmCapabilities.hotIoTimeoutMs` của plugin. T2.8 (a)–(d) ở
// mức runtime, trên tay giả có hạn nóng 12 ms; bản trên twin qua HAL thật ở twin-hot-io.test.ts.
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock } from '../src/index.ts';
import { connectArm, harness, JOINTS, MAP, rng } from './fakes.ts';

const HOT = 12;

async function teleop(seed: number, lossRate: number, minutes: number) {
  const r = rng(seed);
  const clock = new VirtualClock({ timerLatency: () => (r() < 0.01 ? 4 : r() * 2) });
  // Mất gói đọc: bus báo bus.timeout đúng hạn nóng 12 ms sau khi gửi (đọc giả tốn 3 ms + 9 ms chờ thêm),
  // vòng nóng không thử lại.
  const h = harness(clock, {
    leader: { lossRate, lossCostMs: HOT - 3, seed: seed * 2 + 1, trajectory: (t) => human(t) },
    follower: { lossRate, lossCostMs: HOT - 3, seed: seed * 2 + 2 },
  });
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  const sendTicks: number[] = [];
  const sent0 = h.follower.sent.length;
  await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
  await clock.runFor(minutes * 60_000);
  const state = await rt.getState();
  await clock.drive(rt.stop());
  for (const x of h.follower.sent.slice(sent0)) sendTicks.push(x.t);
  return { clock, h, rt, state, sendTicks };
}

function human(t: number): Record<string, number> {
  return Object.fromEntries(
    JOINTS.map((j, i) => [
      `${j.name}.pos`,
      j.name === 'gripper' ? 50 + 30 * Math.sin(t / 900 + i) : 60 * Math.sin(t / 1300 + i),
    ]),
  );
}

describe('WP-208 runtime: hạn nóng và watchdog theo thời gian', () => {
  for (const seed of [1, 2, 3]) {
    it(`T2.8a–c seed ${seed}: 10 phút, 2% mất gói đọc ở cả hai tay → 0 watchdog, vẫn teleop, mỗi gói mất hụt ≤ 1 tick`, async () => {
      const s = await teleop(seed, 0.02, 10);
      const wd = s.h.events['runtime.error'].filter((e) => e.payload.code === 'runtime.watchdog');
      // hụt: khoảng giữa hai lệnh liên tiếp, tính bằng số tick
      const gaps = s.sendTicks
        .slice(1)
        .map((t, i) => Math.round((t - s.sendTicks[i]!) / (1000 / 30)));
      const missed = gaps.reduce((a, g) => a + Math.max(0, g - 1), 0);
      const lost = s.h.leader.lost + s.h.follower.lost;
      const maxRun = Math.max(...gaps) - 1;
      // (b) mỗi gói mất làm hụt nhiều nhất 1 tick: trong mỗi khoảng hụt k tick phải có ≥ k gói mất
      // (của leader trong khoảng; của follower tính cả lần đọc bắt đầu ngay trước lệnh trước).
      let unexplained = 0;
      for (let i = 1; i < s.sendTicks.length; i++) {
        const a = s.sendTicks[i - 1]!;
        const b = s.sendTicks[i]!;
        const k = Math.round((b - a) / (1000 / 30)) - 1;
        if (k <= 0) continue;
        const lostIn =
          s.h.leader.lostAt.filter((t) => t > a && t < b).length +
          s.h.follower.lostAt.filter((t) => t > a - 20 && t < b).length;
        if (lostIn < k) unexplained++;
      }
      console.info(
        `T2.8 seed ${seed}: ${lost} gói mất (leader ${s.h.leader.lost}), ${missed} tick hụt, chuỗi hụt dài nhất ${maxRun}, hụt không do mất gói ${unexplained}, watchdog ${wd.length}`,
      );
      expect(wd).toEqual([]);
      expect(s.state).toBe('teleop');
      expect(unexplained).toBe(0);
      expect(missed).toBeLessThanOrEqual(lost);
      expect(s.h.leader.lost).toBeGreaterThan(200);
    }, 120_000);
  }

  it('chịu 3 tick liền không có lệnh; leader im hẳn thì giữ vị trí trong ≤ 200 ms (T2.8d, T2.4 không lùi)', async () => {
    const clock = new VirtualClock();
    let silentFrom = Infinity;
    let silentTo = Infinity;
    const h = harness(clock, { leader: { trajectory: human } });
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    const orig = h.leader.readState.bind(h.leader);
    h.leader.readState = () =>
      clock.now() >= silentFrom && clock.now() < silentTo
        ? clock.sleepUntil(clock.now() + HOT).then(() => {
            throw Object.assign(new Error('mất gói'), { code: 'bus.timeout' });
          })
        : orig();
    await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
    await clock.runFor(1_000);
    // 3 tick liền mất số đọc leader: không trip
    silentFrom = clock.now();
    silentTo = silentFrom + 3 * (1000 / 30) - 1;
    await clock.runFor(1_000);
    expect(await rt.getState()).toBe('teleop');
    // leader im hẳn: trip, lệnh giữ vị trí trong ≤ 200 ms tính từ lệnh cuối
    silentFrom = clock.now();
    silentTo = Infinity;
    const lastBefore = h.follower.sent.at(-1)!.t;
    await clock.runFor(1_000);
    const fault = h.events['runtime.state'].find((e) => e.payload.state === 'fault')!;
    expect(fault.payload.error?.code).toBe('runtime.watchdog');
    expect(fault.t - lastBefore).toBeLessThanOrEqual(200);
  });

  it('mở phiên kiểm fps và watchdog theo hạn nóng: runtime.invalid_argument', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    // chu kỳ < hạn nóng + 4 ms (60 fps = 16,7 ms ≥ 16: được; 70 fps = 14,3 ms: không)
    await expect(clock.drive(rt.startTeleop({ map: MAP, fps: 70 }))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    // watchdog < 5 chu kỳ + 2 × hạn nóng (30 fps: 190,7 ms)
    await rt.setSafety({ maxRelativeTarget: 5, watchdogMs: 150, clampToRange: true });
    await expect(clock.drive(rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await rt.setSafety({ maxRelativeTarget: 5, watchdogMs: 200, clampToRange: true });
    await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
    // đổi watchdog nhỏ giữa phiên cũng bị từ chối
    await expect(
      rt.setSafety({ maxRelativeTarget: 5, watchdogMs: 100, clampToRange: true }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await clock.drive(rt.stop());
  });

  it('hạn nóng lấy từ ArmCapabilities của plugin, không đặt cứng', async () => {
    const clock = new VirtualClock();
    const h = harness(clock, { hotIoTimeoutMs: 20 });
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    // 30 fps, hạn nóng 20: watchdog tối thiểu 5 × 33,3 + 40 = 206,7 ms > 200 mặc định
    await expect(clock.drive(rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
      error: { detail: { hotIoTimeoutMs: 20 } },
    });
    // 60 fps: chu kỳ 16,7 < 20 + 4
    await rt.setSafety({ maxRelativeTarget: 5, watchdogMs: 250, clampToRange: true });
    await expect(clock.drive(rt.startTeleop({ map: MAP, fps: 60 }))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
    await clock.runFor(1_000);
    expect(await rt.getState()).toBe('teleop');
    await clock.drive(rt.stop());
  });
});
