// SPDX-License-Identifier: Apache-2.0
// WP-203: plugin SO-101 trên digital twin (VirtualArm) qua đúng đường HAL thật (FakeSerialTransport → StsBus →
// FeetechArmDevice). T1.7 trên VirtualArm: calibrate bằng tay ảo quét khớp ra đúng calibration của tay, kịch
// bản LeRobot ra đúng file Python, huỷ trả thanh ghi về bản chụp, diagnose đúng mã. Teleop 10 phút trên twin
// (vòng tối giản ở mức HAL; vòng thật kèm lớp an toàn là của runtime) cho dữ liệu khớp hợp lệ.
import {
  ManualClock,
  VirtualArm,
  centerPose,
  scenarioDriver,
  applyPose,
  type CalibrationScenario,
  type VirtualArmOptions,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import expected from '../../../tools/compat/bus/fixtures/calib-lerobot.json';
import scenarioJson from '../../../tools/compat/bus/fixtures/calib-scenario.json';
import type { ArmDevice, ArmPlugin, LeRobotCalibration } from '@faibotic/contracts';
import { createSo101Plugin, SO101_JOINTS as SO101_MOTORS } from '../src/index.ts';

const DEG = 180 / Math.PI;

async function connect(arm: VirtualArm) {
  const t = new FakeSerialTransport(arm.bus);
  await t.open({ baudRate: 1_000_000 });
  const plugin = createSo101Plugin(arm.role, {
    clock: { now: () => arm.clock.now(), sleep: (ms) => arm.clock.sleep(ms) },
  });
  const dev = await plugin.connect({ transports: { main: t } });
  return { plugin, dev };
}

function regs(arm: VirtualArm) {
  return arm.bus.servos.map((s) => [
    s.get('Homing_Offset'),
    s.getRaw('Min_Position_Limit'),
    s.getRaw('Max_Position_Limit'),
  ]);
}

const byName = (q: readonly number[]) => Object.fromEntries(SO101_MOTORS.map((m, i) => [m, q[i]!]));

/** Calibrate như người dùng trên Studio: đặt tay ở giữa, rồi quét từng khớp; dừng ghi khi quét xong. */
async function calibrateBySweep(
  plugin: ArmPlugin,
  dev: ArmDevice,
  arm: VirtualArm,
  stopAt?: () => boolean,
): Promise<LeRobotCalibration> {
  const proc = plugin.calibration;
  await proc.runStep(dev, 'prepare');
  arm.setJoints(byName(centerPose()));
  await proc.runStep(dev, 'center');
  arm.play({ kind: 'sweep', msPerJoint: 1500 });
  await proc.runStep(dev, 'range', {
    onRange: () => {
      if (arm.currentMotion.done || stopAt?.()) void proc.stopRecording(dev);
    },
  });
  return proc.finish(dev);
}

describe('T1.7 trên VirtualArm', () => {
  for (const role of ['follower', 'leader'] as const) {
    it(`twin.calibrate.${role}: tay xuất xưởng chưa calibrate; quét khớp ra đúng calibration của tay; độ ≈ góc mô hình`, async () => {
      const arm = new VirtualArm({ role, seed: 11, pose: [0.3, -1, 1.2, 0.4, -1, 0.2] });
      const { plugin, dev } = await connect(arm);
      const before = await dev.readCalibration();
      expect(plugin.calibration.validate(before).map((d) => d.code)).toContain(
        'hal.not_calibrated',
      );
      await expect(dev.readState()).rejects.toMatchObject({ code: 'hal.not_calibrated' });

      const cal = await calibrateBySweep(plugin, dev, arm);
      expect(cal).toEqual(arm.calibration());
      expect(plugin.calibration.validate(cal)).toEqual([]);
      // EEPROM đã lưu (calibrate tắt torque → Lock = 0): tắt nguồn bật lại vẫn còn
      arm.bus.powerCycle();
      expect(regs(arm)).toEqual(
        Object.values(cal).map((c) => [c.homing_offset, c.range_min, c.range_max]),
      );

      arm.setJoints({ shoulder_pan: 0.5, elbow_flex: -0.8, gripper: 1.0 });
      const st = await dev.readState();
      const q = arm.joints();
      SO101_MOTORS.forEach((m, i) => {
        if (m === 'gripper') return;
        expect(Math.abs(st[`${m}.pos`]! - q[i]! * DEG)).toBeLessThan(0.2);
      });
      expect(st['gripper.pos']).toBeGreaterThan(0);
      expect(st['gripper.pos']).toBeLessThan(100);
      await dev.disconnect();
    });
  }

  it('twin.calibrate.scenario: kịch bản LeRobot (calib-scenario.json) trên VirtualArm ra đúng file Python', async () => {
    const scenario = scenarioJson as unknown as CalibrationScenario;
    const driver = scenarioDriver(scenario);
    const arm = new VirtualArm({
      role: 'follower',
      zero: [2048, 2048, 2048, 2048, 2048, 2048],
      stops: false,
      onRequest: driver.onRequest,
    });
    applyPose(arm.bus, scenario.start);
    const { plugin, dev } = await connect(arm);
    const proc = plugin.calibration;
    await proc.runStep(dev, 'prepare');
    await proc.runStep(dev, 'center');
    await proc.runStep(dev, 'range', {
      onRange: () => {
        if (driver.reads() >= scenario.path.length + 1) void proc.stopRecording(dev);
      },
    });
    expect(await proc.finish(dev)).toEqual(expected);
  });

  it('twin.calibrate.cancel: huỷ giữa lúc quét thì thanh ghi về bản chụp (tay đã calibrate sẵn)', async () => {
    const arm = new VirtualArm({ role: 'follower', calibration: 'twin', seed: 5 });
    const snap = regs(arm);
    const { plugin, dev } = await connect(arm);
    const proc = plugin.calibration;
    await proc.runStep(dev, 'prepare');
    await proc.runStep(dev, 'center');
    arm.play({ kind: 'sweep', msPerJoint: 1500 });
    let n = 0;
    await proc.runStep(dev, 'range', {
      onRange: () => {
        if (++n === 40) void proc.cancel(dev);
      },
    });
    await proc.cancel(dev);
    expect(regs(arm)).toEqual(snap);
    expect(await dev.readCalibration()).toEqual(arm.calibration());
  });

  it('twin.diagnose: điện áp thấp, quá nhiệt, kẹt, rút USB trên tay ảo ra đúng mã', async () => {
    const arm = new VirtualArm({ role: 'leader', calibration: 'twin' });
    const { dev } = await connect(arm);
    expect((await dev.diagnose()).every((d) => d.level === 'ok')).toBe(true);
    arm.bus.setCondition(2, 'low_voltage');
    arm.bus.setCondition(4, 'overheat');
    arm.bus.setCondition(6, 'stall');
    const d = await dev.diagnose();
    expect(d.map((x) => x.code)).toEqual([
      null,
      'bus.low_voltage',
      null,
      'bus.overheat',
      null,
      'bus.stall',
    ]);
    arm.bus.unplug();
    expect(await dev.diagnose()).toEqual([
      { motor: null, level: 'error', code: 'bus.disconnected' },
    ]);
  });
});

describe('WP-203 teleop trên twin', () => {
  it('twin.teleop_10min: leader chạy quỹ đạo có seed, follower bám theo qua HAL; 18.000 tick dữ liệu hợp lệ', async () => {
    const clock = new ManualClock();
    const opts = (role: 'leader' | 'follower'): VirtualArmOptions => ({
      role,
      clock,
      seed: 21,
      calibration: 'twin',
    });
    const leaderArm = new VirtualArm(opts('leader'));
    const followerArm = new VirtualArm(opts('follower'));
    const L = await connect(leaderArm);
    const F = await connect(followerArm);
    // servo đã calibrate: file trùng servo → useCalibration, không ghi EEPROM
    await L.dev.useCalibration(leaderArm.calibration());
    await F.dev.useCalibration(followerArm.calibration());
    await L.dev.configure();
    await F.dev.configure();
    leaderArm.play({ kind: 'trajectory', seed: 4 });

    const P = 1000 / 30;
    const TICKS = 10 * 60 * 30;
    const t0 = clock.now();
    const errs: number[] = [];
    let invalid = 0;
    let late = 0;
    for (let k = 0; k < TICKS; k++) {
      const at = t0 + k * P;
      if (clock.now() < at) clock.advance(at - clock.now());
      else if (clock.now() > at + P) late++;
      const lead = await L.dev.readState();
      const fol = await F.dev.readState();
      for (const v of [...Object.values(lead), ...Object.values(fol)]) {
        if (!Number.isFinite(v)) invalid++;
      }
      // ghép đồng nhất leader → follower (JointMap 1:1 của SO-101), kẹp gripper 0–100
      const action: Record<string, number> = {};
      for (const [key, v] of Object.entries(lead)) {
        action[key] = key === 'gripper.pos' ? Math.min(100, Math.max(0, v)) : v;
      }
      await F.dev.sendAction(action);
      if (k > 60) {
        for (const m of SO101_MOTORS) {
          if (m !== 'gripper') errs.push(Math.abs(lead[`${m}.pos`]! - fol[`${m}.pos`]!));
        }
      }
    }
    expect(clock.now() - t0).toBeGreaterThanOrEqual((TICKS - 1) * P);
    expect(invalid).toBe(0);
    expect(late).toBe(0);
    errs.sort((a, b) => a - b);
    const p95 = errs[Math.floor(errs.length * 0.95)]!;
    // follower trễ một tick cộng hằng số thời gian servo (τ 60 ms, ước lượng): bám trong vài độ
    expect(p95).toBeLessThan(8);
    // twin follower ở gần tư thế leader (radian của mô hình)
    leaderArm.stop();
    for (let k = 0; k < 60; k++) {
      clock.advance(P);
      await F.dev.sendAction(await L.dev.readState());
    }
    const ql = leaderArm.joints();
    const qf = followerArm.joints();
    ql.forEach((v, i) => expect(Math.abs(v - qf[i]!) * DEG).toBeLessThan(1));
  }, 120_000);
});
