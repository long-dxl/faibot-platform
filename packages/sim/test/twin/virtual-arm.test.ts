// SPDX-License-Identifier: Apache-2.0
// WP-203 (phần sim): VirtualArm nối servo ảo với mô hình kinematics; bus ảo tôn trọng Lock (WP-108);
// chế độ `timing: 'instant'` và giới hạn nhật ký dây cho twin chạy lâu trong worker.
import { JOINTS, SO101_MOTORS } from '@faibotic/kinematics';
import { describe, expect, it } from 'vitest';
import {
  INST,
  JOINT_LIMITS,
  ManualClock,
  PacketParser,
  STEPS_PER_RAD,
  VirtualArm,
  VirtualRig,
  VirtualStsBus,
  buildPacket,
  centerPose,
  compileMotion,
  twinCalibration,
} from '../../src/index.ts';

const LOCK = 55;
const MIN_LIMIT = 9;

function writeAck(bus: VirtualStsBus, id: number, params: number[]) {
  bus.hostWrite(buildPacket(id, INST.WRITE, params));
}

describe('vbus Lock (EEPROM lưu khi Lock = 0)', () => {
  it('vbus.lock: ghi EEPROM khi Lock = 1 có hiệu lực ngay nhưng mất sau powerCycle; Lock = 0 thì giữ', async () => {
    const bus = new VirtualStsBus();
    const s = bus.servo(1)!;
    expect(s.getRaw('Lock')).toBe(1);
    writeAck(bus, 1, [MIN_LIMIT, 0x10, 0x00]); // Min_Position_Limit = 16, Lock = 1
    expect(s.getRaw('Min_Position_Limit')).toBe(16);
    bus.powerCycle();
    expect(s.getRaw('Min_Position_Limit')).toBe(0);
    writeAck(bus, 1, [LOCK, 0]);
    writeAck(bus, 1, [MIN_LIMIT, 0x20, 0x00]);
    writeAck(bus, 1, [LOCK, 1]);
    bus.powerCycle();
    expect(s.getRaw('Min_Position_Limit')).toBe(32);
    expect(s.getRaw('Lock')).toBe(1);
    expect(s.getRaw('Torque_Enable')).toBe(0);
    expect(s.get('Goal_Position')).toBe(s.get('Present_Position'));
    await bus.clock.sleep(5);
    // SRAM (Acceleration) không vào bản lưu
    writeAck(bus, 2, [41, 254]);
    bus.powerCycle();
    expect(bus.servo(2)!.getRaw('Acceleration')).toBe(0);
  });

  it('vbus.instant: gói trả lời sẵn sàng ngay, đúng byte như chế độ wire', () => {
    const a = new VirtualStsBus({ timing: 'instant' });
    const b = new VirtualStsBus();
    const req = buildPacket(0xfe, INST.SYNC_READ, [56, 2, 1, 2, 3, 4, 5, 6]);
    a.hostWrite(req);
    b.hostWrite(req);
    const got = a.hostRead(4096);
    expect(got.length).toBe(6 * 8);
    expect(b.hostRead(4096).length).toBe(0); // chưa tới giờ
    void b.clock.sleep(10);
    expect([...b.hostRead(4096)]).toEqual([...got]);
  });

  it('vbus.wire_limit: nhật ký dây giữ trong giới hạn', () => {
    const bus = new VirtualStsBus({ wireLimit: 10, timing: 'instant' });
    for (let i = 0; i < 100; i++) {
      bus.hostWrite(buildPacket(1, INST.PING));
      bus.hostRead(64);
    }
    expect(bus.wire.length).toBeLessThanOrEqual(20);
    expect(bus.wire.length).toBeGreaterThanOrEqual(10);
  });
});

