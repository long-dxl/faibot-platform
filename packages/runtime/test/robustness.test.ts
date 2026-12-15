// SPDX-License-Identifier: Apache-2.0
// Độ bền khi một phần treo: nguồn lệnh treo, vòng tick treo, bus treo lúc dừng khẩn; giới hạn bước mặc
// định (soft start); hạn giữ vị trí khi fault.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SAFETY, Runtime, VirtualClock } from '../src/index.ts';
import { connectArm, harness, MAP } from './fakes.ts';

async function rollout(hangAfter: { at: number }) {
  const clock = new VirtualClock();
  const h = harness(clock);
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'follower');
  await clock.drive(
    rt.startSourceRollout({
      fps: 30,
      source: () =>
        clock.now() >= hangAfter.at
          ? new Promise<never>(() => undefined)
          : { 'shoulder_pan.pos': 1 },
    }),
  );
  return { clock, rt, ...h };
}

describe('nguồn lệnh treo (QC2 Blocker)', () => {
  it('policy treo → fault runtime.watchdog trong ≤ 200 ms; reset dùng được', async () => {
    const s = await rollout({ at: 1_000 });
    await s.clock.runFor(2_000);
    const fault = s.events['runtime.state'].find((e) => e.payload.state === 'fault');
    expect(fault?.payload.error?.code).toBe('runtime.watchdog');
    expect(fault!.t - 1_000).toBeLessThanOrEqual(200);
    await s.clock.drive(s.rt.reset());
    expect(await s.rt.getState()).toBe('idle');
  });

  it('estop khi policy đang treo (trước khi watchdog nhảy) vẫn trả về; reset dùng được', async () => {
    const s = await rollout({ at: 1_000 });
    await s.clock.runFor(1_010);
    await s.clock.drive(s.rt.estop(), 2_000);
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.follower.torque).toBe(false);
    await s.clock.drive(s.rt.reset(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
  });

  it('stop khi policy đang treo vẫn trả về', async () => {
    const s = await rollout({ at: 1_000 });
    await s.clock.runFor(1_010);
    await s.clock.drive(s.rt.stop(), 2_000);
    expect(await s.rt.getState()).toBe('idle');
  });
});

describe('giới hạn bước mặc định / soft start (QC2 Major 2)', () => {
  const far = () => ({ 'shoulder_pan.pos': 50, 'gripper.pos': 90 });

  async function firstStepAfterStart(s: {
    clock: VirtualClock;
    rt: Runtime;
    follower: {
      sent: { action: Readonly<Record<string, number>> }[];
      readState(): Promise<Record<string, number>>;
    };
  }) {
    // Chờ follower đứng hẳn ở vị trí đang giữ: sau fault, lệnh giữ cũng bị giới hạn bước nên có thể cách
    // vị trí lúc trip tới một bước, servo còn trôi về đó; đọc lúc còn trôi thì mốc so sánh đã cũ.
    await s.clock.runFor(2_000);
    const present = await s.clock.drive(s.follower.readState());
    const n = s.follower.sent.length;
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(100);
    const first = s.follower.sent[n]!.action;
    return Math.max(...Object.entries(first).map(([k, v]) => Math.abs(v - (present[k] ?? 0))));
  }

  it('mặc định có giới hạn bước, null chỉ khi người dùng chọn', () => {
    expect(DEFAULT_SAFETY.maxRelativeTarget).toBe(5);
  });

  it('lệnh đầu sau connect, sau fault, sau estop đều bị giới hạn bước', async () => {
    const clock = new VirtualClock();
    const h = harness(clock, { leader: { trajectory: far } });
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    const s = { clock, rt, follower: h.follower };

    // sau connect, không gọi setSafety
    expect(await firstStepAfterStart(s)).toBeLessThanOrEqual(5 + 1e-9);

    // sau fault (rút rồi cắm lại leader) và reset
    h.leader.unplug('error');
    await clock.runFor(300);
    expect(await rt.getState()).toBe('fault');
    h.leader.unplugged = null;
    await clock.drive(rt.reset());
    expect(await firstStepAfterStart(s)).toBeLessThanOrEqual(5 + 1e-9);

    // sau estop, reset: follower đang tắt torque, configure bật lại bằng soft start (Goal = Present)
    await clock.drive(rt.estop());
    await clock.drive(rt.reset());
    expect(h.follower.torque).toBe(false);
    const on0 = h.follower.torqueLog.length;
    expect(await firstStepAfterStart(s)).toBeLessThanOrEqual(5 + 1e-9);
    // bật torque đúng một lần (trong configure), trước lệnh đầu của vòng lặp
    const ons = h.follower.torqueLog.slice(on0).filter((x) => x.on);
    expect(ons.length).toBe(1);
    expect(ons[0]!.t).toBeLessThan(h.follower.sent.at(-1)!.t);
    await clock.drive(rt.stop());
  });
});

describe('dừng khẩn khi bus treo (QC2 Major 3, T2.6b)', () => {
  async function teleopThenHang(mode: 'unplug' | 'estop_hang') {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    await clock.drive(rt.startTeleop({ map: MAP, fps: 30 }));
    await clock.runFor(1_000);
    h.follower.unplug('hang');
    if (mode === 'estop_hang') h.follower.estopMode = 'hang';
    await clock.runFor(5);
    const t0 = clock.now();
    await clock.drive(rt.estop(), 2_000);
    return { clock, rt, h, t0, took: clock.now() - t0 };
  }

  it('mutex bị giữ bởi thao tác treo: gói khẩn ra ngay lúc gọi, không chờ mutex; servo im thì estop_incomplete', async () => {
    const { rt, h, t0, took } = await teleopThenHang('unplug');
    expect(h.follower.estopSentAt[0]! - t0).toBeLessThanOrEqual(1000 / 30);
    expect(took).toBeLessThanOrEqual(400);
    expect(h.leader.torque).toBe(false);
    expect(h.events['runtime.state'].map((e) => e.payload.state)).not.toContain('estopped');
    expect(await rt.getState()).toBe('fault');
    expect(h.events['runtime.state'].at(-1)!.payload.error?.code).toBe('runtime.estop_incomplete');
  });

  it('đường khẩn treo (ngoài hợp đồng): hết hạn 400 ms tính là chưa xác nhận, không vào estopped', async () => {
    const { rt, h, took } = await teleopThenHang('estop_hang');
    expect(took).toBeLessThanOrEqual(400);
    expect(h.events['runtime.state'].map((e) => e.payload.state)).not.toContain('estopped');
    expect(await rt.getState()).toBe('fault');
  });
});

describe('dừng khẩn khi đang ghi biên độ calibrate (QC2 vòng 2, mục 1)', () => {
  it('stopRecording treo, vòng ghi giữ bus: torque tắt qua đường khẩn, estop trả về trong hạn', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    for (const stepId of ['prepare', 'middle']) {
      await clock.drive(rt.runCalibrationStep({ role: 'follower', stepId }));
    }
    h.follower.torque = true;
    await clock.drive(rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await clock.runFor(200);
    const proc = h.procs.follower;
    proc.stopRecording = () => new Promise<never>(() => undefined);
    const t0 = clock.now();
    await clock.drive(rt.estop(), 10_000);
    expect(h.follower.forcedOff).toBe(1);
    expect(h.follower.torqueLog.findLast((x) => !x.on)!.t - t0).toBeLessThanOrEqual(200);
    expect(h.follower.torque).toBe(false);
    expect(await rt.getState()).toBe('estopped');
  });
});

describe('dừng khẩn không trọn (QC2 vòng 2, mục 2)', () => {
  it('đường khẩn lỗi: runtime.estop_incomplete, tay tắt được vẫn tắt', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    h.follower.unplug('hang');
    h.follower.emergencyTorqueOff = () => Promise.reject(new Error('cổng đã đóng'));
    await clock.drive(rt.estop(), 2_000);
    expect(h.leader.torque).toBe(false);
    expect(await rt.getState()).toBe('fault');
    expect(h.events['runtime.state'].at(-1)!.payload.error?.code).toBe('runtime.estop_incomplete');
  });

  it('đang fault mà estop không trọn: vẫn báo runtime.estop_incomplete; trong lúc estop, lệnh mới bị từ chối', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await connectArm(clock, rt, h, 'leader');
    await connectArm(clock, rt, h, 'follower');
    h.follower.estopMode = 'unconfirmed';
    const p = rt.estop();
    await expect(clock.drive(rt.startTeleop({ map: MAP, fps: 30 }), 2_000)).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await clock.drive(p, 2_000);
    expect(await rt.getState()).toBe('fault');
    const n = h.events['runtime.error'].length;
    await clock.drive(rt.estop(), 2_000);
    expect(await rt.getState()).toBe('fault');
    expect(h.events['runtime.error'].slice(n).map((e) => e.payload.code)).toContain(
      'runtime.estop_incomplete',
    );
  });
});

