// SPDX-License-Identifier: Apache-2.0
// Đế của plugin `faibot_m1_lite` trên robot ảo `VirtualM1Lite` (cấu hình test có khai `base`, số giả của gói sim):
// - `sendAction` đổi `x.vel`, `y.vel`, `theta.vel` ra Goal_Velocity 3 bánh đúng động học dùng chung (`omni.ts`), kẹp
//   `maxWheelRaw` bằng co tỉ lệ cả 3 bánh; `readState` trả vận tốc thân từ Present_Velocity;
// - mọi đường dừng (tắt torque, ngắt, dừng khẩn, lỗi chốt, mất số đọc bánh) đưa Goal_Velocity bánh về 0;
// - bánh kẹt phát hiện trong `readState` → chốt `bus.stall` (`latched`), bánh về 0 và tắt torque;
// - không khai `base`: không gói nào tới bánh ngoài Torque_Enable 0 (ghi 0, đọc).
import { BASE_VELOCITY_KEYS } from '@faibotic/contracts';
import {
  ManualClock,
  M1_LITE_SIM_BASE,
  VirtualM1Lite,
  type VbusRequest,
  type VirtualM1LiteOptions,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { bodyToWheelDegps, bodyToWheelRaw, STEPS_PER_DEG } from '../src/omni.ts';
import {
  createM1LitePlugin,
  m1LitePhysicalServos,
  M1_LITE_LAYOUT_SAMPLES,
  M1_LITE_WHEEL_STALL_MS,
  resolveM1LiteLayout,
  type M1LiteArmDevice,
} from '../src/plugins/m1-lite/index.ts';

const WHEELS = M1_LITE_SIM_BASE.wheels.map((w) => w.servo);
const [KX, KY, KT] = BASE_VELOCITY_KEYS;
const TORQUE_ENABLE = 40;
const LOCK = 55;
const GOAL_VELOCITY = 46;

async function rig(
  o: { layout?: 'single' | 'paired'; lockedBase?: boolean } & Omit<
    VirtualM1LiteOptions,
    'clock' | 'layout'
  > = {},
) {
  const name = o.layout ?? 'single';
  const clock = new ManualClock();
  const { lockedBase, ...sim } = o;
  const lite = new VirtualM1Lite({ ...sim, clock, layout: name });
  const plugin = createM1LitePlugin({
    layout: M1_LITE_LAYOUT_SAMPLES[name],
    clock: { now: () => clock.now(), sleep: (ms) => clock.sleep(ms) },
    ...(lockedBase ? {} : { base: M1_LITE_SIM_BASE }),
  });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const b of lite.layout.buses) {
    transports[b] = new FakeSerialTransport(lite.bus(b));
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const dev = (await plugin.connect({ transports })) as M1LiteArmDevice;
  await dev.applyCalibration(lite.calibration());
  const goals = () => WHEELS.map((w) => lite.servo(w).get('Goal_Velocity'));
  const torque = () => WHEELS.map((w) => lite.servo(w).getRaw('Torque_Enable'));
  return {
    clock,
    lite,
    dev,
    goals,
    torque,
    layout: resolveM1LiteLayout(M1_LITE_LAYOUT_SAMPLES[name]),
  };
}
type Rig = Awaited<ReturnType<typeof rig>>;

async function tick(r: Rig, v?: { x?: number; y?: number; theta?: number }) {
  r.clock.advance(1000 / 30);
  const s = await r.dev.readState();
  if (v) await r.dev.sendAction({ [KX]: v.x ?? 0, [KY]: v.y ?? 0, [KT]: v.theta ?? 0 });
  return s;
}

async function caught(
  p: Promise<unknown>,
): Promise<{ code: string; detail: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    return e as { code: string; detail: Record<string, unknown> };
  }
  throw new Error('không ném');
}

/** Mọi ID mà một gói chạm tới. */
function touched(r: VbusRequest): number[] {
  if (r.instruction === 0x82) return [...r.params.slice(2)];
  if (r.instruction === 0x83) {
    const len = r.params[1]!;
    const ids: number[] = [];
    for (let i = 2; i < r.params.length; i += len + 1) ids.push(r.params[i]!);
    return ids;
  }
  return [r.id];
}

