// SPDX-License-Identifier: Apache-2.0
// Khoá đường đi của kẹp ghép trên robot ảo `VirtualM1Lite`, đường thật control.worker ↔ runtime ↔ plugin
// `faibot_m1_lite` ↔ StsBus ↔ bus ảo, cả `tram_ban` và `di_dong`: mọi nguồn lệnh tay của runtime (jog, teleop,
// policy, lệnh giữ khi vòng trip) tới servo đều đã qua kẹp ghép của thiết bị (khuỷu theo vai). Nguồn đòi khuỷu cao
// hơn trần; khuỷu đọc trên robot ảo phải nằm ở trần, không vượt.
import type {
  ActionChunk,
  JointMap,
  MotionCommand,
  Observation,
  PolicyRuntime,
  PolicySpec,
} from '@faibotic/contracts';
import {
  m1LiteClampArm,
  M1_LITE_FEATURES,
  M1_LITE_ROBOT_TYPE,
  M1_LITE_TRAM_BAN_FEATURES,
  M1_LITE_TRAM_BAN_ROBOT_TYPE,
} from '@faibotic/hal';
import type { VirtualM1Lite } from '@faibotic/sim';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../src/index.ts';
import { BasicRig, createControlRuntime } from '../src/worker/index.ts';

const SH = 'arm_left_shoulder_lift';
const EL = 'arm_left_elbow_flex';
/** Độ: lượng tử 4096 bước + bước servo ảo. */
const TOL = 0.3;

type Mode = 'tram_ban' | 'di_dong';
const TYPE: Record<Mode, string> = {
  tram_ban: M1_LITE_TRAM_BAN_ROBOT_TYPE,
  di_dong: M1_LITE_ROBOT_TYPE,
};
const KEYS: Record<Mode, readonly string[]> = {
  tram_ban: M1_LITE_TRAM_BAN_FEATURES,
  di_dong: M1_LITE_FEATURES,
};

/** Trần khuỷu trái (độ LeRobot) theo góc vai đọc được. */
function ceiling(q: Readonly<Record<string, number>>): number {
  return m1LiteClampArm('left', { [SH]: q[SH]!, [EL]: 1000 })[EL]!;
}

/** `testConfig`: cấu hình test của control.worker (đế, lift mở), cần cho policy 16 chiều ở `di_dong` (lift có độ cao). */
function setup(mode: Mode, testConfig = false) {
  const clock = new VirtualClock();
  const rig = new BasicRig({
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
  });
  const errors: string[] = [];
  const rt = createControlRuntime({
    clock,
    rig,
    m1LiteTestConfig: testConfig,
    emit: (e, payload) => {
      if (e === 'runtime.error') errors.push((payload as { code: string }).code);
    },
  });
  const lite: VirtualM1Lite = rig.m1Lite('follower', mode);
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
  return { clock, rt, lite, errors, send, mode };
}
type S = ReturnType<typeof setup>;

async function connect(s: S, leader: boolean): Promise<void> {
  if (leader) {
    await s.clock.drive(
      s.rt.connect({ role: 'leader', type: 'so101_leader', buses: { main: { kind: 'fake' } } }),
    );
    await s.clock.drive(s.rt.simPresetCalibration('leader'));
  }
  await s.clock.drive(
    s.rt.connect({
      role: 'follower',
      type: TYPE[s.mode],
      buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
    }),
  );
  await s.clock.drive(s.rt.simPresetCalibration('follower'));
}

async function hold(s: S, c: Partial<MotionCommand>, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 50) {
    await s.clock.drive(s.send(c));
    await s.clock.runFor(50);
  }
}

/** Khuỷu trái nằm ở trần ghép theo vai đọc được (không vượt), vai đủ cao để trần thấp hơn biên từng khớp. */
function expectAtCeiling(lite: VirtualM1Lite, minShoulder: number): void {
  const q = lite.joints();
  expect(q[SH]!).toBeGreaterThan(minShoulder);
  const c = ceiling(q);
  expect(c).toBeLessThan(85);
  expect(q[EL]!).toBeLessThanOrEqual(c + TOL);
  expect(q[EL]!).toBeGreaterThan(c - 1.5);
}

