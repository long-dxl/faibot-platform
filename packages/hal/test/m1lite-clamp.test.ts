// SPDX-License-Identifier: Apache-2.0
// ML.2 (kẹp trong vòng lệnh): mọi lệnh tay của `faibot_m1_lite` đi qua kẹp ghép `m1LiteClampArm` (khuỷu theo vai, cổ
// tay theo vai và khuỷu, sinh từ joints.json P-L) ở cả hai chế độ `tram_ban` và `di_dong`, trên robot ảo
// `VirtualM1Lite`. Fail closed: vượt thì kẹp vào giới hạn, báo `lastClamped`, không ném giữa vòng; tư thế `rest` của
// robot (vai 30°, khuỷu 100°, vượt trần 87°) bị kẹp về trần; không biết vai thì khớp phụ thuộc bị bỏ, không gửi.
// Kéo về (README "Kéo về từ ngoài trần ghép"): tay đứng vượt trần ghép thì bật torque bị từ chối
// (`hal.out_of_soft_limits`, `reason = m1_lite_coupled_limit`, gợi ý tiếng Việt), không servo nào bật, không bước kéo
// về nào lớn hơn dung sai; đích đã gửi bị quên sau tắt/bật torque và sau dừng khẩn.
import { ManualClock, VirtualM1Lite } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { HalError } from '../src/errors.ts';
import {
  createM1LitePlugin,
  m1LiteElbowMaxSdkDeg,
  m1LiteWristMaxSdkDeg,
  M1_LITE_POSES,
  type M1LiteArmDevice,
  type M1LiteMode,
} from '../src/plugins/m1-lite/index.ts';

async function setup(
  mode: M1LiteMode,
  o: { configure?: boolean; pose?: Readonly<Record<string, number>> } = {},
) {
  const clock = new ManualClock(0, { ordered: true });
  const lite = new VirtualM1Lite({
    clock,
    layout: mode === 'tram_ban' ? 'tram_ban' : 'single',
    ...(o.pose ? { pose: o.pose } : {}),
  });
  const plugin = createM1LitePlugin({
    mode,
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleep(ms) },
  });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of lite.layout.buses) {
    transports[b] = new FakeSerialTransport(lite.bus(b));
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const dev = (await plugin.connect({ transports })) as M1LiteArmDevice;
  await dev.applyCalibration(lite.calibration());
  if (o.configure !== false) await dev.configure();
  /** Gửi lệnh rồi chờ servo ảo tới đích, trả trạng thái đọc lại. */
  const go = async (a: Record<string, number>) => {
    await dev.sendAction(a);
    clock.advance(3000);
    return dev.readState();
  };
  return { clock, lite, dev, go };
}

const TOL = 0.2; // độ: lượng tử 4096 bước + bước servo ảo

