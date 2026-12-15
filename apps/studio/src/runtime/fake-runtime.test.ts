// SPDX-License-Identifier: Apache-2.0
// Bản giả của RuntimeApi (C5) theo đúng ngữ nghĩa hợp đồng: thứ tự bước calibrate, huỷ trả lại bản cũ,
// sự kiện biên độ, teleop cần hai tay đã calibrate, dừng khẩn, lỗi giả.
import type { RuntimeEvents } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { FAULT_HOLD_MS, FakeRuntime, buildCalibration } from './fake-runtime.ts';
import type { ControlEvents } from './session.ts';

type Ev = {
  [K in keyof ControlEvents]: { event: K; payload: ControlEvents[K] };
}[keyof ControlEvents];

function rig() {
  let t = 1_000_000;
  const fns: (() => void)[] = [];
  const events: Ev[] = [];
  const rt = new FakeRuntime((event, payload) => events.push({ event, payload } as Ev), {
    now: () => t,
    every: (_ms, fn) => {
      fns.push(fn);
      return () => fns.splice(fns.indexOf(fn), 1);
    },
  });
  const advance = (ms: number) => {
    for (let i = 0; i < Math.round(ms / (1000 / 30)); i++) {
      t += 1000 / 30;
      for (const f of [...fns]) f();
    }
  };
  return { rt, events, advance, now: () => t };
}

/** Hai tay ảo có calibration mẫu, đang teleop. */
async function teleopRig() {
  const r = rig();
  await r.rt.connect(fake('leader'));
  await r.rt.connect(fake('follower'));
  await r.rt.simPresetCalibration('leader');
  await r.rt.simPresetCalibration('follower');
  await r.rt.startTeleop({ map: { leaderType: '', followerType: '', rules: [] }, fps: 30 });
  return r;
}

const fake = (role: 'leader' | 'follower') => ({
  role,
  type: `so101_${role}`,
  buses: { main: { kind: 'fake' as const } },
});

describe('FakeRuntime: calibrate', () => {
  it('đúng thứ tự LeRobot: đặt giữa, ghi biên độ có sự kiện trực tiếp, kết thúc ra file hợp lệ', async () => {
    const { rt, events, advance } = rig();
    await rt.connect(fake('follower'));
    const steps = await rt.listCalibrationSteps('follower');
    expect(steps.map((s) => s.id)).toEqual(['prepare', 'center', 'range']);
    expect(steps.map((s) => s.kind)).toEqual(['wait_user', 'wait_user', 'record_range']);

    await expect(async () =>
      rt.runCalibrationStep({ role: 'follower', stepId: 'range' }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' });

    await rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'center' });
    expect(await rt.getState()).toBe('calibrate');
    await expect(async () =>
      rt.startTeleop({ map: { leaderType: '', followerType: '', rules: [] }, fps: 30 }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_state' });

    await rt.runCalibrationStep({ role: 'follower', stepId: 'range' });
    advance(4000);
    await rt.stopCalibrationRange('follower');
    const ranges = events.filter(
      (e): e is Extract<Ev, { event: 'runtime.calibration.range' }> =>
        e.event === 'runtime.calibration.range',
    );
    expect(ranges.length).toBeGreaterThan(100);
    const last: RuntimeEvents['runtime.calibration.range'] = ranges.at(-1)!.payload;
    expect(last.motors['wrist_roll']).toBeUndefined();
    expect(last.motors['shoulder_pan']!.max - last.motors['shoulder_pan']!.min).toBeGreaterThan(
      2000,
    );

    const cal = await rt.finishCalibration('follower');
    expect(Object.keys(cal)).toEqual([
      'shoulder_pan',
      'shoulder_lift',
      'elbow_flex',
      'wrist_flex',
      'wrist_roll',
      'gripper',
    ]);
    expect(cal['wrist_roll']).toMatchObject({ id: 5, range_min: 0, range_max: 4095 });
    expect(await rt.getState()).toBe('idle');
    expect(await rt.readCalibration('follower')).toEqual(cal);
  });

  it('huỷ giữa chừng ghi lại calibration cũ, phiên về idle; gọi lại không lỗi', async () => {
    const { rt, advance } = rig();
    await rt.connect(fake('leader'));
    await rt.simPresetCalibration('leader');
    const before = await rt.readCalibration('leader');
    await rt.runCalibrationStep({ role: 'leader', stepId: 'prepare' });
    await rt.runCalibrationStep({ role: 'leader', stepId: 'center' });
    await rt.runCalibrationStep({ role: 'leader', stepId: 'range' });
    advance(500);
    await rt.cancelCalibration('leader');
    await rt.cancelCalibration('leader');
    expect(await rt.getState()).toBe('idle');
    expect(await rt.readCalibration('leader')).toEqual(before);
  });

  it('dừng khẩn giữa calibrate: estopped kèm restorePending, reset ghi lại bản chụp rồi tắt cờ', async () => {
    const { rt, events, advance } = rig();
    await rt.connect(fake('leader'));
    await rt.simPresetCalibration('leader');
    const before = await rt.readCalibration('leader');
    await rt.runCalibrationStep({ role: 'leader', stepId: 'prepare' });
    await rt.runCalibrationStep({ role: 'leader', stepId: 'center' });
    const p = rt.estop();
    advance(200);
    await p;
    const last = () => events.filter((e) => e.event === 'runtime.state').at(-1)?.payload;
    expect(last()).toEqual({ state: 'estopped', detail: { restorePending: true } });
    await rt.reset();
    expect(last()).toEqual({ state: 'idle' });
    expect(await rt.readCalibration('leader')).toEqual(before);
  });

  it('khớp kẹt (min == max) thì kết thúc ném hal.calibration_invalid kèm tên khớp', async () => {
    const { rt, advance } = rig();
    await rt.connect(fake('follower'));
    await rt.simFault({ role: 'follower', fault: 'stuck_joint' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'center' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'range' });
    advance(2000);
    await rt.stopCalibrationRange('follower');
    await expect(async () => rt.finishCalibration('follower')).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
      detail: { motor: 'wrist_flex' },
    });
  });

  it('buildCalibration ném khi thiếu dải', () => {
    expect(() => buildCalibration({}, {})).toThrow(/range_min == range_max/);
  });
});

