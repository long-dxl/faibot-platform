// SPDX-License-Identifier: Apache-2.0
// ML.6 (lane m1lite-sim): plugin thật `faibot_m1_lite` trên robot ảo `VirtualM1Lite` của @faibotic/sim, cấu hình test
// có khai `base` và `lift` (số giả của gói sim, không phải số robot):
// - bản chép file cấu hình và bảng model trong gói sim trùng bản gốc của plugin (single, paired);
// - kết nối, calibration LeRobot của robot ảo, configure (bánh chế độ vận tốc), về gốc lift bằng công tắc ảo, lift tới
//   đích theo vòng P của plugin, độ cao plugin đọc khớp độ cao thật của robot ảo;
// - mỗi lỗi giả của robot ảo bật tắt được và gây đúng mã lỗi ở plugin.
import {
  ManualClock,
  m1LiteSimServos,
  M1_LITE_SIM_BASE,
  M1_LITE_SIM_LAYOUT_SAMPLES,
  M1_LITE_SIM_LIFT_CAPS,
  M1_LITE_SIM_LIFT_CONTROL,
  M1_LITE_SIM_LIFT_PARAMS,
  M1_LITE_SIM_MODEL_NUMBERS,
  parseM1LiteSimLayout,
  VirtualM1Lite,
  type M1LiteSimFault,
  type VirtualM1LiteOptions,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  createM1LitePlugin,
  m1LitePhysicalServos,
  M1_LITE_LAYOUT_SAMPLES,
  M1_LITE_SERVO_MODELS,
  resolveM1LiteLayout,
  type M1LiteArmDevice,
  type M1LiteLiftOptions,
} from '../src/plugins/m1-lite/index.ts';

const LAYOUTS = ['single', 'paired'] as const;
const LIFT = 'lift_axis.height_mm';

async function rig(
  o: { layout?: 'single' | 'paired'; calibration?: boolean } & Omit<
    VirtualM1LiteOptions,
    'clock' | 'layout'
  > = {},
) {
  const name = o.layout ?? 'single';
  // `ordered`: plugin đọc hai bus song song, hai bus chờ chồng nhau phải dậy đúng thứ tự thời gian
  const clock = new ManualClock(0, { ordered: true });
  const lite = new VirtualM1Lite({ ...o, clock, layout: name });
  const lift: M1LiteLiftOptions = {
    caps: M1_LITE_SIM_LIFT_CAPS,
    leadMmPerRev: M1_LITE_SIM_LIFT_PARAMS.leadMmPerRev,
    direction: M1_LITE_SIM_LIFT_PARAMS.direction,
    switchHeightMm: M1_LITE_SIM_LIFT_PARAMS.switchHeightMm,
    ...M1_LITE_SIM_LIFT_CONTROL,
    homeSwitch: lite.homeSwitch,
  };
  const plugin = createM1LitePlugin({
    layout: M1_LITE_LAYOUT_SAMPLES[name],
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleep(ms) },
    base: M1_LITE_SIM_BASE,
    lift,
  });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of lite.layout.buses) {
    transports[b] = new FakeSerialTransport(lite.bus(b));
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const dev = (await plugin.connect({ transports })) as M1LiteArmDevice;
  if (o.calibration !== false) await dev.applyCalibration(lite.calibration());
  return { clock, lite, dev, plugin };
}

/** Về gốc xong, đã configure. */
async function homed(o: Parameters<typeof rig>[0] = {}) {
  const r = await rig({ liftHeightMm: 40, ...o });
  await r.dev.configure();
  await r.dev.homeLift();
  return r;
}

/** Một tick 30 Hz: đọc rồi gửi lệnh lift (đích kẹp ±maxLead quanh độ cao đọc như runtime). */
async function tick(r: Awaited<ReturnType<typeof rig>>, liftTarget?: number) {
  r.clock.advance(1000 / 30);
  const s = await r.dev.readState();
  if (liftTarget !== undefined) {
    const h = s[LIFT]!;
    const lead = M1_LITE_SIM_LIFT_CAPS.maxLeadMm;
    await r.dev.sendAction({ [LIFT]: Math.min(h + lead, Math.max(h - lead, liftTarget)) });
  }
  return s;
}