describe('connect treo (QC2 vòng 2, mục 3)', () => {
  it('openTransports treo: connect hết hạn, stop và reset xếp sau vẫn trả về', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime({
      ...h.deps,
      openTransports: () => new Promise<never>(() => undefined),
    });
    const c = rt.connect(h.req('follower'));
    c.catch(() => undefined);
    const after = Promise.all([rt.stop(), rt.reset()]);
    await clock.drive(after, 10_000);
    expect(clock.now()).toBeLessThanOrEqual(5_100);
    await expect(c).rejects.toMatchObject({ code: 'bus.timeout' });
  });

  it('plugin.connect treo rồi về muộn: connect hết hạn, thiết bị về muộn bị ngắt, không giữ slot', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    let disconnected = 0;
    const late = Object.assign(Object.create(h.follower) as object, {
      disconnect: () => {
        disconnected++;
        return Promise.resolve();
      },
    });
    const plugin = {
      ...h.deps.plugins.fake_follower!,
      connect: () => clock.sleepUntil(clock.now() + 8_000).then(() => late as never),
    };
    const rt = new Runtime({ ...h.deps, plugins: { ...h.deps.plugins, fake_follower: plugin } });
    await expect(clock.drive(rt.connect(h.req('follower')), 10_000)).rejects.toMatchObject({
      code: 'bus.timeout',
    });
    await clock.runFor(4_000);
    expect(disconnected).toBe(1);
    expect(rt.armInfo('follower')).toBeNull();
  });
});