for (const mode of ['tram_ban', 'di_dong'] as const) {
  describe(`m1lite.clamp.${mode}: kẹp ghép trong sendAction`, () => {
    it(`m1lite.clamp.${mode}.elbow: vai 40° + khuỷu 90° → khuỷu kẹp về trần ghép 79°, không ném`, async () => {
      const { dev, go } = await setup(mode);
      const b = dev.commandBounds();
      // điều kiện của test: 90° nằm trong biên từng khớp, chỉ kẹp ghép mới chặn được
      expect(b['arm_left_elbow_flex.pos']!.max).toBeGreaterThanOrEqual(90);
      const emax = m1LiteElbowMaxSdkDeg(40);
      expect(emax).toBeCloseTo(79, 6);
      const s = await go({ 'arm_left_shoulder_lift.pos': 40, 'arm_left_elbow_flex.pos': 90 });
      expect(dev.lastClamped()).toEqual(['arm_left_elbow_flex.pos']);
      expect(s['arm_left_shoulder_lift.pos']).toBeCloseTo(40, 0);
      expect(s['arm_left_elbow_flex.pos']!).toBeLessThanOrEqual(emax + TOL);
      expect(s['arm_left_elbow_flex.pos']!).toBeGreaterThan(emax - 1);
    });

    it(`m1lite.clamp.${mode}.wrist: vai 40°, khuỷu 79°, cổ tay 87° → cổ tay kẹp về 82°`, async () => {
      const { dev, go } = await setup(mode);
      const wmax = m1LiteWristMaxSdkDeg(40, 79);
      expect(wmax).toBe(82);
      const s = await go({
        'arm_right_shoulder_lift.pos': 40,
        'arm_right_elbow_flex.pos': 79,
        'arm_right_wrist_flex.pos': 87,
      });
      expect(dev.lastClamped()).toEqual(['arm_right_wrist_flex.pos']);
      expect(s['arm_right_wrist_flex.pos']!).toBeLessThanOrEqual(wmax + TOL);
    });

    it(`m1lite.clamp.${mode}.partial: chỉ gửi vai thì khuỷu đang giữ vượt trần mới bị hạ theo (đích đã gửi làm nền)`, async () => {
      const { dev, go } = await setup(mode);
      await go({ 'arm_left_shoulder_lift.pos': 0, 'arm_left_elbow_flex.pos': 85 });
      expect(dev.lastClamped()).toEqual([]);
      const s = await go({ 'arm_left_shoulder_lift.pos': 44 });
      expect(dev.lastClamped()).toEqual(['arm_left_elbow_flex.pos']);
      expect(s['arm_left_elbow_flex.pos']!).toBeLessThanOrEqual(m1LiteElbowMaxSdkDeg(44) + TOL);
      // chỉ gửi khuỷu: vai lấy từ đích đã gửi (44°), không phải 0
      const t = await go({ 'arm_left_elbow_flex.pos': 90 });
      expect(dev.lastClamped()).toEqual(['arm_left_elbow_flex.pos']);
      expect(t['arm_left_elbow_flex.pos']!).toBeLessThanOrEqual(74 + TOL);
    });

    it(`m1lite.clamp.${mode}.rest: tư thế rest của joints.json (vai 30°, khuỷu 100°) bị kẹp về 87°, vòng không ném`, async () => {
      const { dev, go } = await setup(mode);
      const rest = M1_LITE_POSES['rest']!;
      const a: Record<string, number> = {};
      for (const [k, v] of Object.entries(rest)) if (k.startsWith('arm_')) a[`${k}.pos`] = v;
      let s: Record<string, number> = {};
      for (let i = 0; i < 3; i++) s = await go(a); // ba vòng liên tiếp như teleop
      expect(dev.lastClamped()).toContain('arm_left_elbow_flex.pos');
      expect(dev.lastClamped()).toContain('arm_right_elbow_flex.pos');
      expect(s['arm_left_elbow_flex.pos']!).toBeLessThanOrEqual(87 + TOL);
      expect(s['arm_right_elbow_flex.pos']!).toBeLessThanOrEqual(87 + TOL);
    });
  });
}

describe('m1lite.clamp.unknown: chưa biết vai thì không kẹp ghép được → bỏ khớp phụ thuộc', () => {
  it('m1lite.clamp.unknown: chưa đọc lần nào, lệnh chỉ khuỷu/cổ tay bị bỏ (lastRejected), không gói Goal_Position nào', async () => {
    const { dev, lite } = await setup('tram_ban', { configure: false });
    const bus = lite.bus('left') as unknown as { received: { instruction: number }[] };
    const mark = bus.received.length;
    await dev.sendAction({ 'arm_left_elbow_flex.pos': 120, 'arm_left_wrist_flex.pos': 80 });
    expect([...dev.lastRejected()].sort()).toEqual([
      'arm_left_elbow_flex.pos',
      'arm_left_wrist_flex.pos',
    ]);
    expect(bus.received.slice(mark).filter((r) => r.instruction === 0x83)).toEqual([]);
  });
});

/** Khớp tay của tư thế `rest` (vai 30°, khuỷu 100°, cổ tay 20°), khoá không đuôi `.pos`. */
const REST_ARM = Object.fromEntries(
  Object.entries(M1_LITE_POSES['rest']!).filter(([k]) => k.startsWith('arm_')),
);

/** Torque_Enable của mọi servo tay (kể cả B) trên robot ảo. */
function armTorque(lite: VirtualM1Lite): number[] {
  return lite.servoSpecs
    .filter((x) => x.name.startsWith('arm_'))
    .map((x) => lite.servo(x.name).getRaw('Torque_Enable'));
}