describe('FakeRuntime: teleop, dừng khẩn, lỗi giả', () => {
  it('teleop cần hai tay đã calibrate; follower bám leader; có số đo tần số', async () => {
    const { rt, events, advance } = rig();
    await rt.connect(fake('leader'));
    await rt.connect(fake('follower'));
    const map = { leaderType: 'so101_leader', followerType: 'so101_follower', rules: [] };
    await expect(async () => rt.startTeleop({ map, fps: 30 })).rejects.toMatchObject({
      code: 'hal.calibration_invalid',
    });
    await rt.simPresetCalibration('leader');
    await rt.simPresetCalibration('follower');
    await rt.startTeleop({ map, fps: 30 });
    advance(3000);
    const ticks = events.filter((e) => e.event === 'runtime.tick');
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect((ticks.at(-1)!.payload as { hz: number }).hz).toBeCloseTo(30, 0);
    const joints = events.filter((e) => e.event === 'runtime.joints');
    const lastOf = (role: string) =>
      (
        joints.filter((e) => (e.payload as { role: string }).role === role).at(-1)!.payload as {
          values: Record<string, number>;
        }
      ).values;
    expect(
      Math.abs(lastOf('follower')['elbow_flex.pos']! - lastOf('leader')['elbow_flex.pos']!),
    ).toBeLessThan(5);

    const stopping = rt.estop();
    expect(await rt.getState()).toBe('estopping');
    advance(200);
    await stopping;
    expect(await rt.getState()).toBe('estopped');
    await expect(async () => rt.setTorque({ role: 'follower', on: true })).rejects.toMatchObject({
      code: 'runtime.invalid_state',
    });
    await rt.reset();
    expect(await rt.getState()).toBe('idle');
  });

  it('rút cáp khi teleop: phiên fault, phát bus.disconnected', async () => {
    const { rt, events } = rig();
    await rt.connect(fake('leader'));
    await rt.connect(fake('follower'));
    await rt.simPresetCalibration('leader');
    await rt.simPresetCalibration('follower');
    await rt.startTeleop({ map: { leaderType: '', followerType: '', rules: [] }, fps: 30 });
    await rt.simFault({ role: 'follower', fault: 'disconnect' });
    expect(await rt.getState()).toBe('fault');
    expect(
      events.some((e) => e.event === 'runtime.error' && e.payload.code === 'bus.disconnected'),
    ).toBe(true);
  });

  it('đang dừng khẩn: chuỗi trạng thái estopping → estopped, mọi lệnh khác bị từ chối', async () => {
    const { rt, events, advance } = await teleopRig();
    const p = rt.estop();
    await expect(async () => rt.stop()).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    await expect(async () => rt.reset()).rejects.toMatchObject({ code: 'runtime.invalid_state' });
    expect(rt.estop()).toBe(p);
    advance(200);
    await p;
    const states = events.filter((e) => e.event === 'runtime.state').map((e) => e.payload.state);
    expect(states.slice(-2)).toEqual(['estopping', 'estopped']);
  });

  it('dừng khẩn khi follower đã rút USB: fault + estop_incomplete, không qua estopped; reset bị từ chối', async () => {
    const { rt, events, advance } = await teleopRig();
    await rt.simFault({ role: 'follower', fault: 'disconnect' });
    const p = rt.estop();
    advance(200);
    await p;
    expect(await rt.getState()).toBe('fault');
    const states = events.filter((e) => e.event === 'runtime.state').map((e) => e.payload.state);
    expect(states).not.toContain('estopped');
    const err = events.find(
      (e) => e.event === 'runtime.error' && e.payload.code === 'runtime.estop_incomplete',
    );
    expect(err?.payload).toMatchObject({ detail: { roles: 'follower', sent: false } });
    await expect(async () => rt.reset()).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
    });
    expect(await rt.getState()).toBe('fault');
    // Gọi lại dừng khẩn từ fault được.
    const again = rt.estop();
    advance(200);
    await again;
    expect(await rt.getState()).toBe('fault');
    // Cắm lại: reset tắt torque thêm lượt, đủ xác nhận thì về idle.
    await rt.simFault({ role: 'follower', fault: 'none' });
    await rt.reset();
    expect(await rt.getState()).toBe('idle');
  });

  it('tay chưa xác nhận tắt bị ngắt: reset giữ fault, báo detail.disconnected; cắm lại rồi reset mới về idle', async () => {
    const { rt, events, advance } = await teleopRig();
    await rt.simFault({ role: 'follower', fault: 'disconnect' });
    const p = rt.estop();
    advance(200);
    await p;
    expect(await rt.getState()).toBe('fault');
    await rt.disconnect('follower');
    const n = events.length;
    await expect(async () => rt.reset()).rejects.toMatchObject({
      code: 'runtime.estop_incomplete',
      detail: { roles: 'follower', disconnected: 'follower' },
    });
    expect(await rt.getState()).toBe('fault');
    // Như runtime: phát lại fault kèm lỗi mới để UI cập nhật cảnh báo.
    const st = events
      .slice(n)
      .find((e) => e.event === 'runtime.state' && e.payload.state === 'fault');
    const stErr = st?.event === 'runtime.state' ? st.payload.error : undefined;
    expect(stErr?.code).toBe('runtime.estop_incomplete');
    expect(stErr?.detail?.['disconnected']).toBe('follower');
    // Dừng khẩn lại cũng không vào estopped khi tay đã ngắt chưa xác nhận.
    const again = rt.estop();
    advance(200);
    await again;
    expect(await rt.getState()).toBe('fault');
    // Cắm lại tay (cổng mới, không lỗi): lượt tắt torque lúc connect xác nhận, reset về idle.
    const info = await rt.connect(fake('follower'));
    expect(info.torque).toBe(false);
    expect(await rt.getState()).toBe('fault');
    await rt.reset();
    expect(await rt.getState()).toBe('idle');
  });

  it('estop_incomplete: motors dạng vai.motor như runtime, không có disconnected khi tay còn kết nối', async () => {
    const { rt, events, advance } = await teleopRig();
    await rt.simFault({ role: 'follower', fault: 'disconnect' });
    const p = rt.estop();
    advance(200);
    await p;
    const err = events.findLast(
      (e) => e.event === 'runtime.error' && e.payload.code === 'runtime.estop_incomplete',
    );
    const detail = err?.event === 'runtime.error' ? err.payload.detail : undefined;
    expect(detail?.['motors']).toBe(
      'follower.shoulder_pan,follower.shoulder_lift,follower.elbow_flex,follower.wrist_flex,follower.wrist_roll,follower.gripper',
    );
    expect(detail).not.toHaveProperty('disconnected');
  });

  it('ngắt tay đã xác nhận tắt sau dừng khẩn: reset về idle bình thường', async () => {
    const { rt, advance } = await teleopRig();
    const p = rt.estop();
    advance(200);
    await p;
    expect(await rt.getState()).toBe('estopped');
    await rt.disconnect('follower');
    await rt.reset();
    expect(await rt.getState()).toBe('idle');
  });

  it('fault khi teleop mang holdMs, holdUntil; hết hạn thì báo holdExpired; dừng khẩn huỷ hạn giữ', async () => {
    const { rt, events, advance, now } = await teleopRig();
    const t0 = now();
    await rt.simFault({ role: 'follower', fault: 'overheat' });
    const st = events.findLast((e) => e.event === 'runtime.state');
    expect(st?.payload).toMatchObject({
      state: 'fault',
      error: {
        code: 'bus.overheat',
        detail: { holdMs: FAULT_HOLD_MS, holdUntil: t0 + FAULT_HOLD_MS },
      },
    });
    advance(FAULT_HOLD_MS + 200);
    const expired = events.filter(
      (e) => e.event === 'runtime.error' && e.payload.detail?.['holdExpired'] === true,
    );
    expect(expired).toHaveLength(1);

    const b = await teleopRig();
    await b.rt.simFault({ role: 'follower', fault: 'overheat' });
    const p = b.rt.estop();
    b.advance(FAULT_HOLD_MS + 200);
    await p;
    expect(
      b.events.some((e) => e.event === 'runtime.error' && e.payload.detail?.['holdExpired']),
    ).toBe(false);
  });

  it('ghi calibration khi torque đang bật: hal.torque_on, không ghi', async () => {
    const { rt } = rig();
    await rt.connect(fake('follower'));
    await rt.simPresetCalibration('follower');
    const before = await rt.readCalibration('follower');
    await rt.setTorque({ role: 'follower', on: true });
    await expect(async () =>
      rt.applyCalibration({ role: 'follower', calibration: before }),
    ).rejects.toMatchObject({ code: 'hal.torque_on' });
  });

  it('chẩn đoán báo quá nhiệt và thiếu servo bằng mã lỗi', async () => {
    const { rt } = rig();
    await rt.connect(fake('follower'));
    expect((await rt.diagnose('follower')).every((d) => d.level === 'ok')).toBe(true);
    await rt.simFault({ role: 'follower', fault: 'overheat' });
    const d = await rt.diagnose('follower');
    expect(d.find((x) => x.motor === 'elbow_flex')).toMatchObject({
      level: 'error',
      code: 'bus.overheat',
    });
    await rt.simFault({ role: 'follower', fault: 'motor_missing' });
    expect(
      (await rt.diagnose('follower')).find((x) => x.code === 'hal.motor_missing'),
    ).toBeDefined();
  });

  it('cổng thật bị từ chối với runtime.fake_only', async () => {
    const { rt } = rig();
    await expect(async () =>
      rt.connect({
        role: 'leader',
        type: 'so101_leader',
        buses: { main: { kind: 'webserial', portIndex: 0 } },
      }),
    ).rejects.toMatchObject({ code: 'runtime.fake_only' });
  });
});