/** Policy kịch bản: vai trái 40°, khuỷu trái 120° (vượt trần 79°), còn lại giữ state; đế, lift 0. */
class ElbowPolicy implements PolicyRuntime {
  readonly kind = 'fake' as const;
  private readonly s: PolicySpec;
  constructor(
    private readonly clock: VirtualClock,
    names: readonly string[],
  ) {
    this.s = {
      policyType: 'act',
      stateNames: names,
      actionNames: names,
      cameras: [],
      chunkSize: 10,
      nActionSteps: 10,
      fps: 30,
      needsTask: false,
    };
  }
  load(): Promise<PolicySpec> {
    return Promise.resolve(this.s);
  }
  spec(): PolicySpec {
    return this.s;
  }
  async infer(obs: Observation): Promise<ActionChunk> {
    await this.clock.sleepUntil(this.clock.now() + 5);
    const names = this.s.actionNames;
    const dim = names.length;
    const actions = new Float32Array(10 * dim);
    for (let i = 0; i < 10; i++)
      for (let j = 0; j < dim; j++) {
        const k = names[j]!;
        actions[i * dim + j] =
          k === `${SH}.pos`
            ? 40
            : k === `${EL}.pos`
              ? 120
              : k.endsWith('.pos')
                ? (obs.state[j] ?? 0)
                : 0;
      }
    return { tick: obs.tick, steps: 10, actionDim: dim, actions, inferenceMs: 5 };
  }
  reset(): Promise<void> {
    return Promise.resolve();
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

/** Teleop: hai dòng hằng (scale 0) đòi vai trái 40°, khuỷu trái 120°; tay phải theo leader. */
function constMap(mode: Mode): JointMap {
  return {
    leaderType: 'so101_leader',
    followerType: TYPE[mode],
    rules: [
      { leader: 'shoulder_lift', follower: SH, scale: 0, offset: 40 },
      { leader: 'elbow_flex', follower: EL, scale: 0, offset: 120 },
    ],
  };
}

for (const mode of ['tram_ban', 'di_dong'] as const) {
  describe(`m1lite.path.${mode}: mọi nguồn lệnh tay của runtime đi qua kẹp ghép`, () => {
    it(`m1lite.path.${mode}.jog: jog vai lên kịch rồi jog khuỷu lên → khuỷu dừng ở trần ghép`, async () => {
      const s = setup(mode);
      await connect(s, false);
      const map: JointMap = {
        leaderType: 'so101_leader',
        followerType: TYPE[mode],
        rules: [],
        motion: [SH, EL],
      };
      await s.clock.drive(s.rt.startTeleop({ map, fps: 30 }));
      await hold(s, { joints: { [`${SH}.pos`]: 1000 } }, 1500);
      await s.clock.drive(s.send({ deadman: false }));
      await s.clock.runFor(300);
      await hold(s, { joints: { [`${EL}.pos`]: 1000 } }, 2000);
      await s.clock.drive(s.send({ deadman: false }));
      await s.clock.runFor(1000);
      expect(await s.rt.getState()).toBe('teleop');
      expectAtCeiling(s.lite, 30);
      expect(s.errors).toEqual([]);
    });

    it(`m1lite.path.${mode}.teleop: bảng ghép đòi vai 40°, khuỷu 120° → khuỷu ở trần ghép (79°), vòng không lỗi`, async () => {
      const s = setup(mode);
      await connect(s, true);
      await s.clock.drive(s.rt.startTeleop({ map: constMap(mode), fps: 30 }));
      await s.clock.runFor(3000);
      expect(await s.rt.getState()).toBe('teleop');
      expect(s.lite.joints()[SH]!).toBeCloseTo(40, 0);
      expectAtCeiling(s.lite, 35);
      expect(s.errors).toEqual([]);
    });

    it(`m1lite.path.${mode}.policy: policy xuất vai 40°, khuỷu 120° → khuỷu ở trần ghép, phiên chạy tiếp`, async () => {
      // cấu hình mặc định: di_dong có lift khoá, state lift = 0, policy 16 chiều chạy được
      const s = setup(mode);
      await connect(s, false);
      await s.clock.drive(
        s.rt.startPolicyRollout({ policy: new ElbowPolicy(s.clock, KEYS[mode]) }),
      );
      await s.clock.runFor(3000);
      expect(s.errors).toEqual([]);
      expect(await s.rt.getState()).toBe('rollout');
      if (mode === 'di_dong') {
        const st = (await s.rt.getRollout())!;
        expect(st.inferences).toBeGreaterThan(0);
      }
      expect(s.lite.joints()[SH]!).toBeCloseTo(40, 0);
      expectAtCeiling(s.lite, 35);
    });

    it(`m1lite.path.${mode}.hold: vai kẹt bị đẩy lên 48° khi khuỷu giữ 79° → vòng trip quá nhiệt, lệnh giữ vị trí đọc bị kẹp, khuỷu hạ`, async () => {
      const s = setup(mode);
      await connect(s, true);
      // đặt tay trái ở vai 40°, khuỷu 79° (đúng trần) lúc tắt torque rồi bật lại
      await s.clock.drive(s.rt.setTorque({ role: 'follower', on: false }));
      expect(s.lite.setJoints({ [SH]: 40, [EL]: 79 })).toEqual([SH, EL]);
      await s.clock.drive(s.rt.setTorque({ role: 'follower', on: true }));
      // teleop giữ vai trái 40°, khuỷu trái 79° (dòng hằng): hai khớp có trong lệnh giữ của vòng
      const fixed: JointMap = {
        leaderType: 'so101_leader',
        followerType: TYPE[mode],
        rules: [
          { leader: 'shoulder_lift', follower: SH, scale: 0, offset: 40 },
          { leader: 'elbow_flex', follower: EL, scale: 0, offset: 79 },
        ],
      };
      await s.clock.drive(s.rt.startTeleop({ map: fixed, fps: 30 }));
      await s.clock.runFor(500);
      expect(s.lite.joints()[EL]!).toBeCloseTo(79, 0);
      // vai trái kẹt, bị đẩy lên 48° (trần khuỷu ≈ 62°), rồi quá nhiệt: vòng trip, gửi lệnh giữ = vị trí đọc. Trước
      // trip, lệnh teleop (vai 40°, khuỷu 79°) vẫn trong vùng ghép nên khuỷu không đổi; chỉ lệnh giữ mới hạ khuỷu.
      const sh = s.lite.layout.arm[SH]!.a;
      s.lite.bus(sh.bus).setCondition(sh.id, 'stall');
      s.lite.setJoints({ [SH]: 48 }, true);
      s.lite.bus(sh.bus).setCondition(sh.id, 'overheat');
      await s.clock.runFor(4000);
      expect(await s.rt.getState()).not.toBe('teleop');
      expect(s.errors).toContain('bus.overheat');
      // lệnh giữ (vai ≤ 45° sau giới hạn bước, khuỷu 79° đọc được) qua kẹp ghép: khuỷu hạ khỏi 79°
      const q = s.lite.joints();
      expect(q[EL]!).toBeLessThan(76);
      expect(q[EL]!).toBeGreaterThan(ceiling(q) - 1);
    });
  });
}