async function thrown(p: Promise<unknown>): Promise<HalError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HalError) return e;
    throw e;
  }
  throw new Error('không ném');
}

for (const mode of ['tram_ban', 'di_dong'] as const) {
  describe(`m1lite.pullback.${mode}: kéo về từ tư thế vượt trần ghép`, () => {
    it(`m1lite.pullback.${mode}.refuse: tay ở rest (vai 30°, khuỷu 100° > trần 87°) → configure/setTorque từ chối, không servo nào bật, tay không bị kéo`, async () => {
      const { clock, lite, dev } = await setup(mode, { configure: false, pose: REST_ARM });
      const e = await thrown(dev.configure());
      expect(e.code).toBe('hal.out_of_soft_limits');
      expect(e.detail['reason']).toBe('m1_lite_coupled_limit');
      expect(String(e.detail['motor']).split(',')).toEqual([
        'arm_left_elbow_flex',
        'arm_right_elbow_flex',
      ]);
      expect(e.detail['limitDeg']).toBeCloseTo(87, 1);
      expect(String(e.detail['hint'])).toMatch(/duỗi khuỷu xuống dưới 87\.0°/);
      expect(armTorque(lite).every((t) => t === 0)).toBe(true);
      // gọi thẳng setTorque cũng vậy
      const e2 = await thrown(dev.setTorque(true));
      expect(e2.detail['reason']).toBe('m1_lite_coupled_limit');
      expect(armTorque(lite).every((t) => t === 0)).toBe(true);
      clock.advance(3000);
      expect(lite.joints()['arm_left_elbow_flex']!).toBeGreaterThan(99);
      // người đỡ khuỷu xuống dưới trần: bật được, lệnh đầu tiên (chỉ kẹp) không kéo khuỷu
      lite.setJoints({ arm_left_elbow_flex: 85, arm_right_elbow_flex: 85 });
      await dev.setTorque(true);
      expect(armTorque(lite).every((t) => t === 1)).toBe(true);
      await dev.sendAction({ 'arm_left_gripper.pos': 50 });
      expect(dev.lastClamped()).toEqual([]);
      clock.advance(3000);
      expect(lite.joints()['arm_left_elbow_flex']!).toBeCloseTo(85, 0);
    });

    it(`m1lite.pullback.${mode}.wrist: cổ tay vượt trần ghép (vai 40°, khuỷu 79°, cổ tay 87° > 82°) → từ chối, gợi ý cổ tay`, async () => {
      const { lite, dev } = await setup(mode, {
        configure: false,
        pose: { arm_right_shoulder_lift: 40, arm_right_elbow_flex: 79, arm_right_wrist_flex: 87 },
      });
      const e = await thrown(dev.configure());
      expect(e.detail['reason']).toBe('m1_lite_coupled_limit');
      expect(e.detail['motor']).toBe('arm_right_wrist_flex');
      expect(String(e.detail['hint'])).toMatch(/cổ tay xuống dưới 82\.0°/);
      expect(armTorque(lite).every((t) => t === 0)).toBe(true);
    });

    it(`m1lite.pullback.${mode}.tol: vượt trần trong dung sai (khuỷu 87,6° > 87°) → bật được, bước kéo về ≤ 1°`, async () => {
      const { clock, lite, dev } = await setup(mode, {
        configure: false,
        pose: { ...REST_ARM, arm_left_elbow_flex: 87.6, arm_right_elbow_flex: 86 },
      });
      await dev.configure();
      const before = lite.joints()['arm_left_elbow_flex']!;
      await dev.sendAction({ 'arm_left_gripper.pos': 50 });
      clock.advance(3000);
      const after = lite.joints()['arm_left_elbow_flex']!;
      expect(after).toBeLessThanOrEqual(87 + TOL);
      expect(before - after).toBeLessThanOrEqual(1 + TOL);
    });
  });

  describe(`m1lite.refuse_on.${mode}: từ chối khi tay đang giữ lực thì fail closed`, () => {
    it(`m1lite.refuse_on.${mode}: tay đang bật bị đẩy vượt trần → setTorque(true) ném và tắt mọi servo tay`, async () => {
      const { lite, dev } = await setup(mode);
      expect(armTorque(lite).every((t) => t === 1)).toBe(true);
      lite.setJoints({ arm_left_shoulder_lift: 30, arm_left_elbow_flex: 100 }, true);
      const e = await thrown(dev.setTorque(true));
      expect(e.detail['reason']).toBe('m1_lite_coupled_limit');
      expect(armTorque(lite).every((t) => t === 0)).toBe(true);
      // armOn đã về false: lần đọc kiểm torque định kỳ không coi servo tắt là mất nguồn
      for (let i = 0; i < 20; i++) await dev.readState();
      expect(dev.fault).toBeNull();
    });
  });

  describe(`m1lite.armgoal.${mode}: đích đã gửi bị quên khi tay thôi giữ lực`, () => {
    it(`m1lite.armgoal.${mode}.torque: đích khuỷu 85° → tắt torque, người hạ khuỷu 40°, bật lại → lệnh chỉ vai 44° không kéo khuỷu theo đích cũ`, async () => {
      const { lite, dev, go } = await setup(mode);
      await go({ 'arm_left_shoulder_lift.pos': 0, 'arm_left_elbow_flex.pos': 85 });
      await dev.setTorque(false);
      expect(lite.setJoints({ arm_left_elbow_flex: 40 })).toEqual(['arm_left_elbow_flex']);
      await dev.readState();
      await dev.setTorque(true);
      const s = await go({ 'arm_left_shoulder_lift.pos': 44 });
      expect(dev.lastClamped()).toEqual([]);
      expect(s['arm_left_elbow_flex.pos']!).toBeCloseTo(40, 0);
    });

    it(`m1lite.armgoal.${mode}.estop: đích khuỷu 85° → dừng khẩn, người hạ khuỷu 40° → lệnh chỉ vai 44° lấy nền từ góc đọc, không từ đích cũ`, async () => {
      const { lite, dev, go } = await setup(mode);
      await go({ 'arm_left_shoulder_lift.pos': 0, 'arm_left_elbow_flex.pos': 85 });
      await dev.emergencyTorqueOff();
      await dev.velocityStop;
      dev.resume();
      expect(lite.setJoints({ arm_left_elbow_flex: 40 })).toEqual(['arm_left_elbow_flex']);
      await dev.readState();
      await dev.sendAction({ 'arm_left_shoulder_lift.pos': 44 });
      expect(dev.lastClamped()).toEqual([]);
    });
  });
}

