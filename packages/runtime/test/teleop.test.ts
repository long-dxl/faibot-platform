// SPDX-License-Identifier: Apache-2.0
// Teleop leader → follower qua JointMap trên hai tay giả: T2.3 (2% mất gói), T2.4 (rút USB ảo),
// và phiên teleop giả 10 phút đo lại T2.1 + T2.3 (WP-203, phần runtime).
import type { SafetyConfig } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock, mean } from '../src/index.ts';
import {
  connectArm,
  harness,
  JOINTS,
  MAP,
  MOTORS,
  rng,
  sampleCalibration,
  testNormalizer,
  type FakeArm,
  type FakeArmOptions,
} from './fakes.ts';

const cal = sampleCalibration();
const norm = testNormalizer(cal, JOINTS);

/** Leader bị cầm lắc mạnh: biên độ vượt biên follower, thỉnh thoảng nhảy 80 đơn vị. */
function wildTrajectory(seed: number): (t: number) => Record<string, number> {
  const r = rng(seed);
  const jump: Record<string, number> = {};
  let nextJump = 0;
  return (t) => {
    if (t >= nextJump) {
      for (const m of MOTORS) jump[m] = (r() - 0.5) * 160;
      nextJump = t + 300 + 1500 * r();
    }
    return Object.fromEntries(
      MOTORS.map((m, i) => {
        const base =
          m === 'gripper' ? 50 + 80 * Math.sin(t / 500 + i) : 200 * Math.sin(t / 700 + i);
        return [`${m}.pos`, base + (jump[m] ?? 0)];
      }),
    );
  };
}

/** Leader cầm tay bình thường: chậm, trong biên. */
function humanTrajectory(t: number): Record<string, number> {
  return Object.fromEntries(
    MOTORS.map((m, i) => [
      `${m}.pos`,
      m === 'gripper' ? 50 + 30 * Math.sin(t / 900 + i) : 60 * Math.sin(t / 1300 + i),
    ]),
  );
}

/** Kiểm T2.3 trên mọi lệnh follower đã gửi: trong `[range_min, range_max]` thô, bước ≤ giới hạn. */
function checkT23(follower: FakeArm, maxStep: number, initial: Record<string, number>) {
  let outOfRange = 0;
  let overStep = 0;
  let maxSeen = 0;
  const prev: Record<string, number> = { ...initial };
  for (const s of follower.sent) {
    for (const [k, v] of Object.entries(s.action)) {
      const m = k.slice(0, -4);
      const raw = norm.toRaw(m, v);
      const c = cal[m]!;
      if (raw < c.range_min || raw > c.range_max) outOfRange++;
      const step = Math.abs(v - (prev[k] ?? v));
      maxSeen = Math.max(maxSeen, step);
      if (step > maxStep + 1e-9) overStep++;
      prev[k] = v;
    }
  }
  return { outOfRange, overStep, maxSeen };
}

async function teleop(
  opts: {
    leader?: Partial<FakeArmOptions>;
    follower?: Partial<FakeArmOptions>;
    safety?: Partial<SafetyConfig>;
    timerLatency?: (at: number) => number;
  } = {},
) {
  const clock = new VirtualClock(opts.timerLatency ? { timerLatency: opts.timerLatency } : {});
  const h = harness(clock, { leader: opts.leader ?? {}, follower: opts.follower ?? {} });
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  await rt.setSafety({
    maxRelativeTarget: null,
    watchdogMs: 200,
    clampToRange: true,
    ...opts.safety,
  });
  const initial = await clock.drive(h.follower.readState());
  await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
  return { clock, rt, initial, ...h };
}

