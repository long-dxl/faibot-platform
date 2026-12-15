// SPDX-License-Identifier: Apache-2.0
// Máy trạng thái phiên, mutex thiết bị và luồng calibrate theo C5 v0.1, trên hai tay giả.
import { describe, expect, it } from 'vitest';
import { Runtime, VirtualClock, toContractError } from '../src/index.ts';
import { createRecordLinkPair, FakeRecorder } from '../src/testing/index.ts';
import { connectArm, harness, MAP, sampleCalibration } from './fakes.ts';

async function setup(opts: Parameters<typeof harness>[1] = {}) {
  const clock = new VirtualClock();
  const h = harness(clock, opts);
  const rt = new Runtime(h.deps);
  await connectArm(clock, rt, h, 'leader');
  await connectArm(clock, rt, h, 'follower');
  return { clock, rt, ...h };
}

const states = (h: { events: { 'runtime.state': { payload: { state: string } }[] } }) =>
  h.events['runtime.state'].map((e) => e.payload.state);

describe('máy trạng thái phiên', () => {
  it('connect trả ArmInfo; calibrated chỉ khi đã có calibration đang dùng (useCalibration)', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    const info = await clock.drive(rt.connect(h.req('follower')));
    expect(info).toEqual({
      role: 'follower',
      type: 'fake_follower',
      torque: true,
      calibrated: false,
    });
    // connect không chọn calibration thay người dùng, kể cả khi servo đã có bản hợp lệ
    expect(h.follower.adopted).toBeNull();
    await clock.drive(rt.useCalibration({ role: 'follower', calibration: h.follower.regs }));
    expect(rt.armInfo('follower')?.calibrated).toBe(true);
    // C5 getArm trả cùng ArmInfo qua RPC; tay chưa kết nối thì null
    expect(await rt.getArm('follower')).toEqual(rt.armInfo('follower'));
    expect(await rt.getArm('leader')).toBeNull();
    await expect(clock.drive(rt.connect(h.req('follower')))).rejects.toMatchObject({
      code: 'runtime.busy',
    });
    await expect(
      clock.drive(rt.connect({ ...h.req('leader'), type: 'khong_co' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });

  it('ArmInfo.torque đọc thật bằng readTorque lúc connect và sau mỗi setTorque', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    h.follower.torque = false;
    const rt = new Runtime(h.deps);
    expect((await clock.drive(rt.connect(h.req('follower')))).torque).toBe(false);
    await clock.drive(rt.setTorque({ role: 'follower', on: true }));
    expect(rt.armInfo('follower')?.torque).toBe(true);
    // servo không nhận lệnh tắt (giả): runtime báo đúng trạng thái đọc lại, không tin lệnh đã gửi
    h.follower.setTorque = () => Promise.resolve();
    await clock.drive(rt.setTorque({ role: 'follower', on: false }));
    expect(rt.armInfo('follower')?.torque).toBe(true);
  });

  it('teleop bị từ chối khi đang calibrate; calibrate bị từ chối khi đang teleop', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'leader', stepId: 'prepare' }));
    expect(await s.rt.getState()).toBe('calibrate');
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await s.clock.drive(s.rt.cancelCalibration('leader'));
    expect(await s.rt.getState()).toBe('idle');

    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    expect(await s.rt.getState()).toBe('teleop');
    await expect(
      s.clock.drive(s.rt.runCalibrationStep({ role: 'leader', stepId: 'prepare' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    await expect(
      s.clock.drive(s.rt.setTorque({ role: 'follower', on: false })),
    ).rejects.toMatchObject({
      code: 'runtime.busy',
    });
    await s.clock.drive(s.rt.stop());
    expect(states(s)).toEqual(['calibrate', 'idle', 'teleop', 'idle']);
  });

  it('estop từ mọi trạng thái: tắt torque mọi tay, vào estopped; chỉ reset mới ra', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(500);
    const sentBefore = s.follower.sent.length;
    await s.clock.drive(s.rt.estop());
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.leader.torque).toBe(false);
    expect(s.follower.torque).toBe(false);
    await s.clock.runFor(500);
    // không còn lệnh nào sau khi tắt torque
    const offAt = s.follower.torqueLog.at(-1)!.t;
    expect(s.follower.sent.filter((x) => x.t > offAt)).toEqual([]);
    expect(s.follower.sent.length).toBeLessThanOrEqual(sentBefore + 1);
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await expect(
      s.clock.drive(s.rt.setTorque({ role: 'follower', on: true })),
    ).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await expect(s.clock.drive(s.rt.stop())).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await s.clock.drive(s.rt.estop()); // gọi lại không lỗi
    await s.clock.drive(s.rt.reset());
    expect(await s.rt.getState()).toBe('idle');
    await s.clock.drive(s.rt.reset()); // idle: không làm gì
  });

  it('mutex thiết bị: thao tác song song không chồng nhau trên cùng một tay', async () => {
    const s = await setup();
    await s.clock.drive(
      Promise.all([
        s.rt.diagnose('follower'),
        s.rt.setTorque({ role: 'follower', on: true }),
        s.rt.readCalibration('follower'),
        s.rt.diagnose('follower'),
      ]),
    );
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await s.clock.runFor(3_000);
    await s.clock.drive(s.rt.stop());
    expect(s.follower.overlaps).toBe(0);
    expect(s.leader.overlaps).toBe(0);
  });

  it('setSafety kiểm cấu hình', async () => {
    const s = await setup();
    await expect(
      s.rt.setSafety({ maxRelativeTarget: -1, watchdogMs: 200, clampToRange: true }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await expect(
      s.rt.setSafety({ maxRelativeTarget: { gripper: 5 }, watchdogMs: 200, clampToRange: true }),
    ).resolves.toBeUndefined();
  });
});

describe('luồng calibrate (C5 v0.1)', () => {
  const original = sampleCalibration();

  async function toRange(
    s: Awaited<ReturnType<typeof setup>>,
    role: 'leader' | 'follower' = 'follower',
  ) {
    await s.clock.drive(s.rt.runCalibrationStep({ role, stepId: 'prepare' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role, stepId: 'middle' }));
    // sau bước đặt giữa, thanh ghi trên servo đã đổi
    const arm = role === 'leader' ? s.leader : s.follower;
    expect(arm.regs.shoulder_pan!.homing_offset).toBe(7);
  }

  it('chạy đủ bước: sự kiện biên độ ≤ 30 Hz kèm sự kiện cuối, finish ghi xuống servo, về idle', async () => {
    const s = await setup();
    expect((await s.rt.listCalibrationSteps('follower')).map((x) => x.id)).toEqual([
      'prepare',
      'middle',
      'range',
    ]);
    await toRange(s);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(2_000);
    const n = s.events['runtime.calibration.range'].length;
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    await s.clock.drive(s.rt.stopCalibrationRange('follower')); // không đang ghi: không lỗi
    const ev = s.events['runtime.calibration.range'];
    expect(ev.length).toBe(n + 1); // đúng một sự kiện cuối
    const ts = ev.map((e) => e.t);
    const gaps = ts.slice(1, -1).map((t, i) => t - ts[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000 / 30 - 1e-9);
    // 2 s ở ≤ 30 Hz: tối đa 61 sự kiện + 1 sự kiện cuối, dù quy trình đọc 200 lần/giây
    expect(n).toBeLessThanOrEqual(61);
    expect(n).toBeGreaterThanOrEqual(55);
    const last = ev.at(-1)!.payload;
    expect(last.role).toBe('follower');
    expect(Object.keys(last.motors)).not.toContain('wrist_roll');
    // min/max tích luỹ trên mọi lần đọc, không chỉ mẫu đã gửi
    expect(last.motors.shoulder_pan!.max - last.motors.shoulder_pan!.min).toBeGreaterThan(700);

    const cal = await s.clock.drive(s.rt.finishCalibration('follower'));
    expect(cal.shoulder_pan!.range_min).toBe(last.motors.shoulder_pan!.min);
    expect(s.follower.regs.shoulder_pan).toEqual(cal.shoulder_pan);
    // HAL ghi calibration trong finish; runtime không ghi lần hai
    expect(s.follower.applyLog).toHaveLength(1);
    expect(s.procs.follower.cancels).toBe(0);
    expect(await s.rt.getState()).toBe('idle');
  });

  it('chạy lại record_range đặt lại min/max; sai thứ tự thì runtime.invalid_state', async () => {
    const s = await setup();
    await expect(
      s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'middle' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' }));
    await expect(
      s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    await expect(s.clock.drive(s.rt.finishCalibration('follower'))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'middle' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await expect(
      s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' }); // đang ghi
    await s.clock.runFor(1_000);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(30);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    const last = s.events['runtime.calibration.range'].at(-1)!.payload;
    // ghi lại 30 ms: biên độ hẹp hơn nhiều so với lần đầu (đã đặt lại)
    expect(last.motors.shoulder_pan!.max - last.motors.shoulder_pan!.min).toBeLessThan(100);
  });

  it('min == max: finish ném hal.calibration_invalid, không ghi gì, vẫn ở calibrate', async () => {
    const s = await setup();
    s.procs.follower.flat = true;
    await toRange(s);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(200);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    const applied = s.follower.applyLog.length;
    // `detail` của HAL (khớp min = max) đi tới UI để nêu tên khớp.
    await expect(s.clock.drive(s.rt.finishCalibration('follower'))).rejects.toMatchObject({
      error: { code: 'hal.calibration_invalid', detail: { motors: 'shoulder_pan' } },
    });
    expect(s.follower.applyLog.length).toBe(applied);
    expect(await s.rt.getState()).toBe('calibrate');
    await s.clock.drive(s.rt.cancelCalibration('follower'));
    expect(s.follower.regs).toEqual(original);
  });

  it('finish ghi lỗi giữa chừng: gọi procedure.cancel, thanh ghi về bản chụp, về idle kèm lỗi', async () => {
    const s = await setup();
    await toRange(s);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    s.follower.failNext = { op: 'apply', count: 1 };
    await expect(s.clock.drive(s.rt.finishCalibration('follower'))).rejects.toMatchObject({
      code: 'bus.timeout',
    });
    expect(s.procs.follower.cancels).toBe(1);
    expect(s.follower.regs).toEqual(original);
    expect(s.events['runtime.state'].at(-1)!.payload).toMatchObject({
      state: 'idle',
      error: { code: 'bus.timeout' },
    });
  });

  it('huỷ sau bước đặt giữa: thanh ghi về bản chụp; cancel idempotent', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.cancelCalibration('follower')); // chưa có phiên: không lỗi
    await toRange(s);
    await s.clock.drive(s.rt.cancelCalibration('follower'));
    expect(s.follower.regs).toEqual(original);
    expect(await s.rt.getState()).toBe('idle');
    await s.clock.drive(
      Promise.all([s.rt.cancelCalibration('follower'), s.rt.cancelCalibration('follower')]),
    );
    expect(s.follower.applyLog.length).toBe(1);
  });

  it('huỷ khi đang ghi biên độ: dừng vòng đọc, gửi sự kiện cuối, khôi phục', async () => {
    const s = await setup();
    await toRange(s);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(300);
    const n = s.events['runtime.calibration.range'].length;
    await s.clock.drive(
      Promise.all([s.rt.cancelCalibration('follower'), s.rt.cancelCalibration('follower')]),
    );
    expect(s.events['runtime.calibration.range'].length).toBe(n + 1);
    expect(s.follower.regs).toEqual(original);
    await s.clock.runFor(300);
    expect(s.events['runtime.calibration.range'].length).toBe(n + 1);
    expect(await s.rt.getState()).toBe('idle');
  });

  it('lỗi giữa bước: khôi phục bản chụp, báo lỗi, về idle', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' }));
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'middle' }));
    s.follower.failNext = { op: 'runStep', count: 1 };
    await expect(
      s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' })),
    ).rejects.toMatchObject({ code: 'bus.timeout' });
    await s.clock.runFor(100);
    expect(s.follower.regs).toEqual(original);
    expect(await s.rt.getState()).toBe('idle');
    expect(s.events['runtime.error'].map((e) => e.payload.code)).toContain('bus.timeout');
    expect(s.events['runtime.state'].at(-1)!.payload).toMatchObject({
      state: 'idle',
      error: { code: 'bus.timeout' },
    });
  });

  it('rút USB khi đang ghi biên độ (lỗi trong vòng đọc): khôi phục, báo lỗi', async () => {
    const s = await setup();
    await toRange(s);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(200);
    s.follower.unplug('error');
    await s.clock.runFor(100);
    // ghi lại bản chụp cũng lỗi vì đã rút: vào fault, báo cả hai lỗi
    expect(await s.rt.getState()).toBe('fault');
    expect(s.events['runtime.error'].map((e) => e.payload.code)).toEqual([
      'bus.disconnected',
      'bus.disconnected',
    ]);
  });

  it('estop giữa calibrate: tắt torque, vào estopped; bus chốt nên bản chụp ghi lại ở reset (T1.7)', async () => {
    const s = await setup();
    await toRange(s);
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'range' }));
    await s.clock.runFor(200);
    await s.clock.drive(s.rt.estop());
    expect(s.follower.torque).toBe(false);
    expect(await s.rt.getState()).toBe('estopped');
    expect(s.events['runtime.error'].map((e) => e.payload.code)).not.toContain('bus.halted');
    expect(s.follower.regs).not.toEqual(original);
    // Cờ restorePending: phát lại `estopped` kèm cờ khi bản chụp chưa ghi lại được.
    const states = () => s.events['runtime.state'].map((e) => e.payload);
    expect(states().at(-1)).toEqual({ state: 'estopped', detail: { restorePending: true } });
    await s.clock.drive(s.rt.reset());
    expect(s.follower.regs).toEqual(original);
    expect(await s.rt.getState()).toBe('idle');
    // Ghi lại xong: `idle` không còn cờ.
    expect(states().at(-1)).toEqual({ state: 'idle' });
  });

  it('restorePending: dừng khẩn rồi ngắt tay đang calibrate thì phát lại trạng thái, tắt cờ', async () => {
    const s = await setup();
    await toRange(s);
    await s.clock.drive(s.rt.estop());
    const last = () => s.events['runtime.state'].at(-1)?.payload;
    expect(last()?.detail?.restorePending).toBe(true);
    // Tay giả từ chối ngắt khi bus còn chốt; runtime vẫn bỏ phiên calibrate trước đó.
    await s.clock.drive(s.rt.disconnect('follower')).catch(() => undefined);
    expect(last()).toEqual({ state: 'estopped' });
  });

  it('restorePending không bật khi dừng khẩn ngoài calibrate', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.estop());
    expect(s.events['runtime.state'].every((e) => e.payload.detail === undefined)).toBe(true);
  });

  it('disconnect giữa calibrate: khôi phục trước khi ngắt, về idle', async () => {
    const s = await setup();
    await toRange(s);
    await s.clock.drive(s.rt.disconnect('follower'));
    expect(s.follower.regs).toEqual(original);
    expect(await s.rt.getState()).toBe('idle');
    await expect(s.rt.listCalibrationSteps('follower')).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
  });

  it('ghi bản chụp lỗi khi huỷ: fault, cancel ném lỗi', async () => {
    const s = await setup();
    await toRange(s);
    s.follower.failNext = { op: 'apply', count: 1 };
    await expect(s.clock.drive(s.rt.cancelCalibration('follower'))).rejects.toMatchObject({
      code: 'bus.timeout',
    });
    expect(await s.rt.getState()).toBe('fault');
    await s.clock.drive(s.rt.cancelCalibration('follower')); // không còn phiên: không lỗi
  });

  it('applyCalibration chỉ khi idle; readCalibration trả thanh ghi trên servo', async () => {
    const s = await setup();
    const c = { ...original, gripper: { ...original.gripper!, range_max: 3000 } };
    // còn motor bật torque: HAL từ chối (hal.torque_on), runtime chuyển tiếp nguyên mã
    await expect(
      s.clock.drive(s.rt.applyCalibration({ role: 'follower', calibration: c })),
    ).rejects.toMatchObject({ code: 'hal.torque_on' });
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
    await s.clock.drive(s.rt.applyCalibration({ role: 'follower', calibration: c }));
    await s.clock.drive(s.rt.applyCalibration({ role: 'follower', calibration: c }));
    expect(await s.clock.drive(s.rt.readCalibration('follower'))).toEqual(c);
    const { gripper: _g, ...missing } = c;
    await expect(
      s.clock.drive(s.rt.applyCalibration({ role: 'follower', calibration: missing })),
    ).rejects.toMatchObject({ code: 'hal.calibration_invalid' });
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'leader', stepId: 'prepare' }));
    await expect(
      s.clock.drive(s.rt.applyCalibration({ role: 'follower', calibration: c })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' });
  });
});