async function code(
  p: Promise<unknown>,
): Promise<{ code: string; detail: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    return e as { code: string; detail: Record<string, unknown> };
  }
  throw new Error('không ném');
}

describe('m1lite.sim.layout: bản chép trong gói sim trùng plugin', () => {
  for (const name of LAYOUTS) {
    it(`m1lite.sim.layout.${name}: mọi servo (tên, vai trò, bus, ID, model, dấu B) trùng m1LitePhysicalServos`, () => {
      const hal = m1LitePhysicalServos(resolveM1LiteLayout(M1_LITE_LAYOUT_SAMPLES[name]));
      const sim = m1LiteSimServos(parseM1LiteSimLayout(M1_LITE_SIM_LAYOUT_SAMPLES[name]));
      expect(
        sim.map(({ name: n, role, bus, id, model }) => ({ name: n, role, bus, id, model })),
      ).toEqual(
        hal.map(({ name: n, role, bus, id, model }) => ({ name: n, role, bus, id, model })),
      );
      const layout = resolveM1LiteLayout(M1_LITE_LAYOUT_SAMPLES[name]);
      for (const s of sim.filter((x) => x.role === 'pair_b'))
        expect(s.sign).toBe(layout.arm[s.joint!]!.b!.sign);
    });
  }

  it('m1lite.sim.models: Model_Number của robot ảo trùng bảng model của plugin', () => {
    expect(
      Object.fromEntries(Object.entries(M1_LITE_SERVO_MODELS).map(([k, v]) => [k, v.modelNumber])),
    ).toEqual(M1_LITE_SIM_MODEL_NUMBERS);
  });
});