describe('FakeRuntime: twin (PLAN 3.6 điểm 3)', () => {
  const last = (events: Ev[], role: 'leader' | 'follower') =>
    events
      .filter((e): e is Extract<Ev, { event: 'runtime.joints' }> => e.event === 'runtime.joints')
      .filter((e) => e.payload.role === role)
      .at(-1)?.payload.values;

  it('twinSetJoints đặt leader, follower bám qua teleop; khớp không có trong lệnh giữ nguyên', async () => {
    const r = await teleopRig();
    await r.rt.twinSetJoints({ role: 'leader', joints: { shoulder_pan: Math.PI / 4 } });
    r.advance(1000);
    expect(last(r.events, 'leader')?.['shoulder_pan.pos']).toBeCloseTo(45, 6);
    expect(last(r.events, 'follower')?.['shoulder_pan.pos']).toBeCloseTo(45, 1);
    const lift = last(r.events, 'leader')?.['shoulder_lift.pos'];
    r.advance(500);
    expect(last(r.events, 'leader')?.['shoulder_lift.pos']).toBe(lift);
  });

  it('twinPlay chạy clip; dừng khẩn dừng clip', async () => {
    const r = await teleopRig();
    await r.rt.twinPlay({ role: 'leader', clip: { kind: 'hold' } });
    r.advance(100);
    const a = last(r.events, 'leader');
    expect(a).toBeDefined();
    r.advance(300);
    expect(last(r.events, 'leader')).toEqual(a);
    await r.rt.twinPlay({ role: 'leader', clip: { kind: 'trajectory', seed: 1 } });
    r.advance(300);
    expect(last(r.events, 'leader')).not.toEqual(a);
    const p = r.rt.estop();
    r.advance(200);
    await p;
    const b = last(r.events, 'leader');
    r.advance(500);
    expect(last(r.events, 'leader')).toEqual(b);
  });

  it('tay chưa kết nối hoặc góc không hữu hạn: runtime.invalid_argument', async () => {
    const r = rig();
    await expect(
      r.rt.twinSetJoints({ role: 'leader', joints: { shoulder_pan: 0 } }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await r.rt.connect(fake('leader'));
    await expect(
      r.rt.twinSetJoints({ role: 'leader', joints: { shoulder_pan: Number.NaN } }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });
});