describe('useCalibration (PLAN 3.6 mục 2)', () => {
  it('readCalibration chỉ đọc: hai lần liên tiếp không đổi calibration đang dùng', async () => {
    const s = await setup();
    const before = structuredClone(s.follower.adopted);
    s.follower.regs.gripper = { ...s.follower.regs.gripper!, range_max: 3111 };
    const a = await s.clock.drive(s.rt.readCalibration('follower'));
    const b = await s.clock.drive(s.rt.readCalibration('follower'));
    expect(a).toEqual(b);
    expect(a.gripper!.range_max).toBe(3111);
    expect(s.follower.adopted).toEqual(before);
    expect(s.rt.armInfo('follower')?.calibrated).toBe(true);
  });

  it('trùng servo thì dùng; lệch thì hal.calibration_mismatch, giữ bản đang dùng; không ghi gì', async () => {
    const s = await setup();
    const good = structuredClone(s.follower.regs);
    const bad = { ...good, wrist_flex: { ...good.wrist_flex!, homing_offset: 99 } };
    const applies = s.follower.applyLog.length;
    await expect(
      s.clock.drive(s.rt.useCalibration({ role: 'follower', calibration: bad })),
    ).rejects.toMatchObject({ code: 'hal.calibration_mismatch' });
    expect(s.follower.adopted).toEqual(good);
    expect(s.follower.applyLog.length).toBe(applies);
    expect(s.rt.armInfo('follower')?.calibrated).toBe(true);
  });

  it('teleop khi chưa có calibration đang dùng: hal.not_calibrated, không mở phiên', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await clock.drive(rt.connect(h.req('leader')));
    await clock.drive(rt.connect(h.req('follower')));
    await clock.drive(rt.useCalibration({ role: 'leader', calibration: h.leader.regs }));
    await expect(clock.drive(rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'hal.not_calibrated',
    });
    expect(await rt.getState()).toBe('idle');
  });

  it('huỷ calibrate: dùng lại calibration trước đó; calibrate xong: dùng kết quả', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' }));
    expect(s.rt.armInfo('follower')?.calibrated).toBe(false);
    await s.clock.drive(s.rt.cancelCalibration('follower'));
    expect(s.rt.armInfo('follower')?.calibrated).toBe(true);
    expect(s.follower.adopted).toEqual(sampleCalibration());
  });
});

