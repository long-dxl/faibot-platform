// SPDX-License-Identifier: Apache-2.0
// Faibot M1 v0.5 trên runtime giả (PLAN 3.15 mục E, TM.12 phần bản giả): mô tả 15 khớp / 18 servo trên ba bus,
// calibrate định dạng riêng, teleop bảng ghép một phần (khớp ngoài bảng và lift giữ yên), không có lệch cặp, dừng
// khẩn đủ 18 servo, khoá Ghi/Chạy.
import type { ArmRole } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { estopIncompleteInfo } from './estop-report.ts';
import { FakeRuntime } from './fake-runtime.ts';
import { M1_MAPS } from './joint-map.ts';
import { servoNames, servoRows } from './robots.ts';
import type { ControlEvents } from './session.ts';

type Ev = { event: keyof ControlEvents; payload: unknown };

function rig() {
  let t = 1_000_000;
  const fns: (() => void)[] = [];
  const events: Ev[] = [];
  const rt = new FakeRuntime((event, payload) => events.push({ event, payload }), {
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
  const last = (role: ArmRole): Record<string, number> => {
    const e = events.filter(
      (x) => x.event === 'runtime.joints' && (x.payload as { role: string }).role === role,
    );
    return (e.at(-1)!.payload as { values: Record<string, number> }).values;
  };
  return { rt, events, advance, last };
}

const conn = (role: ArmRole, type: string) => ({
  role,
  type,
  buses: { main: { kind: 'fake' as const } },
});

async function m1Rig() {
  const r = rig();
  await r.rt.connect(conn('leader', 'so101_leader'));
  await r.rt.connect(conn('follower', 'faibot_m1'));
  await r.rt.simPresetCalibration('leader');
  await r.rt.simPresetCalibration('follower');
  return r;
}

describe('Faibot M1 giả: mô tả tay', () => {
  it('15 khớp, 18 servo không trùng ID, mỗi khớp một servo (yaw cổ tay ID 21/22), lift khoá, 3 bánh xe là servo phụ', async () => {
    const { rt } = rig();
    await rt.connect(conn('follower', 'faibot_m1'));
    const d = (await rt.describeArm('follower'))!;
    expect(d.type).toBe('faibot_m1');
    expect(d.joints).toHaveLength(15);
    expect(d.capabilities.buses).toEqual(['left', 'right', 'base']);
    const rows = servoRows(d);
    expect(rows).toHaveLength(18);
    expect(new Set(rows.map((r) => r.motorId)).size).toBe(18);
    expect(rows.filter((r) => r.kind === 'pair')).toEqual([]);
    expect(rows.filter((r) => r.servo.endsWith('_wrist_yaw')).map((r) => r.motorId)).toEqual([
      21, 22,
    ]);
    expect(d.auxServos.map((s) => [s.name, s.motorId])).toEqual([
      ['wheel_0', 13],
      ['wheel_1', 14],
      ['wheel_2', 15],
    ]);
    expect(d.joints.filter((j) => j.locked).map((j) => j.name)).toEqual(['lift']);
    expect(d.capabilities.calibrationFormat).toBe('faibot-m1-calibration/1');
    // Kiểm 18, đo 14 (12 zero + 2 kẹp); lift và 3 bánh không đo.
    expect(rows.filter((r) => r.measured)).toHaveLength(14);
    expect(await rt.describeArm('leader')).toBeNull();
  });

  it('M1 chỉ nối ở vai follower; SO-101 mô tả 6 khớp không servo phụ', async () => {
    const { rt } = rig();
    await expect(async () => rt.connect(conn('leader', 'faibot_m1'))).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
    });
    await rt.connect(conn('leader', 'so101_leader'));
    const d = (await rt.describeArm('leader'))!;
    expect(servoNames(d)).toHaveLength(6);
    expect(d.capabilities.calibrationFormat).toBeUndefined();
  });

  it('chẩn đoán đủ 18 servo; lỗi giả rơi vào vai trái', async () => {
    const { rt } = rig();
    await rt.connect(conn('follower', 'faibot_m1'));
    expect(await rt.diagnose('follower')).toHaveLength(18);
    await rt.simFault({ role: 'follower', fault: 'overheat' });
    const hot = (await rt.diagnose('follower')).filter((d) => d.level !== 'ok');
    expect(hot.map((d) => [d.motor, d.code])).toEqual([['left_shoulder', 'bus.overheat']]);
  });
});

