// SPDX-License-Identifier: Apache-2.0
// EC.P.18 phần HAL: phát hiện lift kẹt giữa phiên của plugin `faibot_m1_lite` trên robot ảo (setup như
// ./m1lite-sim.test.ts). Không bắt oan lúc khởi động có gia tốc, đảo chiều, bám đích sát vùng chết; khi kẹt thì giữ
// torque lift (chỉ tắt khi plugin khai lift tự hãm, câu R-1).
import {
  ManualClock,
  M1_LITE_SIM_BASE,
  M1_LITE_SIM_LIFT_CAPS,
  M1_LITE_SIM_LIFT_CONTROL,
  M1_LITE_SIM_LIFT_PARAMS,
  VirtualM1Lite,
  type VirtualM1LiteOptions,
} from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import { M1_LITE_LIFT_STALL_GRACE_MS, M1_LITE_LIFT_STALL_MS } from '../src/plugins/m1-lite/spec.ts';
import {
  createM1LitePlugin,
  M1_LITE_LAYOUT_SAMPLES,
  type M1LiteArmDevice,
  type M1LiteLiftOptions,
} from '../src/plugins/m1-lite/index.ts';

const LIFT = 'lift_axis.height_mm';

async function rig(
  o: { layout?: 'single' | 'paired'; calibration?: boolean; selfLocking?: boolean } & Omit<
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
    ...(o.selfLocking ? { selfLocking: true } : {}),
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

/** Chạy `n` tick với đích lift theo `target(tick)`; trả lỗi đầu tiên (nếu có). */
async function run(
  r: Awaited<ReturnType<typeof rig>>,
  n: number,
  target: (k: number, h: number) => number,
): Promise<{ code?: string; detail?: Record<string, unknown> } | null> {
  let h = r.lite.liftHeightMm();
  for (let k = 0; k < n; k++) {
    try {
      const s = await tick(r, target(k, h));
      h = s[LIFT]!;
    } catch (e) {
      return e as { code?: string; detail?: Record<string, unknown> };
    }
  }
  return null;
}

const LIFT_SERVO = 'lift_axis';

describe('EC.P.18 (HAL): lift kẹt giữa phiên, không bắt oan', () => {
  for (const accel of [100, 254]) {
    it(`m1lite.lift.stall.accel${accel}: khởi động từ đứng yên có gia tốc (Acceleration ${accel}), nâng 2 s: không fault`, async () => {
      const r = await homed();
      r.lite.servo(LIFT_SERVO).setRaw('Acceleration', accel);
      const h0 = r.lite.liftHeightMm();
      expect(await run(r, 60, () => h0 + 200)).toBeNull();
      expect(r.lite.liftHeightMm()).toBeGreaterThan(h0 + 5);
    });
  }

  it('m1lite.lift.stall.reverse: đảo chiều nâng/hạ mỗi 0,5 s trong 4 s: không fault', async () => {
    const r = await homed();
    r.lite.servo(LIFT_SERVO).setRaw('Acceleration', 254);
    const h0 = r.lite.liftHeightMm() + 20;
    expect(await run(r, 120, (k) => (Math.floor(k / 15) % 2 === 0 ? h0 + 15 : h0 - 15))).toBeNull();
  });

  it('m1lite.lift.stall.deadband: bám đích sát vùng chết (đích đổi 0,6 mm mỗi 0,3 s) 4 s: không fault', async () => {
    const r = await homed();
    const h0 = r.lite.liftHeightMm() + 10;
    expect(await run(r, 30, () => h0)).toBeNull();
    expect(await run(r, 120, (k) => h0 + (Math.floor(k / 9) % 2 === 0 ? 0.6 : -0.6))).toBeNull();
  });

  it('m1lite.lift.stall.detect: kẹt khi đang nâng: bus.stall lift_stall trong hạn, Goal_Velocity 0, GIỮ torque lift (không tự hãm)', async () => {
    const r = await homed();
    const h0 = r.lite.liftHeightMm();
    expect(await run(r, 15, () => h0 + 200)).toBeNull();
    const t0 = r.clock.now();
    r.lite.inject({ kind: 'lift_stall' });
    const e = await run(r, 30, () => h0 + 200);
    expect(e).toMatchObject({ code: 'bus.stall', detail: { reason: 'lift_stall', latched: 1 } });
    expect(r.clock.now() - t0).toBeLessThanOrEqual(
      M1_LITE_LIFT_STALL_GRACE_MS + M1_LITE_LIFT_STALL_MS + 100,
    );
    const lift = r.lite.servo(LIFT_SERVO);
    expect(lift.getRaw('Goal_Velocity')).toBe(0);
    expect(lift.getRaw('Torque_Enable')).toBe(1);
  });

  it('m1lite.lift.stall.self_locking: plugin khai lift tự hãm thì tắt torque lift khi kẹt', async () => {
    const r = await homed({ selfLocking: true });
    const h0 = r.lite.liftHeightMm();
    expect(await run(r, 15, () => h0 + 200)).toBeNull();
    r.lite.inject({ kind: 'lift_stall' });
    const e = await run(r, 30, () => h0 + 200);
    expect(e).toMatchObject({ code: 'bus.stall', detail: { reason: 'lift_stall' } });
    expect(r.lite.servo(LIFT_SERVO).getRaw('Torque_Enable')).toBe(0);
  });
});