describe('VirtualArm', () => {
  it('twin.pose: tư thế đầu là tư thế giữa; vị trí cơ học = zero + q·4096/2π; FK có đủ body', () => {
    const arm = new VirtualArm({ role: 'leader', seed: 3 });
    const q = arm.joints();
    centerPose().forEach((c, i) => expect(q[i]).toBeCloseTo(c, 9));
    arm.bus.servos.forEach((s, i) => {
      expect(s.actualPosition).toBeCloseTo(arm.zero[i]! + q[i]! * STEPS_PER_RAD, 9);
    });
    expect(arm.bodies().length).toBeGreaterThan(SO101_MOTORS.length);
    // hai tay của cùng seed có độ lệch lắp ráp khác nhau, trong ±150 bước
    const f = new VirtualArm({ role: 'follower', seed: 3 });
    expect(f.zero).not.toEqual(arm.zero);
    for (const z of [...arm.zero, ...f.zero]) expect(Math.abs(z - 2048)).toBeLessThanOrEqual(150);
  });

  it('twin.set_joints: kẹp theo biên khớp; khớp đang bật torque không nhúc nhích khi bị kéo', () => {
    const arm = new VirtualArm({ role: 'follower' });
    arm.setJoints({ shoulder_pan: 10, elbow_flex: -0.5 });
    const q = arm.jointsByName();
    expect(q['shoulder_pan']).toBeCloseTo(JOINTS[0]!.hi!, 9);
    expect(q['elbow_flex']).toBeCloseTo(-0.5, 9);
    arm.bus.servo(3)!.set('Torque_Enable', 1);
    arm.setJoints({ elbow_flex: 0.7 });
    expect(arm.jointsByName()['elbow_flex']).toBeCloseTo(-0.5, 3);
  });

  it('twin.trajectory: tất định theo seed, mượt, trong biên khớp, bắt đầu từ tư thế hiện tại', () => {
    const from = centerPose();
    const m1 = compileMotion({ kind: 'trajectory', seed: 7 }, from);
    const m2 = compileMotion({ kind: 'trajectory', seed: 7 }, from);
    const m3 = compileMotion({ kind: 'trajectory', seed: 8 }, from);
    expect(m1.at(0)).toEqual(from);
    let maxStep = 0;
    let prev = m1.at(0);
    for (let t = 33; t < 120_000; t += 33) {
      const q = m1.at(t);
      expect(q).toEqual(m2.at(t));
      q.forEach((v, i) => {
        expect(v).toBeGreaterThanOrEqual(JOINT_LIMITS[i]!.lo);
        expect(v).toBeLessThanOrEqual(JOINT_LIMITS[i]!.hi);
        maxStep = Math.max(maxStep, Math.abs(v - prev[i]!));
      });
      prev = q;
    }
    expect(m3.at(5000)).not.toEqual(m1.at(5000));
    // tốc độ khớp ≤ 3 rad/s (33 ms một mẫu)
    expect(maxStep).toBeLessThan(0.1);
  });

  it('twin.sweep: quét chạm đủ hai biên của mọi khớp rồi dừng ở tư thế giữa', () => {
    const arm = new VirtualArm({ role: 'leader', clock: new ManualClock() });
    arm.play({ kind: 'sweep', msPerJoint: 1000 });
    const seenLo = JOINT_LIMITS.map(() => Infinity);
    const seenHi = JOINT_LIMITS.map(() => -Infinity);
    const clock = arm.clock as ManualClock;
    while (!arm.currentMotion.done) {
      clock.advance(20);
      arm.joints().forEach((v, i) => {
        seenLo[i] = Math.min(seenLo[i]!, v);
        seenHi[i] = Math.max(seenHi[i]!, v);
      });
    }
    JOINT_LIMITS.forEach((j, i) => {
      expect(seenLo[i]).toBeCloseTo(j.lo, 9);
      expect(seenHi[i]).toBeCloseTo(j.hi, 9);
    });
    centerPose().forEach((c, i) => expect(arm.joints()[i]).toBeCloseTo(c, 9));
  });

  it('twin.bus_motion: chuyển động áp vào servo theo thời điểm của gói lệnh (đọc qua dây)', () => {
    const arm = new VirtualArm({ role: 'leader', bus: { timing: 'instant' } });
    arm.play({ kind: 'trajectory', seed: 2 });
    (arm.clock as ManualClock).advance(3000);
    arm.bus.hostWrite(buildPacket(0xfe, INST.SYNC_READ, [56, 2, 1, 2, 3, 4, 5, 6]));
    const got = new PacketParser().push(arm.bus.hostRead(4096));
    const want = compileMotion({ kind: 'trajectory', seed: 2 }, centerPose()).at(3000);
    got.forEach((p, i) => {
      const raw = p.params[0]! | (p.params[1]! << 8);
      expect(raw).toBe(Math.round(arm.zero[i]! + want[i]! * STEPS_PER_RAD) % 4096);
    });
  });

  it('twin.calibration: calibration "twin" nằm trong EEPROM đã lưu, đúng twinCalibration(zero)', () => {
    const arm = new VirtualArm({ role: 'follower', calibration: 'twin', seed: 4 });
    const cal = twinCalibration(arm.zero);
    expect(arm.calibration()).toEqual(cal);
    arm.bus.powerCycle();
    for (const [name, m] of Object.entries(cal)) {
      const s = arm.bus.servo(m.id)!;
      expect(
        [s.get('Homing_Offset'), s.getRaw('Min_Position_Limit'), s.getRaw('Max_Position_Limit')],
        name,
      ).toEqual([m.homing_offset, m.range_min, m.range_max]);
      expect(m.range_min).toBeLessThan(m.range_max);
      expect(Math.abs(m.homing_offset)).toBeLessThanOrEqual(2047);
    }
    // tư thế giữa đọc ra 2047 (set_half_turn_homings)
    for (const s of arm.bus.servos) expect(s.getRaw('Present_Position')).toBe(2047);
  });

  it('twin.rig: một bộ hai tay chung đồng hồ, giữ nguyên tay qua các lần lấy', () => {
    const rig = new VirtualRig({ seed: 9 });
    const l = rig.arm('leader');
    expect(rig.arm('leader')).toBe(l);
    expect(rig.arm('follower').clock).toBe(l.clock);
    expect(rig.created.length).toBe(2);
  });
});