describe('teleop', () => {
  it('JointMap sai loại tay hoặc sai tên khớp: runtime.invalid_joint_map', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    for (const map of [
      { ...MAP, leaderType: 'so101_leader' },
      { ...MAP, rules: [{ leader: 'khong_co', follower: 'gripper', scale: 1, offset: 0 }] },
      {
        ...MAP,
        rules: [
          { leader: 'gripper', follower: 'gripper', scale: 1, offset: 0 },
          { leader: 'wrist_roll', follower: 'gripper', scale: 1, offset: 0 },
        ],
      },
    ]) {
      await expect(clock.drive(rt.startTeleop({ map, fps: 30 }))).rejects.toMatchObject({
        code: 'runtime.invalid_joint_map',
      });
    }
    expect(await rt.getState()).toBe('idle');
  });

  it('JointMap scale/offset: follower = leader · scale + offset', async () => {
    const clock = new VirtualClock();
    const h = harness(clock, {
      leader: { trajectory: () => ({ 'shoulder_pan.pos': 10, 'gripper.pos': 40 }) },
    });
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    const map = {
      ...MAP,
      rules: [
        { leader: 'shoulder_pan', follower: 'wrist_flex', scale: -2, offset: 3 },
        { leader: 'gripper.pos', follower: 'gripper.pos', scale: 0.5, offset: 0 },
      ],
    };
    await clock.drive(rt.startTeleop({ map, fps: 30 }));
    await clock.runFor(200);
    await clock.drive(rt.stop());
    expect(h.follower.sent.at(-1)!.action).toEqual({ 'wrist_flex.pos': -17, 'gripper.pos': 20 });
  });

  it('T2.3: 2% mất gói, leader lắc mạnh 60 s → 0 lệnh vượt biên, bước mỗi tick ≤ giới hạn', async () => {
    const maxStep = 4;
    const s = await teleop({
      leader: { trajectory: wildTrajectory(1), lossRate: 0.02 },
      follower: { lossRate: 0.02 },
      safety: { maxRelativeTarget: maxStep },
    });
    await s.clock.runFor(60_000);
    await s.clock.drive(s.rt.stop());
    const r = checkT23(s.follower, maxStep, s.initial);
    const lost = s.follower.sent.filter((x) => !x.delivered).length;
    console.info(
      `T2.3: ${s.follower.sent.length} lệnh, ${lost} lệnh ghi bị mất, vượt biên ${r.outOfRange}, ` +
        `vượt bước ${r.overStep}, bước lớn nhất ${r.maxSeen.toFixed(3)}`,
    );
    expect(s.follower.sent.length).toBeGreaterThan(1700);
    expect(lost).toBeGreaterThan(0);
    expect(r.outOfRange).toBe(0);
    expect(r.overStep).toBe(0);
    expect(r.maxSeen).toBeCloseTo(maxStep, 6); // giới hạn thực sự đã chạm
    expect(await s.rt.getState()).toBe('idle');
    expect(s.events['runtime.error']).toEqual([]);
  }, 30_000);

  it('T2.3: plugin giả không giới hạn bước vẫn bị kẹp biên (clampToRange)', async () => {
    const s = await teleop({
      leader: { trajectory: wildTrajectory(2), lossRate: 0.02 },
      follower: { lossRate: 0.02 },
    });
    await s.clock.runFor(20_000);
    await s.clock.drive(s.rt.stop());
    expect(checkT23(s.follower, Infinity, s.initial).outOfRange).toBe(0);
  }, 30_000);

  for (const [who, mode, code] of [
    ['leader', 'error', 'bus.disconnected'],
    ['leader', 'hang', 'runtime.watchdog'],
    ['follower', 'error', 'bus.disconnected'],
    ['follower', 'hang', 'runtime.watchdog'],
  ] as const) {
    it(`T2.4: rút USB ảo ${who} (${mode === 'error' ? 'lỗi ngay' : 'bus treo'}) → an toàn ≤ 200 ms, báo ${code}`, async () => {
      const s = await teleop({ leader: { trajectory: humanTrajectory } });
      await s.clock.runFor(2_000 + 17);
      const arm = who === 'leader' ? s.leader : s.follower;
      arm.unplug(mode);
      const u = s.clock.now();
      await s.clock.runFor(1_000);
      const fault = s.events['runtime.state'].find((e) => e.payload.state === 'fault');
      expect(fault).toBeDefined();
      expect(fault!.payload.error?.code).toBe(code);
      expect(fault!.t - u).toBeLessThanOrEqual(200);
      expect(s.events['runtime.error'].map((e) => e.payload.code)).toEqual([code]);
      const after = s.follower.sent.filter((x) => x.t > u);
      if (who === 'leader') {
        // lệnh giữ vị trí ra trong 200 ms; sau đó không còn lệnh nào
        expect(after.length).toBe(1);
        expect(after[0]!.t - u).toBeLessThanOrEqual(200);
      } else {
        expect(after).toEqual([]);
      }
      console.info(`T2.4 ${who}/${mode}: fault sau ${(fault!.t - u).toFixed(1)} ms`);
      expect(await s.rt.getState()).toBe('fault');
      await s.clock.drive(s.rt.reset());
      expect(await s.rt.getState()).toBe('idle');
    });
  }

  it('rollout: lệnh từ policy qua cùng lớp an toàn', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'follower');
    await rt.setSafety({ maxRelativeTarget: 2, watchdogMs: 200, clampToRange: true });
    await clock.drive(
      rt.startSourceRollout({ fps: 30, source: () => ({ 'shoulder_pan.pos': 1e6 }) }),
    );
    expect(await rt.getState()).toBe('rollout');
    await clock.runFor(1_000);
    await clock.drive(rt.stop());
    const vals = h.follower.sent.map((x) => x.action['shoulder_pan.pos']!);
    expect(vals[0]).toBe(2);
    expect(Math.max(...vals)).toBeLessThanOrEqual(bounds('shoulder_pan'));
  });

  it('WP-203: teleop giả 10 phút, 2% mất gói, timer kiểu worker → T2.1 và T2.3 cùng phiên', async () => {
    const r = rng(77);
    const maxStep = 10;
    const s = await teleop({
      leader: { trajectory: humanTrajectory, lossRate: 0.02 },
      follower: { lossRate: 0.02 },
      safety: { maxRelativeTarget: maxStep },
      timerLatency: () => (r() < 0.01 ? 4 : r() * 2),
    });
    await s.clock.runFor(10 * 60_000);
    await s.clock.drive(s.rt.stop());
    const ticks = s.events['runtime.tick'].map((e) => e.payload);
    const hz = mean(ticks.map((t) => t.hz));
    const jitterMax = Math.max(...ticks.map((t) => t.jitterP95Ms));
    const latency = Math.max(...ticks.map((t) => t.latencyP95Ms ?? Infinity));
    const busErr = mean(ticks.map((t) => t.busErrorRate));
    const t23 = checkT23(s.follower, maxStep, s.initial);
    const joints = s.events['runtime.joints'];
    console.info(
      `WP-203 10 phút: ${ticks.length} cửa sổ, hz TB ${hz.toFixed(3)}, jitter p95 lớn nhất ${jitterMax.toFixed(2)} ms, ` +
        `trễ leader→follower p95 lớn nhất ${latency.toFixed(2)} ms, lỗi bus ${(busErr * 100).toFixed(2)}%, ` +
        `${s.follower.sent.length} lệnh, vượt biên ${t23.outOfRange}, vượt bước ${t23.overStep}, ` +
        `${joints.length} sự kiện joints`,
    );
    expect(ticks.length).toBeGreaterThanOrEqual(580);
    expect(Math.abs(hz - 30)).toBeLessThanOrEqual(0.3);
    expect(jitterMax).toBeLessThanOrEqual(5);
    expect(latency).toBeLessThanOrEqual(50);
    expect(busErr).toBeGreaterThan(0.005);
    expect(t23.outOfRange).toBe(0);
    expect(t23.overStep).toBe(0);
    expect(s.events['runtime.error']).toEqual([]);
    expect(s.leader.overlaps + s.follower.overlaps).toBe(0);
    // runtime.joints ≤ 30 Hz cho mỗi vai trò
    const fj = joints.filter((e) => e.payload.role === 'follower');
    expect(fj.length).toBeLessThanOrEqual(10 * 60 * 30 + 1);
  }, 60_000);
});

function bounds(m: string): number {
  const c = cal[m]!;
  return Math.max(norm.toUser(m, c.range_min), norm.toUser(m, c.range_max));
}