describe('ML.6 plugin trên VirtualM1Lite', () => {
  for (const name of LAYOUTS) {
    it(`ml6.connect.${name}: calibration của robot ảo hợp lệ; readState theo góc thật; configure bật bánh chế độ vận tốc; lift chưa về gốc`, async () => {
      const r = await rig({
        layout: name,
        pose: { arm_left_elbow_flex: 12, arm_right_shoulder_pan: -7 },
      });
      expect(r.plugin.calibration.validate(r.lite.calibration())).toEqual([]);
      const s = await r.dev.readState();
      expect(s['arm_left_elbow_flex.pos']).toBeCloseTo(12, 1);
      expect(s['arm_right_shoulder_pan.pos']).toBeCloseTo(-7, 1);
      expect(s['arm_left_wrist_flex.pos']).toBeCloseTo(0, 1);
      // rig khai lift (lift mở) mà chưa về gốc: NaN; lift khoá thì 0 (m1lite.io.state)
      expect(Number.isNaN(s[LIFT])).toBe(true);
      await r.dev.configure();
      for (const w of ['base_left_wheel', 'base_back_wheel', 'base_right_wheel']) {
        const v = r.lite.servo(w);
        expect([
          v.getRaw('Operating_Mode'),
          v.getRaw('Acceleration'),
          v.getRaw('Torque_Enable'),
        ]).toEqual([1, M1_LITE_SIM_BASE.accelerationReg, 1]);
      }
      expect(r.dev.wheelsEnabled).toBe(true);
      expect(r.lite.servo('lift_axis').getRaw('Torque_Enable')).toBe(0);
      // tay giữ lực: người cầm không đẩy được
      expect(r.lite.setJoints({ arm_left_elbow_flex: 30 })).toEqual([]);
    });
  }

  it('ml6.home: về gốc lift trên robot ảo (công tắc ảo nối homeSwitch) thành công; độ cao plugin khớp độ cao thật', async () => {
    const r = await rig({ liftHeightMm: 60 });
    await r.dev.configure();
    const t0 = r.clock.now();
    await r.dev.homeLift();
    expect(r.dev.liftHomed()).toBe(true);
    // 60 mm ở 20 mm/s
    expect(r.clock.now() - t0).toBeGreaterThan(2900);
    expect(r.clock.now() - t0).toBeLessThan(M1_LITE_SIM_LIFT_CAPS.homingTimeoutMs);
    expect(r.lite.homeSwitchPressed()).toBe(true);
    const zero = r.lite.liftHeightMm();
    expect(zero).toBeLessThanOrEqual(0);
    expect(zero).toBeGreaterThan(-0.6);
    const s = await tick(r);
    expect(Math.abs(s[LIFT]!)).toBeLessThan(0.5);
    expect(Math.abs(r.lite.liftHeightMm() - zero - s[LIFT]!)).toBeLessThan(0.05);
  });

  it('ml6.lift_move: lệnh lift qua plugin (vòng P, kẹp ±maxLead) đưa robot ảo tới 200 mm qua nhiều vòng encoder; độ cao đọc khớp thật', async () => {
    const r = await homed();
    const zero = r.lite.liftHeightMm();
    for (let i = 0; i < 30 * 8; i++) await tick(r, 200);
    const s = await tick(r, 200);
    expect(Math.abs(s[LIFT]! - 200)).toBeLessThan(1);
    expect(Math.abs(r.lite.liftHeightMm() - zero - s[LIFT]!)).toBeLessThan(0.2);
    // xuống lại 20 mm
    for (let i = 0; i < 30 * 8; i++) await tick(r, 20);
    const d = await tick(r, 20);
    expect(Math.abs(d[LIFT]! - 20)).toBeLessThan(1);
    expect(Math.abs(r.lite.liftHeightMm() - zero - d[LIFT]!)).toBeLessThan(0.2);
  });

  describe('lỗi giả → mã lỗi ở plugin', () => {
    it('ml6.fault.lift_stall: lift kẹt khi về gốc → hal.lift_homing_timeout (stall), tắt torque lift; gỡ lỗi thì về gốc được', async () => {
      const r = await rig({ liftHeightMm: 40 });
      await r.dev.configure();
      const h = r.lite.inject({ kind: 'lift_stall' });
      const e = await code(r.dev.homeLift());
      expect(e.code).toBe('hal.lift_homing_timeout');
      expect(e.detail['reason']).toBe('stall');
      expect(r.lite.servo('lift_axis').getRaw('Torque_Enable')).toBe(0);
      expect(r.dev.liftHomed()).toBe(false);
      h.clear();
      await r.dev.homeLift();
      expect(r.dev.liftHomed()).toBe(true);
    });

    it('ml6.fault.lift_read_drop: lỡ 1 và 2 gói đọc lift liên tiếp → vẫn về gốc, độ cao đúng; lỡ 3 → hal.lift_not_homed (missed), tắt lift', async () => {
      const r = await homed();
      for (let i = 0; i < 30; i++) await tick(r, 100);
      for (const n of [1, 2]) {
        const h = r.lite.inject({ kind: 'lift_read_drop', count: n });
        for (let i = 0; i < n; i++) await tick(r, 100);
        expect(h.active).toBe(false);
        const s = await tick(r, 100);
        expect(r.dev.liftHomed()).toBe(true);
        expect(Math.abs(r.lite.liftHeightMm() - s[LIFT]!)).toBeLessThan(5);
      }
      r.lite.inject({ kind: 'lift_read_drop' });
      await tick(r, 100);
      await tick(r, 100);
      const e = await code(tick(r, 100));
      expect(e.code).toBe('hal.lift_not_homed');
      expect(e.detail['reason']).toBe('missed');
      expect(r.dev.liftHomed()).toBe(false);
      r.lite.clearFaults();
      expect(r.lite.servo('lift_axis').getRaw('Torque_Enable')).toBe(0);
    });

    const power: readonly { name: string; fault: M1LiteSimFault; servos: string }[] = [
      {
        name: 'servo',
        fault: { kind: 'power_loss', servo: 'arm_right_wrist_flex' },
        servos: 'arm_right_wrist_flex',
      },
      { name: 'bus', fault: { kind: 'power_loss', bus: 'right' }, servos: 'arm_right_' },
    ];
    for (const p of power) {
      it(`ml6.fault.power_${p.name}: mất nguồn ${p.name === 'bus' ? 'cả bus right' : 'một servo tay'} → hal.motor_missing (power_silent), tắt mọi servo, lift về chưa về gốc; có nguồn lại thì bật lại được`, async () => {
        const r = await homed();
        await tick(r);
        const h = r.lite.inject(p.fault);
        const e = await code(tick(r));
        expect(e.code).toBe('hal.motor_missing');
        expect(e.detail['reason']).toBe('power_silent');
        expect(String(e.detail['motor'])).toContain(p.servos);
        expect(r.dev.liftHomed()).toBe(false);
        expect(r.lite.servo('arm_left_elbow_flex').getRaw('Torque_Enable')).toBe(0);
        h.clear();
        // servo im lặng nên không đọc lại được torque: plugin đã đi đường khẩn, cần resume
        r.dev.clearFault();
        r.dev.resume();
        await r.dev.setTorque(true);
        await tick(r);
        expect(r.lite.servo('arm_right_wrist_flex').getRaw('Torque_Enable')).toBe(1);
      });
    }

    it('ml6.fault.power_cycle: servo tay mất nguồn rồi có lại giữa hai lần đọc (torque tự tắt) → hal.torque_enable_failed (power_cycle)', async () => {
      const r = await homed();
      await tick(r);
      r.lite.inject({ kind: 'power_loss', servo: 'arm_left_gripper' }).clear();
      expect(r.lite.servo('arm_left_gripper').getRaw('Torque_Enable')).toBe(0);
      type Err = { code: string; detail: Record<string, unknown> };
      let e: Err | null = null;
      for (let i = 0; i < 16 && !e; i++) {
        try {
          await tick(r);
        } catch (x) {
          e = x as Err;
        }
      }
      expect(e?.code).toBe('hal.torque_enable_failed');
      expect(e?.detail['reason']).toBe('power_cycle');
    });

    it('ml6.fault.power_lift: lift mất nguồn khi đã về gốc → đọc lift lỡ 3 lần → hal.lift_not_homed (missed)', async () => {
      const r = await homed();
      await tick(r);
      r.lite.inject({ kind: 'power_loss', servo: 'lift_axis' });
      await tick(r);
      await tick(r);
      const e = await code(tick(r));
      expect(e.code).toBe('hal.lift_not_homed');
      expect(e.detail['reason']).toBe('missed');
    });

    it('ml6.fault.wheel_stall: bánh kẹt bị lệnh chạy → chẩn đoán của plugin báo bus.stall đúng bánh đó; gỡ lỗi thì hết', async () => {
      const r = await rig();
      await r.dev.configure();
      const h = r.lite.inject({ kind: 'wheel_stall', wheel: 'base_back_wheel' });
      // lệnh quay tại chỗ qua plugin; không gọi readState (vòng nóng chốt bus.stall, test m1lite-base) để xem chẩn đoán
      await r.dev.sendAction({ 'x.vel': 0, 'y.vel': 0, 'theta.vel': 30 });
      r.clock.advance(1100);
      const d = await r.dev.diagnose();
      const of = (m: string) => d.find((x) => x.motor === m);
      expect(of('base_back_wheel')?.code).toBe('bus.stall');
      expect(of('base_left_wheel')?.code).toBeNull();
      expect(r.lite.basePose()).not.toEqual({ x: 0, y: 0, thetaDeg: 0 });
      h.clear();
      const d2 = await r.dev.diagnose();
      expect(d2.find((x) => x.motor === 'base_back_wheel')?.code).toBeNull();
    });
  });
});
