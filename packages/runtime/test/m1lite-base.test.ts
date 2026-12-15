// SPDX-License-Identifier: Apache-2.0
// Đế M1 bản gọn chạy thật trên robot ảo qua đường control.worker ↔ runtime ↔ plugin `faibot_m1_lite` ↔ StsBus ↔ hai bus
// ảo (`VirtualM1Lite`), đồng hồ ảo; lệnh đế chỉ đi qua `setMotionCommand` (không ghi thẳng Goal_Velocity):
// - động học dùng chung: `motion/omni.ts` của runtime là chính bản của `@faibotic/hal`;
// - ML.6 qua runtime: lệnh hằng (tịnh tiến, quay) → tư thế đế của robot ảo đúng;
// - watchdog nguồn 250 ms, dừng phiên, dừng khẩn, bánh kẹt (fault `bus.stall`) → Goal_Velocity 3 bánh về 0;
// - cấu hình mặc định (không khai `base`): không gói nào tới bánh ngoài gói tắt torque và đọc Torque_Enable.
import type { JointMap, MotionCommand, RuntimeEvents } from '@faibotic/contracts';
import * as hal from '@faibotic/hal';
import { M1_LITE_SIM_BASE, type VbusRequest, type VirtualM1Lite } from '@faibotic/sim';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/index.ts';
import * as omni from '../src/motion/omni.ts';
import { BasicRig, createControlRuntime } from '../src/worker/index.ts';

const LITE = 'faibot_m1_lite';
const WHEELS = M1_LITE_SIM_BASE.wheels.map((w) => w.servo);
const MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: LITE,
  rules: [],
  motion: ['x', 'y', 'theta', 'lift_axis'],
};

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

async function setup(test = true) {
  const clock = new VirtualClock();
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
    m1Lite: { follower: { liftHeightMm: 30 } },
  });
  const events: Log = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const rt = createControlRuntime({
    clock,
    rig,
    m1LiteTestConfig: test,
    emit: (e, payload) =>
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
  });
  let seq = 0;
  const send = (c: Partial<MotionCommand>) =>
    clock.drive(
      rt.setMotionCommand({
        source: 'keyboard',
        seq: seq++,
        t: clock.timeOrigin + clock.now(),
        ttlMs: 250,
        deadman: true,
        ...c,
      }),
    );
  await clock.drive(
    rt.connect({
      role: 'follower',
      type: LITE,
      buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
    }),
  );
  await clock.drive(rt.simPresetCalibration('follower'));
  const lite: VirtualM1Lite = rig.m1Lite('follower');
  const goals = () => WHEELS.map((w) => lite.servo(w).get('Goal_Velocity'));
  /** Giữ phím: gửi lại mỗi 50 ms trong `ms`. */
  const hold = async (base: NonNullable<MotionCommand['base']>, ms: number) => {
    for (let t = 0; t < ms; t += 50) {
      await send({ base });
      await clock.runFor(50);
    }
  };
  const codes = () => events['runtime.error'].map((e) => e.payload.code);
  return { clock, rig, rt, lite, events, send, goals, hold, codes };
}
type S = Awaited<ReturnType<typeof setup>>;

/** Về gốc lift (đế khoá tới khi lift có gốc), vào teleop. */
async function teleop(s: S): Promise<void> {
  await s.clock.drive(s.rt.homeLift());
  await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
}

