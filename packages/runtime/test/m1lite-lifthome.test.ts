// SPDX-License-Identifier: Apache-2.0
// Về gốc lift của M1 bản gọn qua runtime thật trên robot ảo (`VirtualM1Lite`, control.worker ↔ runtime ↔ plugin
// `faibot_m1_lite` ↔ StsBus ↔ hai bus ảo), đồng hồ ảo:
// - về gốc lúc rảnh rồi vào phiên: ngoài phiên không ai đọc lift nên bộ đếm nhiều vòng mất dấu; vào phiên không ném, lift
//   về "chưa về gốc" (không đoán vòng), báo `hal.lift_not_homed` kèm `home_again`; về gốc lại trong phiên được;
// - về gốc giữa teleop (không leader, một leader): xong trong thời gian lift chạy tới công tắc, không watchdog, đế 0 suốt
//   lúc về gốc, sau đó nâng lift được;
// - bus chậm như worker của trình duyệt (mỗi lần chờ của bus ảo ≥ 4 ms): lift đã về gốc thêm một READ mỗi lần đọc, cả lần
//   đọc vẫn trong hạn nóng của vòng (đọc hai bus song song), phiên không lỗi watchdog;
// - lift kẹt khi về gốc giữa phiên: `hal.lift_homing_timeout`, phiên vẫn chạy, lift "chưa về gốc".
import type { ContractError, JointMap, MotionCommand, RuntimeEvents } from '@faibotic/contracts';
import { M1_LITE_SIM_BASE, type VirtualM1Lite } from '@faibotic/sim';
import { describe, expect, it } from 'vitest';
import { toContractError, VirtualClock } from '../src/index.ts';
import { BasicRig, createControlRuntime } from '../src/worker/index.ts';

const LITE = 'faibot_m1_lite';
const SO = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const WHEELS = M1_LITE_SIM_BASE.wheels.map((w) => w.servo);
const LIFT = 'lift_axis';

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

interface Opts {
  readonly leader?: boolean;
  readonly heightMm?: number;
  /** Lần chờ ngắn nhất của bus ảo (ms), như `setTimeout` bị kẹp trong worker của trình duyệt. */
  readonly minSleepMs?: number;
}

async function setup(o: Opts = {}) {
  const clock = new VirtualClock();
  const min = o.minSleepMs ?? 0;
  const rig = new BasicRig({
    clock: {
      now: () => clock.now(),
      sleep: (ms) => clock.sleepUntil(clock.now() + Math.max(min, ms)),
    },
    m1Lite: { follower: { liftHeightMm: o.heightMm ?? 30 } },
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
    m1LiteTestConfig: true,
    emit: (e, payload) =>
      (events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
  });
  if (o.leader) {
    await clock.drive(
      rt.connect({ role: 'leader', type: 'so101_leader', buses: { main: { kind: 'fake' } } }),
    );
    await clock.drive(rt.simPresetCalibration('leader'));
  }
  await clock.drive(
    rt.connect({
      role: 'follower',
      type: LITE,
      buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
    }),
  );
  await clock.drive(rt.simPresetCalibration('follower'));
  const lite: VirtualM1Lite = rig.m1Lite('follower');
  const map: JointMap = {
    leaderType: 'so101_leader',
    followerType: LITE,
    rules: o.leader
      ? SO.map((m) => ({ leader: m, follower: `arm_left_${m}`, scale: 1, offset: 0 }))
      : [],
    motion: ['x', 'y', 'theta', 'lift_axis'],
  };
  let seq = 0;
  const send = (c: Partial<MotionCommand>) =>
    rt.setMotionCommand({
      source: 'keyboard',
      seq: seq++,
      t: clock.timeOrigin + clock.now(),
      ttlMs: 250,
      deadman: true,
      ...c,
    });
  /** Giữ phím: gửi lại mỗi 50 ms trong `ms`. */
  const hold = async (c: Partial<MotionCommand>, ms: number) => {
    for (let t = 0; t < ms; t += 50) {
      await clock.drive(send(c));
      await clock.runFor(50);
    }
  };
  const codes = () => events['runtime.error'].map((e) => e.payload.code);
  const wheelGoals = () => WHEELS.map((w) => lite.servo(w).get('Goal_Velocity'));
  return { clock, rig, rt, lite, events, map, send, hold, codes, wheelGoals };
}
type S = Awaited<ReturnType<typeof setup>>;

async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
  try {
    await clock.drive(p);
  } catch (e) {
    return toContractError(e);
  }
  throw new Error('không ném');
}

/**
 * Về gốc giữa phiên, phím đế giữ suốt (gửi lại mỗi 50 ms): trả thời gian (ms ảo) và Goal_Velocity 3 bánh lấy mẫu mỗi
 * 10 ms trong lúc về gốc.
 */
async function homeWhileDriving(s: S): Promise<{ ms: number; goals: number[][] }> {
  const t0 = s.clock.now();
  let done = false;
  const p = s.rt.homeLift();
  const settle = () => {
    done = true;
  };
  p.then(settle, settle);
  const goals: number[][] = [];
  let next = t0;
  while (!done) {
    if (s.clock.now() >= next) {
      void s.send({ base: { x: 0.15, y: 0, theta: 0 } });
      next += 50;
    }
    await s.clock.runFor(10);
    if (!done) goals.push(s.wheelGoals());
  }
  await p;
  return { ms: s.clock.now() - t0, goals };
}

