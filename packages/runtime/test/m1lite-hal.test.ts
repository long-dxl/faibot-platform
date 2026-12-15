// SPDX-License-Identifier: Apache-2.0
// Plugin thật `faibot_m1_lite` của @faibotic/hal qua phần kiểm plugin của runtime (`device.ts`): nạp được với cấu hình
// single (mặc định) và paired, có và không có lift (cấu hình test); đế khoá, lift khoá khi không khai; biên lệnh từ
// thiết bị không có trục đế và lift khoá; control.worker mặc định có plugin này, bus ảo nối robot ảo (đế, lift khoá), cổng thật bị chặn.
import type { ArmPlugin, ContractError, LeRobotCalibration } from '@faibotic/contracts';
import {
  createM1LitePlugin,
  m1LiteBusIds,
  m1LiteCalibrationServos,
  m1LitePhysicalServos,
  M1_LITE_FEATURES,
  M1_LITE_LAYOUT_SAMPLES,
  M1_LITE_ROBOT_TYPE,
  resolveM1LiteLayout,
  type M1LiteArmDevice,
} from '@faibotic/hal';
import { VirtualStsBus } from '@faibotic/sim';
import { FakeSerialTransport } from '@faibotic/transport';
import { describe, expect, it } from 'vitest';
import {
  checkPluginSupport,
  deviceCommandBounds,
  hasExtraServos,
  isJointLocked,
  jointKeyOf,
  servoNamesOf,
} from '../src/device.ts';
import { toContractError, VirtualClock } from '../src/index.ts';
import { createControlRuntime } from '../src/worker/index.ts';

const LIFT = {
  caps: { minMm: 0, maxMm: 500, maxLeadMm: 50, stepMmPerTick: 5, homingTimeoutMs: 15_000 },
  leadMmPerRev: 131,
  direction: 1 as const,
  maxSpeedMmS: 100,
  kpPerS: 4,
  homingSpeedMmS: 20,
  switchHeightMm: 0,
  torqueLimit: 600,
  homeSwitch: () => Promise.resolve(false),
};

async function connect(name: 'single' | 'paired', lift = false) {
  const raw = M1_LITE_LAYOUT_SAMPLES[name];
  const layout = resolveM1LiteLayout(raw);
  const plugin: ArmPlugin = createM1LitePlugin({ layout: raw, ...(lift ? { lift: LIFT } : {}) });
  const transports: Record<string, FakeSerialTransport> = {};
  for (const [b, ids] of Object.entries(m1LiteBusIds(layout))) {
    transports[b] = new FakeSerialTransport(new VirtualStsBus({ ids }));
    await transports[b].open({ baudRate: 1_000_000 });
  }
  const device = (await plugin.connect({ transports })) as M1LiteArmDevice;
  return { layout, plugin, device };
}

describe('m1lite.runtime: plugin faibot_m1_lite qua kiểm plugin của runtime', () => {
  for (const name of ['single', 'paired'] as const) {
    for (const lift of [false, true]) {
      it(`m1lite.runtime.check.${name}${lift ? '.lift' : ''}: checkPluginSupport nhận plugin; 16 khoá đúng thứ tự; đế khoá; lift ${lift ? 'mở' : 'khoá'}`, async () => {
        const { plugin, device, layout } = await connect(name, lift);
        expect(() => checkPluginSupport(plugin, device)).not.toThrow();
        expect(plugin.joints.map(jointKeyOf)).toEqual(M1_LITE_FEATURES);
        const locked = plugin.joints
          .filter((j) => isJointLocked(plugin.capabilities, j))
          .map(jointKeyOf);
        expect(locked).toEqual([
          'x.vel',
          'y.vel',
          'theta.vel',
          ...(lift ? [] : ['lift_axis.height_mm']),
        ]);
        // báo cáo dừng khẩn theo servo: đủ mọi servo vật lý trong file (B, bánh, lift)
        expect([...servoNamesOf(plugin)].sort()).toEqual(
          m1LitePhysicalServos(layout)
            .map((s) => s.name)
            .sort(),
        );
        expect(hasExtraServos(plugin)).toBe(true);
      });
    }
  }

  it('m1lite.runtime.bounds: biên lệnh từ thiết bị: 12 khớp tay; trục đế và lift khoá bị từ chối', async () => {
    const { plugin, device, layout } = await connect('paired');
    const cal: Record<string, LeRobotCalibration[string]> = {};
    for (const s of m1LiteCalibrationServos(layout)) {
      cal[s.name] =
        s.role === 'wheel'
          ? { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 }
          : { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 1024, range_max: 3072 };
    }
    await device.applyCalibration(cal);
    const r = deviceCommandBounds(plugin, () => device.commandBounds(), M1_LITE_FEATURES);
    expect(Object.keys(r.bounds)).toEqual(M1_LITE_FEATURES.slice(0, 12));
    expect(r.rejected).toEqual(['x.vel', 'y.vel', 'theta.vel', 'lift_axis.height_mm']);
    // giới hạn mềm P-L (khuỷu −10..127°) giao biên calibration (≈ ±90°)
    expect(r.bounds['arm_left_elbow_flex.pos']!.min).toBe(-10);
    expect(r.bounds['arm_left_elbow_flex.pos']!.max).toBeCloseTo(90.022, 3);
  });
});

describe('m1lite.runtime.worker: đăng ký trong control.worker', () => {
  async function err(p: Promise<unknown>, clock: VirtualClock): Promise<ContractError> {
    try {
      await clock.drive(p);
    } catch (e) {
      return toContractError(e);
    }
    throw new Error('không ném');
  }

  it('m1lite.worker.fake: loại faibot_m1_lite có trong plugin mặc định; bus ảo nối VirtualM1Lite; đế và lift khoá', async () => {
    const clock = new VirtualClock();
    const rt = createControlRuntime({ clock, emit: () => undefined });
    await clock.drive(
      rt.connect({
        role: 'follower',
        type: M1_LITE_ROBOT_TYPE,
        buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
      }),
    );
    const info = await rt.describeArm('follower');
    expect(info?.capabilities.base).toBeUndefined();
    expect(info?.capabilities.lift).toBeUndefined();
    const e = await err(rt.homeLift(), clock);
    expect(e.code).not.toBe('runtime.internal');
  });

  it('m1lite.worker.webserial: qua cổng WebSerial bị plugin chặn trước mọi gói (ML.14)', async () => {
    const clock = new VirtualClock();
    let written = 0;
    const port = () => ({
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      readable: new ReadableStream<Uint8Array>(),
      writable: new WritableStream<Uint8Array>({
        write: (c) => {
          written += c.length;
        },
      }),
    });
    const rt = createControlRuntime({
      clock,
      emit: () => undefined,
      serial: { getPorts: () => Promise.resolve([port() as never, port() as never]) },
    });
    const e = await err(
      rt.connect({
        role: 'follower',
        type: M1_LITE_ROBOT_TYPE,
        buses: {
          left: { kind: 'webserial', portIndex: 0 },
          right: { kind: 'webserial', portIndex: 1 },
        },
      }),
      clock,
    );
    expect(e.code).toBe('hal.config_mismatch');
    expect(written).toBe(0);
    expect(await rt.describeArm('follower')).toBeNull();
  });
});