describe('m1lite.base.rt: đế qua runtime trên VirtualM1Lite', () => {
  it('m1lite.base.rt.shared: động học của runtime (motion/omni.ts) là đúng bản của plugin (@faibotic/hal)', () => {
    expect(omni.bodyToWheelRaw).toBe(hal.bodyToWheelRaw);
    expect(omni.wheelRawToBody).toBe(hal.wheelRawToBody);
    expect(omni.wheelSaturationScale).toBe(hal.wheelSaturationScale);
    expect(omni.bodyToWheelDegps).toBe(hal.bodyToWheelDegps);
  });

  it('ML.6.rt.linear: giữ lệnh tiến 0,1 m/s 3 s qua setMotionCommand → đế đi ≈ 0,29 m thẳng; nhả thì dừng', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0.1, y: 0, theta: 0 }, 3000);
    const mid = s.lite.basePose();
    // tăng tốc 0,5 m/s² (trần của cấu hình test): mất ≈ 0,1 m·s so với chạy đều 3 s
    expect(mid.x).toBeGreaterThan(0.27);
    expect(mid.x).toBeLessThan(0.3);
    expect(Math.abs(mid.y)).toBeLessThan(0.002);
    expect(Math.abs(mid.thetaDeg)).toBeLessThan(0.5);
    await s.send({ deadman: false });
    await s.clock.runFor(1000);
    expect(s.goals()).toEqual([0, 0, 0]);
    const end = s.lite.basePose();
    await s.clock.runFor(500);
    expect(s.lite.basePose()).toEqual(end);
    // phanh 0,5 m/s² từ 0,1 m/s: thêm ≈ 1 cm
    expect(end.x - mid.x).toBeLessThan(0.02);
    expect(s.codes()).toEqual([]);
  });

  it('ML.6.rt.rotate: giữ lệnh quay 30 độ/s 3 s → đế quay ≈ 85–90 độ tại chỗ', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0, y: 0, theta: 30 }, 3000);
    const p = s.lite.basePose();
    expect(p.thetaDeg).toBeGreaterThan(83);
    expect(p.thetaDeg).toBeLessThan(90);
    expect(Math.hypot(p.x, p.y)).toBeLessThan(0.003);
    // số đọc follower (động học ngược) theo đúng vận tốc thân
    const last = s.events['runtime.joints'].filter((e) => e.payload.role === 'follower').at(-1)!;
    expect(last.payload.values['theta.vel']).toBeCloseTo(30, 0);
  });

  it('ML.7.rt.watchdog: ngừng gửi lệnh (mất keyup) → sau 250 ms đế về 0 qua dốc phanh, 3 bánh Goal_Velocity 0, hal.base_watchdog', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0.1, y: 0, theta: 0 }, 1000);
    // lệnh cuối gửi lúc (now − 50 ms), hạn 250 ms
    await s.clock.runFor(150);
    expect(s.goals().some((g) => g !== 0)).toBe(true);
    // hết hạn + phanh 0,1 m/s ở 0,5 m/s² (0,2 s) + hai tick
    await s.clock.runFor(100 + 200 + 70);
    expect(s.goals()).toEqual([0, 0, 0]);
    const p = s.lite.basePose();
    await s.clock.runFor(500);
    expect(s.lite.basePose()).toEqual(p);
    expect(s.codes()).toContain('hal.base_watchdog');
    expect(await s.rt.getState()).toBe('teleop');
  });

  it('m1lite.base.rt.stop: dừng phiên khi đế đang chạy → 3 bánh Goal_Velocity 0', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0.1, y: 0.05, theta: 20 }, 1000);
    expect(s.goals().every((g) => g !== 0)).toBe(true);
    await s.clock.drive(s.rt.stop());
    expect(s.goals()).toEqual([0, 0, 0]);
    // servo bánh phanh theo thanh ghi Acceleration rồi đứng yên
    await s.clock.runFor(500);
    const p = s.lite.basePose();
    await s.clock.runFor(500);
    const q = s.lite.basePose();
    // đã đứng (sai số tích phân của robot ảo khi không có gói nào < 0,1 mm)
    expect(Math.hypot(q.x - p.x, q.y - p.y)).toBeLessThan(1e-4);
  });

  it('m1lite.base.rt.unplug: rút bus tay phải khi đế đang quay → phiên fault, 3 bánh (bus trái còn sống) về 0 ngay', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0, y: 0, theta: 30 }, 1000);
    expect(s.goals().every((g) => g !== 0)).toBe(true);
    s.lite.bus('right').unplug();
    await s.clock.runFor(100);
    expect(await s.rt.getState()).toBe('fault');
    expect(s.goals()).toEqual([0, 0, 0]);
  });

  it('m1lite.base.rt.estop: dừng khẩn khi đế đang chạy → torque bánh tắt, rồi Goal_Velocity 0', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0, y: 0, theta: 30 }, 1000);
    await s.clock.drive(s.rt.estop());
    await s.clock.runFor(100);
    expect(await s.rt.getState()).toBe('estopped');
    expect(WHEELS.map((w) => s.lite.servo(w).getRaw('Torque_Enable'))).toEqual([0, 0, 0]);
    expect(s.goals()).toEqual([0, 0, 0]);
  });

  it('m1lite.base.rt.stall: bánh sau kẹt khi đế đang quay → phiên vào fault với bus.stall (bánh sau), 3 bánh 0 và tắt torque', async () => {
    const s = await setup();
    await teleop(s);
    await s.hold({ x: 0, y: 0, theta: 30 }, 500);
    await s.clock.drive(s.rt.simM1LiteFault({ role: 'follower', fault: 'wheel_stall' }));
    await s.hold({ x: 0, y: 0, theta: 30 }, 1000);
    expect(await s.rt.getState()).toBe('fault');
    const e = s.events['runtime.error'].find((x) => x.payload.code === 'bus.stall')?.payload;
    expect(e?.detail).toMatchObject({
      motor: 'base_back_wheel',
      reason: 'wheel_stall',
      latched: 1,
    });
    expect(s.goals()).toEqual([0, 0, 0]);
    expect(WHEELS.map((w) => s.lite.servo(w).getRaw('Torque_Enable'))).toEqual([0, 0, 0]);
  });

  it('m1lite.base.rt.locked: cấu hình mặc định (không khai base) → teleop có lệnh đế, dừng, dừng khẩn: bánh chỉ nhận gói tắt torque hay đọc Torque_Enable', async () => {
    const s = await setup(false);
    const wheel = s.lite.servoSpecs.find((x) => x.name === 'base_left_wheel')!;
    const ids = new Set(s.lite.servoSpecs.filter((x) => x.role === 'wheel').map((x) => x.id));
    const bus = s.lite.bus(wheel.bus);
    const from = bus.received.length;
    await s.clock.drive(
      s.rt.startTeleop({ map: { ...MAP, motion: ['arm_left_elbow_flex'] }, fps: 30 }),
    );
    await s.hold({ x: 0.1, y: 0, theta: 30 }, 1000);
    expect((await s.rt.getMotion()).baseLocked).toBe('no_base');
    await s.clock.drive(s.rt.stop());
    await s.clock.drive(s.rt.estop());
    await s.clock.runFor(100);
    const touched = (r: VbusRequest): number[] => {
      if (r.instruction === 0x82) return [...r.params.slice(2)];
      if (r.instruction === 0x83) {
        const ids2: number[] = [];
        for (let i = 2; i < r.params.length; i += r.params[1]! + 1) ids2.push(r.params[i]!);
        return ids2;
      }
      return [r.id];
    };
    const pkts = bus.received.slice(from).filter((p) => touched(p).some((id) => ids.has(id)));
    // gói đọc (nhiệt độ lúc vào phiên, Torque_Enable) không làm bánh chạy: chỉ xét gói ghi
    const writes = pkts.filter((p) => p.instruction === 0x03 || p.instruction === 0x83);
    expect(writes.length).toBeGreaterThan(0);
    for (const p of writes) {
      const reg = p.params[0]!;
      // Torque_Enable (40), Lock (55): chỉ ghi 0 (cặp tắt torque)
      expect([40, 55], `lệnh ${p.instruction} thanh ghi ${reg}`).toContain(reg);
      if (p.instruction === 0x03) expect(p.params[1]).toBe(0);
      if (p.instruction === 0x83) {
        const len = p.params[1]!;
        for (let i = 2; i < p.params.length; i += len + 1)
          if (ids.has(p.params[i]!)) expect(p.params[i + 1]).toBe(0);
      }
    }
    expect(s.lite.basePose()).toEqual({ x: 0, y: 0, thetaDeg: 0 });
  });
});