describe('m1lite.base: đế trên VirtualM1Lite', () => {
  it('m1lite.base.send: .vel → Goal_Velocity 3 bánh đúng bodyToWheelRaw (thứ tự base.wheels), một SYNC_WRITE', async () => {
    const r = await rig();
    await r.dev.configure();
    let seed = 3;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
    for (let i = 0; i < 50; i++) {
      const v = { x: 0.15 * rnd(), y: 0.15 * rnd(), theta: 40 * rnd() };
      const from = r.lite.bus('left').received.length;
      await r.dev.sendAction({ [KX]: v.x, [KY]: v.y, [KT]: v.theta });
      expect(r.goals()).toEqual(bodyToWheelRaw(v, M1_LITE_SIM_BASE, M1_LITE_SIM_BASE.maxWheelRaw));
      const vel = r.lite
        .bus('left')
        .received.slice(from)
        .filter((p) => p.instruction === 0x83 && p.params[0] === GOAL_VELOCITY);
      expect(vel).toHaveLength(1);
    }
    expect(r.dev.lastRejected()).toEqual([]);
  });

  it('m1lite.base.saturate: lệnh quá maxWheelRaw → co tỉ lệ cả 3 bánh (giữ hướng), bánh lớn nhất = maxWheelRaw, báo lastClamped', async () => {
    const r = await rig();
    await r.dev.configure();
    const v = { x: 0.5, y: 0.2, theta: 120 };
    await r.dev.sendAction({ [KX]: v.x, [KY]: v.y, [KT]: v.theta });
    const g = r.goals();
    const max = M1_LITE_SIM_BASE.maxWheelRaw;
    expect(Math.max(...g.map(Math.abs))).toBe(max);
    const want = bodyToWheelDegps(v, M1_LITE_SIM_BASE).map((d) => d * STEPS_PER_DEG);
    const k = max / Math.max(...want.map(Math.abs));
    for (let i = 0; i < 3; i++) expect(Math.abs(g[i]! - want[i]! * k)).toBeLessThanOrEqual(0.5);
    expect([...r.dev.lastClamped()].sort()).toEqual([KX, KY, KT].sort());
  });

  it('m1lite.base.read: lệnh hằng → readState trả vận tốc thân ≈ lệnh (động học ngược từ Present_Velocity); tư thế robot ảo đi đúng', async () => {
    const r = await rig();
    await r.dev.configure();
    const v = { x: 0.1, y: -0.05, theta: 20 };
    let s: Record<string, number> = {};
    for (let i = 0; i < 60; i++) s = await tick(r, v);
    expect(s[KX]).toBeCloseTo(v.x, 3);
    expect(s[KY]).toBeCloseTo(v.y, 3);
    expect(s[KT]).toBeCloseTo(v.theta, 1);
    // 2 s quay 20 độ/s, trừ phần tăng tốc
    expect(r.lite.basePose().thetaDeg).toBeGreaterThan(35);
    expect(r.lite.basePose().thetaDeg).toBeLessThan(40.5);
  });

  it('m1lite.base.nonfinite: một khoá .vel không hữu hạn → cả ba bị bỏ, bánh nhận 0', async () => {
    const r = await rig();
    await r.dev.configure();
    await r.dev.sendAction({ [KX]: 0.1, [KY]: 0, [KT]: 0 });
    expect(r.goals().some((g) => g !== 0)).toBe(true);
    await r.dev.sendAction({ [KX]: Number.NaN, [KY]: 0, [KT]: 0 });
    expect(r.goals()).toEqual([0, 0, 0]);
    expect([...r.dev.lastRejected()].sort()).toEqual([KX, KY, KT].sort());
  });

  it('m1lite.base.not_enabled: đế khai mà chưa configure (bánh chưa bật) → .vel bị bỏ, không gói nào tới bánh', async () => {
    const r = await rig();
    const from = r.lite.bus('left').received.length;
    await r.dev.sendAction({ [KX]: 0.1, [KY]: 0, [KT]: 0 });
    expect([...r.dev.lastRejected()].sort()).toEqual([KX, KY, KT].sort());
    expect(r.lite.bus('left').received.slice(from)).toHaveLength(0);
  });

  describe('đường dừng → Goal_Velocity bánh 0', () => {
    async function moving(o: Parameters<typeof rig>[0] = {}) {
      const r = await rig(o);
      await r.dev.configure();
      for (let i = 0; i < 10; i++) await tick(r, { theta: 30 });
      expect(r.goals().every((g) => g !== 0)).toBe(true);
      return r;
    }

    it('m1lite.base.stop.torque_off: setTorque(false) → bánh 0 rồi tắt torque', async () => {
      const r = await moving();
      await r.dev.setTorque(false);
      expect(r.goals()).toEqual([0, 0, 0]);
      expect(r.torque()).toEqual([0, 0, 0]);
    });

    it('m1lite.base.stop.disconnect: ngắt → bánh 0', async () => {
      const r = await moving();
      await r.dev.disconnect();
      expect(r.goals()).toEqual([0, 0, 0]);
      expect(r.torque()).toEqual([0, 0, 0]);
    });

    it('m1lite.base.stop.estop: dừng khẩn → gói tắt torque trước, rồi Goal_Velocity 0 cho bánh', async () => {
      const r = await moving();
      const from = r.lite.bus('left').received.length;
      await r.dev.emergencyTorqueOff();
      expect(await r.dev.velocityStop).toBe(true);
      expect(r.torque()).toEqual([0, 0, 0]);
      expect(r.goals()).toEqual([0, 0, 0]);
      const rec = r.lite.bus('left').received.slice(from);
      const off = rec.findIndex((p) => p.id === 0xfe && p.params[0] === TORQUE_ENABLE);
      const vel = rec.findIndex((p) => p.instruction === 0x83 && p.params[0] === GOAL_VELOCITY);
      expect(off).toBeGreaterThanOrEqual(0);
      expect(vel).toBeGreaterThan(off);
    });

    it('m1lite.base.stop.pair_fault: lỗi cặp (paired, servo B báo lỗi) khi đế đang chạy → bánh 0, lệnh sau bị từ chối', async () => {
      const r = await moving({ layout: 'paired' });
      const b = m1LitePhysicalServos(r.layout).find((s) => s.name === 'arm_left_elbow_flex_b')!;
      r.lite.bus(b.bus).setCondition(b.id, 'overheat');
      const e = await caught(tick(r, { theta: 30 }));
      expect(e.code).toBe('hal.pair_mismatch');
      expect(r.goals()).toEqual([0, 0, 0]);
      await expect(r.dev.sendAction({ [KT]: 30 })).rejects.toMatchObject({
        code: 'hal.pair_mismatch',
      });
      expect(r.goals()).toEqual([0, 0, 0]);
    });

    it('m1lite.base.stop.read_loss: bánh mất nguồn (không đọc được Present_Velocity) → bánh còn lại về 0, chốt hal.motor_missing', async () => {
      const r = await moving();
      r.lite.inject({ kind: 'power_loss', servo: 'base_left_wheel' });
      const e = await caught(tick(r, { theta: 30 }));
      expect(e.code).toBe('hal.motor_missing');
      expect(String(e.detail['motor'])).toContain('base_left_wheel');
      for (const w of ['base_back_wheel', 'base_right_wheel']) {
        expect(r.lite.servo(w).get('Goal_Velocity'), w).toBe(0);
        expect(r.lite.servo(w).getRaw('Torque_Enable'), w).toBe(0);
      }
    });
  });

  describe('bánh kẹt trong vòng nóng', () => {
    it(`m1lite.base.stall: bánh kẹt có lệnh mà không quay ≥ ${M1_LITE_WHEEL_STALL_MS} ms → bus.stall (wheel_stall, latched), bánh 0 và tắt torque, lệnh sau bị từ chối`, async () => {
      const r = await rig();
      await r.dev.configure();
      r.lite.inject({ kind: 'wheel_stall', wheel: 'base_back_wheel' });
      const t0 = r.clock.now();
      let e = null as { code: string; detail: Record<string, unknown> } | null;
      for (let i = 0; i < 60 && !e; i++) {
        try {
          await tick(r, { theta: 30 });
        } catch (x) {
          e = x as typeof e;
        }
      }
      expect(e?.code).toBe('bus.stall');
      expect(e?.detail).toMatchObject({
        reason: 'wheel_stall',
        motor: 'base_back_wheel',
        latched: 1,
      });
      const dt = r.clock.now() - t0;
      expect(dt).toBeGreaterThanOrEqual(M1_LITE_WHEEL_STALL_MS);
      expect(dt).toBeLessThan(M1_LITE_WHEEL_STALL_MS + 200);
      expect(r.goals()).toEqual([0, 0, 0]);
      expect(r.torque()).toEqual([0, 0, 0]);
      expect(r.dev.wheelsEnabled).toBe(false);
      await expect(r.dev.sendAction({ [KT]: 30 })).rejects.toMatchObject({ code: 'bus.stall' });
      // tay vẫn giữ lực (chỉ bánh tắt); gỡ chốt và configure lại thì đế chạy lại
      expect(r.lite.servo('arm_left_elbow_flex').getRaw('Torque_Enable')).toBe(1);
      r.lite.clearFaults();
      r.dev.clearFault();
      await r.dev.configure();
      for (let i = 0; i < 30; i++) await tick(r, { theta: 30 });
      expect(r.dev.fault).toBeNull();
    });

    it('m1lite.base.overload: bánh kẹt với lệnh nhỏ (dưới ngưỡng "không quay") → servo báo OVERLOAD → bus.stall (wheel_overload)', async () => {
      const r = await rig();
      await r.dev.configure();
      r.lite.inject({ kind: 'wheel_stall', wheel: 'base_right_wheel' });
      // ~50 bước/s mỗi bánh: dưới M1_LITE_WHEEL_STALL_MIN_CMD
      const theta = 1.75;
      expect(
        Math.max(...bodyToWheelRaw({ x: 0, y: 0, theta }, M1_LITE_SIM_BASE, 3000).map(Math.abs)),
      ).toBeLessThan(100);
      let e = null as { code: string; detail: Record<string, unknown> } | null;
      for (let i = 0; i < 60 && !e; i++) {
        try {
          await tick(r, { theta });
        } catch (x) {
          e = x as typeof e;
        }
      }
      expect(e?.code).toBe('bus.stall');
      expect(e?.detail).toMatchObject({
        reason: 'wheel_overload',
        motor: 'base_right_wheel',
        latched: 1,
      });
      expect(r.goals()).toEqual([0, 0, 0]);
    });
  });

  // "Tắt torque" ở đây là cặp Torque_Enable 0, Lock 0 như `disable_torque` của LeRobot (đường tắt chung của HAL).
  it('m1lite.base.locked: không khai base → configure, lệnh .vel, đọc, tắt torque, dừng khẩn, ngắt: bánh chỉ nhận gói tắt torque (Torque_Enable 0, Lock 0) hay đọc Torque_Enable', async () => {
    const r = await rig({ lockedBase: true });
    const ids = new Set(
      m1LitePhysicalServos(r.layout)
        .filter((s) => s.role === 'wheel')
        .map((s) => s.id),
    );
    const bus = r.layout.wheels['base_left_wheel']!.bus;
    const from = r.lite.bus(bus).received.length;
    await r.dev.configure();
    for (let i = 0; i < 10; i++) await tick(r, { x: 0.1, theta: 30 });
    expect([...r.dev.lastRejected()].sort()).toEqual([KX, KY, KT].sort());
    const s = await tick(r);
    expect([s[KX], s[KY], s[KT]]).toEqual([0, 0, 0]);
    await r.dev.setTorque(false);
    await r.dev.emergencyTorqueOff();
    await r.dev.velocityStop;
    r.dev.resume();
    await r.dev.disconnect();
    const wheelPkts = r.lite
      .bus(bus)
      .received.slice(from)
      .filter((p) => touched(p).some((id) => ids.has(id)));
    expect(wheelPkts.length).toBeGreaterThan(0);
    for (const p of wheelPkts) {
      const reg = p.params[0]!;
      expect([TORQUE_ENABLE, LOCK], `lệnh ${p.instruction} thanh ghi ${reg}`).toContain(reg);
      if (reg === LOCK) expect(p.instruction).toBe(0x03);
      if (p.instruction === 0x03) expect(p.params[1]).toBe(0);
      if (p.instruction === 0x83) {
        const len = p.params[1]!;
        for (let i = 2; i < p.params.length; i += len + 1) {
          if (ids.has(p.params[i]!)) expect(p.params[i + 1]).toBe(0);
        }
      }
    }
    expect(r.goals()).toEqual([0, 0, 0]);
    expect(r.torque()).toEqual([0, 0, 0]);
  });
});