describe('m1lite.lift.rt: về gốc lift qua runtime trên VirtualM1Lite', () => {
  it('m1lite.lift.rt.idle_gap: về gốc lúc rảnh, 3 s sau mới vào teleop → không ném; lift chưa về gốc, torque lift tắt, báo home_again; về gốc lại trong phiên thì nâng được', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.homeLift());
    expect((await s.rt.getMotion()).lift).toBe('ready');
    await s.clock.runFor(3000);
    await s.clock.drive(s.rt.startTeleop({ map: s.map, fps: 30 }));
    expect(await s.rt.getState()).toBe('teleop');
    const lost = s.events['runtime.error'].filter((e) => e.payload.code === 'hal.lift_not_homed');
    expect(lost).toHaveLength(1);
    expect(lost[0]!.payload.detail).toMatchObject({ reason: 'gap', action: 'home_again' });
    await s.clock.runFor(200);
    const m = await s.rt.getMotion();
    expect(m.lift).toBe('not_homed');
    expect(m.baseLocked).toBe('lift_not_homed');
    // Không đoán vòng: lift không còn giữ lực, không có lệnh vận tốc nào tới lift.
    expect(s.lite.servo(LIFT).get('Torque_Enable')).toBe(0);
    expect(s.lite.servo(LIFT).get('Goal_Velocity')).toBe(0);

    await s.clock.drive(s.rt.homeLift());
    expect((await s.rt.getMotion()).lift).toBe('ready');
    const h0 = s.lite.liftHeightMm();
    await s.hold({ liftMmPerS: 50 }, 1000);
    expect(s.lite.liftHeightMm()).toBeGreaterThan(h0 + 20);
    expect(await s.rt.getState()).toBe('teleop');
    expect(s.codes()).not.toContain('runtime.watchdog');
  });

  it('m1lite.lift.rt.idle_fresh: về gốc lúc rảnh rồi vào teleop ngay (bộ đếm còn sống) → lift giữ gốc, không báo gì', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.homeLift());
    await s.clock.drive(s.rt.startTeleop({ map: s.map, fps: 30 }));
    await s.clock.runFor(300);
    expect((await s.rt.getMotion()).lift).toBe('ready');
    expect(s.codes()).toEqual([]);
  });

  for (const leader of [false, true]) {
    const name = leader ? 'one_leader' : 'no_leader';
    it(`m1lite.lift.rt.session.${name}: về gốc giữa teleop < 2 s ảo, không watchdog, đế 0 suốt lúc về gốc; về gốc lần hai khi đế đang chạy; sau đó nâng lift được`, async () => {
      const s = await setup({ leader });
      await s.clock.drive(s.rt.startTeleop({ map: s.map, fps: 30 }));
      await s.clock.runFor(300);
      expect((await s.rt.getMotion()).lift).toBe('not_homed');

      const first = await homeWhileDriving(s);
      expect(first.ms).toBeLessThan(2000);
      expect(first.goals.flat().every((g) => g === 0)).toBe(true);
      expect((await s.rt.getMotion()).lift).toBe('ready');

      // Nâng lift một đoạn, cho đế chạy thật, rồi về gốc lần nữa khi phím đế vẫn giữ.
      await s.hold({ liftMmPerS: 30 }, 500);
      await s.hold({ base: { x: 0.15, y: 0, theta: 0 } }, 600);
      expect(s.wheelGoals().some((g) => g !== 0)).toBe(true);
      const second = await homeWhileDriving(s);
      expect(second.ms).toBeLessThan(2000);
      // Lệnh đế 0 đi trước khi về gốc chiếm bus: mọi mẫu trong lúc về gốc là 0.
      expect(second.goals.flat().every((g) => g === 0)).toBe(true);

      await s.clock.drive(s.send({ base: { x: 0, y: 0, theta: 0 }, deadman: false }));
      const h0 = s.lite.liftHeightMm();
      await s.hold({ liftMmPerS: 50 }, 1000);
      expect(s.lite.liftHeightMm()).toBeGreaterThan(h0 + 20);
      expect(await s.rt.getState()).toBe('teleop');
      expect(s.codes()).not.toContain('runtime.watchdog');
      expect(s.codes()).not.toContain('hal.lift_not_homed');
    });
  }

  it('m1lite.lift.rt.slow_bus: bus ảo chậm như worker trình duyệt (chờ ≥ 4 ms): lift đã về gốc, teleop 3 s không lỗi watchdog', async () => {
    const s = await setup({ minSleepMs: 4 });
    await s.clock.drive(s.rt.startTeleop({ map: s.map, fps: 30 }));
    await s.clock.runFor(300);
    await s.clock.drive(s.rt.homeLift());
    expect((await s.rt.getMotion()).lift).toBe('ready');
    await s.hold({ liftMmPerS: 30 }, 3000);
    expect(await s.rt.getState()).toBe('teleop');
    expect(s.codes()).not.toContain('runtime.watchdog');
    expect((await s.rt.getMotion()).lift).toBe('ready');
  });

  it('m1lite.lift.rt.session_stall: lift kẹt khi về gốc giữa phiên → hal.lift_homing_timeout, phiên vẫn teleop, lift chưa về gốc', async () => {
    const s = await setup();
    await s.clock.drive(s.rt.startTeleop({ map: s.map, fps: 30 }));
    await s.clock.drive(s.rt.simM1LiteFault({ role: 'follower', fault: 'lift_stall' }));
    const e = await err(s.rt.homeLift(), s.clock);
    expect(e.code).toBe('hal.lift_homing_timeout');
    await s.clock.runFor(500);
    expect(await s.rt.getState()).toBe('teleop');
    expect((await s.rt.getMotion()).lift).toBe('not_homed');
    expect(s.codes()).not.toContain('runtime.watchdog');
    expect(s.lite.servo(LIFT).get('Goal_Velocity')).toBe(0);
  });
});
