// SPDX-License-Identifier: Apache-2.0
// ML.6 và ML.8 trên robot ảo `VirtualM1Lite` (lane m1lite-sim), đường thật control.worker ↔ runtime ↔ plugin
// `faibot_m1_lite` ↔ StsBus ↔ FakeSerialTransport ↔ hai bus ảo, đồng hồ ảo:
// - động học đế của gói sim trùng `motion/omni.ts` (cùng công thức LeKiwi 0.6.1);
// - cấu hình test (`m1LiteTestConfig`): đế và lift mở, về gốc lift bằng công tắc ảo, lift theo lệnh UI;
// - ML.8: teleop một leader SO-101 60 s ở 30 Hz trên robot ảo không lỡ hạn;
// - lỗi giả riêng (`simM1LiteFault`) ra đúng mã lỗi.
import type { ContractError, JointMap, MotionCommand, RuntimeEvents } from '@faibotic/contracts';
import { M1_LITE_SIM_BASE, OmniBase, type VirtualM1Lite } from '@faibotic/sim';
import { describe, expect, it } from 'vitest';
import { toContractError, VirtualClock } from '../src/index.ts';
import { bodyToWheelDegps, STEPS_PER_DEG, wheelRawToBody } from '../src/motion/omni.ts';
import { BasicRig, createControlRuntime, M1_LITE_SIM_FAULTS } from '../src/worker/index.ts';

const SO = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const LITE = 'faibot_m1_lite';

const MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: LITE,
  rules: SO.map((m) => ({ leader: m, follower: `arm_left_${m}`, scale: 1, offset: 0 })),
  motion: ['x', 'y', 'theta', 'lift_axis'],
};

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

function setup(test = true) {
  const clock = new VirtualClock();
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
    m1Lite: { follower: { liftHeightMm: 60 } },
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
  const lite: VirtualM1Lite = rig.m1Lite('follower');
  let seq = 0;
  const send = (c: Partial<MotionCommand>) =>
    rt.setMotionCommand({
      source: 'keyboard',
      seq: seq++,
      t: clock.timeOrigin + clock.now(),
      ttlMs: 200,
      deadman: true,
      ...c,
    });
  return { clock, rig, rt, lite, events, send };
}
type S = ReturnType<typeof setup>;

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

async function connect(s: S, leader = true): Promise<void> {
  if (leader) {
    await s.clock.drive(
      s.rt.connect({ role: 'leader', type: 'so101_leader', buses: { main: { kind: 'fake' } } }),
    );
    await s.clock.drive(s.rt.simPresetCalibration('leader'));
  }
  await s.clock.drive(
    s.rt.connect({
      role: 'follower',
      type: LITE,
      buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
    }),
  );
  await s.clock.drive(s.rt.simPresetCalibration('follower'));
}

describe('m1lite.sim.omni: động học đế của gói sim trùng runtime', () => {
  it('m1lite.sim.omni: bodyToWheelSteps và wheelRawToBody trùng motion/omni.ts tới 1e-9 trên 200 lệnh ngẫu nhiên', () => {
    const sim = new OmniBase(M1_LITE_SIM_BASE);
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
    for (let i = 0; i < 200; i++) {
      const v = { x: 0.3 * rnd(), y: 0.3 * rnd(), theta: 90 * rnd() };
      const a = sim.bodyToWheelSteps(v);
      const b = bodyToWheelDegps(v, M1_LITE_SIM_BASE).map((d) => d * STEPS_PER_DEG);
      for (let k = 0; k < 3; k++) expect(Math.abs(a[k]! - b[k]!)).toBeLessThan(1e-9);
      const raw = [3000 * rnd(), 3000 * rnd(), 3000 * rnd()] as [number, number, number];
      const p = sim.wheelRawToBody(raw);
      const q = wheelRawToBody(raw, M1_LITE_SIM_BASE);
      expect(Math.abs(p.x - q.x)).toBeLessThan(1e-9);
      expect(Math.abs(p.y - q.y)).toBeLessThan(1e-9);
      expect(Math.abs(p.theta - q.theta)).toBeLessThan(1e-9);
    }
  });
});