describe('Faibot M1 giả: calibrate định dạng riêng', () => {
  it('3 bước → DeviceCalibrationDoc, không qua file LeRobot', async () => {
    const { rt, advance } = rig();
    await rt.connect(conn('follower', 'faibot_m1'));
    const steps = await rt.listCalibrationSteps('follower');
    expect(steps.map((s) => s.id)).toEqual(['prepare', 'zero', 'gripper_range']);
    await rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'zero' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'gripper_range' });
    advance(4000);
    await rt.stopCalibrationRange('follower');
    await expect(async () => rt.finishCalibration('follower')).rejects.toMatchObject({
      code: 'runtime.invalid_argument',
      detail: { field: 'calibration' },
    });
    const doc = await rt.finishDeviceCalibration('follower');
    expect(doc.format).toBe('faibot-m1-calibration/1');
    expect(doc.robotType).toBe('faibot_m1');
    expect(Object.keys(doc.servos)).toHaveLength(15);
    expect(doc.servos['left_shoulder_b']).toBeUndefined();
    expect(doc.servos['left_wrist_yaw']!['sign']).toBe(1);
    expect(doc.servos['left_shoulder']!['sign']).toBe(1);
    expect(doc.servos['left_gripper']!['open']).toBeGreaterThan(
      doc.servos['left_gripper']!['closed']!,
    );
    expect(doc.servos['lift']).toEqual({ zero: 0, countsPerM: 43460, offsetM: 0 });
    for (const w of ['wheel_0', 'wheel_1', 'wheel_2']) expect(doc.servos[w]).toBeUndefined();
    expect((await rt.getArm('follower'))?.calibrated).toBe(true);
    expect(await rt.getDeviceCalibration('follower')).toEqual(doc);
    expect(structuredClone(doc)).toEqual(doc);
  });

  it('servo lệch tư thế chuẩn quá 15°: zero bị từ chối, phiên còn', async () => {
    const { rt } = rig();
    await rt.connect(conn('follower', 'faibot_m1'));
    await rt.simFault({ role: 'follower', fault: 'stuck_joint' });
    await rt.runCalibrationStep({ role: 'follower', stepId: 'prepare' });
    await expect(async () =>
      rt.runCalibrationStep({ role: 'follower', stepId: 'zero' }),
    ).rejects.toMatchObject({ code: 'hal.calibration_invalid', detail: { motor: 'left_elbow' } });
    expect(await rt.getState()).toBe('calibrate');
  });

  it('useDeviceCalibration: sai định dạng là invalid_argument, bản cũ giữ; LeRobot gọi nhầm loại bị từ chối', async () => {
    const { rt } = rig();
    await rt.connect(conn('follower', 'faibot_m1'));
    await rt.simPresetCalibration('follower');
    const good = (await rt.getDeviceCalibration('follower'))!;
    await expect(async () =>
      rt.useDeviceCalibration({ role: 'follower', calibration: { ...good, format: 'x/1' } }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument', detail: { field: 'calibration' } });
    expect(await rt.getDeviceCalibration('follower')).toEqual(good);
    await expect(async () =>
      rt.useCalibration({ role: 'follower', calibration: {} }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
    await rt.connect(conn('leader', 'so101_leader'));
    await expect(async () =>
      rt.useDeviceCalibration({ role: 'leader', calibration: good }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });
});

describe('Faibot M1 giả: teleop một leader SO-101', () => {
  it('tay trái: tay phải và lift giữ nguyên vị trí lúc vào phiên', async () => {
    const { rt, advance, last } = await m1Rig();
    advance(200);
    const before = last('follower');
    await rt.startTeleop({ map: M1_MAPS.left, fps: 30 });
    advance(2000);
    const after = last('follower');
    for (const k of Object.keys(before).filter((k) => k.startsWith('right_') || k === 'lift.pos'))
      expect(after[k], k).toBe(before[k]);
    expect(after['left_pan.pos']).not.toBe(before['left_pan.pos']);
  });

  it('tay phải: tay trái giữ yên', async () => {
    const { rt, advance, last } = await m1Rig();
    advance(200);
    const before = last('follower');
    await rt.startTeleop({ map: M1_MAPS.right, fps: 30 });
    advance(2000);
    const after = last('follower');
    expect(after['left_pan.pos']).toBe(before['left_pan.pos']);
    expect(after['right_pan.pos']).not.toBe(before['right_pan.pos']);
  });

  it('đối xứng: pan phải là ảnh gương pan trái, kẹp theo giới hạn mềm', async () => {
    const { rt, advance, last } = await m1Rig();
    await rt.startTeleop({ map: M1_MAPS.mirror, fps: 30 });
    advance(3000);
    const v = last('follower');
    expect(v['right_pan.pos']).toBeCloseTo(-v['left_pan.pos']!, 6);
    expect(v['right_elbow.pos']).toBeCloseTo(v['left_elbow.pos']!, 6);
    for (const [k, x] of Object.entries(v)) {
      if (k.endsWith('pan.pos')) expect(Math.abs(x), k).toBeLessThanOrEqual(70);
    }
    expect(v['lift.pos']).toBe(0);
  });

  it('bảng ghép M1 cho follower SO-101 bị từ chối (chiều ngược)', async () => {
    const r = rig();
    await r.rt.connect(conn('leader', 'so101_leader'));
    await r.rt.connect(conn('follower', 'so101_follower'));
    await r.rt.simPresetCalibration('leader');
    await r.rt.simPresetCalibration('follower');
    for (const map of Object.values(M1_MAPS)) {
      await expect(async () => r.rt.startTeleop({ map, fps: 30 })).rejects.toMatchObject({
        code: 'runtime.invalid_argument',
        detail: { field: 'map' },
      });
    }
    expect(await r.rt.getState()).toBe('idle');
    expect((await r.rt.getArm('follower'))?.torque).toBe(false);
  });

  it('bảng ghép SO-101 cho follower M1 bị từ chối', async () => {
    const { rt } = await m1Rig();
    await expect(async () =>
      rt.startTeleop({
        map: { leaderType: 'so101_leader', followerType: 'so101_follower', rules: [] },
        fps: 30,
      }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });
});

describe('Faibot M1 giả: không có lệch cặp (v0.5 mỗi khớp một servo)', () => {
  it('lệch cặp và lỗi theo loại thiết bị khác bị từ chối (invalid_argument, field fault), teleop chạy tiếp', async () => {
    const { rt } = await m1Rig();
    await rt.startTeleop({ map: M1_MAPS.left, fps: 30 });
    for (const fault of [
      'pair_mismatch',
      'servo_overload',
      'wheel_torque_on',
      'outside_soft_limits',
    ] as const) {
      await expect(async () => rt.simFault({ role: 'follower', fault })).rejects.toMatchObject({
        code: 'runtime.invalid_argument',
        detail: { field: 'fault' },
      });
    }
    expect(await rt.getState()).toBe('teleop');
  });

  it('lệch cặp cũng bị từ chối ở SO-101', async () => {
    const { rt } = rig();
    await rt.connect(conn('leader', 'so101_leader'));
    await expect(async () =>
      rt.simFault({ role: 'leader', fault: 'pair_mismatch' }),
    ).rejects.toMatchObject({ code: 'runtime.invalid_argument' });
  });
});

describe('Faibot M1 giả: dừng khẩn', () => {
  it('đã xác nhận: estopped, torque tắt', async () => {
    const { rt, advance } = await m1Rig();
    await rt.startTeleop({ map: M1_MAPS.mirror, fps: 30 });
    void rt.estop();
    advance(300);
    expect(await rt.getState()).toBe('estopped');
    expect((await rt.getArm('follower'))?.torque).toBe(false);
  });

  it('chưa trọn: báo cáo liệt kê đủ 18 servo của M1, gồm 3 bánh xe', async () => {
    const { rt, advance, events } = await m1Rig();
    await rt.startTeleop({ map: M1_MAPS.left, fps: 30 });
    await rt.simFault({ role: 'follower', fault: 'disconnect' });
    void rt.estop();
    advance(300);
    const err = events
      .filter((e) => e.event === 'runtime.error')
      .map((e) => e.payload as { code: string; detail: Record<string, string> })
      .find((e) => e.code === 'runtime.estop_incomplete')!;
    const info = estopIncompleteInfo(err);
    const f = info.arms.find((a) => a.role === 'follower')!;
    expect(f.motors).toHaveLength(18);
    expect(f.motors).toEqual(expect.arrayContaining(['wheel_0', 'wheel_1', 'wheel_2', 'lift']));
  });
});

describe('Faibot M1 giả: Ghi mở (lane m1-record), Chạy khoá', () => {
  it('openDataset với follower M1 mở được như runtime thật (không còn field followerType)', async () => {
    const { rt } = await m1Rig();
    const st = await rt.openDataset({ repoId: 'a/b', fps: 30, cameras: [] });
    expect(st.phase).toBe('ready');
  });
});