describe('configure khi vào phiên (PLAN 3.6 mục 5.6)', () => {
  it('connect không gọi configure; teleop gọi cho cả hai tay; record từ teleop không gọi lại', async () => {
    const link = createRecordLinkPair();
    const s = await setup({ recordLink: link.runtime });
    const recorder = new FakeRecorder({ clock: s.clock, port: link.recorder });
    expect([s.leader.configures, s.follower.configures]).toEqual([0, 0]);
    s.follower.torque = false;
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    expect([s.leader.configures, s.follower.configures]).toEqual([1, 1]);
    // follower bật torque bằng soft start trong configure, leader để tắt; ArmInfo đọc lại
    expect(s.follower.torque).toBe(true);
    expect(s.leader.torque).toBe(false);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    expect(s.rt.armInfo('leader')?.torque).toBe(false);
    await s.clock.drive(s.rt.openDataset({ repoId: 'lab/demo', fps: 30, cameras: [] }));
    await s.clock.drive(s.rt.startRecord({ task: 'gắp khối' }));
    expect(await s.rt.getState()).toBe('record');
    expect([s.leader.configures, s.follower.configures]).toEqual([1, 1]);
    recorder.close();
    await s.clock.drive(s.rt.stop());
    await s.clock.drive(s.rt.startSourceRollout({ fps: 30, source: () => null }));
    expect([s.leader.configures, s.follower.configures]).toEqual([1, 2]);
    await s.clock.drive(s.rt.stop());
  });

  it('configure lỗi: không vào phiên, mã lỗi của HAL, torque mọi tay nhả, ArmInfo đọc lại', async () => {
    const s = await setup();
    s.follower.failNext = { op: 'configure', count: 1 };
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'bus.timeout',
    });
    expect(await s.rt.getState()).toBe('idle');
    expect(states(s)).not.toContain('teleop');
    // HAL bật lại torque follower (finally của torque_disabled); runtime nhả ngay, không lệnh vòng lặp nào ra
    expect(s.follower.torqueLog.at(-1)?.on).toBe(false);
    expect([s.leader.torque, s.follower.torque]).toEqual([false, false]);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    expect(s.rt.armInfo('leader')?.torque).toBe(false);
    expect(s.follower.sent).toEqual([]);
  });

  it('configure lỗi ở leader: follower đã cấu hình xong cũng nhả torque, không vào phiên', async () => {
    const s = await setup();
    s.leader.failNext = { op: 'configure', count: 1 };
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'bus.timeout',
    });
    expect(await s.rt.getState()).toBe('idle');
    expect(s.follower.configures).toBe(1);
    expect(s.follower.torque).toBe(false);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
  });

  it('configure lỗi lúc rollout: không vào phiên, torque nhả', async () => {
    const s = await setup();
    s.follower.failNext = { op: 'configure', count: 1 };
    await expect(
      s.clock.drive(s.rt.startSourceRollout({ fps: 30, source: () => null })),
    ).rejects.toMatchObject({ code: 'bus.timeout' });
    expect(await s.rt.getState()).toBe('idle');
    expect(s.follower.torque).toBe(false);
  });

  it('configure lỗi rồi nhả torque lỗi (mất kết nối): fault runtime.estop_incomplete, báo rút nguồn', async () => {
    const s = await setup();
    const errs0 = s.events['runtime.error'].length;
    const errors = () => s.events['runtime.error'].slice(errs0).map((e) => e.payload.code);
    s.follower.failNext = { op: 'configure', count: 1 };
    s.follower.afterConfigure = () => s.follower.unplug('error');
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      error: {
        code: 'runtime.estop_incomplete',
        detail: { roles: 'follower', action: 'unplug_power', cause: 'bus.timeout', sent: false },
      },
    });
    expect(await s.rt.getState()).toBe('fault');
    expect(errors()).toEqual(['runtime.estop_incomplete']);
    expect(s.follower.torque).toBe(true);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
    // leader nhả được: không nằm trong danh sách rút nguồn
    expect(s.rt.armInfo('leader')?.torque).toBe(false);
  });

  it('configure lỗi rồi bus treo: fault runtime.estop_incomplete sau hạn thao tác', async () => {
    const s = await setup();
    s.follower.failNext = { op: 'configure', count: 1 };
    s.follower.afterConfigure = () => s.follower.unplug('hang');
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect(await s.rt.getState()).toBe('fault');
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
  });

  it('configure treo: bus.timeout theo hạn, không xác nhận được torque thì fault', async () => {
    const s = await setup();
    s.follower.hangConfigure = true;
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      error: { code: 'runtime.estop_incomplete', detail: { cause: 'bus.timeout' } },
    });
    expect(await s.rt.getState()).toBe('fault');
    expect(states(s)).not.toContain('teleop');
  });

  it('tay đã cấu hình xong được nhả ngay khi tay kia lỗi, không chờ tay đang treo', async () => {
    const s = await setup();
    s.leader.hangConfigure = true;
    const t0 = s.clock.now();
    let released: number | null = null;
    // follower lỗi sau khi HAL bật lại torque; leader treo tới hạn 2000 ms
    s.follower.failNext = { op: 'configure', count: 1 };
    const p = s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await expect(p).rejects.toMatchObject({ code: 'runtime.estop_incomplete' });
    for (const r of s.follower.torqueLog) if (!r.on && r.t > t0) released = r.t;
    expect(s.follower.torque).toBe(false);
    // nhả follower trong vài ms sau lỗi, không đợi hạn 2000 ms của leader đang treo
    expect(released! - t0).toBeLessThan(100);
    // chỉ leader (không đọc được) phải rút nguồn
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
  });

  it('configure.estop_race: dừng khẩn chen vào lúc nhả torque sau configure lỗi → ArmInfo.torque khớp torque thật (false), kể cả sau reset', async () => {
    const s = await setup();
    const errs0 = s.events['runtime.error'].length;
    s.follower.failNext = { op: 'configure', count: 1 };
    // Lần đọc lại torque sau khi nhả đang trên dây thì dừng khẩn chen vào; bus trả `bus.halted` sau khi
    // đường khẩn đã đọc lại và báo tắt (như StsBus: thao tác đang dở ném khi xong).
    const read = s.follower.readTorque.bind(s.follower);
    let estopping: Promise<void> | null = null;
    s.follower.readTorque = async () => {
      if (!estopping && s.follower.configures === 0 && s.follower.torqueLog.at(-1)?.on === false) {
        estopping = s.rt.estop();
        await s.clock.sleepUntil(s.clock.now() + 5);
      }
      return read();
    };
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'bus.timeout',
    });
    expect(estopping).not.toBeNull();
    await s.clock.drive(estopping!);
    expect(await s.rt.getState()).toBe('estopped');
    expect([s.leader.torque, s.follower.torque]).toEqual([false, false]);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    expect(s.rt.armInfo('leader')?.torque).toBe(false);
    const codes = s.events['runtime.error'].slice(errs0).map((e) => e.payload.code);
    expect(codes).not.toContain('runtime.estop_incomplete');
    // reset: đường khẩn đọc lại Torque_Enable từ servo rồi mới gỡ chốt; ArmInfo theo đọc lại đó
    await s.clock.drive(s.rt.reset());
    expect(await s.rt.getState()).toBe('idle');
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    // đọc thẳng servo qua setTorque (ghi rồi đọc lại) vẫn khớp
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
    expect(s.rt.armInfo('follower')?.torque).toBe(s.follower.torque);
  });

  it('configure.estop_unconfirmed_release: dừng khẩn không xác nhận chen vào lúc nhả torque sau configure lỗi → ArmInfo.torque không báo tắt khi torque thật bật', async () => {
    const s = await setup();
    // ArmInfo đọc tắt từ trước; HAL bật lại torque follower trong configure rồi lỗi
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    s.follower.estopMode = 'unconfirmed';
    s.follower.failNext = { op: 'configure', count: 1 };
    const set = s.follower.setTorque.bind(s.follower);
    let estopping: Promise<void> | null = null;
    s.follower.setTorque = (on: boolean) => {
      if (!on && !estopping && s.follower.configures === 0 && s.follower.torque) {
        estopping = s.rt.estop();
      }
      return set(on);
    };
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toBeDefined();
    expect(estopping).not.toBeNull();
    await s.clock.drive(estopping!);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.follower.torque).toBe(true);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
  });

  it('configure.estop_unconfirmed_ok: dừng khẩn không xác nhận chen vào lúc đọc lại torque sau configure xong → ArmInfo.torque không báo tắt khi torque thật bật', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
    s.follower.estopMode = 'unconfirmed';
    const read = s.follower.readTorque.bind(s.follower);
    let estopping: Promise<void> | null = null;
    s.follower.readTorque = async () => {
      if (!estopping && s.follower.configures === 1) {
        estopping = s.rt.estop();
        await s.clock.sleepUntil(s.clock.now() + 5);
      }
      return read();
    };
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toBeDefined();
    expect(estopping).not.toBeNull();
    await s.clock.drive(estopping!);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.follower.torque).toBe(true);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
  });

  it('configure lỗi sau finishCalibration: vẫn trả calibration, nhả torque, báo runtime.error', async () => {
    const s = await setup();
    const errs0 = s.events['runtime.error'].length;
    const errors = () => s.events['runtime.error'].slice(errs0).map((e) => e.payload.code);
    for (const stepId of ['prepare', 'middle', 'range']) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId }));
    }
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    s.follower.failNext = { op: 'configure', count: 1 };
    const c = await s.clock.drive(s.rt.finishCalibration('follower'));
    expect(Object.keys(c).length).toBeGreaterThan(0);
    expect(await s.rt.getState()).toBe('idle');
    expect(errors()).toEqual(['bus.timeout']);
    expect(s.follower.torque).toBe(false);
    expect(s.rt.armInfo('follower')?.torque).toBe(false);
  });

  it('configure lỗi sau finishCalibration và nhả torque lỗi: fault runtime.estop_incomplete', async () => {
    const s = await setup();
    for (const stepId of ['prepare', 'middle', 'range']) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId }));
    }
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    s.follower.failNext = { op: 'configure', count: 1 };
    s.follower.afterConfigure = () => s.follower.unplug('error');
    await s.clock.drive(s.rt.finishCalibration('follower'));
    expect(await s.rt.getState()).toBe('fault');
  });

  it('sau finishCalibration gọi configure cho tay vừa calibrate', async () => {
    const s = await setup();
    for (const stepId of ['prepare', 'middle', 'range']) {
      await s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId }));
    }
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.stopCalibrationRange('follower'));
    await s.clock.drive(s.rt.finishCalibration('follower'));
    expect([s.leader.configures, s.follower.configures]).toEqual([0, 1]);
    expect(s.rt.armInfo('follower')?.torque).toBe(true);
  });
});