describe('m1lite.refuse_nan: góc không hữu hạn tính là vi phạm (fail closed)', () => {
  type Refusal = { torqueRefusal(q: Record<string, number>): HalError | null };
  const zero = () =>
    Object.fromEntries(
      Object.keys(M1_LITE_POSES['rest']!)
        .filter((k) => k.startsWith('arm_'))
        .map((k) => [k, k.endsWith('gripper') ? 50 : 0]),
    );

  it('m1lite.refuse_nan: khuỷu NaN → từ chối (giới hạn mềm); tư thế 0 hữu hạn → bật được', async () => {
    const { dev } = await setup('tram_ban', { configure: false });
    const r = dev as unknown as Refusal;
    expect(r.torqueRefusal(zero())).toBeNull();
    const e = r.torqueRefusal({ ...zero(), arm_left_elbow_flex: Number.NaN });
    expect(e?.code).toBe('hal.out_of_soft_limits');
    expect(String(e?.detail['motor'])).toContain('arm_left_elbow_flex');
  });

  it('m1lite.refuse_nan.coupled: vai thiếu trong số đọc → kiểm trần ghép tính là vi phạm', async () => {
    const { dev } = await setup('tram_ban', { configure: false });
    const c = dev as unknown as {
      coupledViolations(q: Record<string, number>): { joint: string }[];
    };
    const q: Record<string, number> = { ...zero(), arm_right_shoulder_lift: Number.NaN };
    expect(c.coupledViolations(q).map((v) => v.joint)).toContain('arm_right_shoulder_lift');
  });
});