describe('m1lite.sim.worker: faibot_m1_lite trên VirtualM1Lite qua control.worker', () => {
  it('m1lite.sim.worker.default: cấu hình mặc định nối được, đế và lift khoá, homeLift bị từ chối', async () => {
    const s = setup(false);
    await connect(s, false);
    const info = await s.rt.describeArm('follower');
    expect(info?.capabilities.base).toBeUndefined();
    expect(info?.capabilities.lift).toBeUndefined();
    const e = await err(s.rt.homeLift(), s.clock);
    expect(e.code).not.toBe('runtime.internal');
    expect(s.lite.servo('lift_axis').getRaw('Torque_Enable')).toBe(0);
  });

  it('ml6.worker.home_lift: cấu hình test → về gốc lift bằng công tắc ảo, lệnh lift UI nâng robot ảo; đế mở', async () => {
    const s = setup();
    await connect(s, false);
    const info = await s.rt.describeArm('follower');
    expect(info?.capabilities.base).toEqual(M1_LITE_SIM_BASE);
    await s.clock.drive(s.rt.homeLift());
    expect(s.lite.homeSwitchPressed()).toBe(true);
    const h0 = s.lite.liftHeightMm();
    await s.clock.drive(s.rt.startTeleop({ map: { ...MAP, rules: [] }, fps: 30 }));
    for (let t = 0; t < 2000; t += 50) {
      await s.clock.drive(s.send({ liftMmPerS: 40 }));
      await s.clock.runFor(50);
    }
    await s.clock.drive(s.send({ deadman: false }));
    await s.clock.runFor(1500);
    const up = s.lite.liftHeightMm() - h0;
    expect(up).toBeGreaterThan(50);
    expect(up).toBeLessThan(110);
    expect(s.events['runtime.error'].map((e) => e.payload.code)).toEqual([]);
  });

  it('ML.8.sim: teleop một leader SO-101 60 s ở 30 Hz trên VirtualM1Lite không lỡ hạn; tay phải giữ yên', async () => {
    const s = setup();
    await connect(s);
    await s.clock.drive(s.rt.homeLift());
    const right0 = s.lite.joints()['arm_right_elbow_flex']!;
    await s.clock.drive(s.rt.startTeleop({ map: MAP, fps: 30 }));
    const tick0 = s.events['runtime.tick'].length;
    await s.clock.runFor(60_000);
    expect(await s.rt.getState()).toBe('teleop');
    const ticks = s.events['runtime.tick'].slice(tick0).map((e) => e.payload);
    expect(ticks.length).toBeGreaterThanOrEqual(59);
    expect(Math.max(...ticks.map((t) => t.missedDeadlines ?? Infinity))).toBe(0);
    for (const t of ticks.slice(1)) expect(t.hz).toBeGreaterThan(29);
    expect(s.events['runtime.error']).toHaveLength(0);
    expect(s.lite.joints()['arm_right_elbow_flex']).toBeCloseTo(right0, 0);
    // tay trái theo leader: đã rời tư thế đầu
    const left = s.lite.joints();
    expect(SO.some((m) => Math.abs(left[`arm_left_${m}`]!) > 1)).toBe(true);
  });

  it('ml6.worker.faults: lift_stall → homeLift hal.lift_homing_timeout; gỡ (none) thì về gốc được; tên lạ, tay khác loại bị từ chối', async () => {
    const s = setup();
    await connect(s);
    await s.clock.drive(s.rt.simM1LiteFault({ role: 'follower', fault: 'lift_stall' }));
    expect((await err(s.rt.homeLift(), s.clock)).code).toBe('hal.lift_homing_timeout');
    await s.clock.drive(s.rt.simM1LiteFault({ role: 'follower', fault: 'none' }));
    await s.clock.drive(s.rt.homeLift());
    expect(s.lite.homeSwitchPressed()).toBe(true);
    expect(
      (await err(s.rt.simM1LiteFault({ role: 'follower', fault: 'nope' }), s.clock)).code,
    ).toBe('runtime.invalid_argument');
    expect(
      (await err(s.rt.simM1LiteFault({ role: 'leader', fault: 'lift_stall' }), s.clock)).code,
    ).toBe('runtime.invalid_argument');
    expect(Object.keys(M1_LITE_SIM_FAULTS)).toContain('power_loss_bus');
    // lỗi chung: motor_missing là mất nguồn một servo tay
    await s.clock.drive(s.rt.simFault({ role: 'follower', fault: 'motor_missing' }));
    expect(s.lite.activeFaults).toEqual([{ kind: 'power_loss', servo: 'arm_left_wrist_flex' }]);
    expect(
      (await err(s.rt.simFault({ role: 'follower', fault: 'pair_mismatch' }), s.clock)).code,
    ).toBe('runtime.invalid_argument');
  });
});

describe('m1lite.sim.worker: an toàn cấu hình test, leader ảo thứ hai', () => {
  it('m1lite.sim.worker.testconfig_real: cấu hình test + cổng thật bị từ chối trước khi chạm cổng', async () => {
    const clock = new VirtualClock();
    let asked = 0;
    const rt = createControlRuntime({
      clock,
      m1LiteTestConfig: true,
      serial: {
        getPorts: () => {
          asked += 1;
          return Promise.resolve([]);
        },
      },
      emit: () => undefined,
    });
    const e = await err(
      rt.connect({
        role: 'follower',
        type: LITE,
        buses: {
          left: { kind: 'webserial', portIndex: 0 },
          right: { kind: 'webserial', portIndex: 1 },
        },
      }),
      clock,
    );
    expect(e.code).toBe('runtime.invalid_argument');
    expect(e.detail).toMatchObject({ field: 'buses' });
    expect(asked).toBe(0);
  });

  it('m1lite.sim.worker.dual: leader thứ hai qua bus ảo có bus riêng; teleop hai leader chạy không lỗi', async () => {
    const s = setup();
    await connect(s);
    const cal = await s.clock.drive(s.rt.readCalibration('leader'));
    const info = await s.clock.drive(
      s.rt.connectSecondLeader({
        type: 'so101_leader',
        buses: { main: { kind: 'fake' } },
        calibration: s.rig.secondLeader().calibration(),
      }),
    );
    expect(info.torque).toBe(false);
    expect(s.rig.secondLeader().bus).not.toBe(s.rig.arm('leader').bus);
    expect(cal).toBeDefined();
    const map: JointMap = {
      ...MAP,
      rules: [
        ...MAP.rules,
        ...SO.map((m) => ({
          leader: m,
          follower: `arm_right_${m}`,
          scale: 1,
          offset: 0,
          leaderArm: 'second' as const,
        })),
      ],
    };
    await s.clock.drive(s.rt.startTeleop({ map, fps: 30 }));
    await s.clock.runFor(2000);
    expect(await s.rt.getState()).toBe('teleop');
    expect(s.events['runtime.error']).toHaveLength(0);
    await s.clock.drive(s.rt.stop());
    await s.clock.drive(s.rt.disconnectSecondLeader());
    // Ngắt rồi nối lại vẫn ra bus riêng (bộ đếm transport leader ảo không lệch).
    await s.clock.drive(
      s.rt.connectSecondLeader({
        type: 'so101_leader',
        buses: { main: { kind: 'fake' } },
        calibration: s.rig.secondLeader().calibration(),
      }),
    );
  });
});