describe('mã lỗi', () => {
  it('tham số sai: runtime.invalid_argument; sai trạng thái: runtime.invalid_state', async () => {
    const s = await setup();
    for (const fps of [0, -1, Number.NaN, 1_000]) {
      await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps }))).rejects.toMatchObject({
        code: 'runtime.invalid_argument',
      });
    }
    await expect(
      s.clock.drive(s.rt.runCalibrationStep({ role: 'follower', stepId: 'khong_co' })),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await expect(
      s.clock.drive(s.rt.connect({ ...s.req('leader'), role: 'leader', buses: {} })),
    ).rejects.toMatchObject({ code: 'runtime.busy' });
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    await expect(s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }))).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await s.clock.drive(s.rt.stop());
  });

  it('thiếu bus: runtime.invalid_argument', async () => {
    const clock = new VirtualClock();
    const h = harness(clock);
    const rt = new Runtime(h.deps);
    await expect(clock.drive(rt.connect({ ...h.req('leader'), buses: {} }))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
  });

  it('lỗi không mã: runtime.internal, không đưa message gốc ra', () => {
    const e = toContractError(new Error('chi tiết nội bộ /đường/dẫn'));
    expect(e.code).toBe('runtime.internal');
    expect(e.message).not.toContain('/đường/dẫn');
    expect(toContractError({ code: 'bus.timeout', message: 'x' })).toEqual({
      code: 'bus.timeout',
      message: 'x',
    });
  });
});
